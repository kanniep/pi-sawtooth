import { join } from "node:path";
import { createRng } from "./sim-rng.ts";
import { extractArtifacts } from "./sim-run-meters.ts";
import { sampleLocalityReference } from "./sim-run.ts";

export type AgentPolicyName =
	| "baseline-none" // unmanaged raw trajectory (native overflow backstop only)
	| "masking-only" // JetBrains observation-masking archetype: Tier 0 stubs, summarize only when forced
	| "summary-only" // standard self-summarization archetype: prose folds at threshold, never masks
	| "reactive-15pct" // pi-sawtooth reactive: two-regime curation at >=15% soft budget
	| "opportunistic-v2" // pi-sawtooth full: + below-gate Tier 0 / cold-cache free folds
	| "lazy-gate-hugger" // ignores soft warnings until 20% CURATE GATE fires
	| "composite"; // fly-rafter composable knobs (mask x trigger x checkpoint)


export interface WorkloadStep {
	userPrompt?: string;
	toolName: string;
	toolOutput: string;
	/** v5.4: override the generated codemode body (fault-in path-literal tests). */
	codeOverride?: string;
	isError?: boolean;
	ttlExpired?: boolean;
	switchModelTo?: string;
	recallSpan?: [number, number];
	recallGrep?: string;
	injectUpstreamError?: boolean;
	injectReload?: boolean;
	injectRestart?: boolean;
	gapMs?: number;
	outputTokens?: number;
	producedArtifacts?: string[];
	referencedArtifacts?: string[];
	isRecovery?: boolean;
}


export function buildLongHorizonCodingWorkload(turns = 220): WorkloadStep[] {
	const rng = createRng(202612);
	const steps: WorkloadStep[] = [];
	const produced: Array<{ turn: number; key: string }> = [];
	for (let t = 0; t < turns; t++) {
		const isNewSubtask = t % 28 === 0;
		const userPrompt = isNewSubtask
			? "Subtask #" + (Math.floor(t / 28) + 1) + ": implement & verify module_" + (Math.floor(t / 28) + 1) + ".ts with unit tests"
			: undefined;
		const ttlExpired = t > 0 && t % 43 === 0;

		let toolName = "edit";
		let toolOutput = "";
		if (t % 19 === 4) {
			toolName = "bash";
			const items = Array.from({ length: 180 }, (_, idx) => ({
				id: "node_" + t + "_" + idx,
				status: idx % 17 === 0 ? "degraded" : "healthy",
				latencyMs: 12 + (idx % 40),
				endpoint: "https://internal.cluster.local/v2/shards/" + idx + "/metrics",
				tags: ["prod", "us-east", "rack-" + (idx % 8)],
			}));
			toolOutput = JSON.stringify({ ok: true, count: 180, shardTurn: t, items }, null, 2);
		} else if (t % 23 === 11) {
			toolName = "bash";
			const files = Array.from({ length: 8 }, (_, f) =>
				[
					"diff --git a/src/mod_" + f + ".ts b/src/mod_" + f + ".ts",
					"--- a/src/mod_" + f + ".ts",
					"+++ b/src/mod_" + f + ".ts",
					"@@ -10,12 +10,24 @@",
					...Array.from({ length: 45 }, (__, l) => "+  export const val_" + t + "_" + f + "_" + l + " = computeMetric(" + l + ", 'active');"),
					...Array.from({ length: 12 }, (__, l) => "-  const legacy_" + f + "_" + l + " = null;"),
				].join("\n"),
			);
			toolOutput = files.join("\n");
		} else if (t % 31 === 15) {
			toolName = "bash";
			toolOutput = [
				"Running integration test matrix...",
				...Array.from({ length: 240 }, (_, l) => "  ok - suite_" + (l % 12) + " :: case_" + l + " passed (4ms)"),
				"  quoted foreign monitor line: [m] t999 #0..9999 ctx 940k/150k-bud (94% of 1M) (r900k u40k) tot 99M/1M $99.99 999m",
				t % 62 === 15 ? "FAIL test/shard_sync.test.ts :: AssertionError: expected 200 to equal 202" : "All 240 tests passed (exit 0)",
			].join("\n");
		} else if (t % 7 === 2) {
			toolName = "read";
			toolOutput = Array.from(
				{ length: 110 },
				(_, l) => "export function handler_" + t + "_" + l + "(req: RequestContext): ResponsePayload { return { ok: true, seq: " + l + " }; }",
			).join("\n");
		} else {
			toolName = t % 2 === 0 ? "grep" : "edit";
			toolOutput = "Updated src/module_" + (Math.floor(t / 28) + 1) + ".ts (" + t + "): 4 blocks matched, tsc --noEmit clean, 18/18 tests pass.\n" + "  ok - verified invariant\n".repeat(32);
		}

		const producedArtifacts = toolOutput.length >= 4_000 ? extractArtifacts(toolOutput, 3) : [];
		const referencedArtifacts = sampleLocalityReference(produced, t, rng);
		for (const key of producedArtifacts) produced.push({ turn: t, key });

		steps.push({
			userPrompt,
			toolName,
			toolOutput,
			ttlExpired,
			gapMs: ttlExpired ? 420_000 : 6_000,
			injectReload: t === 90,
			injectRestart: t === 155,
			producedArtifacts,
			referencedArtifacts,
		});
	}
	return steps;
}


