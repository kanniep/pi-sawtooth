/**
 * Cache-aware resource meter, usage accounting, and shared lightweight types.
 */

import type { Usage } from "@earendil-works/pi-ai";
import { SOFT_BUDGET_RATIO, HARD_GATE_RATIO, TARGET_POST_PRUNE_RATIO, OVER_BUDGET_GRACE_TURNS, SOFT_PCT_LABEL } from "./economics.ts";

export type AutoCompactionMode = "off" | "overflow" | "on";

export interface SawtoothMeta {
	startedAt: number;
	turn: number;
	transcriptEdits: number;
	transcriptReverts: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	costUsd: number;
	lastContextTokens: number;
	lastCacheReadTokens: number;
	lastCacheWriteTokens: number;
	lastUncachedInputTokens: number;
	contextEstimate: number | null;
	contextWindow: number | null;
	lastEditDeltaPercent: number | null;
	sourceWatermark: number;
	nextEntryId: number;
	editedPending: boolean;
	/** Per-entry recall counts (access-frequency signal; pinned at >=2). */
	recallCounts?: Record<string, number>;
}

export interface TranscriptEditEvent {
	mode: "append" | "rewrite";
	ranges: Array<[number, number]>;
	itemsBefore: number;
	itemsAfter: number;
	tokensBefore: number | null;
	tokensAfterEst: number | null;
	addedImages: number;
}

export interface TranscriptRevertEvent {
	reason: string;
	itemsRestored: number;
}

export function createInitialMeta(contextWindow: number | null = null, nowMs = Date.now()): SawtoothMeta {
	return {
		startedAt: nowMs,
		turn: 0,
		transcriptEdits: 0,
		transcriptReverts: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		costUsd: 0,
		lastContextTokens: 0,
		lastCacheReadTokens: 0,
		lastCacheWriteTokens: 0,
		lastUncachedInputTokens: 0,
		contextEstimate: null,
		contextWindow,
		lastEditDeltaPercent: null,
		sourceWatermark: 0,
		nextEntryId: 0,
		editedPending: false,
		recallCounts: {},
	};
}

export function recordTurnUsage(meta: SawtoothMeta, usage: Usage | undefined, contextWindow: number | null): void {
	meta.turn += 1;
	if (contextWindow && contextWindow > 0) meta.contextWindow = contextWindow;
	if (!usage) return;

	const uncached = Math.max(0, Math.round(usage.input || 0));
	const cacheRead = Math.max(0, Math.round(usage.cacheRead || 0));
	const cacheWrite = Math.max(0, Math.round(usage.cacheWrite || 0));
	const output = Math.max(0, Math.round(usage.output || 0));
	const prompt = uncached + cacheRead + cacheWrite;

	meta.inputTokens += prompt;
	meta.cacheReadTokens += cacheRead;
	meta.cacheWriteTokens += cacheWrite;
	meta.outputTokens += output;
	meta.lastContextTokens = prompt;
	meta.lastCacheReadTokens = cacheRead;
	meta.lastCacheWriteTokens = cacheWrite;
	meta.lastUncachedInputTokens = uncached;
	meta.contextEstimate = null;

	const cost = usage.cost?.total;
	if (typeof cost === "number" && Number.isFinite(cost)) {
		meta.costUsd = Math.round((meta.costUsd + cost) * 1_000_000) / 1_000_000;
	}
}

