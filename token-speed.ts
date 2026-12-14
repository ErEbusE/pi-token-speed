import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";

const STATUS = "output-speed";
const COMMAND = "token-speed";
const ENTRY_TYPE = "pi-token-speed";
const CYCLE_ENTRY_TYPE = "pi-token-speed-cycle";
const IDLE_PLACEHOLDER = "⚡--tok/s TTFT--";
const CUSTOM_FOOTER_ITEM_ID = "pi-token-speed:output-speed";
const CUSTOM_FOOTER_SOURCE = "pi-token-speed";
const CUSTOM_FOOTER_EVENTS = {
	register: "custom-footer:register",
	update: "custom-footer:update",
	unregister: "custom-footer:unregister",
	ready: "custom-footer:ready",
	discover: "custom-footer:discover",
	requestRender: "custom-footer:request-render",
} as const;
const METRICS = ["rate.live", "rate.avg", "ttft", "ttft.avg"] as const;
type Metric = typeof METRICS[number];
const metricId = (key: Metric) => `${CUSTOM_FOOTER_SOURCE}:${key}`;

const LIVE_REFRESH_MS = 100;
const MAX_SAMPLES = 512;
const HISTORY_CAP = 32;
const HISTORY_MIN_SAMPLES = 12;
const HISTORY_SEGMENTS = 4;
const HISTORY_MIN_CYCLES = 4;
const HISTORY_KEY = Symbol.for("pi-token-speed.history");

type ResponseState = {
	requestSentAt: number;
	firstTokenAt?: number;
	firstBatchTokens?: number;
	endedAt?: number;
	chars: number;
	samples: Sample[];
	lastLiveSpeed?: number;
	lastRenderedAt: number;
};
type SpeedHistory = { samples: number[]; next: number };
type HistoryStore = { models: Map<string, SpeedHistory> };
type PersistedSpeedEntry = {
	version: 2;
	speed?: number;
	ttft?: number;
	model?: string;
	tokensAfterFirst?: number;
	msAfterFirst?: number;
};

type Totals = { tokens: number; ms: number; ttftSum: number; ttftCount: number };
type CompletedCycle = Totals & { version: 1; model: string };
type WorkCycle = {
	totals: Totals;
	observed: boolean;
	outcome?: "completed" | "aborted" | "error";
};
type DisplayPhase = "waiting" | "streaming" | "finished";

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function addObservation(sum: Totals, entry: Partial<PersistedSpeedEntry>): void {
	if (positive(entry.tokensAfterFirst) && positive(entry.msAfterFirst)) {
		sum.tokens += entry.tokensAfterFirst;
		sum.ms += entry.msAfterFirst;
	}
	if (validTime(entry.ttft)) {
		sum.ttftSum += entry.ttft;
		sum.ttftCount++;
	}
}

function parseCompletedCycle(data: unknown, model: string): CompletedCycle | undefined {
	if (!isRecord(data) || data.version !== 1 || data.model !== model) return undefined;
	const { tokens, ms, ttftSum, ttftCount } = data;
	if (!validTime(tokens) || !validTime(ms) || (tokens === 0) !== (ms === 0) ||
		!validTime(ttftCount) || !Number.isSafeInteger(ttftCount) ||
		!validTime(ttftSum) || (!ttftCount && ttftSum !== 0) || (!ms && !ttftCount)) return undefined;
	return { version: 1, model, tokens, ms, ttftSum, ttftCount };
}

function getHistoryStore(): HistoryStore {
	const holder = globalThis as any;
	const previous = holder[HISTORY_KEY] as Partial<HistoryStore> | undefined;
	if (previous?.models instanceof Map) return previous as HistoryStore;
	const store: HistoryStore = { models: new Map() };
	holder[HISTORY_KEY] = store;
	return store;
}

function formatSpeed(speed: number): string {
	return speed >= 100 ? speed.toFixed(0) : speed.toFixed(1);
}

