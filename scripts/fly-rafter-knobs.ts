// fly-rafter-inspired composable context-policy knobs (offline $0 experiment).
//
// Maps transferable mechanisms from fly-rafter (github.com/greatwallisme/fly-rafter)
// onto the pi-sawtooth simulator:
//   - mask:       structural observation masking / session-projection (idea #1).
//   - trigger:    fold-trigger regime (our two-regime sawtooth curation).
//   - checkpoint: projection-cache checkpoint that serves working-set reReads from
//                 a warm cached projection instead of re-reading the full log
//                 (idea #2; doc/experience/projection-checkpoint-full-log-cpu.md).
//
// Byte-reproducible request derivation (idea #3) is enforced as a MEASUREMENT
// INVARIANT (wireIssues === 0 / monotonic prefix cache), not a toggle. Structural
// only-down ratchets (idea #4) live in scripts/ratchet.ts.

import type { ParsedMeterSignal } from "./sim-run-meters.ts";
import { extractCodeIdentifiers } from "./metrics.ts";

export type MaskStrategy = "none" | "outlier" | "pure-stub";
export type FoldTrigger = "reactive" | "opportunistic" | "lazy-gate";

export interface FlyRafterKnobs {
	mask: MaskStrategy;
	trigger: FoldTrigger;
	checkpoint: boolean;
}

export const DEFAULT_KNOBS: FlyRafterKnobs = { mask: "outlier", trigger: "opportunistic", checkpoint: false };

// Fraction of working-set reReads served from a warm projection checkpoint rather
// than a full-log re-read recovery turn. Modeling assumption calibrated from the
// fly-rafter projection-cache postmortem; sensitivity-swept by
// scripts/fly-rafter-sensitivity.ts (Phase A) over SERVE_FRACS.
export const CHECKPOINT_SERVE_FRAC = 0.5;
export const SERVE_FRACS: readonly number[] = [0.25, 0.5, 0.75, 1.0];

export const MASK_STRATEGIES: readonly MaskStrategy[] = ["none", "outlier", "pure-stub"];
export const FOLD_TRIGGERS: readonly FoldTrigger[] = ["reactive", "opportunistic", "lazy-gate"];

// Whether the fold/mask regime fires on this meter signal.
export function triggerFires(trigger: FoldTrigger, s: ParsedMeterSignal): boolean {
	switch (trigger) {
		case "reactive":
			return s.overSoft || s.gateActive;
		case "opportunistic":
			return s.overSoft || s.gateActive || s.opportunistic || s.coldCacheOpp;
		case "lazy-gate":
			return s.gateActive;
	}
}

// True when a warm projection checkpoint serves this reRead (no recovery turn).
// serveFrac defaults to CHECKPOINT_SERVE_FRAC; an explicit fraction lets the
// sensitivity sweep vary checkpoint warmth without touching the knob grid.
// The RNG is consumed whenever checkpoint is enabled (even at serveFrac=0) so
// paired runs at different fractions stay aligned on the same seed.
export function checkpointServes(checkpoint: boolean, rng: () => number, serveFrac: number = CHECKPOINT_SERVE_FRAC): boolean {
	return checkpoint && rng() < serveFrac;
}

export function comboId(k: FlyRafterKnobs): string {
	return "mask=" + k.mask + "|trig=" + k.trigger + "|ckpt=" + (k.checkpoint ? 1 : 0);
}

// Full factorial grid: 3 masks x 3 triggers x 2 checkpoint = 18 combinations.
export function enumerateCombos(): FlyRafterKnobs[] {
	const out: FlyRafterKnobs[] = [];
	for (const mask of MASK_STRATEGIES) {
		for (const trigger of FOLD_TRIGGERS) {
			for (const checkpoint of [false, true]) {
				out.push({ mask, trigger, checkpoint });
			}
		}
	}
	return out;
}

