import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { runInNewContext } from "node:vm";
import tokenSpeedExtension from "../token-speed.ts";

const extensionSource = await readFile(new URL("../token-speed.ts", import.meta.url), "utf8");
const startMarker = "// BEGIN TESTABLE SPEED CALCULATIONS";
const endMarker = "// END TESTABLE SPEED CALCULATIONS";
const start = extensionSource.indexOf(startMarker);
const end = extensionSource.indexOf(endMarker);
assert.ok(start !== -1 && end > start, "speed calculation test section should exist");
const source = extensionSource.slice(start + startMarker.length, end);
const javascript = stripTypeScriptTypes(source, { mode: "strip" });
const { cycleRates, estimateSpeed, median, weightedMedian } = runInNewContext(
	`${javascript}\n({ cycleRates, estimateSpeed, median, weightedMedian })`,
);

function samplesForRates(rates, span = 1000) {
	const samples = [{ at: 0, tokens: 0 }];
	let at = 0;
	let tokens = 0;
	for (const rate of rates) {
		at += span;
		tokens += rate * span / 1000;
		samples.push({ at, tokens });
	}
	return samples;
}

function createMockHarness(options = {}) {
	const handlers = new Map();
	const bus = new Map();
	const commands = new Map();
	const statuses = new Map();
	const statusHistory = [];
	const notifications = [];
	const emittedEvents = [];
	let branchEntries = [...(options.branchEntries ?? [])];
	let setFooterCalls = 0;
	let idle = options.isIdle;

	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		model: options.model ?? { provider: "openai", id: "gpt-5" },
		...(idle !== undefined ? { isIdle: () => idle } : {}),
		sessionManager: {
			getBranch: () => branchEntries,
		},
		ui: {
			setStatus(key, text) {
				statusHistory.push({ key, text });
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			setFooter() {
				setFooterCalls++;
			},
			notify(text, level = "info") {
				notifications.push({ text, level });
			},
		},
	};

	const pi = {
		registerFlag(name, options) {
			assert.equal(name, "token-speed-split");
			assert.equal(options.type, "boolean");
		},
		getFlag: (name) => name === "token-speed-split" && options.split === true,
		on(event, cb) {
			const list = handlers.get(event) ?? [];
			list.push(cb);
			handlers.set(event, list);
			return () => {
				const idx = list.indexOf(cb);
				if (idx >= 0) list.splice(idx, 1);
			};
		},
		registerCommand(name, spec) {
			commands.set(name, spec);
		},
		appendEntry(customType, data) {
			branchEntries.push({ type: "custom", customType, data });
		},
		events: {
			on(event, cb) {
				const set = bus.get(event) ?? new Set();
				set.add(cb);
				bus.set(event, set);
				return () => set.delete(cb);
			},
			emit(event, data) {
				emittedEvents.push({ event, data });
				for (const cb of Array.from(bus.get(event) ?? [])) cb(data);
			},
		},
	};

	return {
		pi,
		ctx,
		commands,
		statuses,
		statusHistory,
		notifications,
		emittedEvents,
		getBranchEntries: () => branchEntries,
		setBranchEntries(entries) {
			branchEntries = [...entries];
		},
		setIdle(value) {
			idle = value;
		},
		getSetFooterCalls: () => setFooterCalls,
		emitLifecycle(event, payload = {}) {
			for (const cb of handlers.get(event) ?? []) cb(payload, ctx);
		},
		async runCommand(name, args = "") {
			const cmd = commands.get(name);
			assert.ok(cmd, `missing command ${name}`);
			await cmd.handler(args, ctx);
		},
	};
}

test("median handles empty, odd, and even inputs", () => {
	assert.equal(median([]), undefined);
	assert.equal(median([9, 1, 5]), 5);
	assert.equal(median([8, 2, 6, 4]), 5);
});

test("cycleRates ignores zero-time and non-increasing token samples", () => {
	const samples = [
		{ at: 0, tokens: 0 },
		{ at: 100, tokens: 2 },
		{ at: 100, tokens: 5 },
		{ at: 200, tokens: 4 },
		{ at: 300, tokens: 6 },
	];
	const actual = Array.from(cycleRates(samples, 10), ({ rate, span }) => [rate, span]);
	assert.deepEqual(actual, [[20, 100], [20, 100]]);
});

