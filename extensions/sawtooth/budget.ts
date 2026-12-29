import { appendFileSync } from "node:fs";
import type { SawtoothState } from "./state.ts";
import { computeEffectiveCacheDiscount, hasBilledCacheWrite, SOFT_OVERRIDE, type ModelCostLike } from "../economics.ts";
import { computeEoqSoftBudget, estimateLandingTokens } from "../v3-mechanisms.ts";
import { computeSafeCutoffIndex, entryTextPreview, estimateTokensFromChars } from "../planner.ts";
import type { SawtoothMeta } from "../meter.ts";
import type { ActiveEntry } from "../transcript.ts";

const EXPECTED_TURNS = (() => { const v = Number(process.env.PI_SAWTOOTH_EXPECTED_TURNS); return Number.isFinite(v) && v > 0 ? Math.round(v) : null; })();

const TELEMETRY_PATH = process.env.PI_SAWTOOTH_TELEMETRY?.trim() || null;

export function appendTelemetry(sst: SawtoothState, record: Record<string, unknown>): void {
if (!TELEMETRY_PATH) return;
try {
	appendFileSync(TELEMETRY_PATH, JSON.stringify({ ts: Date.now(), ...record }) + "\n", "utf8");
} catch { /* telemetry must never break a run */ }
}

export function remainingCalls(sst: SawtoothState, meta: SawtoothMeta): number | null {
return EXPECTED_TURNS != null ? Math.max(0, EXPECTED_TURNS - meta.turn) : null;
}

export function computeCacheWriteRatio(sst: SawtoothState, model?: ModelCostLike | null): number {
// Implicit caches (Gemini/Qwen/OpenAI) have no write surcharge unless live usage
// reports cacheWrite > 0 (e.g. OpenAI 12h extended tier or Gemini Hydrogen).
if (!hasBilledCacheWrite(model, sst.observedBilledCacheWrite)) return 1.0;
const inp = model?.cost?.input ?? 0;
const cw = model?.cost?.cacheWrite ?? 0;
return inp > 0 && cw > inp ? cw / inp : 1.0;
}

export function computeEffectiveBudget(sst: SawtoothState, 
meta: SawtoothMeta,
entries: readonly ActiveEntry[],
model?: ModelCostLike | null,
) {
const win = meta.contextWindow ?? 0;
const firstId = entries[0]?.id ?? -1;
const lastId = entries.length > 0 ? (entries[entries.length - 1]?.id ?? -1) : -1;
const pinnedCount = sst.pagingEngine ? sst.pagingEngine.getStats().pinnedCount : 0;
const relief = sst.livelockMonitor.getActiveBudgetRelief(meta.turn);
const rem = remainingCalls(sst, meta);
const modelKey = model
	? `${model.id ?? ""}:${model.cost?.input ?? 0}:${model.cost?.output ?? 0}:${model.cost?.cacheRead ?? 0}:${model.cost?.cacheWrite ?? 0}`
	: "";
const key = `${meta.turn}|${win}|${entries.length}|${firstId}|${lastId}|${sst.growthEmaTokens}|${sst.observedLandingEmaTokens ?? ""}|${sst.lastSoftBudgetTokens ?? ""}|${pinnedCount}|${relief}|${rem}|${sst.observedBilledCacheWrite ? 1 : 0}|${modelKey}`;
if (sst.budgetCacheVal && sst.budgetCacheKey === key) return sst.budgetCacheVal;
const val = computeEffectiveBudgetUncached(sst, meta, entries, model);
sst.budgetCacheKey = key;
sst.budgetCacheVal = val;
return val;
}