// Ground a prose summary in the identifiers actually present in the folded source
// span (fly-rafter evidence-retention discipline). Keeps the audit meaningful:
// every cited path/symbol/flag must have appeared in the archived raw span.
export function buildGroundedSummary(span: [number, number], sourceText: string, turn: number): string {
	const idents = extractCodeIdentifiers(sourceText).slice(0, 12);
	const refs = idents.length > 0 ? "Refs: " + idents.join(", ") + ". " : "";
	return "[Condensed " + JSON.stringify(span) + " @ t" + turn + "] " + refs +
		"Decisions and invariants preserved; verbatim detail recallable on demand.";
}

// ---- Combination ranking (pure, unit-testable) ---- //

export interface ComboRun {
	combo: string;
	scenario: string;
	seed: number;
	costUsd: number;
	costPerTaskStepUsd: number;
	elongationPct: number;
	cacheHitPct: number;
	peakRealCtx: number;
	recallCalls: number;
	wireIssueCount: number;
	hallucinationRatePct: number;
}

export interface ComboAggregate {
	combo: string;
	runs: number;
	meanCostUsd: number;
	ciCostUsd: number;
	meanCostPerStepUsd: number;
	meanElongPct: number;
	meanHitPct: number;
	meanPeakK: number;
	meanRecalls: number;
	meanHallucinationPct: number;
	wireIssues: number;
	// Mean per-step cost averaged across scenarios (equal weight) = primary rank key.
	crossScenarioCostPerStep: number;
}

const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

function ci95(xs: number[]): number {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	const variance = xs.reduce((a, x) => a + Math.pow(x - m, 2), 0) / (xs.length - 1);
	return 1.96 * Math.sqrt(variance / xs.length);
}

export function aggregateCombo(combo: string, runs: ComboRun[]): ComboAggregate {
	const scenarios = [...new Set(runs.map((r) => r.scenario))];
	const perScenarioPerStep = scenarios.map((sc) => mean(runs.filter((r) => r.scenario === sc).map((r) => r.costPerTaskStepUsd)));
	return {
		combo,
		runs: runs.length,
		meanCostUsd: mean(runs.map((r) => r.costUsd)),
		ciCostUsd: ci95(runs.map((r) => r.costUsd)),
		meanCostPerStepUsd: mean(runs.map((r) => r.costPerTaskStepUsd)),
		meanElongPct: mean(runs.map((r) => r.elongationPct)),
		meanHitPct: mean(runs.map((r) => r.cacheHitPct)),
		meanPeakK: mean(runs.map((r) => r.peakRealCtx)) / 1000,
		meanRecalls: mean(runs.map((r) => r.recallCalls)),
		meanHallucinationPct: mean(runs.map((r) => r.hallucinationRatePct)),
		wireIssues: runs.reduce((a, r) => a + r.wireIssueCount, 0),
		crossScenarioCostPerStep: mean(perScenarioPerStep),
	};
}

export interface PairedDelta {
	meanDeltaPct: number;
	ci95Pct: number;
	significant: boolean;
	n: number;
}

// Paired per-seed cost comparison of head vs base across matched (scenario,seed).
export function pairedCostDelta(head: ComboRun[], base: ComboRun[]): PairedDelta {
	const key = (r: ComboRun) => r.scenario + "|" + r.seed;
	const baseMap = new Map(base.map((r) => [key(r), r]));
	const deltas: number[] = [];
	for (const h of head) {
		const b = baseMap.get(key(h));
		if (b && b.costUsd > 0) deltas.push(((h.costUsd - b.costUsd) / b.costUsd) * 100);
	}
	const m = mean(deltas);
	const c = ci95(deltas);
	return { meanDeltaPct: m, ci95Pct: c, significant: deltas.length >= 2 && (m - c > 0 || m + c < 0), n: deltas.length };
}

// Rank aggregates: disqualify wire faults, then ascending cross-scenario cost/step.
export function rankCombos(aggs: ComboAggregate[]): ComboAggregate[] {
	return [...aggs].sort((a, b) => {
		const aBad = a.wireIssues > 0 ? 1 : 0;
		const bBad = b.wireIssues > 0 ? 1 : 0;
		if (aBad !== bBad) return aBad - bBad;
		return a.crossScenarioCostPerStep - b.crossScenarioCostPerStep;
	});
}
