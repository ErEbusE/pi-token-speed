export type Sample = { at: number; tokens: number };
export type Gate = { median: number; bound: number };

export type Cycle = { rate: number; span: number };

const SPEED_WINDOW = 16;
const SMALL_WINDOW = 7;
const MIN_CYCLES = 2;

export function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function cycleRates(samples: Sample[], keep: number): Cycle[] {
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

export function weightedMedian(cycles: Cycle[]): number | undefined {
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

export function estimateSpeed(samples: Sample[], gate?: Gate): number | undefined {
	const cycles = cycleRates(samples, SPEED_WINDOW);
	const plausible = gate ? cycles.filter((cycle) => cycle.rate <= gate.bound) : cycles;
	if (plausible.length < MIN_CYCLES) return undefined;
	if (plausible.length < SMALL_WINDOW) return Math.min(...plausible.map((cycle) => cycle.rate));
	return weightedMedian(plausible);
}