/** Format an integer with comma grouping using deterministic en-US style (for TUI display). */
export function formatInt(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

/** Format a compact token count (e.g. 950, 18.4k, 50k, 1M, 1.05M) for LLM-facing meter. */
export function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, "")}M`;
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
	}
	return String(Math.round(tokens));
}

/**
 * Format the compact one-line `[m]` meter sent to the model (~20 tokens).
 * Exposes cache read (r), cache write (w), and uncached (u) split without redundant zeros.
 */
export function formatStatusLine(meta: SawtoothMeta, nowMs = Date.now()): string {
	const mins = Math.max(0, (nowMs - meta.startedAt) / 60_000);
	const isEst = meta.contextEstimate !== null;
	const ctx = isEst ? meta.contextEstimate! : meta.lastContextTokens;
	const win = meta.contextWindow ? `/${formatCompactTokens(meta.contextWindow)}` : "";

	let cache = "";
	if (meta.lastCacheReadTokens > 0 || meta.lastCacheWriteTokens > 0) {
		const parts = [`r${formatCompactTokens(meta.lastCacheReadTokens)}`];
		if (meta.lastCacheWriteTokens > 0) parts.push(`w${formatCompactTokens(meta.lastCacheWriteTokens)}`);
		if (meta.lastUncachedInputTokens > 0) parts.push(`u${formatCompactTokens(meta.lastUncachedInputTokens)}`);
		cache = ` (${parts.join(" ")})`;
	}

	const cost = meta.costUsd > 0 ? ` $${meta.costUsd.toFixed(meta.costUsd >= 10 ? 2 : 3)}` : "";
	return `[m] t${meta.turn} ctx ${isEst ? "~" : ""}${formatCompactTokens(ctx)}${win}${cache} tot ${formatCompactTokens(meta.inputTokens)}/${formatCompactTokens(meta.outputTokens)}${cost} ${mins.toFixed(1)}m`;
}

/**
 * Format the complete, full-precision meter line for TUI/human display (zero LLM tokens).
 * Never abbreviates numbers or omits zero cache_read/cache_write/uncached/cost fields.
 */
export function formatFullMeterLine(meta: SawtoothMeta, nowMs = Date.now()): string {
	const mins = Math.max(0, (nowMs - meta.startedAt) / 60_000);
	const isEst = meta.contextEstimate !== null;
	const ctx = isEst ? meta.contextEstimate! : meta.lastContextTokens;
	const win = meta.contextWindow ? `/${formatInt(meta.contextWindow)}` : "";
	const ratio = getContextFillRatio(meta);
	const pct = formatFillPercent(ratio);
	const pctPart = pct ? ` [${pct}]` : "";
	const turnHitPct = meta.lastContextTokens > 0 ? Math.round((meta.lastCacheReadTokens / meta.lastContextTokens) * 100) : 0;
	const totalUncached = Math.max(0, meta.inputTokens - meta.cacheReadTokens - meta.cacheWriteTokens);
	const totalHitPct = meta.inputTokens > 0 ? Math.round((meta.cacheReadTokens / meta.inputTokens) * 100) : 0;
	const costStr = `$${meta.costUsd.toFixed(meta.costUsd >= 10 ? 2 : 3)}`;

	return (
		`turn ${meta.turn}` +
		` | ctx ${isEst ? "~" : ""}${formatInt(ctx)}${win}${pctPart}` +
		` (cache_read ${formatInt(meta.lastCacheReadTokens)} [${turnHitPct}%], cache_write ${formatInt(meta.lastCacheWriteTokens)}, uncached ${formatInt(meta.lastUncachedInputTokens)})` +
		` | total in ${formatInt(meta.inputTokens)}` +
		` (cache_read ${formatInt(meta.cacheReadTokens)} [${totalHitPct}%], cache_write ${formatInt(meta.cacheWriteTokens)}, uncached ${formatInt(totalUncached)})` +
		` out ${formatInt(meta.outputTokens)}` +
		` | ${costStr}` +
		` | ${mins.toFixed(1)}m`
	);
}

export function getContextFillRatio(meta: SawtoothMeta): number | null {
	if (!meta.contextWindow || meta.contextWindow <= 0) return null;
	return Math.max(0, Math.min(1, (meta.contextEstimate ?? meta.lastContextTokens) / meta.contextWindow));
}

export function formatFillPercent(ratio: number | null): string | null {
	if (ratio === null) return null;
	const pct = Math.max(0, Math.min(100, ratio * 100));
	if (pct === 0) return "0%";
	return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

const SUB_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;

export function buildMeterBar(ratio: number | null, width = 14): string {
	const w = Math.max(4, width);
	if (ratio === null || ratio <= 0) return "░".repeat(w);
	const eighths = Math.max(1, Math.round(Math.min(1, ratio) * w * 8));
	const full = Math.min(w, Math.floor(eighths / 8));
	const rem = full < w ? eighths % 8 : 0;
	const partial = rem > 0 ? SUB_BLOCKS[rem]! : "";
	return "█".repeat(full) + partial + "░".repeat(Math.max(0, w - full - (partial ? 1 : 0)));
}

export interface FormatMeterOptions {
	idSpan?: [number, number] | null;
	landmarks?: string;
	suggestedCallArg?: string;
	suggestedSpan?: [number, number] | null;
	turnsOverSoftBudget?: number;
	nudge?: boolean;
	escalationNote?: string;
	/** Optional stale durable-memory count; decorates an already-emitted over-budget suggestion (0 new injection events). */
	staleMemoryCount?: number;
	/** Optional EOQ/ski-rental effective soft budget in tokens (defaults to SOFT_BUDGET_RATIO * contextWindow). */
	effectiveBudgetTokens?: number;
	/** Optional EOQ hard ceiling in tokens (defaults to HARD_GATE_RATIO * contextWindow). */
	effectiveHardGateTokens?: number;
	/** Optional EOQ target post-prune context in tokens (defaults to TARGET_POST_PRUNE_RATIO * contextWindow). */
	effectiveTargetTokens?: number;
	/** Force over-soft state when online ski-rental trigger fires below static threshold. */
	forceOverSoft?: boolean;
	/** Sensor: successful edits not yet verified (appends ` !unverified`; 0 tokens when false). */
	unverifiedEdits?: boolean;
	/** Sensor: consecutive identical tool-error streak (appends ` !err×N` only when >= 2). */
	consecutiveSameError?: number;
}
export function formatMeterWithFill(meta: SawtoothMeta, opts?: FormatMeterOptions | string): string {
	const resolved: FormatMeterOptions =
		typeof opts === "string" ? { nudge: true } : (opts ?? {});
	let line = formatStatusLine(meta);
	if (resolved.idSpan) {
		line = line.replace(/^(\[m\] t\d+)/, `$1 #${resolved.idSpan[0]}..${resolved.idSpan[1]}`);
	}
	// Sensors append only when tripped — healthy turns stay byte-identical (0 extra tokens).
	if (resolved.unverifiedEdits) line += " !unverified";
	if ((resolved.consecutiveSameError ?? 0) >= 2) line += ` !err×${resolved.consecutiveSameError}`;
	const ratio = getContextFillRatio(meta);
	const pct = formatFillPercent(ratio);
	if (!pct || !meta.contextWindow || meta.contextWindow <= 0) return line;

	const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
	const budTok = resolved.effectiveBudgetTokens ?? Math.round(meta.contextWindow * SOFT_BUDGET_RATIO);
	const hardTok = resolved.effectiveHardGateTokens ?? Math.round(meta.contextWindow * HARD_GATE_RATIO);
	const targetTok = resolved.effectiveTargetTokens ?? Math.round(meta.contextWindow * TARGET_POST_PRUNE_RATIO);
	const overSoft = Boolean(resolved.forceOverSoft) || (ctxTok >= budTok);
	const overHardCeiling = ctxTok >= hardTok;
	const turnsOver = resolved.turnsOverSoftBudget ?? (overSoft ? 1 : 0);
	const gateActive = overHardCeiling || (overSoft && turnsOver >= OVER_BUDGET_GRACE_TURNS);
	const remainingGrace = Math.max(0, OVER_BUDGET_GRACE_TURNS - turnsOver);

	const budStr = formatCompactTokens(budTok);
	const winStr = formatCompactTokens(meta.contextWindow);
	const excessTok = Math.max(0, ctxTok - targetTok);
	const gateNote = gateActive
		? "; CURATE GATE"
		: overSoft
			? `; curate in ${remainingGrace}t`
			: "";
	const bang = gateActive ? "!!" : overSoft ? "!" : "";

	line = line.replace(
		/ctx ([~\d.kM]+)\/[\d.kM]+/,
		`ctx $1/${budStr}-bud (${pct} of ${winStr}${gateNote})${bang}`,
	);

	if (!overSoft || !resolved.nudge) return line;
	const callArg =
		resolved.suggestedCallArg ??
		(resolved.suggestedSpan
			? `{replaces:[${resolved.suggestedSpan[0]}, ${resolved.suggestedSpan[1]}], summary:"..."}`
			: '{replaces:[start, end], summary:"..."}');
	const suffix = resolved.landmarks ? ` (${resolved.landmarks})` : "";
	const shaveStr = formatCompactTokens(excessTok);
	const esc = resolved.escalationNote ? "\n" + resolved.escalationNote : "";
	const staleHint =
		resolved.staleMemoryCount && resolved.staleMemoryCount > 0
			? `; optional: ${resolved.staleMemoryCount} stale mem via memoryAction`
			: "";
	if (gateActive) {
		return `${line}\n[m] CURATE GATE (target <${SOFT_PCT_LABEL}, shave ~${shaveStr})${suffix}: NON-CURATING CALLS PAUSED — prepend await tools.compact_context(${callArg}) to your next codemode work call (0 extra turns; do not spend a standalone fold turn)${staleHint}${esc}`;
	}
	const softFloorTok = Math.round(meta.contextWindow * SOFT_BUDGET_RATIO);
	const overLabel =
		ctxTok >= budTok
			? ctxTok >= softFloorTok
				? `OVER ${SOFT_PCT_LABEL}`
				: `OVER ${((budTok / Math.max(1, meta.contextWindow)) * 100).toFixed(1)}%`
			: ctxTok >= softFloorTok
				? `OVER ${SOFT_PCT_LABEL} (ski-rental)`
				: "SKI-RENTAL";
	return `${line}\n[m] ${overLabel} (shave ~${shaveStr}; gate in ${remainingGrace}t)${suffix}: prepend await tools.compact_context(${callArg}) to your next codemode work call (0 extra turns; avoid standalone fold turns)${staleHint}${esc}`;
}
