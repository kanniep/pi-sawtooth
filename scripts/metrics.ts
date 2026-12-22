/**
 * Dec 2026 measurement & evaluation primitives (see MEASUREMENT.md):
 *  1. Exact O(T^2) hindsight-optimal full-sweep DP (LazySweep, arXiv:2612.28038 Thm. 1)
 *     + online LazySweep replay & optimality_gap_pct.
 *  2. Frames cache-spend attribution (arXiv:2612.25352): rewrite_spend_share_pct,
 *     infinite-cache rewrite-vs-eviction miss split, and quadratic engine-latency
 *     proxies (arXiv:2612.28038 Sec. 4 Eq. 4).
 *  3. Deterministic fold-summary identifier-hallucination audit (arXiv:2612.22551).
 */

export interface DeadSegmentStep {
	/** Newly dead (foldable) tokens entering the unswept pool on call t. */
	newDeadTokens: number;
	/** Retained live tokens that must be rewritten if a full sweep runs on call t. */
	liveTokens: number;
}

export interface SweepPricing {
	/** Cached read price ratio r = P_cacheRead / P_input (e.g. 0.05 or 0.10). */
	cacheReadRatio: number;
	/** Write multiplier w = P_cacheWrite / P_input (1.0 implicit, 1.25 Anthropic 5m). */
	cacheWriteMultiplier: number;
}

export interface HindsightSweepResult {
	/** Minimum possible rent + sweep cost (in input-token equivalents) across all full-sweep schedules. */
	optCostTokens: number;
	/** Indices t where the hindsight-optimal schedule sweeps. */
	optSweepTurns: number[];
	/** Cost of never sweeping (pure dead-token cache rent). */
	neverSweepCostTokens: number;
	/** Cost of online parameter-free LazySweep on the exact same trace. */
	lazySweepCostTokens: number;
	/** Turns where online LazySweep swept. */
	lazySweepTurns: number[];
	/** (lazySweepCost / optCost - 1) * 100. */
	lazySweepOptimalityGapPct: number;
}

/**
 * Computes exact O(T^2) hindsight-optimal full-sweep schedule + online LazySweep comparison.
 * Cost model (arXiv:2612.28038 Sec. 3.1-3.4, full sweeps):
 *  - Each unswept dead segment g_i incurs rent r * g_i on every call t >= i until swept.
 *  - Sweeping on call t clears all dead segments i <= t (avoiding their rent on call t and later)
 *    and pays recompute price K_t = (w - r) * liveTokens[t].
 *  - Fixed irreducible cost of live tokens is identical across all schedules and omitted.
 */
