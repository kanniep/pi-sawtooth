#!/usr/bin/env node
// Structural ONLY-DOWN measurement ratchet (fly-rafter idea #4).
// Mirrors scripts/checks/check-size.py / check-deps.py / check_unwraps.py + baseline JSON:
// a committed ceiling per quality metric that may only move DOWN. A regression above
// the ceiling (beyond noise tolerance) fails closed; --update ratchets the ceiling down
// to the newly achieved best. wireIssues === 0 is a hard invariant (idea #3), never a toggle.
//
// Reads the committed experiment artifact (no live API, $0) so it runs in CI/pre-commit.
// Usage: node scripts/ratchet.ts [--update] [--results PATH] [--baseline PATH]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ComboAggregate } from "./fly-rafter-knobs.ts";

export interface MeasurementBaseline {
	combo: string;
	tolerancePct: number;
	wireIssuesMustBeZero: boolean;
	ceilings: {
		crossScenarioCostPerStep: number;
		meanHallucinationPct: number;
		meanElongPct: number;
		meanPeakK: number;
	};
}

export interface RatchetRow { metric: string; ceiling: number; current: number; ok: boolean; }
export interface RatchetResult { pass: boolean; rows: RatchetRow[]; violations: string[]; }

// Pure, unit-testable: current must sit at or below ceiling (within tolerancePct noise).
export function checkRatchet(best: ComboAggregate, base: MeasurementBaseline): RatchetResult {
	const rows: RatchetRow[] = [];
	const violations: string[] = [];
	const tol = 1 + base.tolerancePct / 100;
	const keys = Object.keys(base.ceilings) as Array<keyof MeasurementBaseline["ceilings"]>;
	for (const k of keys) {
		const ceiling = base.ceilings[k];
		const current = best[k];
		const ok = current <= ceiling * tol + 1e-9;
		rows.push({ metric: k, ceiling, current, ok });
		if (!ok) violations.push(`${k}: ${current.toFixed(4)} > ceiling ${ceiling.toFixed(4)} (+${base.tolerancePct}% tol)`);
	}
	if (base.wireIssuesMustBeZero && best.wireIssues !== 0) {
		violations.push(`wireIssues: ${best.wireIssues} !== 0 (hard prefix-cache invariant)`);
	}
	return { pass: violations.length === 0, rows, violations };
}

// Ratchet ceilings DOWN to the achieved best (never up). Returns a new baseline.
export function ratchetDown(best: ComboAggregate, prev: MeasurementBaseline): MeasurementBaseline {
	return {
		combo: best.combo,
		tolerancePct: prev.tolerancePct,
		wireIssuesMustBeZero: true,
		ceilings: {
			crossScenarioCostPerStep: Math.min(prev.ceilings.crossScenarioCostPerStep, best.crossScenarioCostPerStep),
			meanHallucinationPct: Math.min(prev.ceilings.meanHallucinationPct, best.meanHallucinationPct),
			meanElongPct: Math.min(prev.ceilings.meanElongPct, best.meanElongPct),
			meanPeakK: Math.min(prev.ceilings.meanPeakK, best.meanPeakK),
		},
	};
}

interface ResultsFile { rankedCombos: ComboAggregate[]; }

function main(): void {
	const argv = process.argv.slice(2);
	const update = argv.includes("--update");
	const val = (flag: string, dflt: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1]! : dflt; };
	const resultsPath = val("--results", "doc/fly-rafter-combination-results.json");
	const baselinePath = val("--baseline", "doc/measurement-baseline.json");

	const results = JSON.parse(readFileSync(resultsPath, "utf8")) as ResultsFile;
	const best = results.rankedCombos[0];
	if (!best) { console.error("no ranked combos in " + resultsPath); process.exit(1); }
	const base = JSON.parse(readFileSync(baselinePath, "utf8")) as MeasurementBaseline;

	const res = checkRatchet(best, base);
	console.log(`=== measurement ratchet (best=${best.combo}) ===`);
	for (const r of res.rows) {
		console.log(`  ${r.ok ? "OK  " : "FAIL"} ${r.metric.padEnd(26)} ceiling=${r.ceiling.toFixed(4)} current=${r.current.toFixed(4)}`);
	}
	console.log(`  ${best.wireIssues === 0 ? "OK  " : "FAIL"} wireIssues (hard)         current=${best.wireIssues}`);

	if (update) {
		if (best.wireIssues !== 0) { console.error("REFUSE --update: wireIssues !== 0"); process.exit(1); }
		const next = ratchetDown(best, base);
		mkdirSync(dirname(baselinePath), { recursive: true });
		writeFileSync(baselinePath, JSON.stringify(next, null, 2) + "\n");
		console.log(`ratcheted DOWN -> ${baselinePath}: ${JSON.stringify(next.ceilings)}`);
	}
	if (!res.pass) {
		console.error("RATCHET REGRESSION:\n  " + res.violations.join("\n  "));
		process.exit(1);
	}
	console.log("ratchet: PASS (no metric above ceiling)");
}

// Only run CLI when invoked directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) main();
