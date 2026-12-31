import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	enumerateCombos,
	comboId,
	triggerFires,
	checkpointServes,
	SERVE_FRACS,
	buildGroundedSummary,
	aggregateCombo,
	rankCombos,
	pairedCostDelta,
	DEFAULT_KNOBS,
	type ComboRun,
	type ComboAggregate,
} from "../../scripts/fly-rafter-knobs.ts";
import { checkRatchet, ratchetDown, type MeasurementBaseline } from "../../scripts/ratchet.ts";
import { auditSummaryIdentifierHallucinations } from "../../scripts/metrics.ts";
import type { ParsedMeterSignal } from "../../scripts/sim-run-meters.ts";

const sig = (p: Partial<ParsedMeterSignal>): ParsedMeterSignal => ({
	overSoft: false, gateActive: false, opportunistic: false, coldCacheOpp: false,
	suggestedArgs: null, hotTailStartId: null, bulkyOutlierIds: [], rawTail: "", ...p,
} as ParsedMeterSignal);

const run = (combo: string, scenario: string, seed: number, cost: number, perStep: number, wire = 0): ComboRun => ({
	combo, scenario, seed, costUsd: cost, costPerTaskStepUsd: perStep, elongationPct: 1,
	cacheHitPct: 90, peakRealCtx: 60000, recallCalls: 0, wireIssueCount: wire, hallucinationRatePct: 1,
});

describe("fly-rafter composable knobs (pure)", () => {
	it("enumerates a full 3x3x2 factorial grid of 18 unique combos", () => {
		const combos = enumerateCombos();
		assert.equal(combos.length, 18);
		assert.equal(new Set(combos.map(comboId)).size, 18);
		assert.deepEqual(DEFAULT_KNOBS, { mask: "outlier", trigger: "opportunistic", checkpoint: false });
	});

	it("triggerFires implements the three fold regimes", () => {
		assert.equal(triggerFires("reactive", sig({ overSoft: true })), true);
		assert.equal(triggerFires("reactive", sig({ opportunistic: true })), false);
		assert.equal(triggerFires("opportunistic", sig({ coldCacheOpp: true })), true);
		assert.equal(triggerFires("lazy-gate", sig({ overSoft: true, opportunistic: true })), false);
		assert.equal(triggerFires("lazy-gate", sig({ gateActive: true })), true);
	});

	it("checkpointServes short-circuits the RNG when disabled (baseline RNG preserved)", () => {
		const boom = () => { throw new Error("rng must not be consumed when checkpoint off"); };
		assert.equal(checkpointServes(false, boom), false);
		assert.equal(checkpointServes(true, () => 0.1), true);
		assert.equal(checkpointServes(true, () => 0.9), false);
	});

	it("buildGroundedSummary grounds every cited source identifier (no fabricated source refs)", () => {
		const source = "function parseMeterSignal() { const hotTailStartId = 7; return bulkyOutlierIds; }";
		const summary = buildGroundedSummary([0, 5], source, 12);
		const audit = auditSummaryIdentifierHallucinations(summary, source);
		for (const id of ["parseMeterSignal", "hotTailStartId", "bulkyOutlierIds"]) {
			assert.ok(summary.includes(id), "summary cites " + id);
			assert.ok(!audit.hallucinatedIdentifiers.includes(id), id + " must be grounded in source");
		}
		assert.equal(audit.groundedCount, 3);
		// Scaffolding must be prose-only: no phantom identifier may inflate the audit.
		assert.equal(audit.totalIdentifiers, 3);
		assert.equal(audit.hallucinationRatePct, 0);
	});

	it("grounded summary has zero phantom identifiers even on empty/micro spans", () => {
		const empty = buildGroundedSummary([0, 0], "", 1);
		const auditEmpty = auditSummaryIdentifierHallucinations(empty, "");
		assert.equal(auditEmpty.totalIdentifiers, 0);
		assert.equal(auditEmpty.hallucinationRatePct, 0);
		const micro = buildGroundedSummary([1, 2], "const x = 1;", 2);
		const auditMicro = auditSummaryIdentifierHallucinations(micro, "const x = 1;");
		assert.equal(auditMicro.hallucinationRatePct, 0);
	});

	it("checkpointServes honors an explicit serve fraction; SERVE_FRACS brackets the default", () => {
		assert.deepEqual([...SERVE_FRACS], [0.25, 0.5, 0.75, 1.0]);
		assert.ok(SERVE_FRACS.includes(0.5));
		assert.equal(checkpointServes(true, () => 0.99, 1.0), true);
		assert.equal(checkpointServes(true, () => 0.0, 0.0), false);
		assert.equal(checkpointServes(true, () => 0.2, 0.25), true);
		assert.equal(checkpointServes(true, () => 0.3, 0.25), false);
		// disabled checkpoint never touches the RNG at any fraction
		assert.equal(checkpointServes(false, () => { throw new Error("rng must not be called"); }, 1.0), false);
	});
});

