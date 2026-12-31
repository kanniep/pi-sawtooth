#!/usr/bin/env node
// fly-rafter sensitivity + isolation probes — OFFLINE $0 (simulator only).
// Phase A: checkpoint serve-fraction sensitivity for the best combo from the main
//          factorial sweep (fracs 0.25 / 0.5 / 0.75 / 1.0; 0.5 = committed default).
// Phase B: grounded-summary variants of the three trigger archetypes, paired against
//          their placeholder-summary runs on identical (scenario,seed) — isolates the
//          trigger-regime cost effect from placeholder-summary hallucination.
// Hard invariant: wireIssues === 0 across every run (fail closed otherwise).
// Usage: node scripts/fly-rafter-sensitivity.ts [--seeds N] [--fast] [--json] [--out PATH] [--main PATH]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runSimulation } from "./sim-run.ts";
import { SCENARIOS, seedFor, toComboRun } from "./fly-rafter-scenarios.ts";
import {
	SERVE_FRACS,
	aggregateCombo,
	rankCombos,
	pairedCostDelta,
	type ComboRun,
	type ComboAggregate,
	type FlyRafterKnobs,
} from "./fly-rafter-knobs.ts";
import type { AgentPolicyName } from "./sim-workloads.ts";

const argv = process.argv.slice(2);
const fast = argv.includes("--fast");
const asJson = argv.includes("--json");
const seedsIdx = argv.indexOf("--seeds");
const seeds = seedsIdx >= 0 ? Number(argv[seedsIdx + 1]) : fast ? 1 : 9;
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 ? argv[outIdx + 1]! : "doc/fly-rafter-sensitivity-results.json";
const mainIdx = argv.indexOf("--main");
const mainPath = mainIdx >= 0 ? argv[mainIdx + 1]! : "doc/fly-rafter-combination-results.json";

const TRIGGER_ARCHETYPES: AgentPolicyName[] = ["reactive-15pct", "opportunistic-v2", "lazy-gate-hugger"];

function loadBestKnobs(): FlyRafterKnobs {
	const fallback: FlyRafterKnobs = { mask: "none", trigger: "opportunistic", checkpoint: true };
	try {
		const main = JSON.parse(readFileSync(mainPath, "utf8")) as { bestKnobs?: FlyRafterKnobs };
		return { ...(main.bestKnobs ?? fallback), checkpoint: true };
	} catch {
		return fallback;
	}
}

async function main(): Promise<void> {
	const bestKnobs = loadBestKnobs();
	const runsById = new Map<string, ComboRun[]>();
	const push = (r: ComboRun) => { const arr = runsById.get(r.combo) ?? []; arr.push(r); runsById.set(r.combo, arr); };
	const totalRuns = SCENARIOS.length * seeds * (SERVE_FRACS.length + TRIGGER_ARCHETYPES.length * 2);
	let done = 0;
	for (const sc of SCENARIOS) {
		const workload = sc.build(sc.steps, sc.model);
		for (let i = 0; i < seeds; i++) {
			const seed = seedFor(i);
			// Phase A: serve-fraction sensitivity on the best combo.
			for (const frac of SERVE_FRACS) {
				const t = await runSimulation({ scenario: "custom", policy: "composite", composite: bestKnobs, checkpoint: true, checkpointServeFrac: frac, steps: workload, initialModel: sc.model, seed, informationLoss: true });
				push(toComboRun(`serve=${frac}`, sc.id, seed, t));
				done++;
			}
			// Phase B: placeholder vs grounded summaries per trigger archetype.
			for (const arch of TRIGGER_ARCHETYPES) {
				for (const ground of [false, true]) {
					const t = await runSimulation({ scenario: "custom", policy: arch, groundSummaries: ground, steps: workload, initialModel: sc.model, seed, informationLoss: true });
					push(toComboRun(`${arch}|${ground ? "grounded" : "placeholder"}`, sc.id, seed, t));
					done++;
				}
			}
			if (!asJson) process.stderr.write(`\rprogress ${done}/${totalRuns} (${sc.id} seed ${seed})   `);
		}
	}
	if (!asJson) process.stderr.write("\n");

	const aggs: ComboAggregate[] = [];
	for (const [id, runs] of runsById) aggs.push(aggregateCombo(id, runs));
	const wireTotal = aggs.reduce((a, x) => a + x.wireIssues, 0);

	const serveAggs = rankCombos(aggs.filter((a) => a.combo.startsWith("serve=")));
	const halfRuns = runsById.get("serve=0.5")!;
	const serveDeltas = serveAggs.filter((a) => a.combo !== "serve=0.5").map((a) => ({
		frac: a.combo,
		...pairedCostDelta(runsById.get(a.combo)!, halfRuns),
	}));

	const archPairs = TRIGGER_ARCHETYPES.map((arch) => {
		const ph = aggs.find((a) => a.combo === `${arch}|placeholder`)!;
		const gr = aggs.find((a) => a.combo === `${arch}|grounded`)!;
		return {
			archetype: arch,
			placeholder: ph,
			grounded: gr,
			costDelta: pairedCostDelta(runsById.get(gr.combo)!, runsById.get(ph.combo)!),
		};
	});

	const result = { seeds, scenarios: SCENARIOS.map((s) => s.id), bestKnobs, wireTotal, serveFrac: { ranked: serveAggs, deltaVsHalf: serveDeltas }, groundedArchetypes: archPairs };
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
	if (asJson) { console.log(JSON.stringify(result, null, 2)); return; }

	const fmt = (a: ComboAggregate) => `${a.combo.padEnd(36)} $/step=${a.crossScenarioCostPerStep.toFixed(4)} wire=${a.wireIssues} halluc=${a.meanHallucinationPct.toFixed(1)}% elong=${a.meanElongPct.toFixed(1)} hit=${a.meanHitPct.toFixed(1)} peak=${a.meanPeakK.toFixed(0)}k`;
	console.log(`\n=== Phase A: checkpoint serve-fraction sensitivity (best combo knobs=${JSON.stringify(bestKnobs)}) ===`);
	for (const a of serveAggs) console.log(fmt(a));
	for (const d of serveDeltas) console.log(`  ${d.frac} vs serve=0.5: ${d.meanDeltaPct.toFixed(2)}% (CI95 ±${d.ci95Pct.toFixed(2)}, n=${d.n}, significant=${d.significant})`);
	console.log("\n=== Phase B: grounded vs placeholder summaries per trigger archetype ===");
	for (const p of archPairs) {
		console.log(fmt(p.placeholder));
		console.log(fmt(p.grounded));
		console.log(`  grounded vs placeholder cost: ${p.costDelta.meanDeltaPct.toFixed(2)}% (CI95 ±${p.costDelta.ci95Pct.toFixed(2)}, n=${p.costDelta.n}, significant=${p.costDelta.significant}); halluc ${p.placeholder.meanHallucinationPct.toFixed(1)}% -> ${p.grounded.meanHallucinationPct.toFixed(1)}%`);
	}
	console.log(`\nwire total: ${wireTotal} (hard invariant ==0)`);
	console.log(`JSON written: ${outPath}`);
	if (wireTotal > 0) { console.error("FAIL: wire invariant violated"); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