test("weightedMedian weights rates by elapsed time", () => {
	assert.equal(weightedMedian([
		{ rate: 10, span: 100 },
		{ rate: 20, span: 300 },
	]), 20);
	assert.equal(weightedMedian([
		{ rate: 10, span: 100 },
		{ rate: 20, span: 100 },
	]), 15);
});

test("estimateSpeed requires enough cycles and uses the conservative short-window rate", () => {
	assert.equal(estimateSpeed(samplesForRates([25])), undefined);
	assert.equal(estimateSpeed(samplesForRates([25, 40])), 25);
});

test("estimateSpeed uses the weighted median for a full window and filters outliers", () => {
	assert.equal(estimateSpeed(samplesForRates([10, 20, 30, 40, 50, 60, 70])), 40);
	assert.equal(
		estimateSpeed(samplesForRates([100, 100, 100, 100, 100, 100, 1000]), { median: 100, bound: 200 }),
		100,
	);
});

test("falls back to native setStatus with plain text and never calls setFooter when pi-custom-footer is absent", () => {
	const h = createMockHarness();
	tokenSpeedExtension(h.pi);

	h.emitLifecycle("session_start");
	assert.equal(h.getSetFooterCalls(), 0);
	assert.equal(h.statuses.has("output-speed"), false);

	h.emitLifecycle("before_provider_request");
	const waitingText = h.statuses.get("output-speed");
	assert.ok(waitingText, "waiting status should be set");
	assert.match(waitingText, /^⚡\.\.\.tok\/s TTFT\d+(?:ms|s)…$/);
	assert.equal(/\x1b\[/.test(waitingText), false, "status text should remain plain text without ANSI");

	h.emitLifecycle("message_start", { message: { role: "assistant" } });
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output: 5 } },
		assistantMessageEvent: { type: "text_delta", delta: "hello world" },
	});
	const liveText = h.statuses.get("output-speed");
	assert.ok(liveText);
	assert.match(liveText, /^⚡(?:\.\.\.|\d+(?:\.\d+)?)tok\/s TTFT\d+(?:ms|s)$/);
	assert.equal(liveText.endsWith("…"), false);

	h.emitLifecycle("turn_end", {
		message: {
			role: "assistant",
			stopReason: "stop",
			durationMs: 1000,
			usage: { output: 50 },
			content: [{ type: "text", text: "hello world" }],
		},
	});
	const finalText = h.statuses.get("output-speed");
	assert.ok(finalText);
	assert.match(finalText, /^⚡\d+(?:\.\d+)?tok\/s TTFT\d+(?:ms|s)$/);
	assert.equal(/\x1b\[/.test(finalText), false);

	h.emitLifecycle("session_shutdown");
	assert.equal(h.statuses.has("output-speed"), false);
	assert.equal(h.getSetFooterCalls(), 0);
});

test("handshakes with pi-custom-footer regardless of load order and unregisters on shutdown", () => {
	// Order 1: pi-custom-footer is already loaded before pi-token-speed
	const h1 = createMockHarness();
	const registered1 = [];
	const unregistered1 = [];
	h1.pi.events.on("custom-footer:discover", () => {
		h1.pi.events.emit("custom-footer:ready", { version: 1 });
	});
	h1.pi.events.on("custom-footer:register", (payload) => registered1.push(payload));
	h1.pi.events.on("custom-footer:unregister", (payload) => unregistered1.push(payload));

	tokenSpeedExtension(h1.pi);
	assert.equal(registered1.length, 1);
	assert.deepEqual(registered1[0], {
		id: "pi-token-speed:output-speed",
		statusKey: "output-speed",
		text: "⚡--tok/s TTFT--",
		slot: "stats",
		order: 100,
		color: "auto",
		visible: true,
		source: "pi-token-speed",
	});

	// Order 2: pi-token-speed loads before pi-custom-footer
	const h2 = createMockHarness();
	const registered2 = [];
	const unregistered2 = [];
	tokenSpeedExtension(h2.pi);

	h2.pi.events.on("custom-footer:register", (payload) => registered2.push(payload));
	h2.pi.events.on("custom-footer:unregister", (payload) => unregistered2.push(payload));
	h2.pi.events.emit("custom-footer:ready", { version: 1 });
	assert.equal(registered2.length, 1);
	assert.equal(registered2[0].statusKey, "output-speed");
	assert.equal(registered2[0].slot, "stats");

	// Shutdown unregisters and unsubscribes from ready
	h2.emitLifecycle("session_shutdown");
	assert.deepEqual(unregistered2, [{ id: "pi-token-speed:output-speed" }]);
	h2.pi.events.emit("custom-footer:ready", { version: 1 });
	assert.equal(registered2.length, 1, "shutdown should unsubscribe from custom-footer:ready");

	// Session restart re-subscribes and re-registers
	h2.emitLifecycle("session_start");
	assert.equal(registered2.length, 2);
	h2.pi.events.emit("custom-footer:ready", { version: 1 });
	assert.equal(registered2.length, 3);
	assert.equal(h2.getSetFooterCalls(), 0);
});

