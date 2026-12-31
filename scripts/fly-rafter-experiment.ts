#!/usr/bin/env node
// fly-rafter combination experiment — OFFLINE $0 factorial sweep.
// Sweeps 18 composable knobs (mask x trigger x checkpoint) + named archetypes across
// 3 scenarios x seeds via the real sawtooth harness (runSimulation), ranks by
// cross-scenario $/task-step, and reports paired deltas vs baseline-none + best archetype.
// Usage: node scripts/fly-rafter-experiment.ts [--fast] [--seeds N] [--json] [--out PATH]
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runSimulation } from "./sim-run.ts";
import {
	buildLongHorizonCodingWorkload,
	buildTierCliffWorkload,
	buildMultiModelChaosWorkload,
	type AgentPolicyName,
	type WorkloadStep,
} from "./sim-workloads.ts";
import {
	enumerateCombos,
	comboId,
	aggregateCombo,
	rankCombos,
	pairedCostDelta,
	type ComboRun,
	type ComboAggregate,
	type FlyRafterKnobs,
} from "./fly-rafter-knobs.ts";

const argv = process.argv.slice(2);
const fast = argv.includes("--fast");
const asJson = argv.includes("--json");
const seedsIdx = argv.indexOf("--seeds");
const seeds = seedsIdx >= 0 ? Number(argv[seedsIdx + 1]) : fast ? 1 : 5;
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 ? argv[outIdx + 1]! : "doc/fly-rafter-combination-results.json";

interface ScenarioCfg { id: string; steps: number; model: string; build: (n: number, m: string) => WorkloadStep[]; }
const SCENARIOS: ScenarioCfg[] = [
	{ id: "long-horizon-coding", steps: 240, model: "qwen4-max", build: buildLongHorizonCodingWorkload },
	{ id: "tier-cliff", steps: 170, model: "gemini-3.1-pro-preview", build: buildTierCliffWorkload },
	{ id: "multi-model-chaos", steps: 130, model: "gemini-4-carbon", build: buildMultiModelChaosWorkload },
];
const ARCHETYPES: AgentPolicyName[] = ["baseline-none", "masking-only", "reactive-15pct", "opportunistic-v2", "lazy-gate-hugger"];

function toComboRun(id: string, scenario: string, seed: number, t: Awaited<ReturnType<typeof runSimulation>>): ComboRun {
	return {
		combo: id,
		scenario,
		seed,
		costUsd: t.totalCostUsd,
		costPerTaskStepUsd: t.costPerTaskStepUsd,
		elongationPct: t.elongationPct,
		cacheHitPct: t.cacheHitPct,
		peakRealCtx: t.peakRealCtx,
		recallCalls: t.recallCalls,
		wireIssueCount: t.wireIssues.length,
		hallucinationRatePct: t.summaryHallucinationRatePct,
	};
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

async function main(): Promise<void> {
	const combos = enumerateCombos();
	const knobsById = new Map(combos.map((k) => [comboId(k), k]));
	const runsByCombo = new Map<string, ComboRun[]>();
	const push = (r: ComboRun) => {
		const arr = runsByCombo.get(r.combo) ?? [];
		arr.push(r);
		runsByCombo.set(r.combo, arr);
	};
	const totalRuns = SCENARIOS.length * seeds * (combos.length + ARCHETYPES.length);
	let done = 0;
	for (const sc of SCENARIOS) {
		const workload = sc.build(sc.steps, sc.model);
		for (let i = 0; i < seeds; i++) {
			const seed = 1337 + i * 7919;
			for (const arch of ARCHETYPES) {
				const t = await runSimulation({ scenario: "custom", policy: arch, steps: workload, initialModel: sc.model, seed, informationLoss: true });
				push(toComboRun(arch, sc.id, seed, t));
				done++;
			}
			for (const knobs of combos) {
				const t = await runSimulation({ scenario: "custom", policy: "composite", composite: knobs, checkpoint: knobs.checkpoint, steps: workload, initialModel: sc.model, seed, informationLoss: true });
				push(toComboRun(comboId(knobs), sc.id, seed, t));
				done++;
			}
			if (!asJson) process.stderr.write(`\rprogress ${done}/${totalRuns} (${sc.id} seed ${seed})   `);
		}
	}
	if (!asJson) process.stderr.write("\n");

	const aggregates: ComboAggregate[] = [];
	for (const [id, runs] of runsByCombo) aggregates.push(aggregateCombo(id, runs));
	const isArch = (id: string) => (ARCHETYPES as string[]).includes(id);
	const comboAggs = aggregates.filter((a) => !isArch(a.combo));
	const archAggs = aggregates.filter((a) => isArch(a.combo));
	const rankedCombos = rankCombos(comboAggs);
	const rankedArchs = rankCombos(archAggs);
	const best = rankedCombos[0]!;
	const bestArch = rankedArchs[0]!;
	const bestKnobs = knobsById.get(best.combo) ?? null;

	const deltaVsBaseline = pairedCostDelta(runsByCombo.get(best.combo)!, runsByCombo.get("baseline-none")!);
	const deltaVsBestArch = pairedCostDelta(runsByCombo.get(best.combo)!, runsByCombo.get(bestArch.combo)!);

	const result = {
		seeds,
		scenarios: SCENARIOS.map((s) => s.id),
		rankedCombos,
		archetypes: rankedArchs,
		bestCombo: best.combo,
		bestKnobs,
		bestArchetype: bestArch.combo,
		deltaVsBaseline,
		deltaVsBestArch,
	};
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");

	if (asJson) { console.log(JSON.stringify(result, null, 2)); return; }

	const perScenario = (id: string) => SCENARIOS.map((s) => {
		const rs = (runsByCombo.get(id) ?? []).filter((r) => r.scenario === s.id);
		return mean(rs.map((r) => r.costPerTaskStepUsd)).toFixed(4);
	}).join("/");
	const fmt = (a: ComboAggregate) =>
		`${a.combo.padEnd(34)} $/step=${a.crossScenarioCostPerStep.toFixed(4)} [${perScenario(a.combo)}] wire=${a.wireIssues} halluc=${a.meanHallucinationPct.toFixed(1)}% elong=${a.meanElongPct.toFixed(1)} hit=${a.meanHitPct.toFixed(1)} peak=${a.meanPeakK.toFixed(0)}k`;
	console.log("\n=== fly-rafter combination sweep (ranked, $/task-step asc; wire>0 disqualified) ===");
	console.log("combo".padEnd(34) + " $/step [LH/TC/MC]            wire halluc elong hit peak");
	for (const a of rankedCombos) console.log(fmt(a));
	console.log("\n--- named archetypes (reference) ---");
	for (const a of rankedArchs) console.log(fmt(a));
	console.log(`\nBEST COMBO: ${best.combo}  knobs=${JSON.stringify(bestKnobs)}`);
	console.log(`  vs baseline-none: ${deltaVsBaseline.meanDeltaPct.toFixed(1)}% (CI95 ±${deltaVsBaseline.ci95Pct.toFixed(1)}, n=${deltaVsBaseline.n}, significant=${deltaVsBaseline.significant})`);
	console.log(`  vs best archetype (${bestArch.combo}): ${deltaVsBestArch.meanDeltaPct.toFixed(1)}% (CI95 ±${deltaVsBestArch.ci95Pct.toFixed(1)}, significant=${deltaVsBestArch.significant})`);
	console.log(`\nJSON written: ${outPath}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