function formatLatency(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCacheWarmingPayload(payload: unknown): boolean {
	if (!isRecord(payload)) return false;
	if (payload.max_tokens === 1 || payload.max_completion_tokens === 1) return true;
	if (isRecord(payload.generationConfig) && payload.generationConfig.maxOutputTokens === 1) return true;
	if (isRecord(payload.inferenceConfig) && payload.inferenceConfig.maxTokens === 1) return true;
	return false;
}

// BEGIN TESTABLE SPEED CALCULATIONS
const SPEED_WINDOW = 16;
const SMALL_WINDOW = 7;
const MIN_CYCLES = 2;

type Cycle = { rate: number; span: number };
type Sample = { at: number; tokens: number };
type Gate = { median: number; bound: number };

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
// END TESTABLE SPEED CALCULATIONS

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
	let enabled = true;
	let response: ResponseState | undefined;
	let pendingRequestSentAt: number | undefined;
	let lastFinalSpeed: number | undefined;
	let lastFinalTtft: number | undefined;
	let waitTicker: ReturnType<typeof setInterval> | undefined;
	let unsubscribeCustomFooterReady: (() => void) | undefined;
	let sawTurnLifecycle = false;
	let awaitingAssistant = false;

	let workCycle: WorkCycle | undefined;
	let lastCycle: CompletedCycle | undefined;
	let nativeText: string | undefined;
	let split = false;
	let snapshot: Partial<Record<Metric, string>> = {};

	pi.registerFlag?.("token-speed-split", {
		type: "boolean",
		description: "Register four independent pi-custom-footer metrics instead of one summary",
	});

	const registerWithCustomFooter = () => {
		if (split) {
			METRICS.forEach((key, index) => {
				pi.events.emit(CUSTOM_FOOTER_EVENTS.register, {
					id: metricId(key),
					// Claim the native fallback exactly once, even if rate.live is hidden.
					...(key === "rate.live" ? { statusKey: STATUS } : {}),
					render: () => enabled ? snapshot[key] : undefined,
					slot: "stats",
					order: 100 + 10 * index,
					truncate: false,
					visible: enabled,
					source: CUSTOM_FOOTER_SOURCE,
				});
			});
			return;
		}
		pi.events.emit(CUSTOM_FOOTER_EVENTS.register, {
			id: CUSTOM_FOOTER_ITEM_ID,
			statusKey: STATUS,
			text: enabled ? IDLE_PLACEHOLDER : undefined,
			slot: "stats",
			order: 100,
			color: "auto",
			visible: enabled,
			source: CUSTOM_FOOTER_SOURCE,
		});
	};

	const syncCustomFooterVisibility = () => {
		if (split) {
			for (const key of METRICS) {
				pi.events.emit(CUSTOM_FOOTER_EVENTS.update, { id: metricId(key), visible: enabled });
			}
			return;
		}
		pi.events.emit(CUSTOM_FOOTER_EVENTS.update, {
			id: CUSTOM_FOOTER_ITEM_ID,
			visible: enabled,
			text: enabled ? IDLE_PLACEHOLDER : undefined,
		});
	};

	const unregisterFromCustomFooter = () => {
		if (split) {
			for (const key of METRICS) pi.events.emit(CUSTOM_FOOTER_EVENTS.unregister, { id: metricId(key) });
			return;
		}
		pi.events.emit(CUSTOM_FOOTER_EVENTS.unregister, { id: CUSTOM_FOOTER_ITEM_ID });
	};

	const ensureCustomFooterSubscription = () => {
		if (unsubscribeCustomFooterReady) return;
		const maybeUnsub = (pi.events as unknown as {
			on(event: string, cb: (data: unknown) => void): unknown;
		}).on(CUSTOM_FOOTER_EVENTS.ready, registerWithCustomFooter);
		unsubscribeCustomFooterReady = typeof maybeUnsub === "function"
			? (maybeUnsub as () => void)
			: () => {};
	};

	ensureCustomFooterSubscription();
	pi.events.emit(CUSTOM_FOOTER_EVENTS.discover, undefined);

	const stopWaitTicker = () => {
		if (waitTicker !== undefined) clearInterval(waitTicker);
		waitTicker = undefined;
	};

	const updateStatus = (ctx: ExtensionContext, speed: number | undefined, ttft: number | undefined, phase: DisplayPhase) => {
		if (!ctx.hasUI) return;
		const sum = workCycle?.observed ? workCycle.totals : lastCycle;
		const shownSpeed = positive(speed) ? speed : undefined;
		const waiting = phase === "waiting";
		const rateText = shownSpeed !== undefined ? formatSpeed(shownSpeed) : phase === "finished" ? "--" : "...";
		const next = {
			"rate.live": `⚡${rateText}tok/s`,
			"rate.avg": `Avg${sum?.ms ? formatSpeed(sum.tokens * 1000 / sum.ms) : "--"}tok/s`,
			ttft: `TTFT${validTime(ttft) ? formatLatency(ttft) : "--"}${waiting ? "…" : ""}`,
			"ttft.avg": `AvgTTFT${sum?.ttftCount ? formatLatency(sum.ttftSum / sum.ttftCount) : "--"}`,
		};
		const changed = METRICS.some((key) => snapshot[key] !== next[key]);
		snapshot = next;
		if (!enabled) return;
		const summary = phase === "finished" && shownSpeed === undefined && ttft === undefined
			? undefined : `${snapshot["rate.live"]} ${snapshot.ttft}`;
		if (summary !== nativeText) {
			nativeText = summary;
			ctx.ui.setStatus(STATUS, summary);
		} else if (split && changed) pi.events.emit(CUSTOM_FOOTER_EVENTS.requestRender, undefined);
	};

	const showLast = (ctx: ExtensionContext) => updateStatus(ctx, lastFinalSpeed, lastFinalTtft, "finished");

	const clearResponse = () => {
		stopWaitTicker();
		response = undefined;
		pendingRequestSentAt = undefined;
	};

	const restoreFromBranch = (ctx: ExtensionContext) => {
		clearResponse();
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;
		lastCycle = undefined;
		const key = responseKey(ctx);
		if (key) {
			for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
				if (entry?.type !== "custom" || !isRecord(entry.data)) continue;
				if (entry.customType === CYCLE_ENTRY_TYPE) {
					lastCycle = parseCompletedCycle(entry.data, key) ?? lastCycle;
				} else if (entry.customType === ENTRY_TYPE && entry.data.model === key) {
					const { speed, ttft, version } = entry.data;
					if (version === 2 ? positive(speed) || validTime(ttft) :
						version === undefined && positive(speed) && validTime(ttft)) {
						lastFinalSpeed = positive(speed) ? speed : undefined;
						lastFinalTtft = validTime(ttft) ? ttft : undefined;
					}
				}
			}
		}
		showLast(ctx);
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
		if (!ctx.hasUI || !enabled || waitTicker !== undefined) return;
		waitTicker = setInterval(() => {
			if (!enabled || response?.firstTokenAt !== undefined || pendingRequestSentAt === undefined) {
				stopWaitTicker();
				return;
			}
			const now = performance.now();
			const state = ensureResponse(now);
			updateStatus(ctx, state.lastLiveSpeed, now - state.requestSentAt, "waiting");
		}, LIVE_REFRESH_MS);
		waitTicker.unref?.();
	};

	pi.on("session_start", (_event, ctx) => {
		awaitingAssistant = false;
		ensureCustomFooterSubscription();
		const useSplit = pi.getFlag?.("token-speed-split") === true;
		if (useSplit !== split) unregisterFromCustomFooter();
		split = useSplit;
		workCycle = undefined;
		restoreFromBranch(ctx);
		registerWithCustomFooter();
	});

	pi.on("before_agent_start", (_event, ctx) => {
		workCycle = { totals: { tokens: 0, ms: 0, ttftSum: 0, ttftCount: 0 }, observed: false };
		clearResponse();
		showLast(ctx);
	});

	pi.on("turn_start", () => {
		// Continuation or retry supersedes any previous pre-settle outcome.
		if (workCycle) workCycle.outcome = undefined;
		sawTurnLifecycle = true;
		awaitingAssistant = true;
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		// turn_end can be much later, after local tools finish executing.
		if (response) response.endedAt = performance.now();
		stopWaitTicker();
		sawTurnLifecycle = true;
		awaitingAssistant = false;
	});

	pi.on("tool_execution_start", () => {
		sawTurnLifecycle = true;
		awaitingAssistant = false;
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!ctx.hasUI) return;
		if (typeof ctx.isIdle === "function" && ctx.isIdle()) return;
		if (sawTurnLifecycle && !awaitingAssistant) return;
		if (response !== undefined && isCacheWarmingPayload(event?.payload)) return;
		stopWaitTicker();
		pendingRequestSentAt = performance.now();
		response = {
			requestSentAt: pendingRequestSentAt,
			chars: 0,
			samples: [],
			lastLiveSpeed: lastFinalSpeed,
			lastRenderedAt: -Infinity,
		};
		updateStatus(ctx, lastFinalSpeed, 0, "waiting");
		startWaitTicker(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		if (!ctx.hasUI || event.message.role !== "assistant") return;
		ensureResponse(performance.now());
		startWaitTicker(ctx);
	});

	pi.on("message_update", (event, ctx) => {
		if (!ctx.hasUI || event.message.role !== "assistant") return;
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
		// The live window is bounded; the final rate spans the entire response.
		if (firstToken) state.firstBatchTokens = currentTokens;
		if (!previous || currentTokens > previous.tokens) {
			state.samples.push({ at: now, tokens: currentTokens });
			if (state.samples.length > MAX_SAMPLES) state.samples.shift();
		}

		if (!firstToken && now - state.lastRenderedAt < LIVE_REFRESH_MS) return;
		state.lastRenderedAt = now;
		const speed = estimateSpeed(state.samples, plausibilityGate(history, responseKey(ctx)));
		if (speed !== undefined && speed > 0) state.lastLiveSpeed = speed;
		const ttft = pendingRequestSentAt !== undefined && state.firstTokenAt !== undefined
			? state.firstTokenAt - state.requestSentAt : undefined;
		updateStatus(ctx, state.lastLiveSpeed, ttft, "streaming");
	});

	pi.on("turn_end", (event, ctx) => {
		awaitingAssistant = false;
		if (!ctx.hasUI || event.message.role !== "assistant") return;
		stopWaitTicker();
		const state = response;
		const sentAt = pendingRequestSentAt;
		response = undefined;
		pendingRequestSentAt = undefined;
		const message = event.message;
		const hasText = message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
		const key = responseKey(ctx);
		const gate = plausibilityGate(history, key);

		const eligible = message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse";
		if (!state || !eligible) {
			showLast(ctx);
			return;
		}
		recordHistory(history, key, state.samples);

		// The message duration is provider stream time. On older hosts use the
		// clock at message_end, never time spent waiting for local tools.
		const endedAt = state.endedAt ?? (message.stopReason === "toolUse" ? undefined : performance.now());
		const durationMs = message.durationMs ?? (endedAt !== undefined ? endedAt - state.requestSentAt : undefined);
		const ttft = state.firstTokenAt !== undefined && sentAt !== undefined ? state.firstTokenAt - state.requestSentAt : undefined;
		const totalTokens = message.usage.output > 0
			? message.usage.output
			: Math.ceil(state.chars / 4);
		let finalSpeed: number | undefined;

		const entry: PersistedSpeedEntry = { version: 2, model: key };
		if (validTime(ttft)) entry.ttft = ttft;
		if (validTime(ttft) && positive(durationMs) && durationMs > ttft && state.firstBatchTokens !== undefined && state.samples.length > 1) {
			const tokens = totalTokens - state.firstBatchTokens;
			const ms = durationMs - ttft;
			const average = tokens * 1000 / ms;
			if (positive(average) && (!gate || average <= gate.bound)) {
				entry.tokensAfterFirst = tokens;
				entry.msAfterFirst = ms;
				finalSpeed = average;
			}
		}

		if (finalSpeed === undefined) finalSpeed = estimateSpeed(state.samples, gate);
		if (finalSpeed === undefined && positive(durationMs) && totalTokens > 0) {
			const throughput = totalTokens * 1000 / durationMs;
			finalSpeed = gate ? Math.min(throughput, gate.bound) : throughput;
		}

		if (workCycle && (entry.ttft !== undefined || entry.tokensAfterFirst !== undefined)) {
			workCycle.observed = true;
			addObservation(workCycle.totals, entry);
		}
		// Preserve the prior per-response native summary behavior: only a
		// completed textual response replaces it, not an intermediate tool call.
		if (!hasText || message.stopReason === "toolUse") {
			showLast(ctx);
			return;
		}
		if (positive(finalSpeed)) entry.speed = finalSpeed;
		if (entry.speed !== undefined || entry.ttft !== undefined) {
			lastFinalSpeed = entry.speed;
			lastFinalTtft = entry.ttft;
			pi.appendEntry<PersistedSpeedEntry>(ENTRY_TYPE, entry);
		}
		showLast(ctx);
	});

	pi.on("agent_before_settle", (event) => {
		if (workCycle) workCycle.outcome = event.outcome;
	});
	pi.on("agent_settled", (event, ctx) => {
		const run = workCycle;
		workCycle = undefined;
		clearResponse();
		const model = responseKey(ctx);
		if (model && run?.observed && !event.aborted && run.outcome === "completed") {
			lastCycle = { version: 1, model, ...run.totals };
			pi.appendEntry<CompletedCycle>(CYCLE_ENTRY_TYPE, lastCycle);
		}
		showLast(ctx);
	});

	pi.registerCommand(COMMAND, {
		getArgumentCompletions: (prefix) => ["split", "combined"]
			.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
		description: "Toggle output speed display, or choose split / combined custom footer items",
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode === "split" || mode === "combined") {
				if (split !== (mode === "split")) {
					unregisterFromCustomFooter();
					split = mode === "split";
					registerWithCustomFooter();
				}
				if (ctx.hasUI) ctx.ui.notify(`Token speed footer: ${mode}`, "info");
				return;
			}
			if (mode) {
				if (ctx.hasUI) ctx.ui.notify("Usage: /token-speed [split|combined]", "warning");
				return;
			}
			enabled = !enabled;
			syncCustomFooterVisibility();
			if (enabled) {
				if (response && response.firstTokenAt === undefined && pendingRequestSentAt !== undefined) {
					updateStatus(ctx, response.lastLiveSpeed, performance.now() - response.requestSentAt, "waiting");
					startWaitTicker(ctx);
				} else if (response && response.firstTokenAt !== undefined) {
					const ttft = pendingRequestSentAt === undefined ? undefined : response.firstTokenAt - pendingRequestSentAt;
					updateStatus(ctx, response.lastLiveSpeed, ttft, "streaming");
				} else {
					showLast(ctx);
				}
				if (ctx.hasUI) ctx.ui.notify("Output speed and TTFT display enabled", "info");
			} else {
				stopWaitTicker();
				if (ctx.hasUI) {
					nativeText = undefined;
					ctx.ui.setStatus(STATUS, undefined);
					ctx.ui.notify("Output speed and TTFT display disabled", "info");
				}
			}
		},
	});

	pi.on("session_tree", (_event, ctx) => {
		workCycle = undefined;
		awaitingAssistant = false;
		restoreFromBranch(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		restoreFromBranch(ctx);
	});
	pi.on("agent_end", (_event, ctx) => {
		awaitingAssistant = false;
		if (pendingRequestSentAt === undefined && response === undefined) return;
		stopWaitTicker();
		pendingRequestSentAt = undefined;
		response = undefined;
		showLast(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		awaitingAssistant = false;
		sawTurnLifecycle = false;
		workCycle = undefined;
		clearResponse();
		nativeText = undefined;
		snapshot = {};
		if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
		unregisterFromCustomFooter();
		unsubscribeCustomFooterReady?.();
		unsubscribeCustomFooterReady = undefined;
	});
}