test("/token-speed toggles status display, avoids waitTicker while disabled, and never touches setFooter", async (t) => {
	const h = createMockHarness();
	tokenSpeedExtension(h.pi);

	assert.equal(h.commands.has("token-speed"), true);
	assert.equal(h.commands.has("speed-footer"), false);

	h.emitLifecycle("session_start");
	h.emitLifecycle("before_provider_request");
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output: 20 } },
		assistantMessageEvent: { type: "text_delta", delta: "some text" },
	});
	h.emitLifecycle("turn_end", {
		message: {
			role: "assistant",
			stopReason: "stop",
			durationMs: 500,
			usage: { output: 25 },
			content: [{ type: "text", text: "some text" }],
		},
	});
	const savedStatus = h.statuses.get("output-speed");
	assert.ok(savedStatus);

	// Toggle off
	const updated = [];
	const reRegistered = [];
	h.pi.events.on("custom-footer:update", (payload) => updated.push(payload));
	h.pi.events.on("custom-footer:register", (payload) => reRegistered.push(payload));
	await h.runCommand("token-speed");
	assert.equal(h.statuses.has("output-speed"), false);
	assert.equal(h.getSetFooterCalls(), 0);
	assert.deepEqual(updated, [{ id: "pi-token-speed:output-speed", visible: false, text: undefined }]);

	// Late custom-footer:ready while disabled must not leak idle placeholder text
	h.pi.events.emit("custom-footer:ready", { version: 1 });
	assert.equal(reRegistered.length, 1);
	assert.equal(reRegistered[0].visible, false);
	assert.equal(reRegistered[0].text, undefined);

	// Ensure no waitTicker interval starts while disabled
	let intervalCalls = 0;
	const origSetInterval = globalThis.setInterval;
	t.after(() => {
		globalThis.setInterval = origSetInterval;
	});
	globalThis.setInterval = (...args) => {
		intervalCalls++;
		return origSetInterval(...args);
	};

	h.emitLifecycle("before_provider_request");
	h.emitLifecycle("message_start", { message: { role: "assistant" } });
	assert.equal(intervalCalls, 0, "waitTicker should not start while disabled");
	assert.equal(h.statuses.has("output-speed"), false);

	// Re-enabling while request is waiting immediately shows waiting status and starts ticker
	await h.runCommand("token-speed");
	assert.equal(intervalCalls, 1, "waitTicker should start when re-enabled mid-wait");
	assert.match(h.statuses.get("output-speed") ?? "", /…$/);
	assert.deepEqual(updated, [
		{ id: "pi-token-speed:output-speed", visible: false, text: undefined },
		{ id: "pi-token-speed:output-speed", visible: true, text: "⚡--tok/s TTFT--" },
	]);

	// Clean up timer via agent_end
	h.emitLifecycle("agent_end");
	assert.equal(h.statuses.get("output-speed"), savedStatus);
	assert.equal(h.getSetFooterCalls(), 0);
});

test("guards UI updates with ctx.hasUI (supports RPC mode and skips headless print/json mode)", () => {
	const headless = createMockHarness({ mode: "print", hasUI: false });
	tokenSpeedExtension(headless.pi);
	headless.emitLifecycle("session_start");
	headless.emitLifecycle("before_provider_request");
	assert.equal(headless.statusHistory.length, 0);

	const rpc = createMockHarness({ mode: "rpc", hasUI: true });
	tokenSpeedExtension(rpc.pi);
	rpc.emitLifecycle("session_start");
	rpc.emitLifecycle("before_provider_request");
	assert.ok(rpc.statuses.get("output-speed"));
	rpc.emitLifecycle("session_shutdown");
});