export function computeEffectiveBudgetUncached(sst: SawtoothState, 
meta: SawtoothMeta,
entries: readonly ActiveEntry[],
model?: ModelCostLike | null,
) {
const win = meta.contextWindow ?? 0;
const cutoffIdx = computeSafeCutoffIndex([...entries]);
const tailChars = entries
	.slice(Math.max(0, cutoffIdx + 1))
	.reduce((s, e) => s + entryTextPreview(e).chars, 0);
const estimatedLanding = estimateLandingTokens({
	retainedHotTailTokens: estimateTokensFromChars(tailChars),
});
// Prefer the observed post-fold landing EMA (meter [m] edit tokensAfterEst); cold-start
// fallback uses the honest ~3k static overhead + retained tail estimate.
const landingTokens = sst.observedLandingEmaTokens ?? estimatedLanding;
const cacheDiscount = computeEffectiveCacheDiscount(model, sst.observedBilledCacheWrite);
const cacheWriteRatio = computeCacheWriteRatio(sst, model);
const hasModelPricing = (model?.cost?.input ?? 0) > 0;
const inp = model?.cost?.input ?? 0;
const out = model?.cost?.output ?? 0;
const outputInputRatio = inp > 0 && out > 0 ? out / inp : 4.0;
const eoq = computeEoqSoftBudget({
	contextWindow: Math.max(8_192, win),
	landingTokens,
	growthPerTurn: sst.growthEmaTokens,
	cacheDiscount,
	cacheWriteRatio,
	softOverrideRatio: SOFT_OVERRIDE,
	hasModelPricing,
	summaryOutputTokens: 1_000,
	outputInputRatio,
	expectedRefetchTokens: 1_000,
	expectedRemainingCalls: remainingCalls(sst, meta),
});
const pinnedResidentTokens =
	sst.pagingEngine && entries.length > 0
		? sst.pagingEngine.estimatePinnedResidentTokens(entries.map((e) => e.message))
		: 0;
const irreducibleFloor =
	pinnedResidentTokens > 0 && win > 0
		? Math.min(Math.round(win * 0.55), pinnedResidentTokens + landingTokens + 20_000)
		: 0;
const livelockRelief = sst.livelockMonitor.getActiveBudgetRelief(meta.turn);
const budgetFloor = Math.max(irreducibleFloor, livelockRelief);

let softBudgetTokens = eoq.softBudgetTokens;
if (eoq.source === "eoq" && !eoq.foldDeferred) {
	// Hysteresis: clamp turn-to-turn soft-budget moves to +/-8% on the same window so a
	// noisy growth EMA cannot drop the displayed budget and ambush a fold mid-milestone.
	if (sst.lastSoftBudgetTokens != null && sst.lastBudgetWindow === win) {
		const lo = Math.round(sst.lastSoftBudgetTokens * 0.92);
		const hi = Math.round(sst.lastSoftBudgetTokens * 1.08);
		softBudgetTokens = Math.max(lo, Math.min(hi, softBudgetTokens));
	}
}
if (budgetFloor > softBudgetTokens) {
	softBudgetTokens = budgetFloor;
}
if (eoq.source === "eoq") {
	sst.lastSoftBudgetTokens = softBudgetTokens;
	sst.lastBudgetWindow = win;
}
if (eoq.source !== "eoq" || eoq.foldDeferred) {
	const hardGateTokens =
		budgetFloor > eoq.softBudgetTokens && win > 0
			? Math.min(Math.round(win * 0.85), Math.max(eoq.hardGateTokens, softBudgetTokens + 25_000))
			: eoq.hardGateTokens;
	return { ...eoq, softBudgetTokens, hardGateTokens, landingTokens, cacheDiscount, cacheWriteRatio };
}
const hardGateTokens = Math.min(
	Math.round(win * 0.85),
	Math.max(softBudgetTokens + 40_000, Math.round(softBudgetTokens * 1.45)),
);
const targetPostPruneTokens = Math.min(
	Math.round(softBudgetTokens * 0.72),
	Math.max(landingTokens, 28_000),
);
return {
	...eoq,
	softBudgetTokens,
	hardGateTokens,
	targetPostPruneTokens,
	landingTokens,
	cacheDiscount,
	cacheWriteRatio,
};
}

export type EffectiveBudget = ReturnType<typeof computeEffectiveBudgetUncached>;