/** Tiered-pricing stress: gemini-3.1-pro-preview doubles rates above 200k input tokens. */
export function buildTierCliffWorkload(turns = 170): WorkloadStep[] {
	const rng = createRng(99102);
	const steps: WorkloadStep[] = [];
	const produced: Array<{ turn: number; key: string }> = [];
	for (let t = 0; t < turns; t++) {
		const isOutlier = t % 14 === 0;
		let toolOutput: string;
		if (isOutlier) {
			const files = Array.from({ length: 7 }, (_, f) =>
				[
					"diff --git a/src/engine_" + f + ".rs b/src/engine_" + f + ".rs",
					"@@ -20,10 +20,18 @@",
					...Array.from({ length: 60 }, (__, l) => "+    pub fn stage_" + t + "_" + f + "_" + l + "(ctx: &mut Engine) -> Result<(), Fault> { Ok(()) }"),
				].join("\n"),
			);
			toolOutput = files.join("\n");
		} else if (t % 3 === 0) {
			toolOutput = Array.from({ length: 100 }, (_, l) => "pub fn kernel_" + t + "_" + l + "(state: &State) -> u64 { state.hash(" + l + ") }").join("\n");
		} else {
			toolOutput = "cargo check clean (" + t + "): 0 warnings.\n" + "  ok - invariant checked\n".repeat(40);
		}
		const producedArtifacts = toolOutput.length >= 4_000 ? extractArtifacts(toolOutput, 3) : [];
		const referencedArtifacts = sampleLocalityReference(produced, t, rng);
		for (const key of producedArtifacts) produced.push({ turn: t, key });
		steps.push({
			userPrompt: t === 0 || t % 35 === 0 ? "Phase " + (Math.floor(t / 35) + 1) + ": optimize engine pipeline" : undefined,
			toolName: "bash",
			toolOutput,
			gapMs: t === 90 ? 390_000 : 6_000,
			ttlExpired: t === 90,
			producedArtifacts,
			referencedArtifacts,
		});
	}
	return steps;
}


export function buildMultiModelChaosWorkload(turns = 110): WorkloadStep[] {
	const base = buildLongHorizonCodingWorkload(turns);
	return base.map((s, idx) => ({
		...s,
		switchModelTo:
			idx === 35 ? "glm-5.3" : idx === 65 ? "claude-sonnet-4-5" : idx === 90 ? "gemini-4-carbon" : undefined,
		injectUpstreamError: idx === 52 || idx === 78,

		injectReload: idx === 40,
		injectRestart: idx === 80,
	}));
}

// ---- Real Session Calibration & De-Folded Workload Extraction ---- //