test("persists final metrics to session entries and restores them on resume and branch switch", () => {
	const h = createMockHarness();
	tokenSpeedExtension(h.pi);

	h.emitLifecycle("session_start");
	h.emitLifecycle("before_provider_request");
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output: 10 } },
		assistantMessageEvent: { type: "text_delta", delta: "hello world" },
	});
	h.emitLifecycle("turn_end", {
		message: {
			role: "assistant",
			stopReason: "stop",
			durationMs: 1000,
			usage: { output: 50 },
			content: [{ type: "text", text: "hello world" }],
		},
	});

	const persisted = h.getBranchEntries().filter(
		(entry) => entry.type === "custom" && entry.customType === "pi-token-speed",
	);
	assert.equal(persisted.length, 1);
	assert.equal(persisted[0].data.model, "openai/gpt-5");
	assert.ok(persisted[0].data.speed > 0);
	assert.ok(persisted[0].data.ttft >= 0);

	// Resume in a fresh extension instance with persisted branch entries
	const resumed = createMockHarness({
		branchEntries: [
			{ type: "custom", customType: "pi-token-speed", data: { speed: 42.5, ttft: 320, model: "openai/gpt-5" } },
			{ type: "custom", customType: "other-ext", data: { foo: 1 } },
			{ type: "custom", customType: "pi-token-speed", data: { speed: 128.4, ttft: 1460, model: "anthropic/claude-sonnet-4" } },
			{ type: "custom", customType: "pi-token-speed", data: { speed: -1, ttft: 100 } },
		],
	});
	tokenSpeedExtension(resumed.pi);
	resumed.emitLifecycle("session_start");
	assert.equal(resumed.statuses.get("output-speed"), "⚡42.5tok/s TTFT320ms");

	// Switch to an earlier branch via /tree
	resumed.setBranchEntries([
		{ type: "custom", customType: "pi-token-speed", data: { speed: 42.5, ttft: 320, model: "openai/gpt-5" } },
	]);
	resumed.emitLifecycle("session_tree");
	assert.equal(resumed.statuses.get("output-speed"), "⚡42.5tok/s TTFT320ms");

	// Switch to an empty branch clears display
	resumed.setBranchEntries([]);
	resumed.emitLifecycle("session_tree");
	assert.equal(resumed.statuses.has("output-speed"), false);
});

test("ignores idle and mid-turn cache warming before_provider_request events without breaking real turns", (t) => {
	let intervalCalls = 0;
	const origSetInterval = globalThis.setInterval;
	t.after(() => {
		globalThis.setInterval = origSetInterval;
	});
	globalThis.setInterval = (...args) => {
		intervalCalls++;
		return origSetInterval(...args);
	};

	const h = createMockHarness({ isIdle: true });
	tokenSpeedExtension(h.pi);

	h.emitLifecycle("session_start");

	// 1. Idle cache warming must be ignored completely (no status, no waitTicker)
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 1 } });
	assert.equal(intervalCalls, 0);
	assert.equal(h.statuses.has("output-speed"), false);

	// 2. Real turn starts -> tracked normally
	h.setIdle(false);
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 8192 } });
	assert.equal(intervalCalls, 1);
	const statusCountBeforeWarm = h.statusHistory.length;

	// Concurrent 1-token cache warming while request is already in flight must be ignored
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 1 } });
	assert.equal(intervalCalls, 1);
	assert.equal(h.statusHistory.length, statusCountBeforeWarm);

	// Normal provider retry payload resets waiting state
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 8192 } });
	assert.equal(intervalCalls, 2);
	assert.equal(h.statusHistory.length, statusCountBeforeWarm, "same waiting summary does not force a second write");

	h.emitLifecycle("message_start", { message: { role: "assistant" } });
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output: 20 } },
		assistantMessageEvent: { type: "text_delta", delta: "hello world" },
	});
	h.emitLifecycle("message_end", {
		message: { role: "assistant", stopReason: "toolUse" },
	});
	h.emitLifecycle("tool_execution_start", { toolCallId: "t1", toolName: "bash" });

	const statusBeforeToolWarm = h.statuses.get("output-speed");
	const intervalBeforeToolWarm = intervalCalls;

	// 3. Streaming-phase cache warming during long tool execution must be ignored
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 1 } });
	assert.equal(intervalCalls, intervalBeforeToolWarm);
	assert.equal(h.statuses.get("output-speed"), statusBeforeToolWarm);

	h.emitLifecycle("turn_end", {
		message: {
			role: "assistant",
			stopReason: "toolUse",
			durationMs: 500,
			usage: { output: 20 },
			content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }],
		},
	});

	// 4. Next turn_start re-enables tracking cleanly
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 8192 } });
	assert.equal(intervalCalls, intervalBeforeToolWarm + 1);
	h.emitLifecycle("message_start", { message: { role: "assistant" } });
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output: 40 } },
		assistantMessageEvent: { type: "text_delta", delta: "final answer" },
	});
	h.emitLifecycle("message_end", { message: { role: "assistant", stopReason: "stop" } });
	h.emitLifecycle("turn_end", {
		message: {
			role: "assistant",
			stopReason: "stop",
			durationMs: 1000,
			usage: { output: 40 },
			content: [{ type: "text", text: "final answer" }],
		},
	});
	h.emitLifecycle("agent_end");
	h.setIdle(true);

	const finalStatus = h.statuses.get("output-speed");
	assert.ok(finalStatus);
	assert.equal(finalStatus.endsWith("…"), false);

	// 5. Idle cache warming after turn completion preserves final speed status
	const intervalAfterRun = intervalCalls;
	h.emitLifecycle("before_provider_request", { payload: { max_tokens: 1 } });
	assert.equal(intervalCalls, intervalAfterRun);
	assert.equal(h.statuses.get("output-speed"), finalStatus);

	h.emitLifecycle("session_shutdown");
});