describe("fly-rafter ranking + paired delta (pure)", () => {
	it("aggregateCombo uses equal-weight per-scenario mean as the cross-scenario rank key", () => {
		const runs = [run("c", "A", 1, 1, 0.01), run("c", "A", 2, 1, 0.03), run("c", "B", 1, 9, 0.10)];
		const agg = aggregateCombo("c", runs);
		// scenario A mean perStep = 0.02, B = 0.10 -> equal-weight cross = 0.06 (NOT pooled 0.0467).
		assert.ok(Math.abs(agg.crossScenarioCostPerStep - 0.06) < 1e-9);
	});

	it("rankCombos disqualifies wire faults then sorts ascending cost/step", () => {
		const mk = (combo: string, cross: number, wire: number): ComboAggregate => ({
			combo, runs: 1, meanCostUsd: 1, ciCostUsd: 0, meanCostPerStepUsd: cross, meanElongPct: 0,
			meanHitPct: 90, meanPeakK: 60, meanRecalls: 0, meanHallucinationPct: 0, wireIssues: wire, crossScenarioCostPerStep: cross,
		});
		const ranked = rankCombos([mk("bad", 0.001, 2), mk("hi", 0.05, 0), mk("lo", 0.02, 0)]);
		assert.deepEqual(ranked.map((r) => r.combo), ["lo", "hi", "bad"]);
	});

	it("pairedCostDelta matches on (scenario,seed) and flags significance when CI excludes 0", () => {
		const head = [run("h", "A", 1, 0.8, 0.01), run("h", "B", 1, 0.8, 0.01)];
		const base = [run("b", "A", 1, 1.0, 0.02), run("b", "B", 1, 1.0, 0.02)];
		const d = pairedCostDelta(head, base);
		assert.equal(d.n, 2);
		assert.ok(Math.abs(d.meanDeltaPct - (-20)) < 1e-9);
		assert.equal(d.significant, true);
	});
});

describe("structural only-down measurement ratchet (pure)", () => {
	const base: MeasurementBaseline = {
		combo: "c", tolerancePct: 3, wireIssuesMustBeZero: true,
		ceilings: { crossScenarioCostPerStep: 0.015, meanHallucinationPct: 1.5, meanElongPct: 2.0, meanPeakK: 70 },
	};
	const agg = (over: Partial<ComboAggregate>): ComboAggregate => ({
		combo: "c", runs: 15, meanCostUsd: 2, ciCostUsd: 0, meanCostPerStepUsd: 0.014, meanElongPct: 1.5,
		meanHitPct: 90, meanPeakK: 64, meanRecalls: 0, meanHallucinationPct: 1.2, wireIssues: 0,
		crossScenarioCostPerStep: 0.014, ...over,
	});

	it("passes when every metric sits below its ceiling", () => {
		assert.equal(checkRatchet(agg({}), base).pass, true);
	});
	it("fails closed on a cost regression above ceiling + tolerance", () => {
		const res = checkRatchet(agg({ crossScenarioCostPerStep: 0.02 }), base);
		assert.equal(res.pass, false);
		assert.ok(res.violations.some((v) => v.startsWith("crossScenarioCostPerStep")));
	});
	it("treats wireIssues !== 0 as a hard invariant violation", () => {
		assert.equal(checkRatchet(agg({ wireIssues: 1 }), base).pass, false);
	});
	it("ratchetDown never raises a ceiling", () => {
		const next = ratchetDown(agg({ crossScenarioCostPerStep: 0.010, meanHallucinationPct: 0.5 }), base);
		assert.equal(next.ceilings.crossScenarioCostPerStep, 0.010);
		assert.equal(next.ceilings.meanHallucinationPct, 0.5);
		assert.equal(next.ceilings.meanPeakK, 64); // improved (64 < 70)
		const worse = ratchetDown(agg({ meanPeakK: 90 }), base);
		assert.equal(worse.ceilings.meanPeakK, 70); // never raised
	});
});