export function computeHindsightOptimalFullSweepDP(
	steps: readonly DeadSegmentStep[],
	pricing: SweepPricing,
): HindsightSweepResult {
	const T = steps.length;
	if (T === 0) {
		return {
			optCostTokens: 0,
			optSweepTurns: [],
			neverSweepCostTokens: 0,
			lazySweepCostTokens: 0,
			lazySweepTurns: [],
			lazySweepOptimalityGapPct: 0,
		};
	}

	const r = Math.max(0.001, Math.min(1, pricing.cacheReadRatio));
	const w = Math.max(1.0, pricing.cacheWriteMultiplier);
	const rewriteRate = Math.max(0, w - r);

	// Prefix sums for O(1) rent of dead segments arriving in [a, b] held through end-of-interval.
	// If last sweep was at s (sweeping 0..s) and next sweep is at t (sweeping s+1..t),
	// dead token g_i (for s < i < t) pays rent on calls i, i+1, ..., t-1 -> (t - i) calls.
	// After the final sweep at s (or s = -1 if never swept), dead token g_i (i > s) pays rent on i..T-1 -> (T - i) calls.
	const prefG = new Array<number>(T + 1).fill(0);
	const prefIG = new Array<number>(T + 1).fill(0);
	for (let i = 0; i < T; i++) {
		const g = Math.max(0, steps[i]!.newDeadTokens);
		prefG[i + 1] = prefG[i]! + g;
		prefIG[i + 1] = prefIG[i]! + i * g;
	}

	const intervalRent = (fromIdx: number, untilExclusive: number): number => {
		if (fromIdx >= untilExclusive) return 0;
		const sumG = prefG[untilExclusive]! - prefG[fromIdx]!;
		const sumIG = prefIG[untilExclusive]! - prefIG[fromIdx]!;
		return r * (untilExclusive * sumG - sumIG);
	};

	const neverSweepCostTokens = intervalRent(0, T);

	// dp[t] = min cost over calls 0..t given that a sweep occurs at call t.
	const dp = new Array<number>(T).fill(Number.POSITIVE_INFINITY);
	const parent = new Array<number>(T).fill(-1);
	for (let t = 0; t < T; t++) {
		const K = rewriteRate * Math.max(0, steps[t]!.liveTokens);
		// Option 1: t is the first sweep.
		let best = intervalRent(0, t) + K;
		let bestPrev = -1;
		// Option 2: previous sweep at s < t.
		for (let s = 0; s < t; s++) {
			const cand = dp[s]! + intervalRent(s + 1, t) + K;
			if (cand < best) {
				best = cand;
				bestPrev = s;
			}
		}
		dp[t] = best;
		parent[t] = bestPrev;
	}

	let optCostTokens = neverSweepCostTokens;
	let bestLast = -1;
	for (let s = 0; s < T; s++) {
		const total = dp[s]! + intervalRent(s + 1, T);
		if (total < optCostTokens) {
			optCostTokens = total;
			bestLast = s;
		}
	}

	const optSweepTurns: number[] = [];
	for (let cur = bestLast; cur >= 0; cur = parent[cur]!) {
		optSweepTurns.push(cur);
	}
	optSweepTurns.reverse();

	// Online LazySweep (full-sweep mode) replay on the exact same trace.
	let unsweptDead = 0;
	let paidRentAcc = 0;
	let lazySweepCostTokens = 0;
	const lazySweepTurns: number[] = [];
	for (let t = 0; t < T; t++) {
		unsweptDead += Math.max(0, steps[t]!.newDeadTokens);
		const dueNow = r * unsweptDead;
		const K = rewriteRate * Math.max(0, steps[t]!.liveTokens);
		if (unsweptDead > 0 && paidRentAcc + dueNow >= K) {
			lazySweepCostTokens += K;
			lazySweepTurns.push(t);
			unsweptDead = 0;
			paidRentAcc = 0;
		} else {
			lazySweepCostTokens += dueNow;
			paidRentAcc += dueNow;
		}
	}

	const lazySweepOptimalityGapPct =
		optCostTokens > 0 ? Math.round(((lazySweepCostTokens / optCostTokens) - 1) * 10_000) / 100 : 0;

	return {
		optCostTokens,
		optSweepTurns,
		neverSweepCostTokens,
		lazySweepCostTokens,
		lazySweepTurns,
		lazySweepOptimalityGapPct,
	};
}

export interface CallCacheSample {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	thinking?: number;
	/** Optional explicit USD split from provider usage.cost. */
	costInputUsd?: number;
	costCacheReadUsd?: number;
	costCacheWriteUsd?: number;
	/** Optional infinite-cache oracle expectation for warm prefix reuse on this call. */
	expectedWarmPrefixTokens?: number;
	/** True if the client intentionally mutated prefix before this call (fold/sweep). */
	prefixMutatedByClient?: boolean;
}

export interface FramesCacheAttribution {
	calls: number;
	totalPromptTokens: number;
	totalCacheReadTokens: number;
	totalUncachedTokens: number;
	totalOutputTokens: number;
	totalThinkingTokens: number;
	tokenCacheHitPct: number | null;
	/** Share of input dollar spend going to uncached input + cacheWrite (Frames 2612.25352). */
	rewriteSpendSharePct: number | null;
	/** Quadratic prefill work proxy: sum u_t * (c_t + u_t / 2) (arXiv:2612.28038 Eq. 4). */
	prefillQuadWork: number;
	/** Decode KV-bandwidth proxy: sum (c_t + u_t) * o_t (arXiv:2612.28038 Eq. 4). */
	decodeKvArea: number;
	/** Infinite-cache LCP oracle split (populated when expectedWarmPrefixTokens is provided). */
	deltaNewTokens: number;
	missRewriteTokens: number;
	missEvictionTokens: number;
}

