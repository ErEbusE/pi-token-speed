import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";

const STATUS = "output-speed";
const COMMAND = "token-speed";
const ENTRY_TYPE = "pi-token-speed";
const IDLE_PLACEHOLDER = "⚡--tok/s TTFT--";
const CUSTOM_FOOTER_ITEM_ID = "pi-token-speed:output-speed";
const CUSTOM_FOOTER_SOURCE = "pi-token-speed";
const CUSTOM_FOOTER_EVENTS = {
	register: "custom-footer:register",
	update: "custom-footer:update",
	unregister: "custom-footer:unregister",
	ready: "custom-footer:ready",
	discover: "custom-footer:discover",
} as const;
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
	chars: number;
	samples: Sample[];
	lastLiveSpeed?: number;
	lastRenderedAt: number;
};
type SpeedHistory = { samples: number[]; next: number };
type HistoryStore = { models: Map<string, SpeedHistory> };
type PersistedSpeedEntry = { speed: number; ttft: number; model?: string };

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

	const registerWithCustomFooter = () => {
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
		pi.events.emit(CUSTOM_FOOTER_EVENTS.update, {
			id: CUSTOM_FOOTER_ITEM_ID,
			visible: enabled,
			text: enabled ? IDLE_PLACEHOLDER : undefined,
		});
	};

	const unregisterFromCustomFooter = () => {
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
	pi.events.emit(CUSTOM_FOOTER_EVENTS.discover);

	const stopWaitTicker = () => {
		if (waitTicker !== undefined) clearInterval(waitTicker);
		waitTicker = undefined;
	};

	const updateStatus = (ctx: ExtensionContext, speed: number | undefined, ttft: number, waiting: boolean) => {
		if (!ctx.hasUI || !enabled) return;
		const shownSpeed = speed && speed > 0 ? speed : lastFinalSpeed;
		const speedText = shownSpeed && shownSpeed > 0 ? formatSpeed(shownSpeed) : "...";
		ctx.ui.setStatus(STATUS, `⚡${speedText}tok/s TTFT${formatLatency(ttft)}${waiting ? "…" : ""}`);
	};

	const clearSpeed = (ctx: ExtensionContext) => {
		stopWaitTicker();
		response = undefined;
		pendingRequestSentAt = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
	};

	const restoreFromBranch = (ctx: ExtensionContext) => {
		clearSpeed(ctx);
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;

		const branch = ctx.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return;

		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
			const data = entry.data as Partial<PersistedSpeedEntry> | undefined;
			if (
				typeof data?.speed === "number" &&
				Number.isFinite(data.speed) &&
				data.speed > 0 &&
				typeof data?.ttft === "number" &&
				Number.isFinite(data.ttft) &&
				data.ttft >= 0
			) {
				lastFinalSpeed = data.speed;
				lastFinalTtft = data.ttft;
				updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
				return;
			}
		}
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
			updateStatus(ctx, state.lastLiveSpeed, now - state.requestSentAt, true);
		}, LIVE_REFRESH_MS);
		waitTicker.unref?.();
	};

	pi.on("session_start", (_event, ctx) => {
		awaitingAssistant = false;
		ensureCustomFooterSubscription();
		registerWithCustomFooter();
		restoreFromBranch(ctx);
	});

	pi.on("turn_start", () => {
		sawTurnLifecycle = true;
		awaitingAssistant = true;
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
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
		updateStatus(ctx, lastFinalSpeed, 0, true);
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
		awaitingAssistant = false;
		if (!ctx.hasUI || event.message.role !== "assistant") return;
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
			} else if (enabled) {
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
			pi.appendEntry<PersistedSpeedEntry>(ENTRY_TYPE, {
				speed: lastFinalSpeed,
				ttft: lastFinalTtft,
				...(key ? { model: key } : {}),
			});
			updateStatus(ctx, finalSpeed, lastFinalTtft, false);
		} else if (enabled) {
			ctx.ui.setStatus(STATUS, undefined);
		}
	});

	pi.registerCommand(COMMAND, {
		description: "Toggle output speed and TTFT status display",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			syncCustomFooterVisibility();
			if (enabled) {
				if (response && response.firstTokenAt === undefined && pendingRequestSentAt !== undefined) {
					updateStatus(ctx, response.lastLiveSpeed, performance.now() - response.requestSentAt, true);
					startWaitTicker(ctx);
				} else if (response && response.firstTokenAt !== undefined) {
					updateStatus(ctx, response.lastLiveSpeed, response.firstTokenAt - response.requestSentAt, false);
				} else if (lastFinalSpeed !== undefined && lastFinalTtft !== undefined) {
					updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
				}
				if (ctx.hasUI) ctx.ui.notify("Output speed and TTFT display enabled", "info");
			} else {
				stopWaitTicker();
				if (ctx.hasUI) {
					ctx.ui.setStatus(STATUS, undefined);
					ctx.ui.notify("Output speed and TTFT display disabled", "info");
				}
			}
		},
	});

	pi.on("session_tree", (_event, ctx) => {
		awaitingAssistant = false;
		restoreFromBranch(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		clearSpeed(ctx);
		lastFinalSpeed = undefined;
		lastFinalTtft = undefined;
	});
	pi.on("agent_end", (_event, ctx) => {
		awaitingAssistant = false;
		if (pendingRequestSentAt === undefined && response === undefined) return;
		stopWaitTicker();
		pendingRequestSentAt = undefined;
		response = undefined;
		if (ctx.hasUI && enabled) {
			if (lastFinalSpeed !== undefined && lastFinalTtft !== undefined) {
				updateStatus(ctx, lastFinalSpeed, lastFinalTtft, false);
			} else {
				ctx.ui.setStatus(STATUS, undefined);
			}
		}
	});
	pi.on("session_shutdown", (_event, ctx) => {
		awaitingAssistant = false;
		sawTurnLifecycle = false;
		clearSpeed(ctx);
		unregisterFromCustomFooter();
		unsubscribeCustomFooterReady?.();
		unsubscribeCustomFooterReady = undefined;
	});
}
