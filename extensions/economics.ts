/**
 * Cache economics & budget policy for pi-sawtooth (pure, provider-agnostic).
 * Extracted from index.ts (v5.2 Phase C) so pricing invariants are independently testable.
 */

// Default (env unset) is identical to the shipped 0.15 / 0.11 / 0.20.
// post-prune / hard-gate ratios proportionally so fold logic stays consistent.
// Experiment override (PI_AB_SOFT_BUDGET): scales the soft budget AND the coupled
export const SOFT_OVERRIDE = (() => { const v = Number(process.env.PI_AB_SOFT_BUDGET); return Number.isFinite(v) && v > 0 && v < 1 ? v : null; })();
export const SOFT_BUDGET_RATIO = SOFT_OVERRIDE ?? 0.15;
export const TARGET_POST_PRUNE_RATIO = SOFT_OVERRIDE != null ? SOFT_OVERRIDE * (0.11 / 0.15) : 0.11;
export const HARD_GATE_RATIO = SOFT_OVERRIDE != null ? SOFT_OVERRIDE * (0.20 / 0.15) : 0.20;
export const OVER_BUDGET_GRACE_TURNS = 3;
function formatRatioPctLabel(ratio: number): string {
	return `${Math.round(ratio * 1000) / 10}%`;
}
export const SOFT_PCT_LABEL = formatRatioPctLabel(SOFT_BUDGET_RATIO);
export const HARD_PCT_LABEL = formatRatioPctLabel(HARD_GATE_RATIO);
export const CACHE_DISCOUNT_RATIO = 0.10; // Conservative c = cache_read / uncached price ratio (0.05-0.10 across frontier APIs)

export interface ModelCostLike {
	id?: string;
	provider?: string;
	api?: string;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

/**
 * Head-snapshot implicit KV caches (Google Gemini / Vertex / Gemini CLI, including
 * OpenAI-compatible proxy wrappers such as OpenRouter / LiteLLM serving Gemini IDs):
 * Live provider billing shows ANY mutation behind the previous call's prompt head
 * collapses `cacheRead` back to static `system + tools` (~2-3k tokens) rather than
 * partial-matching Longest-Common-Prefix (LCP) up to the edit offset. Every edit
 * therefore rebuilds the ENTIRE remaining dynamic transcript (`totalToks - netSaved`),
 * making single-entry `[id,id]` tail trims and warm below-budget nibbles net-negative.
 */
export function isHeadSnapshotCacheModel(model?: ModelCostLike | null): boolean {
	const p = (model?.provider ?? "").toLowerCase();
	const a = (model?.api ?? "").toLowerCase();
	const id = (model?.id ?? "").toLowerCase();
	return p.startsWith("google") || a.startsWith("google") || id.includes("gemini");
}

/**
 * Implicit prefix-cache providers (Gemini, Qwen/DashScope, OpenAI-compatible automatic caching)
 * bill cache misses at 1.0x input with NO cache-write surcharge. Cost tables may still carry a
 * nominal cacheWrite rate (e.g. Qwen4-Max 1.875/M vs 1.5/M input), which must not be mistaken
 * for an explicit write premium (Anthropic 1.25x/2x).
 */
export function isImplicitCacheModel(model?: ModelCostLike | null): boolean {
	if (isHeadSnapshotCacheModel(model)) return true;
	const p = (model?.provider ?? "").toLowerCase();
	const a = (model?.api ?? "").toLowerCase();
	const id = (model?.id ?? "").toLowerCase();
	return (
		p.includes("alibaba") || p.includes("dashscope") || p.includes("openai") ||
		a.includes("openai") || a.includes("dashscope") ||
		id.includes("qwen") || id.includes("gpt-") || id.includes("o1") || id.includes("o3") || id.includes("o4")
	);
}

export const DEFAULT_CACHE_PENALTY_FACTOR = (1 - CACHE_DISCOUNT_RATIO) / CACHE_DISCOUNT_RATIO; // 9x at c = 0.10

/**
 * Returns true when the model charges a billed cache-write surcharge (w > 1.0):
 * either it is an explicit-cache model (e.g. Anthropic), or live provider usage
 * reported cacheWrite > 0 on an otherwise implicit-listed model family (e.g.
 * OpenAI 12h extended cache or Gemini Hydrogen billed write tier).
 */
export function hasBilledCacheWrite(
	model?: ModelCostLike | null,
	observedBilledWrite = false,
): boolean {
	const input = model?.cost?.input ?? 0;
	const cacheWrite = model?.cost?.cacheWrite ?? 0;
	if (cacheWrite <= 0 || (input > 0 && cacheWrite <= input)) return false;
	return !isImplicitCacheModel(model) || observedBilledWrite;
}

/**
 * Effective cache-read discount ratio c = w_read / w_bust from live model pricing
 * (e.g. Gemini 4 = 0.05, Qwen4-Max = 0.04 due to 1.25x cacheWrite, GLM-5.3 = 0.186).
 */
export function computeEffectiveCacheDiscount(
	model?: ModelCostLike | null,
	observedBilledWrite = false,
): number {
	const cost = model?.cost;
	const input = cost?.input ?? 0;
	const cacheRead = cost?.cacheRead ?? 0;
	const cacheWrite = cost?.cacheWrite ?? 0;
	const wBust = hasBilledCacheWrite(model, observedBilledWrite) ? cacheWrite : input;
	if (wBust <= 0 || cacheRead <= 0 || cacheRead >= wBust) return CACHE_DISCOUNT_RATIO;
	return Math.max(0.01, Math.min(0.9, cacheRead / wBust));
}

/**
 * Yang et al. Eq. 2 cache-bust penalty multiplier (w_bust - w_read) / w_read,
 * clamped to [1, 30] so extreme discounts (0.02x) still allow true zero-suffix tail trims.
 */
export function computeCachePenaltyFactor(
	model?: ModelCostLike | null,
	observedBilledWrite = false,
): number {
	const cost = model?.cost;
	const input = cost?.input ?? 0;
	const cacheRead = cost?.cacheRead ?? 0;
	const cacheWrite = cost?.cacheWrite ?? 0;
	const wBust = hasBilledCacheWrite(model, observedBilledWrite) ? cacheWrite : input;
	if (wBust <= 0 || cacheRead <= 0) return DEFAULT_CACHE_PENALTY_FACTOR;
	if (cacheRead >= wBust) return 1;
	const raw = (wBust - cacheRead) / cacheRead;
	return Math.round(Math.max(1, Math.min(30, raw)) * 100) / 100;
}

export function computeBreakEvenTurns(
	netSavedTokens: number,
	suffixRebuildTokens: number,
	penaltyFactor = DEFAULT_CACHE_PENALTY_FACTOR,
): number {
	if (netSavedTokens <= 0) return Number.POSITIVE_INFINITY;
	return Math.round(((penaltyFactor * Math.max(0, suffixRebuildTokens)) / netSavedTokens) * 10) / 10;
}