export function computeFramesCacheAttribution(
	calls: readonly CallCacheSample[],
	fallbackPricing: SweepPricing = { cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0 },
): FramesCacheAttribution {
	let totalPromptTokens = 0;
	let totalCacheReadTokens = 0;
	let totalUncachedTokens = 0;
	let totalOutputTokens = 0;
	let totalThinkingTokens = 0;
	let rewriteSpend = 0;
	let totalInputSpend = 0;
	let prefillQuadWork = 0;
	let decodeKvArea = 0;
	let deltaNewTokens = 0;
	let missRewriteTokens = 0;
	let missEvictionTokens = 0;

	const r = Math.max(0.001, fallbackPricing.cacheReadRatio);
	const w = Math.max(1.0, fallbackPricing.cacheWriteMultiplier);

	for (const call of calls) {
		const inp = Math.max(0, call.input);
		const cr = Math.max(0, call.cacheRead);
		const cw = Math.max(0, call.cacheWrite);
		const out = Math.max(0, call.output);
		const th = Math.max(0, call.thinking ?? 0);
		const u = inp + cw;
		const prompt = u + cr;

		totalPromptTokens += prompt;
		totalCacheReadTokens += cr;
		totalUncachedTokens += u;
		totalOutputTokens += out;
		totalThinkingTokens += th;

		prefillQuadWork += u * (cr + u / 2);
		decodeKvArea += prompt * (out + th);

		const hasUsd =
			call.costInputUsd !== undefined ||
			call.costCacheReadUsd !== undefined ||
			call.costCacheWriteUsd !== undefined;
		if (hasUsd) {
			const cIn = Math.max(0, call.costInputUsd ?? 0);
			const cCr = Math.max(0, call.costCacheReadUsd ?? 0);
			const cCw = Math.max(0, call.costCacheWriteUsd ?? 0);
			rewriteSpend += cIn + cCw;
			totalInputSpend += cIn + cCw + cCr;
		} else {
			const rw = inp + w * cw;
			rewriteSpend += rw;
			totalInputSpend += rw + r * cr;
		}

		if (call.expectedWarmPrefixTokens !== undefined) {
			const expectedWarm = Math.max(0, Math.min(prompt, call.expectedWarmPrefixTokens));
			const missedWarm = Math.max(0, expectedWarm - cr);
			const newDelta = Math.max(0, u - missedWarm);
			deltaNewTokens += newDelta;
			if (call.prefixMutatedByClient) {
				missRewriteTokens += missedWarm;
			} else {
				missEvictionTokens += missedWarm;
			}
		}
	}

	return {
		calls: calls.length,
		totalPromptTokens,
		totalCacheReadTokens,
		totalUncachedTokens,
		totalOutputTokens,
		totalThinkingTokens,
		tokenCacheHitPct: totalPromptTokens > 0 ? Math.round((totalCacheReadTokens / totalPromptTokens) * 1000) / 10 : null,
		rewriteSpendSharePct: totalInputSpend > 0 ? Math.round((rewriteSpend / totalInputSpend) * 1000) / 10 : null,
		prefillQuadWork: Math.round(prefillQuadWork),
		decodeKvArea: Math.round(decodeKvArea),
		deltaNewTokens,
		missRewriteTokens,
		missEvictionTokens,
	};
}

export interface IdentifierAuditResult {
	totalIdentifiers: number;
	groundedCount: number;
	hallucinatedIdentifiers: string[];
	hallucinationRatePct: number;
}

const PATH_IDENT_RE = /(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,6}/g;
const SYMBOL_IDENT_RE = /\b(?:[a-z]+[A-Z][a-zA-Z0-9]*|[a-zA-Z][a-zA-Z0-9]*_[a-zA-Z0-9_]+)\b/g;
const FLAG_IDENT_RE = /(?:^|[\s("'`\[])(--[a-z][a-z0-9-]{2,})\b/g;

export function extractCodeIdentifiers(text: string): string[] {
	const found = new Set<string>();
	const withoutPaths = text.replace(PATH_IDENT_RE, (m) => {
		found.add(m);
		return " ";
	});
	for (const m of withoutPaths.matchAll(SYMBOL_IDENT_RE)) {
		if (m[0]!.length >= 5) found.add(m[0]!);
	}
	for (const m of withoutPaths.matchAll(FLAG_IDENT_RE)) {
		if (m[1]) found.add(m[1]);
	}
	return Array.from(found).sort();
}

/**
 * Deterministic evidence-retention audit (Sokolov, arXiv:2612.22551):
 * Checks whether every code-like path, camelCase/snake_case symbol, or CLI flag
 * cited in a compaction summary actually appeared in the archived raw span.
 */
export function auditSummaryIdentifierHallucinations(
	summaryText: string,
	sourceText: string,
): IdentifierAuditResult {
	const idents = extractCodeIdentifiers(summaryText);
	if (idents.length === 0) {
		return { totalIdentifiers: 0, groundedCount: 0, hallucinatedIdentifiers: [], hallucinationRatePct: 0 };
	}
	const hallucinated: string[] = [];
	for (const id of idents) {
		if (!sourceText.includes(id)) hallucinated.push(id);
	}
	const groundedCount = idents.length - hallucinated.length;
	return {
		totalIdentifiers: idents.length,
		groundedCount,
		hallucinatedIdentifiers: hallucinated,
		hallucinationRatePct: Math.round((hallucinated.length / idents.length) * 1000) / 10,
	};
}
