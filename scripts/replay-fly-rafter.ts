#!/usr/bin/env node
// fly-rafter REAL-TRACE validation — OFFLINE $0 (scope extension of the combination prereg).
//
// Replays the iter-1/2/3 composite winner {mask:none, trigger:opportunistic, checkpoint:true}
// (grounded prose fold + serveFrac=0.5 are automatic for policy:"composite") against the raw
// baseline-none archetype and the named fold archetypes on the IMMUTABLE real recorded hindcast
// trace (test/fixtures/hindcast-real-v3.jsonl, 94 turns), via the SAME runSimulation harness used
// by the synthetic combination sweep. Question: does the synthetic cost win transfer to a real
// recorded workload, across model cache geometries?
//
// Primary hypothesis: winner mean costPerTaskStepUsd < baseline-none, paired by seed, with
// wire==0 and hallucination non-inferior. DECISION RULE: recommend porting only if the paired
// win survives on the real trace (and beats the best archetype); otherwise report honestly, NO port.
//
// Faithfulness / limitations (pre-registered):
//  - toolOutput is fed verbatim; runSimulation does not re-execute tools against a real FS.
//  - The recorded trace was itself captured UNDER a curation policy, so its tool-output stream is
//    already post-paging. This is a counterfactual re-curation of the recorded stream (same
//    methodology as the Tier-1 replay), NOT a reproduction of the original unpaged cost.
//  - Artifact locality (producedArtifacts/referencedArtifacts) is derived from real tool-arg
//    recurrence (>10-step lag). Hallucination/re-read telemetry is INDICATIVE on real traces
//    (no ground-truth summary annotations); COST is the primary metric.
//  - Counterfactual re-pricing under each chosen model (mirrors Tier-1 provider-regime replay).
//
// Usage: node scripts/replay-fly-rafter.ts [--seeds 5] [--models a,b,c] [--json] [--out path] [--fixture path]

import { writeFileSync } from "node:fs";
import { runSimulation, type SimRunTelemetry } from "./sim-run.ts";
import type { AgentPolicyName, WorkloadStep } from "./sim-workloads.ts";
import { loadRealHindcastTurns, REAL_HINDCAST_FIXTURE, type ReplayTurn } from "./replay-traces.ts";
import { comboId, type FlyRafterKnobs } from "./fly-rafter-knobs.ts";
import { seedFor } from "./fly-rafter-scenarios.ts";

const ARCHETYPES: AgentPolicyName[] = ["baseline-none", "masking-only", "reactive-15pct", "opportunistic-v2", "lazy-gate-hugger"];
const WINNER: FlyRafterKnobs = { mask: "none", trigger: "opportunistic", checkpoint: true };
const WINNER_ID = comboId(WINNER);
const DEFAULT_MODELS = ["qwen4-max", "gemini-3.1-pro-preview", "gemini-4-carbon"];

// ---- real-trace -> WorkloadStep adapter ----

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((b) => (b && typeof b === "object" && (b as any).type === "text" && typeof (b as any).text === "string" ? (b as any).text : ""))
			.join("\n");
	}
	return content == null ? "" : JSON.stringify(content);
}

// Stable artifact key from tool args (mirrors sim locality-reference intent).
function artifactKey(toolName: string, args: Record<string, unknown>): string {
	const a = args ?? {};
	if (typeof a.path === "string") return toolName + ":" + a.path;
	if (typeof a.command === "string") return "bash:" + a.command.trim().slice(0, 160);
	if (typeof a.pattern === "string") return "grep:" + a.pattern + (typeof a.path === "string" ? "@" + a.path : "");
	return toolName + ":" + JSON.stringify(a).slice(0, 160);
}

function turnsToWorkload(turns: readonly ReplayTurn[]): WorkloadStep[] {
	const steps: WorkloadStep[] = [];
	const lastSeen = new Map<string, number>();
	let idx = 0;
	for (const turn of turns) {
		const userMsg = turn.messages.find((m) => m.role === "user");
		const userPrompt = userMsg ? textOf(userMsg.content) : undefined;
		let first = true;
		for (const m of turn.messages) {
			if (m.role !== "toolResult") continue;
			const toolName = m.toolName ?? "tool";
			const toolOutput = textOf(m.content);
			const isError = m.isError === true;
			const args = (m.toolCallId ? turn.toolInputs[m.toolCallId] : undefined) ?? {};
			const key = artifactKey(toolName, args);
			const prior = lastSeen.get(key);
			const referencedArtifacts = prior !== undefined && idx - prior > 10 ? [key] : undefined;
			const producedArtifacts = toolOutput.length >= 1200 && !isError ? [key] : undefined;
			lastSeen.set(key, idx);
			steps.push({
				toolName,
				toolOutput,
				isError,
				...(first && userPrompt ? { userPrompt } : {}),
				...(producedArtifacts ? { producedArtifacts } : {}),
				...(referencedArtifacts ? { referencedArtifacts } : {}),
			});
			first = false;
			idx++;
		}
	}
	return steps;
}

