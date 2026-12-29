import { join } from "node:path";
import { PROSE_RETAIN_BASE, RECALL_INLINE_FRACTION, STUB_RECALL_NEED_PROB } from "./sim-rng.ts";
import { type AgentPolicyName, type WorkloadStep, buildLongHorizonCodingWorkload, buildMultiModelChaosWorkload, buildTierCliffWorkload } from "./sim-workloads.ts";
import { type SimRunTelemetry, runSimulation } from "./sim-run.ts";
import { loadRealSessionWorkload, runHindcastValidation } from "./sim-hindcast.ts";

export * from "./sim-rng.ts";
export * from "./sim-models.ts";
export * from "./sim-cache.ts";
export * from "./sim-workloads.ts";
export * from "./sim-run.ts";
export * from "./sim-hindcast.ts";

interface AggregatedRow {
	policy: AgentPolicyName;
	meanCostUsd: number;
	ciCostUsd: number;
	costPerTaskStepUsd: number;
	meanElongPct: number;
	meanHitPct: number;
	meanPeakK: number;
	folds: string;
	recalls: number;
	cliffTurns: number;
	gates: number;
	health: string;
}


function aggregateRuns(runs: SimRunTelemetry[]): AggregatedRow {
	const mean = (fn: (x: SimRunTelemetry) => number) => runs.reduce((a, x) => a + fn(x), 0) / runs.length;
	const meanCost = mean((x) => x.totalCostUsd);
	const variance = runs.length > 1
		? runs.reduce((a, x) => a + Math.pow(x.totalCostUsd - meanCost, 2), 0) / (runs.length - 1)
		: 0;
	const ci95 = runs.length > 1 ? 1.96 * Math.sqrt(variance / runs.length) : 0;
	const health: string[] = [];
	const wire = runs.reduce((a, x) => a + x.wireIssues.length, 0);
	const parse = runs.reduce((a, x) => a + x.meterParseFailures, 0);
	const sysmut = runs.reduce((a, x) => a + x.systemPromptMutations, 0);
	if (wire > 0) health.push("WIRE=" + wire);
	if (parse > 0) health.push("PARSE=" + parse);
	if (sysmut > 0) health.push("SYSMUT=" + sysmut);
	return {
		policy: runs[0]!.policy,
		meanCostUsd: Math.round(meanCost * 100) / 100,
		ciCostUsd: Math.round(ci95 * 100) / 100,
		costPerTaskStepUsd: Math.round(mean((x) => x.costPerTaskStepUsd) * 10000) / 10000,
		meanElongPct: Math.round(mean((x) => x.elongationPct) * 10) / 10,
		meanHitPct: Math.round(mean((x) => x.cacheHitPct) * 10) / 10,
		meanPeakK: Math.round(mean((x) => x.peakRealCtx) / 1_000),
		folds: Math.round(mean((x) => x.compactionsStaged)) + "(" + Math.round(mean((x) => x.tier0ZeroTokStubs)) + "/" + Math.round(mean((x) => x.sawtoothRangeFolds)) + ")",
		recalls: Math.round(mean((x) => x.recallCalls)),
		cliffTurns: Math.round(mean((x) => x.tierCliffTurns)),
		gates: Math.round(mean((x) => x.gateBlocks)),
		health: health.length === 0 ? "OK" : health.join(","),
	};
}


function printMatrix(title: string, rows: AggregatedRow[]): void {
	console.log("\n=== " + title + " ===");
	const baseCost = rows[0]?.meanCostUsd ?? 1;
	const head = ["policy", "task$", "±95%CI", "vsRaw", "$/step", "+elong%", "hit%", "peakCtx", "folds(T0/R2)", "recalls", ">200k", "gates", "health"];
	const body = rows.map((r) => {
		const delta = baseCost > 0 ? Math.round(((r.meanCostUsd - baseCost) / baseCost) * 1000) / 10 : 0;
		return [
			r.policy,
			"$" + r.meanCostUsd.toFixed(2),
			"±$" + r.ciCostUsd.toFixed(2),
			(delta > 0 ? "+" : "") + delta + "%",
			"$" + r.costPerTaskStepUsd.toFixed(4),
			"+" + r.meanElongPct.toFixed(1) + "%",
			r.meanHitPct.toFixed(1) + "%",
			r.meanPeakK + "k",
			r.folds,
			String(r.recalls),
			String(r.cliffTurns),
			String(r.gates),
			r.health,
		];
	});
	const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
	const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join(" | ");
	console.log(fmt(head));
	console.log(widths.map((w) => "-".repeat(w)).join("-|-"));
	for (const b of body) console.log(fmt(b));
}


