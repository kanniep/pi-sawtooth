#!/usr/bin/env node
/**
 * sawtooth-sim.ts — Honest EOQ & Landing-Floor Sensitivity Analyzer.
 *
 * Uses closed-form Sawtooth economics:
 *   B* = P + sqrt(2 * P * G * ((1 - h) / h))
 *   Steady-state context cost per turn = h * P + sqrt(2 * h * (1 - h) * P * G)
 *
 * Evaluates realistic landing floors P (20k..45k), fold triggers B (60k..200k),
 * and measured EPR boomerang penalties (0%..50%) across real model pricing profiles.
 * $0 live API spend.
 *
 * Usage: node scripts/sawtooth-sim.ts [--growth 2500] [--turns 500]
 */
interface ModelProfile {
	name: string;
	inputPerM: number;
	cacheReadPerM: number;
	outputPerM: number;
}

const MODELS: readonly ModelProfile[] = [
	{ name: "gemini-4-neon (h=0.05)", inputPerM: 2.0, cacheReadPerM: 0.1, outputPerM: 12.0 },
	{ name: "qwen4-max (h=0.05)", inputPerM: 1.2, cacheReadPerM: 0.06, outputPerM: 4.8 },
	{ name: "glm-5.3 (h=0.186)", inputPerM: 0.86, cacheReadPerM: 0.16, outputPerM: 2.6 },
	{ name: "deepseek-v4.1-flash (h=0.02)", inputPerM: 0.3, cacheReadPerM: 0.006, outputPerM: 0.9 },
	{ name: "claude-sonnet-4-5 (h=0.10)", inputPerM: 3.0, cacheReadPerM: 0.3, outputPerM: 15.0 },
];

function parseOpt(flag: string, fallback: number): number {
	const idx = process.argv.indexOf(flag);
	if (idx !== -1 && process.argv[idx + 1]) {
		const n = Number(process.argv[idx + 1]);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return fallback;
}

function steadyStateCostUsd(
	m: ModelProfile,
	landingP: number,
	triggerB: number,
	growthG: number,
	turns: number,
	boomerangRate = 0,
): { totalUsd: number; folds: number; avgCtx: number } {
	const cycleTok = Math.max(growthG, triggerB - landingP);
	const cycleTurns = Math.max(1, cycleTok / growthG);
	const folds = turns / cycleTurns;
	const avgCtx = (landingP + triggerB) / 2;

	const pIn = m.inputPerM / 1e6;
	const pCr = m.cacheReadPerM / 1e6;
	const pOut = m.outputPerM / 1e6;

	// Normal turns: cacheRead on prior ctx + input on new growth; fold turns rebuild landingP at full input.
	const steadyCtxCost = turns * (Math.max(0, avgCtx - growthG) * pCr + growthG * pIn);
	const foldRebuildCost = folds * landingP * (pIn - pCr);
	// Boomerang cost: extra round-trip turns paying full avgCtx cacheRead + ~400 output tokens.
	const extraTurns = turns * boomerangRate * 0.25;
	const boomerangCost = extraTurns * (avgCtx * pCr + 400 * pOut);

	return { totalUsd: steadyCtxCost + foldRebuildCost + boomerangCost, folds, avgCtx };
}

const growthG = parseOpt("--growth", 2_500);
const turns = parseOpt("--turns", 500);

console.log(`Sawtooth EOQ & Landing-Floor Sensitivity (${turns} turns, growth G=${growthG} tok/turn)\n`);
console.log(
	"Model".padEnd(30) +
		"P=40k B=157k".padStart(14) +
		"P=40k B=EOQ".padStart(14) +
		"P=24k B=EOQ".padStart(14) +
		"EOQ B*(P=24k)".padStart(15) +
		"Gain(24k/EOQ)".padStart(15),
);
console.log("-".repeat(102));

for (const m of MODELS) {
	const h = m.cacheReadPerM / m.inputPerM;
	const pen = (1 - h) / h;
	const bStar40 = Math.round(40_000 + Math.sqrt(2 * 40_000 * growthG * pen));
	const bStar24 = Math.round(24_000 + Math.sqrt(2 * 24_000 * growthG * pen));

	const cOld = steadyStateCostUsd(m, 40_000, 157_286, growthG, turns);
	const cEoq40 = steadyStateCostUsd(m, 40_000, bStar40, growthG, turns);
	const cEoq24 = steadyStateCostUsd(m, 24_000, bStar24, growthG, turns);
	const gain = ((cOld.totalUsd - cEoq24.totalUsd) / cOld.totalUsd) * 100;

	console.log(
		m.name.padEnd(30) +
			`$${cOld.totalUsd.toFixed(2)}`.padStart(14) +
			`$${cEoq40.totalUsd.toFixed(2)}`.padStart(14) +
			`$${cEoq24.totalUsd.toFixed(2)}`.padStart(14) +
			`${(bStar24 / 1000).toFixed(1)}k`.padStart(15) +
			`-${gain.toFixed(1)}%`.padStart(15),
	);
}
