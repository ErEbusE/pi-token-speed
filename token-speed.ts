import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

const STATUS = "output-speed";
const COMMAND = "speed-footer";
const LIVE_REFRESH_MS = 100;
const SPEED_WINDOW = 16;
const SMALL_WINDOW = 7;
const MIN_CYCLES = 2;
const MAX_SAMPLES = 512;
const HISTORY_CAP = 32;
const HISTORY_MIN_SAMPLES = 12;
const HISTORY_SEGMENTS = 4;
const HISTORY_MIN_CYCLES = 4;
const HISTORY_KEY = Symbol.for("pi-token-speed.history");

type Cycle = { rate: number; span: number };
type Sample = { at: number; tokens: number };
type ResponseState = {
	requestSentAt: number;
	firstTokenAt?: number;
	chars: number;
	samples: Sample[];
	lastLiveSpeed?: number;
	lastRenderedAt: number;
};
type SpeedHistory = { samples: number[]; next: number };
type HistoryStore = { models: Map<string, SpeedHistory> };
type Gate = { median: number; bound: number };
type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
};
type CachedStats = UsageTotals & {
	sessionId: string;
	leafId: string | null;
	entryCount: number;
	latestCacheHitRate?: number;
};

function getHistoryStore(): HistoryStore {
	const holder = globalThis as any;
	const previous = holder[HISTORY_KEY] as Partial<HistoryStore> | undefined;
	if (previous?.models instanceof Map) return previous as HistoryStore;
	const store: HistoryStore = { models: new Map() };
	holder[HISTORY_KEY] = store;
	return store;
}

function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatSpeed(speed: number): string {
	return speed >= 100 ? speed.toFixed(0) : speed.toFixed(1);
}