function splitHarness(options) {
	const h = createMockHarness({ ...options, split: true });
	const items = new Map();
	h.pi.events.on("custom-footer:register", (item) => items.set(item.id, item));
	h.pi.events.on("custom-footer:unregister", ({ id }) => items.delete(id));
	h.pi.events.on("custom-footer:update", (patch) => Object.assign(items.get(patch.id), patch));
	tokenSpeedExtension(h.pi);
	h.emitLifecycle("session_start");
	return { ...h, items, values: () => Array.from(items.values(), (item) => item.render()) };
}

function delta(h, output, type = "text_delta") {
	h.emitLifecycle("message_update", {
		message: { role: "assistant", usage: { output } },
		assistantMessageEvent: { type, delta: "abcd" },
	});
}

function finish(h, output, durationMs, stopReason = "stop", text = "answer") {
	h.emitLifecycle("turn_end", {
		message: { role: "assistant", usage: { output }, durationMs, stopReason, content: [{ type: "text", text }] },
	});
}

test("split is opt-in, uses one native status, respects the master switch and cleans up all four IDs", async () => {
	const h = splitHarness();
	assert.deepEqual([...h.items.keys()], [
		"pi-token-speed:rate.live", "pi-token-speed:rate.avg", "pi-token-speed:ttft", "pi-token-speed:ttft.avg",
	]);
	assert.deepEqual([...h.items.values()].map((item) => item.statusKey), ["output-speed", undefined, undefined, undefined]);
	assert.deepEqual(h.values(), ["⚡--tok/s", "Avg--tok/s", "TTFT--", "AvgTTFT--"]);
	assert.equal(h.statuses.size, 0);
	h.emitLifecycle("before_provider_request");
	assert.equal(h.statuses.size, 1);
	const count = h.statusHistory.length;
	delta(h, 1);
	assert.equal(h.statusHistory.length, count + 1, "one refresh, not four");
	assert.match(h.values()[2], /^TTFT\d+ms$/);
	await h.runCommand("token-speed");
	h.pi.events.emit("custom-footer:ready", { version: 1 });
	assert.equal(h.statuses.size, 0);
	assert.deepEqual(h.values(), Array(4).fill(undefined), "even a forced-visible item must return nothing");
	await h.runCommand("token-speed");
	assert.equal(h.statuses.size, 1);
	await h.runCommand("token-speed", "combined");
	assert.deepEqual([...h.items.keys()], ["pi-token-speed:output-speed"]);
	await h.runCommand("token-speed", "split");
	assert.equal(h.items.size, 4);
	h.emitLifecycle("session_shutdown");
	assert.equal(h.items.size, 0);
	assert.equal(h.statuses.size, 0);
});

