import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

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