function formatLatency(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatCwd(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	const relativeToHome = relative(resolve(home), resolve(cwd));
	const isInsideHome = relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

function wrapStatsParts(parts: string[], width: number): string[] {
	if (width <= 0) return [];
	const lines: string[] = [];
	let current = "";

	for (const part of parts) {
		const partWidth = visibleWidth(part);
		if (partWidth > width) {
			if (current) lines.push(current);
			const wrapped = wrapTextWithAnsi(part, width);
			lines.push(...wrapped.slice(0, -1));
			current = wrapped[wrapped.length - 1] ?? "";
		} else if (!current) {
			current = part;
		} else if (visibleWidth(current) + 1 + partWidth <= width) {
			current += ` ${part}`;
		} else {
			lines.push(current);
			current = part;
		}
	}

	if (current) lines.push(current);
	return lines;
}

function buildStatsLines(parts: string[], right: string, width: number): string[] {
	if (width <= 0) return [];
	const stats = parts.join(" ");
	const statsWidth = visibleWidth(stats);
	const rightWidth = visibleWidth(right);

	// Keep Pi's original single-row behavior while the statistics fit: the stats
	// stay intact and the right-hand model name gets only the remaining width.
	if (statsWidth <= width) {
		if (statsWidth + 2 + rightWidth <= width) {
			return [`${stats}${" ".repeat(width - statsWidth - rightWidth)}${right}`];
		}
		const available = width - statsWidth - 2;
		const truncatedRight = available > 0 ? truncateToWidth(right, available, "") : "";
		return [`${stats}${" ".repeat(Math.max(0, width - statsWidth - visibleWidth(truncatedRight)))}${truncatedRight}`];
	}

	// For wrapped stats, reserve room for the model on the final row. Move a
	// suffix of complete stat items there; earlier items wrap in their original
	// order using the full row width.
	let suffixStart = parts.length;
	const availableForSuffix = width - rightWidth - 2;
	for (let index = parts.length - 1; index >= 0; index--) {
		const suffix = parts.slice(index).join(" ");
		if (visibleWidth(suffix) <= availableForSuffix) suffixStart = index;
		else break;
	}

	if (suffixStart < parts.length) {
		const prefixLines = wrapStatsParts(parts.slice(0, suffixStart), width);
		const suffix = parts.slice(suffixStart).join(" ");
		const suffixWidth = visibleWidth(suffix);
		return [...prefixLines, `${suffix}${" ".repeat(width - suffixWidth - rightWidth)}${right}`];
	}

	// If the final stat item cannot share a row with the model, wrap it to the
	// available width. Keep statistics intact and truncate the lower-priority
	// model label only when the terminal is too narrow for both.
	const last = parts[parts.length - 1];
	if (!last) return wrapStatsParts(parts, width);
	const prefixLines = wrapStatsParts(parts.slice(0, -1), width);
	const rightBudget = Math.min(rightWidth, Math.max(0, width - 3));
	const lastStatsWidth = Math.max(1, width - rightBudget - (rightBudget > 0 ? 2 : 0));
	const wrappedLast = wrapTextWithAnsi(last, lastStatsWidth);
	const precedingLines = [...prefixLines];
	for (const wrappedLine of wrappedLast.slice(0, -1)) {
		const previous = precedingLines[precedingLines.length - 1];
		if (previous && visibleWidth(previous) + 1 + visibleWidth(wrappedLine) <= width) {
			precedingLines[precedingLines.length - 1] = `${previous} ${wrappedLine}`;
		} else {
			precedingLines.push(wrappedLine);
		}
	}
	const finalStats = wrappedLast[wrappedLast.length - 1] ?? "";
	const finalStatsWidth = visibleWidth(finalStats);
	const remainingForRight = Math.max(0, width - finalStatsWidth - 2);
	const truncatedRight = remainingForRight > 0
		? truncateToWidth(right, Math.min(rightBudget, remainingForRight), "")
		: "";
	const padding = truncatedRight
		? Math.max(2, width - finalStatsWidth - visibleWidth(truncatedRight))
		: 0;
	return [...precedingLines, `${finalStats}${" ".repeat(padding)}${truncatedRight}`];
}

function addUsage(totals: UsageTotals, usage: {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
}): void {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost += usage.cost.total;
}

function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function cycleRates(samples: Sample[], keep: number): Cycle[] {
	const from = Math.max(1, samples.length - keep);
	const cycles: Cycle[] = [];
	for (let i = from; i < samples.length; i++) {
		const previous = samples[i - 1];
		const current = samples[i];
		const span = current.at - previous.at;
		if (span <= 0 || current.tokens <= previous.tokens) continue;
		cycles.push({ rate: (current.tokens - previous.tokens) * 1000 / span, span });
	}
	return cycles;
}

function weightedMedian(cycles: Cycle[]): number | undefined {
	const sorted = cycles.filter((cycle) => cycle.span > 0 && Number.isFinite(cycle.rate))
		.sort((a, b) => a.rate - b.rate);
	if (sorted.length === 0) return undefined;
	const total = sorted.reduce((sum, cycle) => sum + cycle.span, 0);
	if (total <= 0) return undefined;
	let accumulated = 0;
	for (let i = 0; i < sorted.length; i++) {
		const before = accumulated;
		accumulated += sorted[i].span;
		if (accumulated > total / 2) {
			if (before < total / 2) return sorted[i].rate;
			return (sorted[i - 1].rate + sorted[i].rate) / 2;
		}
	}
	return sorted[sorted.length - 1].rate;
}

function estimateSpeed(samples: Sample[], gate?: Gate): number | undefined {
	const cycles = cycleRates(samples, SPEED_WINDOW);
	const plausible = gate ? cycles.filter((cycle) => cycle.rate <= gate.bound) : cycles;
	if (plausible.length < MIN_CYCLES) return undefined;
	if (plausible.length < SMALL_WINDOW) return Math.min(...plausible.map((cycle) => cycle.rate));
	return weightedMedian(plausible);
}

function responseKey(ctx: ExtensionContext): string | undefined {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : undefined;
}

function plausibilityGate(store: HistoryStore, key: string | undefined): Gate | undefined {
	if (!key) return undefined;
	const history = store.models.get(key);
	if (!history || history.samples.length < HISTORY_MIN_SAMPLES) return undefined;
	const center = median(history.samples);
	if (!center || center <= 0) return undefined;
	const mad = median(history.samples.map((rate) => Math.abs(rate - center))) ?? 0;
	const spread = Math.max(mad * 1.4826, center * 0.3);
	return { median: center, bound: center + 6 * spread };
}

function recordHistory(store: HistoryStore, key: string | undefined, samples: Sample[]): void {
	if (!key) return;
	const rates = cycleRates(samples, MAX_SAMPLES).map((cycle) => cycle.rate);
	if (rates.length < HISTORY_MIN_CYCLES) return;
	let history = store.models.get(key);
	if (!history) {
		history = { samples: [], next: 0 };
		store.models.set(key, history);
	}
	const size = Math.floor(rates.length / HISTORY_SEGMENTS);
	for (let i = 0; i < HISTORY_SEGMENTS; i++) {
		const segment = rates.slice(i * size, i === HISTORY_SEGMENTS - 1 ? rates.length : (i + 1) * size);
		const value = median(segment);
		if (value === undefined || value <= 0) continue;
		if (history.samples.length < HISTORY_CAP) history.samples.push(value);
		else {
			history.samples[history.next] = value;
			history.next = (history.next + 1) % HISTORY_CAP;
		}
	}
}

export default function (pi: ExtensionAPI) {
	const history = getHistoryStore();
	let inlineFooterEnabled = true;
	let activeModel: ExtensionContext["model"];
	let activeThinkingLevel: ExtensionContext["thinkingLevel"];
	let requestFooterRender: (() => void) | undefined;
	let response: ResponseState | undefined;
	let pendingRequestSentAt: number | undefined;
	let lastFinalSpeed: number | undefined;
	let lastFinalTtft: number | undefined;
	let waitTicker: ReturnType<typeof setInterval> | undefined;

	const stopWaitTicker = () => {
		if (waitTicker !== undefined) clearInterval(waitTicker);
		waitTicker = undefined;
	};

	const updateStatus = (ctx: ExtensionContext, speed: number | undefined, ttft: number, waiting: boolean) => {
		if (ctx.mode !== "tui" || !inlineFooterEnabled) return;
		const shownSpeed = speed && speed > 0 ? speed : lastFinalSpeed;
		const speedText = shownSpeed && shownSpeed > 0 ? formatSpeed(shownSpeed) : "...";
		ctx.ui.setStatus(STATUS, `⚡${speedText}tok/s TTFT${formatLatency(ttft)}${waiting ? "…" : ""}`);
	};

	const clearSpeed = (ctx: ExtensionContext) => {
		stopWaitTicker();
		response = undefined;
		pendingRequestSentAt = undefined;
		if (ctx.mode === "tui") ctx.ui.setStatus(STATUS, undefined);
	};

	const installFooter = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		activeModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;

		ctx.ui.setFooter((tui, theme, footerData) => {
			requestFooterRender = () => tui.requestRender();
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
			let cachedStats: CachedStats | undefined;

			return {
				dispose: () => {
					unsubscribe();
					requestFooterRender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					const sessionManager = ctx.sessionManager;
					const sessionId = sessionManager.getSessionId();
					const leafId = sessionManager.getLeafId();
					const entryCount = sessionManager.getEntryCount();
					let stats = cachedStats;

					if (!stats || stats.sessionId !== sessionId || stats.leafId !== leafId || stats.entryCount !== entryCount) {
						stats = {
							sessionId,
							leafId,
							entryCount,
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							cost: 0,
						};

						for (const entry of sessionManager.getEntries()) {
							if (entry.type === "usage") addUsage(stats, entry.usage);
							else if (entry.type === "message" && entry.message.role === "assistant") {
								const message = entry.message as AssistantMessage;
								addUsage(stats, message.usage);
								const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
								stats.latestCacheHitRate = promptTokens > 0
									? (message.usage.cacheRead / promptTokens) * 100
									: undefined;
							} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
								addUsage(stats, entry.message.usage);
							} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
								addUsage(stats, entry.usage);
							}
						}
						cachedStats = stats;
					}

					const contextUsage = ctx.getContextUsage();
					const contextWindow = contextUsage?.contextWindow ?? activeModel?.contextWindow ?? 0;
					const contextPercent = contextUsage?.percent == null ? "?" : contextUsage.percent.toFixed(1);
					const contextPercentValue = contextUsage?.percent ?? 0;
					let cwd = formatCwd(ctx.cwd, process.env.HOME || process.env.USERPROFILE);
					const branch = footerData.getGitBranch();
					if (branch) cwd += ` (${branch})`;
					const sessionName = sessionManager.getSessionName();
					if (sessionName) cwd += ` • ${sessionName}`;

					const statsParts: string[] = [];
					if (stats.input) statsParts.push(theme.fg("dim", `↑${formatTokens(stats.input)}`));
					if (stats.output) statsParts.push(theme.fg("dim", `↓${formatTokens(stats.output)}`));
					if (stats.cacheRead) statsParts.push(theme.fg("dim", `R${formatTokens(stats.cacheRead)}`));
					if (stats.cacheWrite) statsParts.push(theme.fg("dim", `W${formatTokens(stats.cacheWrite)}`));
					if ((stats.cacheRead > 0 || stats.cacheWrite > 0) && stats.latestCacheHitRate !== undefined) {
						statsParts.push(theme.fg("dim", `CH${stats.latestCacheHitRate.toFixed(1)}%`));
					}
					if (stats.cost) statsParts.push(theme.fg("dim", `$${stats.cost.toFixed(3)}`));

					const auto = pi.getSettings().compaction?.enabled !== false ? " (auto)" : "";
					const contextText = contextPercent === "?"
						? `?/${formatTokens(contextWindow)}${auto}`
						: `${contextPercent}%/${formatTokens(contextWindow)}${auto}`;
					const contextDisplay = contextPercentValue > 90
						? theme.fg("error", contextText)
						: contextPercentValue > 70
							? theme.fg("warning", contextText)
							: theme.fg("dim", contextText);
					statsParts.push(contextDisplay);

					const statuses = footerData.getExtensionStatuses();
					const speed = statuses.get(STATUS);
					if (speed) statsParts.push(theme.fg("dim", speed));

					let right = activeModel?.id ?? "no-model";
					if (activeModel?.reasoning) {
						const level = activeThinkingLevel || "off";
						right = level === "off" ? `${right} • thinking off` : `${right} • ${level}`;
					}
					const statsWidth = visibleWidth(statsParts.join(" "));
					if (footerData.getAvailableProviderCount() > 1 && activeModel) {
						const withProvider = `(${activeModel.provider}) ${right}`;
						if (statsWidth + 2 + visibleWidth(withProvider) <= width) right = withProvider;
					}

					const statsLines = buildStatsLines(statsParts, theme.fg("dim", right), width);
					const lines = [
						truncateToWidth(theme.fg("dim", cwd), width, theme.fg("dim", "...")),
						...statsLines,
					];
					const otherStatuses = Array.from(statuses.entries())
						.filter(([key]) => key !== STATUS)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim());
					if (otherStatuses.length > 0) {
						lines.push(truncateToWidth(otherStatuses.join(" "), width, theme.fg("dim", "...")));
					}
					return lines;
				},
			};
		});
	};

	const ensureResponse = (now: number): ResponseState => {
		if (!response) {
			response = {
				requestSentAt: pendingRequestSentAt ?? now,
				chars: 0,
				samples: [],
				lastLiveSpeed: lastFinalSpeed,
				lastRenderedAt: -Infinity,
			};
		}
		return response;
	};

	const startWaitTicker = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || waitTicker !== undefined) return;
		waitTicker = setInterval(() => {
			if (response?.firstTokenAt !== undefined || pendingRequestSentAt === undefined) {
				stopWaitTicker();
				return;
			}
			const now = performance.now();
			const state = ensureResponse(now);
			updateStatus(ctx, state.lastLiveSpeed, now - state.requestSentAt, true);
		}, LIVE_REFRESH_MS);
		waitTicker.unref?.();
	};

	pi.on("session_start", (_event, ctx) => {
		activeModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		response = undefined;
		pendingRequestSentAt = undefined;
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;
		if (inlineFooterEnabled) installFooter(ctx);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		stopWaitTicker();
		pendingRequestSentAt = performance.now();
		response = {
			requestSentAt: pendingRequestSentAt,
			chars: 0,
			samples: [],
			lastLiveSpeed: lastFinalSpeed,
			lastRenderedAt: -Infinity,
		};
		updateStatus(ctx, lastFinalSpeed, 0, true);
		startWaitTicker(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		ensureResponse(performance.now());
		startWaitTicker(ctx);
	});

	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		const update = event.assistantMessageEvent;
		if (update.type !== "text_delta" && update.type !== "thinking_delta" && update.type !== "toolcall_delta") return;
		if (!update.delta) return;

		const now = performance.now();
		const state = ensureResponse(now);
		const firstToken = state.firstTokenAt === undefined;
		if (firstToken) {
			state.firstTokenAt = now;
			stopWaitTicker();
		}
		state.chars += update.delta.length;
		const tokens = Math.ceil(state.chars / 4);
		const previous = state.samples[state.samples.length - 1];
		const reportedTokens = event.message.usage.output;
		const currentTokens = Number.isFinite(reportedTokens) && reportedTokens > 0
			? Math.max(tokens, reportedTokens)
			: tokens;
		if (!previous || currentTokens > previous.tokens) {
			state.samples.push({ at: now, tokens: currentTokens });
			if (state.samples.length > MAX_SAMPLES) state.samples.shift();
		}

		if (!firstToken && now - state.lastRenderedAt < LIVE_REFRESH_MS) return;
		state.lastRenderedAt = now;
		const speed = estimateSpeed(state.samples, plausibilityGate(history, responseKey(ctx)));
		if (speed !== undefined && speed > 0) state.lastLiveSpeed = speed;
		updateStatus(ctx, state.lastLiveSpeed, state.firstTokenAt - state.requestSentAt, false);
	});

	pi.on("turn_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		stopWaitTicker();
		const state = response;
		response = undefined;
		pendingRequestSentAt = undefined;
		const message = event.message;
		const hasText = message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
		const key = responseKey(ctx);
		const gate = plausibilityGate(history, key);

		if (state && (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse")) {
			recordHistory(history, key, state.samples);
		}

		if (!state || !hasText || (message.stopReason !== "stop" && message.stopReason !== "length")) {
			if (lastFinalSpeed !== undefined && lastFinalTtft !== undefined) {
				updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
			} else {
				ctx.ui.setStatus(STATUS, undefined);
			}
			return;
		}

		const durationMs = message.durationMs ?? performance.now() - state.requestSentAt;
		const ttft = state.firstTokenAt === undefined ? undefined : state.firstTokenAt - state.requestSentAt;
		const totalTokens = message.usage.output > 0
			? message.usage.output
			: Math.ceil(state.chars / 4);
		let finalSpeed: number | undefined;

		if (ttft !== undefined && durationMs > ttft && state.samples.length > 1) {
			const firstBatchTokens = state.samples[0].tokens;
			const tokensAfterFirst = totalTokens - firstBatchTokens;
			const timeAfterFirst = durationMs - ttft;
			const average = tokensAfterFirst > 0 && timeAfterFirst > 0
				? tokensAfterFirst * 1000 / timeAfterFirst
				: undefined;
			if (average !== undefined && average > 0 && (!gate || average <= gate.bound)) finalSpeed = average;
		}

		if (finalSpeed === undefined) finalSpeed = estimateSpeed(state.samples, gate);
		if (finalSpeed === undefined && durationMs > 0 && totalTokens > 0) {
			const throughput = totalTokens * 1000 / durationMs;
			finalSpeed = gate ? Math.min(throughput, gate.bound) : throughput;
		}

		if (finalSpeed !== undefined && finalSpeed > 0) {
			lastFinalSpeed = finalSpeed;
			lastFinalTtft = ttft ?? 0;
			updateStatus(ctx, finalSpeed, lastFinalTtft, false);
		} else {
			ctx.ui.setStatus(STATUS, undefined);
		}
	});

	pi.registerCommand(COMMAND, {
		description: "Toggle output speed and TTFT in Pi's footer stats line",
		handler: async (_args, ctx) => {
			inlineFooterEnabled = !inlineFooterEnabled;
			if (inlineFooterEnabled) {
				installFooter(ctx);
				if (lastFinalSpeed !== undefined && lastFinalTtft !== undefined) {
					updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
				}
				ctx.ui.notify("Inline speed and TTFT enabled", "info");
			} else {
				clearSpeed(ctx);
				ctx.ui.setFooter(undefined);
				ctx.ui.notify("Pi's built-in footer restored", "info");
			}
		},
	});

	pi.on("session_tree", (_event, ctx) => {
		clearSpeed(ctx);
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;
	});
	pi.on("model_select", (event, ctx) => {
		clearSpeed(ctx);
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;
		activeModel = event.model;
		activeThinkingLevel = ctx.thinkingLevel;
		requestFooterRender?.();
	});
	pi.on("thinking_level_select", (event, _ctx) => {
		activeThinkingLevel = event.level;
		requestFooterRender?.();
	});
	pi.on("agent_end", (_event, ctx) => {
		if (pendingRequestSentAt === undefined && response === undefined) return;
		stopWaitTicker();
		pendingRequestSentAt = undefined;
		response = undefined;
		if (ctx.mode === "tui" && inlineFooterEnabled) {
			if (lastFinalSpeed !== undefined && lastFinalTtft !== undefined) {
				updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
			} else {
				ctx.ui.setStatus(STATUS, undefined);
			}
		}
	});
	pi.on("session_shutdown", (_event, ctx) => {
		clearSpeed(ctx);
		if (ctx.mode === "tui") ctx.ui.setFooter(undefined);
	});
}