test("the final and weighted rate keep the original first batch after live samples roll over", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const h = splitHarness({ model: { provider: "test", id: "long" } });
	h.emitLifecycle("before_agent_start");
	h.emitLifecycle("before_provider_request");
	for (now = 1; now <= 1200; now++) delta(h, now);
	finish(h, 1200, 1200);
	assert.equal(h.getBranchEntries().length, 1);
	assert.deepEqual(h.getBranchEntries()[0].data, {
		version: 2, model: "test/long", speed: 1000, ttft: 1, tokensAfterFirst: 1199, msAfterFirst: 1199,
	});
	assert.deepEqual(h.values(), ["⚡1000tok/s", "Avg1000tok/s", "TTFT1ms", "AvgTTFT1ms"]);
});

test("averages cover a whole work cycle including tool calls, never the tool execution time", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const model = { provider: "test", id: "cycle" };
	const h = splitHarness({ model });
	h.emitLifecycle("before_agent_start");
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request");
	now = 100;
	delta(h, 5, "toolcall_delta");
	now = 1100;
	delta(h, 15, "toolcall_delta");
	h.emitLifecycle("message_end", { message: { role: "assistant" } });
	h.emitLifecycle("tool_execution_start");
	now += 300_000;
	finish(h, 15, undefined, "toolUse", "");
	assert.deepEqual(h.values(), ["⚡--tok/s", "Avg10.0tok/s", "TTFT--", "AvgTTFT100ms"]);

	// A failed request is followed by a fresh low-level run, not a fresh work cycle.
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request");
	now += 900;
	delta(h, 100);
	finish(h, 110, 1000, "error");
	h.emitLifecycle("agent_end");
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request");
	now += 300;
	delta(h, 2, "thinking_delta");
	now += 3000;
	delta(h, 92);
	h.emitLifecycle("message_end", { message: { role: "assistant" } });
	finish(h, 92, 5300, "length"); // Host duration can have a different start; use our matched clocks.
	assert.deepEqual(h.values(), ["⚡30.0tok/s", "Avg25.0tok/s", "TTFT300ms", "AvgTTFT200ms"]);

	// Another extension can ask for continuation at the before-settle boundary.
	h.emitLifecycle("agent_before_settle", { outcome: "completed", continue: true });
	assert.equal(h.getBranchEntries().some((e) => e.customType === "pi-token-speed-cycle"), false);
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request");
	now += 50;
	delta(h, 2);
	finish(h, 5, 300); // TTFT, but insufficient samples for a post-first interval.
	h.emitLifecycle("agent_before_settle", { outcome: "completed", continue: false });
	h.emitLifecycle("agent_settled", { aborted: false });
	const stored = h.getBranchEntries().filter((e) => e.customType === "pi-token-speed-cycle");
	assert.deepEqual(stored, [{
		type: "custom", customType: "pi-token-speed-cycle",
		data: { version: 1, model: "test/cycle", tokens: 100, ms: 4000, ttftSum: 450, ttftCount: 3 },
	}]);
	assert.equal(h.values()[1], "Avg25.0tok/s");
	assert.equal(h.values()[3], "AvgTTFT150ms");
	const resumed = splitHarness({ model, branchEntries: h.getBranchEntries() });
	assert.deepEqual(resumed.values(), h.values());
	resumed.ctx.model = { provider: "other", id: "cycle" };
	resumed.emitLifecycle("model_select");
	assert.deepEqual(resumed.values(), ["⚡--tok/s", "Avg--tok/s", "TTFT--", "AvgTTFT--"]);
	resumed.setBranchEntries([]);
	resumed.emitLifecycle("session_tree");
	assert.deepEqual(resumed.values(), ["⚡--tok/s", "Avg--tok/s", "TTFT--", "AvgTTFT--"]);
});