// ---- stats ----
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const sd = (xs: number[]) => {
	if (xs.length < 2) return 0;
	const mu = mean(xs);
	return Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (xs.length - 1));
};
const ci95 = (xs: number[]) => (xs.length < 2 ? 0 : 1.96 * sd(xs) / Math.sqrt(xs.length));

interface RunRec {
	policy: string;
	model: string;
	seed: number;
	costUsd: number;
	costPerStep: number;
	hallucPct: number;
	elongPct: number;
	hitPct: number;
	peakK: number;
	recalls: number;
	folds: number;
	spontaneousMisses: number;
	wire: number;
	turns: number;
	executedTurns: number;
}

function rec(policy: string, model: string, seed: number, t: SimRunTelemetry): RunRec {
	return {
		policy, model, seed,
		costUsd: t.totalCostUsd,
		costPerStep: t.costPerTaskStepUsd,
		hallucPct: t.summaryHallucinationRatePct,
		elongPct: t.elongationPct,
		hitPct: t.cacheHitPct,
		peakK: t.peakRealCtx / 1000,
		recalls: t.recallCalls,
		folds: t.sawtoothRangeFolds,
		spontaneousMisses: t.spontaneousMisses,
		wire: t.wireIssues.length,
		turns: t.turns,
		executedTurns: t.executedTurns,
	};
}