async function main(): Promise<void> {
	const fast = process.argv.includes("--fast");
	const asJson = process.argv.includes("--json");
	const realIdx = process.argv.indexOf("--real");
	const realSid = realIdx >= 0 ? process.argv[realIdx + 1] : undefined;
	const seedIdx = process.argv.indexOf("--seeds");
	const numSeeds = seedIdx >= 0 ? Math.max(1, Number(process.argv[seedIdx + 1] ?? 3)) : fast ? 1 : 3;
	const seeds = Array.from({ length: numSeeds }, (_, i) => 1337 + i * 7919);
	const sensitivity = process.argv.includes("--sensitivity");

	const policies: AgentPolicyName[] = [
		"baseline-none",
		"masking-only",
		"summary-only",
		"reactive-15pct",
		"opportunistic-v2",
		"lazy-gate-hugger",
	];

	const allRuns: SimRunTelemetry[] = [];
	const hindcasts = fast ? [] : runHindcastValidation(["01a27a5f", "01a27c6b", "01a281c8", "01a27b13"]);

	async function runMatrix(scenario: string, steps: readonly WorkloadStep[], initialModel: string, extra?: { charsPerTokenOverride?: number; sysOverheadTokens?: number }): Promise<AggregatedRow[]> {
		const rows: AggregatedRow[] = [];
		for (const policy of policies) {
			const runs: SimRunTelemetry[] = [];
			for (const seed of seeds) {
				const r = await runSimulation({ scenario, policy, steps, initialModel, seed, ...extra });
				runs.push(r);
				allRuns.push(r);
			}
			rows.push(aggregateRuns(runs));
		}
		return rows;
	}

	if (asJson) {
		// JSON mode still executes the full matrix below, then dumps everything at the end.
	} else if (hindcasts.length > 0) {
		console.log("=== PHASE 0: HINDCAST VALIDATION (sim KV-cache vs ACTUAL provider-billed invoices) ===");
		console.log("session   | calls | cov%  | sysTok | chars/tok | actHit% | simHit% | ctxMAPE | actual$ | sim$    | costErr");
		for (const h of hindcasts) {
			console.log([
				h.sessionId.padEnd(9),
				String(h.calls).padEnd(5),
				(h.coveragePct + "%").padEnd(5),
				String(h.sysOverheadTokens).padEnd(6),
				String(h.charsPerToken).padEnd(9),
				(h.actualHitPct + "%").padEnd(7),
				(h.simHitPct + "%").padEnd(7),
				(h.ctxMapePct + "%").padEnd(7),
				("$" + h.actualCostUsd.toFixed(2)).padEnd(7),
				("$" + h.simCostUsd.toFixed(2)).padEnd(7),
				(h.costErrorPct >= 0 ? "+" : "") + h.costErrorPct + "%",
			].join(" | "));
		}
		console.log("cov% = scored/total billed calls. Native-v2 scored post-compaction (unambiguous projection);");
		console.log("legacy-v1 scored on clean-growth head only — between-fold in-memory pruning is not logged,");
		console.log("so full v1 trajectory replay is not identifiable (Law & Kelton: validate where ground truth exists).");
	}

	if (sensitivity) {
		// Bound the assumed info-loss parameters (STUB_RECALL_NEED_PROB, PROSE_RETAIN_BASE)
		// rather than claiming them as measured. Sweep +/-2x need-prob and a plausible
		// retention range on Scenario 1 opportunistic-v2; report the cost/elongation envelope.
		const steps = buildLongHorizonCodingWorkload(240);
		const needGrid = [0.14, 0.28, 0.56];
		const retainGrid = [0.6, 0.78, 0.9];
		console.log("=== INFO-LOSS SENSITIVITY (Scenario 1 long-horizon, opportunistic-v2, " + numSeeds + " seeds) ===");
		console.log("Assumed params swept; inline fraction fixed at calibrated RECALL_INLINE_FRACTION=" + RECALL_INLINE_FRACTION);
		console.log("needProb | retainBase | task$   | +elong% | recalls | hit%  | health");
		const sweepRuns: SimRunTelemetry[] = [];
		for (const need of needGrid) {
			for (const retain of retainGrid) {
				const runs: SimRunTelemetry[] = [];
				for (const seed of seeds) {
					runs.push(await runSimulation({
						scenario: "sensitivity", policy: "opportunistic-v2", steps, initialModel: "qwen4-max", seed,
						stubRecallNeedProb: need, proseRetainBase: retain,
					}));
				}
				const agg = aggregateRuns(runs);
				sweepRuns.push(...runs);
				console.log([
					String(need).padEnd(8), String(retain).padEnd(10),
					("$" + agg.meanCostUsd.toFixed(2)).padEnd(7),
					("+" + agg.meanElongPct.toFixed(1) + "%").padEnd(7),
					String(agg.recalls).padEnd(7), (agg.meanHitPct + "%").padEnd(5), agg.health,
				].join(" | "));
			}
		}
		const costs = sweepRuns.map((r) => r.totalCostUsd);
		const elongs = sweepRuns.map((r) => r.elongationPct);
		console.log("Envelope: task$ $" + Math.min(...costs).toFixed(2) + " .. $" + Math.max(...costs).toFixed(2)
			+ " | elongation +" + Math.min(...elongs).toFixed(1) + "% .. +" + Math.max(...elongs).toFixed(1) + "%");
		console.log("Interpretation: policy cost ranking is robust if the envelope stays below baseline-none;");
		console.log("the absolute recall count scales with needProb, but elongation stays bounded (recovery is a single turn).");
		if (asJson) console.log(JSON.stringify({ sensitivity: sweepRuns }, null, 2));
		return;
	}

	if (realSid) {
		const loaded = loadRealSessionWorkload(realSid, 500);
		if (!loaded) {
			console.error("No real session found matching '" + realSid + "'");
			process.exit(1);
		}
		const rows = await runMatrix("real:" + loaded.sessionId.slice(0, 8), loaded.steps, loaded.initialModel, {
			charsPerTokenOverride: loaded.charsPerToken,
			sysOverheadTokens: loaded.sysOverheadTokens,
		});
		if (!asJson) printMatrix("Real Trace Replay: " + loaded.sessionId.slice(0, 8) + " (" + loaded.initialModel + ", " + loaded.steps.length + "t, " + numSeeds + " seeds)", rows);
	} else {
		const codingSteps = buildLongHorizonCodingWorkload(fast ? 95 : 240);
		const rows1 = await runMatrix("long-horizon-coding", codingSteps, "qwen4-max");
		if (!asJson) printMatrix("Scenario 1: Long-Horizon Coding + Locality + Restart/Reload + Foreign Meters (" + codingSteps.length + "t, qwen4-max, " + numSeeds + " seeds)", rows1);

		const cliffSteps = buildTierCliffWorkload(fast ? 80 : 170);
		const rows2 = await runMatrix("tier-cliff", cliffSteps, "gemini-3.1-pro-preview");
		if (!asJson) printMatrix("Scenario 2: Tiered-Pricing >200k Cliff (" + cliffSteps.length + "t, gemini-3.1-pro-preview 2x >200k, " + numSeeds + " seeds)", rows2);

		const chaosSteps = buildMultiModelChaosWorkload(fast ? 75 : 130);
		const rows3 = await runMatrix("multi-model-chaos", chaosSteps, "gemini-4-carbon");
		if (!asJson) printMatrix("Scenario 3: Multi-Model Chaos (carbon -> glm 8.85% miss -> claude-sonnet 200k 1.25x write -> carbon) + 503s (" + chaosSteps.length + "t, " + numSeeds + " seeds)", rows3);

		if (!fast) {
			for (const sid of ["01a27a5f", "01a27c6b", "01a281c8"]) {
				const loaded = loadRealSessionWorkload(sid, 350);
				if (!loaded) continue;
				const rows = await runMatrix("real:" + sid, loaded.steps, loaded.initialModel, {
					charsPerTokenOverride: loaded.charsPerToken,
					sysOverheadTokens: loaded.sysOverheadTokens,
				});
				if (!asJson) printMatrix("Real Session De-Folded Replay: " + sid + " (" + loaded.initialModel + ", " + loaded.steps.length + "t, cpt=" + loaded.charsPerToken + ", " + numSeeds + " seeds)", rows);
			}
		}
	}

	if (asJson) console.log(JSON.stringify({ hindcasts, runs: allRuns }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith("sim.ts")) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}