test("failed, aborted, and empty work cycles cannot overwrite the last completed averages", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const entry = { type: "custom", customType: "pi-token-speed-cycle", data: {
		version: 1, model: "test/keep", tokens: 20, ms: 2000, ttftSum: 100, ttftCount: 1,
	} };
	const h = splitHarness({ model: { provider: "test", id: "keep" }, branchEntries: [entry] });
	for (const outcome of ["aborted", "error"]) {
		h.emitLifecycle("before_agent_start");
		h.emitLifecycle("turn_start");
		h.emitLifecycle("before_provider_request");
		now += 300;
		delta(h, 10, "toolcall_delta");
		now += 100;
		delta(h, 30, "toolcall_delta");
		finish(h, 30, 400, "toolUse", "");
		assert.equal(h.values()[1], "Avg200tok/s");
		if (outcome === "error") h.emitLifecycle("agent_before_settle", { outcome });
		h.emitLifecycle("agent_settled", { aborted: outcome === "aborted" });
		assert.equal(h.values()[1], "Avg10.0tok/s");
		assert.equal(h.values()[3], "AvgTTFT100ms");
	}
	h.emitLifecycle("before_agent_start");
	h.emitLifecycle("agent_before_settle", { outcome: "completed" });
	h.emitLifecycle("agent_settled", { aborted: false });
	assert.deepEqual(h.getBranchEntries(), [entry]);
});

test("legacy v1 and v2 summaries are model-scoped without interpreting anonymous history", () => {
	const entry = (data) => ({ type: "custom", customType: "pi-token-speed", data });
	const h = splitHarness({ branchEntries: [
		entry({ model: "openai/gpt-5", speed: 42.5, ttft: 100 }),
		entry({ model: "test/new", speed: 70, ttft: 300, version: 2, tokensAfterFirst: 7, msAfterFirst: 100 }),
		entry({ model: "test/other", speed: 150, ttft: 1 }),
		entry({ speed: 250, ttft: 0 }),
	] });
	assert.deepEqual(h.values(), ["⚡42.5tok/s", "Avg--tok/s", "TTFT100ms", "AvgTTFT--"]);
	h.ctx.model = { provider: "test", id: "new" };
	h.emitLifecycle("model_select");
	assert.deepEqual(h.values(), ["⚡70.0tok/s", "Avg--tok/s", "TTFT300ms", "AvgTTFT--"]);
	h.ctx.model.id = "never-used";
	h.emitLifecycle("model_select");
	assert.deepEqual(h.values(), ["⚡--tok/s", "Avg--tok/s", "TTFT--", "AvgTTFT--"]);
});

test("finished TTFT without rate shows -- and changing only averages requests a split redraw", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const h = splitHarness({ model: { provider: "test", id: "partial" } });
	h.emitLifecycle("before_agent_start");
	h.emitLifecycle("before_provider_request");
	delta(h, 1);
	finish(h, 1, 0);
	assert.deepEqual(h.values(), ["⚡--tok/s", "Avg--tok/s", "TTFT0ms", "AvgTTFT0ms"]);
	assert.equal(h.statuses.get("output-speed"), "⚡--tok/s TTFT0ms");
	assert.equal(h.getBranchEntries()[0].data.speed, undefined);
	const count = h.statusHistory.length;
	const redraw = () => h.emittedEvents.filter((e) => e.event === "custom-footer:request-render").length;
	const before = redraw();
	h.emitLifecycle("turn_start");
	h.emitLifecycle("before_provider_request");
	now = 100;
	delta(h, 1, "toolcall_delta");
	h.emitLifecycle("message_end", { message: { role: "assistant" } });
	finish(h, 1, undefined, "toolUse", "");
	assert.ok(h.statusHistory.length > count);
	assert.equal(h.values()[3], "AvgTTFT50ms");
	h.emitLifecycle("agent_before_settle", { outcome: "error" });
	const justBefore = redraw();
	const statusCount = h.statusHistory.length;
	h.emitLifecycle("agent_settled", { aborted: false });
	assert.equal(h.values()[3], "AvgTTFT--");
	assert.ok(redraw() > before);
	assert.equal(redraw(), justBefore + 1);
	assert.equal(h.statusHistory.length, statusCount, "native summary unchanged");
});

test("split session_start seeds readers before registration and completes command arguments", () => {
	const h = createMockHarness({ split: true, branchEntries: [{
		type: "custom", customType: "pi-token-speed", data: { model: "openai/gpt-5", speed: 42.5, ttft: 100 },
	}] });
	const values = [];
	h.pi.events.on("custom-footer:register", (item) => { if (item.render) values.push(item.render()); });
	tokenSpeedExtension(h.pi);
	h.emitLifecycle("session_start");
	assert.deepEqual(values, ["⚡42.5tok/s", "Avg--tok/s", "TTFT100ms", "AvgTTFT--"]);
	assert.deepEqual(h.commands.get("token-speed").getArgumentCompletions("sp"), [{ value: "split", label: "split" }]);
});