async function main() {
	const argv = process.argv.slice(2);
	const get = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
	const has = (f: string) => argv.includes(f);
	const seeds = Math.max(1, Number(get("--seeds") ?? 5));
	const models = (get("--models") ?? DEFAULT_MODELS.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
	const fixture = get("--fixture") ?? REAL_HINDCAST_FIXTURE;
	const asJson = has("--json");
	const outPath = get("--out") ?? "doc/fly-rafter-real-trace-results.json";

	const turns = loadRealHindcastTurns(fixture);
	const workload = turnsToWorkload(turns);
	if (!asJson) {
		console.log(`fly-rafter REAL-TRACE validation ($0 offline)`);
		console.log(`fixture=${fixture} turns=${turns.length} workloadSteps=${workload.length} models=[${models.join(", ")}] seeds=${seeds}`);
		console.log(`winner=${WINNER_ID} (grounded fold + serveFrac=0.5 automatic for composite)\n`);
	}

	const policies = [...ARCHETYPES, WINNER_ID];
	const runs: RunRec[] = [];
	const totalRuns = models.length * seeds * policies.length;
	let done = 0;
	for (const model of models) {
		for (let i = 0; i < seeds; i++) {
			const seed = seedFor(i);
			for (const arch of ARCHETYPES) {
				const t = await runSimulation({ scenario: "real-hindcast", policy: arch, steps: workload, initialModel: model, seed, informationLoss: true });
				runs.push(rec(arch, model, seed, t));
				done++;
			}
			const t = await runSimulation({ scenario: "real-hindcast", policy: "composite", composite: WINNER, checkpoint: WINNER.checkpoint, steps: workload, initialModel: model, seed, informationLoss: true });
			runs.push(rec(WINNER_ID, model, seed, t));
			done++;
			if (!asJson) process.stderr.write(`\rprogress ${done}/${totalRuns} (${model} seed ${seed})   `);
		}
	}
	if (!asJson) process.stderr.write("\n");

	// aggregates per policy (cross-model, equal weight per model-mean)
	const byPolicy = new Map<string, RunRec[]>();
	for (const r of runs) { const a = byPolicy.get(r.policy) ?? []; a.push(r); byPolicy.set(r.policy, a); }
	const agg = policies.map((p) => {
		const rs = byPolicy.get(p) ?? [];
		const perModel = models.map((m) => mean(rs.filter((r) => r.model === m).map((r) => r.costPerStep)));
		return {
			policy: p,
			runs: rs.length,
			meanCostUsd: mean(rs.map((r) => r.costUsd)),
			meanCostPerStep: mean(rs.map((r) => r.costPerStep)),
			crossModelCostPerStep: mean(perModel),
			ciCostPerStep: ci95(rs.map((r) => r.costPerStep)),
			meanHallucPct: mean(rs.map((r) => r.hallucPct)),
			meanElongPct: mean(rs.map((r) => r.elongPct)),
			meanHitPct: mean(rs.map((r) => r.hitPct)),
			meanPeakK: mean(rs.map((r) => r.peakK)),
			meanRecalls: mean(rs.map((r) => r.recalls)),
			meanFolds: mean(rs.map((r) => r.folds)),
			spontaneousMisses: rs.reduce((a, r) => a + r.spontaneousMisses, 0),
			wire: rs.reduce((a, r) => a + r.wire, 0),
		};
	});

	// paired deltas: winner vs baseline-none and vs best archetype, per (model,seed)
	const baseRuns = byPolicy.get("baseline-none") ?? [];
	const winRuns = byPolicy.get(WINNER_ID) ?? [];
	const pairKey = (r: RunRec) => r.model + "|" + r.seed;
	const baseMap = new Map(baseRuns.map((r) => [pairKey(r), r]));
	const pairedVsBase = winRuns.map((w) => { const b = baseMap.get(pairKey(w)); return b && b.costUsd > 0 ? ((w.costUsd - b.costUsd) / b.costUsd) * 100 : NaN; }).filter((x) => !Number.isNaN(x));
	const archAggs = agg.filter((a) => (ARCHETYPES as string[]).includes(a.policy));
	const bestArch = [...archAggs].sort((a, b) => a.crossModelCostPerStep - b.crossModelCostPerStep)[0]!;
	const bestMap = new Map((byPolicy.get(bestArch.policy) ?? []).map((r) => [pairKey(r), r]));
	const pairedVsBest = winRuns.map((w) => { const b = bestMap.get(pairKey(w)); return b && b.costUsd > 0 ? ((w.costUsd - b.costUsd) / b.costUsd) * 100 : NaN; }).filter((x) => !Number.isNaN(x));

	const winnerAgg = agg.find((a) => a.policy === WINNER_ID)!;
	const baseAgg = agg.find((a) => a.policy === "baseline-none")!;
	const winnerWire = winnerAgg.wire;
	const transfers = pairedVsBase.length > 0 && median(pairedVsBase) < 0 && winnerWire === 0;
	const beatsBest = pairedVsBest.length > 0 && median(pairedVsBest) < 0;

	const result = {
		fixture, turns: turns.length, workloadSteps: workload.length, models, seeds,
		winner: WINNER_ID, winnerKnobs: WINNER,
		aggregates: agg,
		pairedVsBaselineNone: { n: pairedVsBase.length, meanPct: mean(pairedVsBase), medianPct: median(pairedVsBase), ci95Pct: ci95(pairedVsBase) },
		bestArchetype: bestArch.policy,
		pairedVsBestArchetype: { n: pairedVsBest.length, meanPct: mean(pairedVsBest), medianPct: median(pairedVsBest), ci95Pct: ci95(pairedVsBest) },
		winnerWireIssues: winnerWire,
		verdict: { costWinTransfers: transfers, beatsBestArchetype: beatsBest, recommendPort: transfers && beatsBest && winnerWire === 0 },
		limitations: [
			"single real recorded session (94 turns); paired seeds give CI on this workload, not a multi-session population",
			"recorded stream is post-paging (captured under a curation policy); counterfactual re-curation, not original unpaged cost",
			"artifact locality derived from tool-arg recurrence; hallucination/re-read telemetry indicative, cost primary",
		],
	};
	writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");

	if (asJson) { console.log(JSON.stringify(result, null, 2)); }
	else {
		console.log("=== aggregates (cross-model $/task-step asc; wire>0 disqualified) ===");
		console.log("policy".padEnd(34) + " $/step   $tot    halluc  elong  hit%   peakK  folds wire");
		for (const a of [...agg].sort((x, y) => x.crossModelCostPerStep - y.crossModelCostPerStep)) {
			console.log(
				a.policy.padEnd(34) + " " + a.crossModelCostPerStep.toFixed(4) + "  " + a.meanCostUsd.toFixed(4) + "  " +
				a.meanHallucPct.toFixed(1).padStart(5) + "%  " + a.meanElongPct.toFixed(1).padStart(5) + "%  " +
				a.meanHitPct.toFixed(1).padStart(5) + "  " + a.meanPeakK.toFixed(0).padStart(5) + "  " + a.meanFolds.toFixed(1).padStart(5) + "  " + a.wire,
			);
		}
		console.log(`\npaired winner vs baseline-none: n=${pairedVsBase.length} mean=${mean(pairedVsBase).toFixed(2)}% median=${median(pairedVsBase).toFixed(2)}% ±${ci95(pairedVsBase).toFixed(2)}`);
		console.log(`paired winner vs best archetype (${bestArch.policy}): n=${pairedVsBest.length} mean=${mean(pairedVsBest).toFixed(2)}% median=${median(pairedVsBest).toFixed(2)}% ±${ci95(pairedVsBest).toFixed(2)}`);
		console.log(`winner wire issues: ${winnerWire}`);
		console.log(`\nVERDICT: costWinTransfers=${transfers} beatsBestArchetype=${beatsBest} recommendPort=${transfers && beatsBest && winnerWire === 0}`);
		console.log(`(JSON -> ${outPath})`);
	}

	// Fail closed on wire faults for the winner (standing rule: 100% prefix-cache monotonicity / wire==0).
	if (winnerWire > 0) { console.error(`FAIL CLOSED: winner produced ${winnerWire} wire issue(s) on real trace`); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
