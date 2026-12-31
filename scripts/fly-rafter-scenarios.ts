// Shared scenario matrix + telemetry mapper for the fly-rafter offline experiments ($0).
import {
	buildLongHorizonCodingWorkload,
	buildTierCliffWorkload,
	buildMultiModelChaosWorkload,
	type WorkloadStep,
} from "./sim-workloads.ts";
import type { SimRunTelemetry } from "./sim-run.ts";
import type { ComboRun } from "./fly-rafter-knobs.ts";

export interface ScenarioCfg { id: string; steps: number; model: string; build: (n: number, m: string) => WorkloadStep[]; }

export const SCENARIOS: ScenarioCfg[] = [
	{ id: "long-horizon-coding", steps: 240, model: "qwen4-max", build: buildLongHorizonCodingWorkload },
	{ id: "tier-cliff", steps: 170, model: "gemini-3.1-pro-preview", build: buildTierCliffWorkload },
	{ id: "multi-model-chaos", steps: 130, model: "gemini-4-carbon", build: buildMultiModelChaosWorkload },
];

export const seedFor = (i: number): number => 1337 + i * 7919;

export function toComboRun(id: string, scenario: string, seed: number, t: SimRunTelemetry): ComboRun {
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
