/**
 * pi-sawtooth — Cache-optimal self-managed working memory for standard Pi.
 *
 * Synthesizes findings from:
 * - FreeHand (Microsoft, arXiv:2612.02442): mutable append-only transcript + [m] meter
 *   with two optimal curation modes: tail-surgical pruning & sawtooth milestone folds.
 * - Context Language Models / CLM (Meta/MIT/UW, arXiv:2609.37725): visible turn IDs,
 *   budget-denominated meter, shrink gate, and prefix-cache suffix awareness.
 * - Context Has a Price (Yang et al., arXiv:2611.22238): prefix-cache break-even law
 *   R* = ((1 - c) * S_after) / (c * B_net) and 4 actionable summary anchors to stop
 *   1.5-3.0x file/command re-acquisition loops.
 * - CADOC (Yao et al., arXiv:2609.37012) & ACM (CMU/Meta, arXiv:2607.23809): batch
 *   pending replacements up to the protected Hot Tail once the cache frontier breaks,
 *   plus lossless on-demand recall of archived raw entries by ID.
 * - AgentFold (ICLR 2026, arXiv:2510.24699) & TokenPilot (arXiv:2606.17016):
 *   multi-scale summary consolidation and byte-identical prompt prefixes.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type TurnEndEvent,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
import { Type } from "typebox";
import {
	createInitialMeta,
	formatCompactTokens,
	formatFillPercent,
	formatFullMeterLine,
	formatStatusLine,
	type SawtoothMeta,
	getContextFillRatio,
	recordTurnUsage,
	type TranscriptEditEvent,
	type TranscriptRevertEvent,
} from "./meter.ts";
import { parseGitStatus, renderSawtoothFooter, type FooterGitStatus, type FooterPaint } from "./footer.ts";
import { isMutatingShellCommand, LivelockProgressMonitor } from "./livelock.ts";
import { formatSessionDate, installCodemodeSectionCompactor } from "./prompt-hygiene.ts";
import {
	hasNativeBranchEdits,
	NATIVE_METER_CUSTOM_TYPE,
	NativeSessionBridge,
} from "./session-bridge.ts";
import {
	buildStructuralStub,
	STRUCTURAL_OUTLIER_CHARS,
	STRUCTURAL_STUB_MIN_CHARS,
} from "./structural-stub.ts";
import {
	type ActiveEntry,
	type CompactionPatchInput,
	hasLegacyShadowEdits,
	IMAGE_TOKENS_EST,
	TranscriptManager,
} from "./transcript.ts";
import {
	computeEoqSoftBudget,
	enrichSummaryWithFolioL2,
	estimateLandingTokens,
	extractFolioL2Manifest,
	findUnverifiedSummaryPaths,
	reduceBulkyShellOutput,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
} from "./v3-mechanisms.ts";
import {
	appendLedgerEntries,
	collectRepoSnapshot,
	compileHandoffPacket,
	computeFileProvenance,
	entryToBlock,
	evaluateSessionResetSignal,
	type LedgerEntry,
	type LedgerEntryInput,
	parseLedger,
	readHandoffPacket,
	type ResetCommand,
	resolveLedgerPath,
	sanitizeHandoffState,
	searchLedger,
	serializeLedger,
	truncateHandoffLine,
	verifyLedgerEntry,
	writeHandoffPacket,
} from "./project-ledger.ts";
import {
	extractRepoFileTokens,
	ProjectRecordStore,
	resolveProjectStorageDir,
	sanitizeForIndex,
	tokenizeCodeQuery,
} from "./project-record.ts";
import {
	applyHsaEmptyWrapper,
	computeAdaptiveMinBatchTokens,
	computeHotStartIndex,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	getMessageFingerprint,
	isShellErrorOutput,
	normalizeRepoPath,
	OwnCacheLcpMeter,
	VirtualPagingEngine,
} from "./v4-paging.ts";

export {
	appendLedgerEntries,
	applyHsaEmptyWrapper,
	buildStructuralStub,
	collectRepoSnapshot,
	compileHandoffPacket,
	computeAdaptiveMinBatchTokens,
	computeFileProvenance,
	computeEoqSoftBudget,
	computeHotStartIndex,
	enrichSummaryWithFolioL2,
	estimateLandingTokens,
	entryToBlock,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	evaluateSessionResetSignal,
	extractFolioL2Manifest,
	extractRepoFileTokens,
	findUnverifiedSummaryPaths,
	getMessageFingerprint,
	hasNativeBranchEdits,
	isMutatingShellCommand,
	LivelockProgressMonitor,
	NativeSessionBridge,
	normalizeRepoPath,
	OwnCacheLcpMeter,
	parseLedger,
	ProjectRecordStore,
	readHandoffPacket,
	reduceBulkyShellOutput,
	resolveLedgerPath,
	resolveProjectStorageDir,
	sanitizeForIndex,
	sanitizeHandoffState,
	searchLedger,
	serializeLedger,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
	STRUCTURAL_OUTLIER_CHARS,
	STRUCTURAL_STUB_MIN_CHARS,
	tokenizeCodeQuery,
	verifyLedgerEntry,
	VirtualPagingEngine,
	writeHandoffPacket,
};

const EDIT_ENTRY_TYPE = "sawtooth-edit";
const REVERT_ENTRY_TYPE = "sawtooth-revert";

// Experiment override (PI_AB_SOFT_BUDGET): scales the soft budget AND the coupled
// post-prune / hard-gate ratios proportionally so fold logic stays consistent.
// Default (env unset) is identical to the shipped 0.15 / 0.11 / 0.20.
const SOFT_OVERRIDE = (() => { const v = Number(process.env.PI_AB_SOFT_BUDGET); return Number.isFinite(v) && v > 0 && v < 1 ? v : null; })();
const EXPECTED_TURNS = (() => { const v = Number(process.env.PI_SAWTOOTH_EXPECTED_TURNS); return Number.isFinite(v) && v > 0 ? Math.round(v) : null; })();
const TELEMETRY_PATH = process.env.PI_SAWTOOTH_TELEMETRY?.trim() || null;
export const SOFT_BUDGET_RATIO = SOFT_OVERRIDE ?? 0.15;
export const TARGET_POST_PRUNE_RATIO = SOFT_OVERRIDE != null ? SOFT_OVERRIDE * (0.11 / 0.15) : 0.11;
export const HARD_GATE_RATIO = SOFT_OVERRIDE != null ? SOFT_OVERRIDE * (0.20 / 0.15) : 0.20;
export const OVER_BUDGET_GRACE_TURNS = 3;

function formatRatioPctLabel(ratio: number): string {
	return `${Math.round(ratio * 1000) / 10}%`;
}
const SOFT_PCT_LABEL = formatRatioPctLabel(SOFT_BUDGET_RATIO);
const HARD_PCT_LABEL = formatRatioPctLabel(HARD_GATE_RATIO);

const PROTECTED_TAIL_CHARS = 96_000; // ~24k tokens Hot Tail (CADOC T_hot) kept raw & untouched
const MIN_PROTECTED_TAIL_ENTRIES = 6;
const MAX_PRESERVED_SUMMARY_TOKENS = 18_000; // AgentFold multi-scale rollup cap for stacked summaries
const CACHE_DISCOUNT_RATIO = 0.10; // Conservative c = cache_read / uncached price ratio (0.05-0.10 across frontier APIs)
const MAX_TAIL_SURGICAL_BREAKEVEN_TURNS = 15; // Yang et al. Eq. 2: R* <= 15 turns
const MAX_TAIL_SURGICAL_REBUILD_TOKENS = 38_000; // Max S_after for tail-surgical before sawtooth fold dominates
const POST_EDIT_GRACE_TURNS = 2;
const MAX_CONSECUTIVE_BLOCKED_TURNS = 2;

function getBranchMessages(ctx: ExtensionContext): AgentMessage[] {
	try {
		return ctx.sessionManager.buildSessionProjection().messages.filter((m) => m.role !== "system");
	} catch {
		return [];
	}
}

function getSessionDir(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
	const dir = join(getAgentDir(), "pi-sawtooth", "sessions", safe);
	if (!existsSync(dir)) {
		// One-time migration from the legacy pi-freehand-memory data dir (atomic dir rename).
		const legacy = join(getAgentDir(), "freehand-memory", "sessions", safe);
		if (existsSync(legacy)) {
			mkdirSync(dirname(dir), { recursive: true });
			try {
				renameSync(legacy, dir);
			} catch {
				// concurrent migration or cross-device move; fall through to a fresh dir
			}
		}
	}
	return dir;
}

function entryTextPreview(entry: ActiveEntry): { text: string; chars: number } {
	const raw = entry.record.content;
	if (typeof raw === "string") return { text: raw, chars: raw.length };
	if (Array.isArray(raw)) {
		const parts: string[] = [];
		let chars = 0;
		for (const b of raw) {
			if (typeof b === "string") {
				parts.push(b);
				chars += b.length;
			} else if (b && typeof b === "object") {
				const obj = b as Record<string, unknown>;
				if (obj.type === "image") {
					// Match transcript.ts IMAGE_TOKENS_EST (1,500 tok ≈ 6,000 chars); never count raw base64 bytes.
					chars += IMAGE_TOKENS_EST * 4;
				} else if (typeof obj.text === "string") {
					parts.push(obj.text);
					chars += obj.text.length;
				} else {
					chars += JSON.stringify(obj).length;
				}
			}
		}
		return { text: parts.join(" "), chars };
	}
	const s = raw == null ? "" : JSON.stringify(raw);
	return { text: s, chars: s.length };
}

function estimateTokensFromChars(chars: number): number {
	return Math.max(1, Math.round(chars / 4));
}

function snapCutoffBackward(entries: ActiveEntry[], idx: number): number {
	let cutIdx = idx;
	while (cutIdx > 0 && entries[cutIdx]!.message.role === "toolResult") {
		cutIdx -= 1;
	}
	if (cutIdx > 0 && entries[cutIdx]!.message.role === "assistant") {
		const hasCall = (entries[cutIdx]!.message as AssistantMessage).content.some((b) => b.type === "toolCall");
		if (hasCall) cutIdx -= 1;
	}
	return cutIdx;
}

/**
 * Compute the highest index in entries eligible for curation, protecting
 * both >=MIN_PROTECTED_TAIL_ENTRIES recent entries and ~24k tokens of active
 * Hot Tail (capped at 45% of total chars so smaller contexts still expose a prefix).
 */
export function computeSafeCutoffIndex(entries: ActiveEntry[]): number {
	if (entries.length <= 3) return -1;
	const entryChars = entries.map((e) => entryTextPreview(e).chars);
	const totalChars = entryChars.reduce((a, b) => a + b, 0);
	const targetTailChars = Math.min(PROTECTED_TAIL_CHARS, Math.floor(totalChars * 0.45));

	const maxCutIdx = entries.length > 8 ? entries.length - (MIN_PROTECTED_TAIL_ENTRIES + 1) : entries.length - 3;
	let tailChars = 0;
	for (let i = entries.length - 1; i > maxCutIdx; i--) {
		tailChars += entryChars[i]!;
	}
	let cutIdx = maxCutIdx;
	while (cutIdx > 1 && tailChars < targetTailChars) {
		tailChars += entryChars[cutIdx]!;
		cutIdx -= 1;
	}
	return snapCutoffBackward(entries, cutIdx);
}

export function computeSafeCutoffId(entries: ActiveEntry[]): number | null {
	const idx = computeSafeCutoffIndex(entries);
	return idx >= 0 ? entries[idx]!.id : null;
}

export interface SurgicalSubtaskCandidate {
	startId: number;
	endId: number;
	startIdx: number;
	endIdx: number;
	entryCount: number;
	estTokens: number;
	label: string;
}

export interface SurgicalOutputCandidate {
	id: number;
	idx: number;
	estTokens: number;
	superseded?: boolean;
}

export type CurationRegime = "tail-surgical" | "sawtooth-fold";

export interface SurgicalCurationPlan {
	regime: CurationRegime;
	estBreakEvenTurns: number | null;
	outputs: SurgicalOutputCandidate[];
	subtasks: SurgicalSubtaskCandidate[];
	protectedFromId: number | null;
	landmarks: string;
	/** Cache-optimal ready-to-paste argument literal for compact_context(...). */
	suggestedCallArg: string;
}

function isCondensedSummaryEntry(entry: ActiveEntry): boolean {
	if (entry.record.role !== "user") return false;
	const { text, chars } = entryTextPreview(entry);
	const trimmed = text.trimStart();
	if (
		chars < 28_000 &&
		(trimmed.startsWith("[Condensed") ||
			trimmed.startsWith("[Compacted") ||
			trimmed.startsWith("(Session") ||
			trimmed.startsWith("## Session") ||
			trimmed.includes("recall via compact_context"))
	) {
		return true;
	}
	return false;
}

function isAlreadyCondensedSingleSummary(chunk: ActiveEntry[]): boolean {
	return chunk.length === 1 && isCondensedSummaryEntry(chunk[0]!);
}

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

const DEFAULT_CACHE_PENALTY_FACTOR = (1 - CACHE_DISCOUNT_RATIO) / CACHE_DISCOUNT_RATIO; // 9x at c = 0.10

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

/**
 * Cache-optimal two-regime curation planner:
 *
 * 1. Regime 1 ("tail-surgical", FreeHand Fig. 7a/b + Yang et al. Eq. 2 + CADOC Eq. 14):
 *    When bulky stale toolResults or a recent completed subtask sit near the tail
 *    such that suffix rebuild S_after <= 38k tokens and break-even R* <= 15 turns,
 *    prune from that tail point (sweeping any later bulky toolResults into the same
 *    batch at zero extra cache break), keeping the entire earlier prefix 100% cached.
 *
 * 2. Regime 2 ("sawtooth-fold", FreeHand Fig. 6b + CADOC Eq. 14 + CLM + AgentFold):
 *    When bloat is distributed across the prefix so reaching back would invalidate
 *    >38k of suffix anyway (making an early-head single-subtask nibble a cache-bust
 *    trap!), fold the entire uncompacted prefix [foldStart..hotTailCutoff] in one
 *    sawtooth batch (R* ~ 1.5-2.5 turns), keeping leading summaries (<18k tok) cached
 *    and keeping the ~24k Hot Tail verbatim. If stacked leading summaries exceed 18k
 *    tokens across many cycles, roll them into the sawtooth fold (AgentFold).
 */
export function planSurgicalCuration(
	entries: ActiveEntry[],
	excessTokens = 25_000,
	opts?: { penaltyFactor?: number; headSnapshotCache?: boolean; supersededToolCallIds?: ReadonlySet<string> },
): SurgicalCurationPlan {
	const penaltyFactor = opts?.penaltyFactor ?? DEFAULT_CACHE_PENALTY_FACTOR;
	const headSnapshotCache = Boolean(opts?.headSnapshotCache);
	const supersededToolCallIds = opts?.supersededToolCallIds;
	if (entries.length === 0) {
		return {
			regime: "sawtooth-fold",
			estBreakEvenTurns: null,
			outputs: [],
			subtasks: [],
			protectedFromId: null,
			landmarks: "",
			suggestedCallArg: '{replaces:[start, end], summary:"..."}',
		};
	}

	const entryToks = entries.map((e) => estimateTokensFromChars(entryTextPreview(e).chars));
	const totalToks = entryToks.reduce((a, b) => a + b, 0);
	const suffixToksFrom = (startIdx: number): number => {
		let sum = 0;
		for (let i = Math.max(0, startIdx); i < entryToks.length; i++) sum += entryToks[i]!;
		return sum;
	};

	const cutIdx = computeSafeCutoffIndex(entries);
	const curatable = cutIdx >= 0 ? entries.slice(0, cutIdx + 1) : [];
	const protectedFromId = cutIdx >= 0 && cutIdx + 1 < entries.length ? entries[cutIdx + 1]!.id : null;

	// Determine how many leading condensed summaries to preserve vs consolidate (AgentFold cap).
	let preservedPrefixIdx = 0;
	let preservedSummaryToks = 0;
	while (preservedPrefixIdx < curatable.length && isCondensedSummaryEntry(curatable[preservedPrefixIdx]!)) {
		preservedSummaryToks += entryToks[preservedPrefixIdx]!;
		preservedPrefixIdx += 1;
	}
	const foldStartIdx =
		headSnapshotCache || preservedSummaryToks > MAX_PRESERVED_SUMMARY_TOKENS
			? 0
			: Math.min(preservedPrefixIdx, Math.max(0, curatable.length - 1));

	// 1. Bulky outlier toolResults (>=3k tokens / 12k chars) from foldStartIdx up to entries.length - 4
	// (protects the latest 2 tool turns raw while allowing in-place [id,id] Tier 0 stubs near the tail
	// before 24k tokens pile on top of them and blow past R* <= 15t on 19x-24x cache-discount models!).
	const outlierScanLimit = Math.max(curatable.length, entries.length - 4);
	const allBulkyOutputs: SurgicalOutputCandidate[] = [];
	for (let i = foldStartIdx; i < outlierScanLimit; i++) {
		const e = entries[i]!;
		if (e.record.role !== "toolResult") continue;
		const chars = entryTextPreview(e).chars;
		const recTcId = typeof e.record.toolCallId === "string" ? e.record.toolCallId : undefined;
		const msgTcId =
			typeof (e.message as { toolCallId?: unknown } | undefined)?.toolCallId === "string"
				? ((e.message as { toolCallId?: string }).toolCallId as string)
				: undefined;
		const tcId = recTcId ?? msgTcId;
		const superseded = Boolean(tcId && supersededToolCallIds?.has(tcId));
		if (chars >= 12_000 || (superseded && chars >= 4_000)) {
			allBulkyOutputs.push({ id: e.id, idx: i, estTokens: estimateTokensFromChars(chars), superseded });
		}
	}
	const outputs = [...allBulkyOutputs]
		.sort((a, b) => Number(Boolean(b.superseded)) - Number(Boolean(a.superseded)) || b.estTokens - a.estTokens)
		.slice(0, 3);

	// 2. Partition curatable region from foldStartIdx into discrete user-turn / subtask chunks
	const rawChunks: Array<{ entries: ActiveEntry[]; startIdx: number; endIdx: number }> = [];
	let curEntries: ActiveEntry[] = [];
	let curStart = foldStartIdx;
	for (let i = foldStartIdx; i < curatable.length; i++) {
		const e = curatable[i]!;
		const preview = entryTextPreview(e);
		const isRealUserTurn = e.record.role === "user" && !preview.text.trimStart().startsWith("[m] ");
		if (isRealUserTurn && curEntries.length > 0) {
			rawChunks.push({ entries: curEntries, startIdx: curStart, endIdx: i - 1 });
			curEntries = [e];
			curStart = i;
		} else {
			if (curEntries.length === 0) curStart = i;
			curEntries.push(e);
		}
	}
	if (curEntries.length > 0) {
		rawChunks.push({ entries: curEntries, startIdx: curStart, endIdx: curatable.length - 1 });
	}

	const mergedChunks: Array<{ entries: ActiveEntry[]; startIdx: number; endIdx: number }> = [];
	const TARGET_SUBTASK_CHARS = 140_000;
	for (const ch of rawChunks) {
		if (isAlreadyCondensedSingleSummary(ch.entries)) {
			mergedChunks.push(ch);
			continue;
		}
		const chChars = ch.entries.reduce((s, e) => s + entryTextPreview(e).chars, 0);
		const prev = mergedChunks[mergedChunks.length - 1];
		if (prev && !isAlreadyCondensedSingleSummary(prev.entries)) {
			const prevChars = prev.entries.reduce((s, e) => s + entryTextPreview(e).chars, 0);
			if (prevChars < 24_000 && prevChars + chChars <= TARGET_SUBTASK_CHARS) {
				prev.entries.push(...ch.entries);
				prev.endIdx = ch.endIdx;
				continue;
			}
		}
		mergedChunks.push({ entries: [...ch.entries], startIdx: ch.startIdx, endIdx: ch.endIdx });
	}

	const subtasks: SurgicalSubtaskCandidate[] = [];
	for (const ch of mergedChunks) {
		if (isAlreadyCondensedSingleSummary(ch.entries)) continue;
		const endSnapOffset = snapCutoffBackward(ch.entries, ch.entries.length - 1);
		if (endSnapOffset < 0) continue;
		const validSlice = ch.entries.slice(0, endSnapOffset + 1);
		const chars = validSlice.reduce((s, e) => s + entryTextPreview(e).chars, 0);
		if (validSlice.length < 2 && chars < 2_400) continue;
		const firstUser = validSlice.find((e) => e.record.role === "user") ?? validSlice[0]!;
		const label = entryTextPreview(firstUser).text.replace(/\s+/g, " ").trim().slice(0, 22);
		subtasks.push({
			startId: validSlice[0]!.id,
			endId: validSlice[validSlice.length - 1]!.id,
			startIdx: ch.startIdx,
			endIdx: ch.startIdx + endSnapOffset,
			entryCount: validSlice.length,
			estTokens: estimateTokensFromChars(chars),
			label,
		});
	}

	// 3. Evaluate Regime 1 (Tail-Surgical) vs Regime 2 (Sawtooth Batch Fold up to Hot Tail)
	// Note: when stacked leading summaries exceed 18k tokens (AgentFold cap), skip Regime 1 so
	// Regime 2 consolidates the stacked summaries + completed prefix in one multi-scale rollup.
	const needsSummaryRollup = preservedSummaryToks > MAX_PRESERVED_SUMMARY_TOKENS;
	// Tail-surgical must clear >=80% of excessTokens in <=3 outlier outputs (or 1 tail subtask) while
	// keeping >=55% of context cached; otherwise a single Regime 2 sawtooth fold strictly dominates.
	const minSurgicalSave = Math.max(4_800, Math.round(excessTokens * 0.80));
	const minPreservedPrefixRatio = 0.55;

	interface CandidateBatch {
		callArg: string;
		netSaved: number;
		rebuildSuffix: number;
		breakEvenTurns: number;
		preservedPrefix: number;
		supersededCount: number;
	}

	const tailCandidates: CandidateBatch[] = [];

	if (!needsSummaryRollup && !headSnapshotCache) {
		// 3a. Tail-anchored outlier output batches (1-3 bulky dumps): keep >=55% of context cached
		for (const anchor of allBulkyOutputs) {
			const preservedPrefix = totalToks - suffixToksFrom(anchor.idx);
			if (preservedPrefix < totalToks * minPreservedPrefixRatio) continue;
			const swept = allBulkyOutputs
				.filter((o) => o.idx >= anchor.idx)
				.sort((a, b) => a.idx - b.idx)
				.slice(0, 3);
			const grossRemoved = swept.reduce((s, o) => s + o.estTokens, 0);
			const estSummary = swept.length * 120;
			const netSaved = Math.max(0, grossRemoved - estSummary);
			const rebuildSuffix = Math.max(0, suffixToksFrom(anchor.idx) - netSaved);
			const rStar = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
			if (
				netSaved >= minSurgicalSave &&
				rebuildSuffix <= MAX_TAIL_SURGICAL_REBUILD_TOKENS &&
				rStar <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS
			) {
				const fmtOutlier = (o: SurgicalOutputCandidate): string =>
					o.estTokens * 4 >= STRUCTURAL_OUTLIER_CHARS
						? `{replaces:[${o.id}, ${o.id}]}`
						: `{replaces:[${o.id}, ${o.id}], summary:"..."}`;
				const callArg =
					swept.length === 1
						? fmtOutlier(swept[0]!)
						: `{edits:[${swept.map(fmtOutlier).join(", ")}]}`;
				tailCandidates.push({
					callArg,
					netSaved,
					rebuildSuffix,
					breakEvenTurns: rStar,
					preservedPrefix,
					supersededCount: swept.filter((o) => o.superseded).length,
				});
			}
		}

		// 3b. Tail-most single exploratory subtask fold: when the latest completed subtask alone covers
		// >=75% of excessTokens while keeping >=55% of total context cached before it.
		// (If folding would reach back across multiple older subtasks, Regime 2 sawtooth-fold dominates
		// because moving startId earlier adds 0 uncached suffix tokens while freeing all older bloat.)
		const tailSub = subtasks.length >= 2 ? subtasks[subtasks.length - 1] : undefined;
		if (tailSub) {
			const preservedPrefix = totalToks - suffixToksFrom(tailSub.startIdx);
			const endEntry = curatable[curatable.length - 1]!;
			const grossRemoved = suffixToksFrom(tailSub.startIdx) - suffixToksFrom(cutIdx + 1);
			const estSummary = Math.min(1_800, Math.max(300, Math.round(grossRemoved * 0.08)));
			const netSaved = Math.max(0, grossRemoved - estSummary);
			const rebuildSuffix = Math.max(0, suffixToksFrom(cutIdx + 1) + estSummary);
			const rStar = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
			if (
				preservedPrefix >= totalToks * minPreservedPrefixRatio &&
				netSaved >= minSurgicalSave &&
				rebuildSuffix <= MAX_TAIL_SURGICAL_REBUILD_TOKENS &&
				rStar <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS
			) {
				tailCandidates.push({
					callArg: `{replaces:[${tailSub.startId}, ${endEntry.id}], summary:"..."}`,
					netSaved,
					rebuildSuffix,
					breakEvenTurns: rStar,
					preservedPrefix,
					supersededCount: 0,
				});
			}
		}
	}

	tailCandidates.sort(
		(a, b) =>
			(Math.abs(a.breakEvenTurns - b.breakEvenTurns) <= 1 ? b.supersededCount - a.supersededCount : 0) ||
			a.breakEvenTurns - b.breakEvenTurns ||
			b.netSaved - a.netSaved,
	);
	const bestTail = tailCandidates[0];

	let regime: CurationRegime = "sawtooth-fold";
	let suggestedCallArg: string;
	let estBreakEvenTurns: number | null = null;

	if (bestTail) {
		regime = "tail-surgical";
		suggestedCallArg = bestTail.callArg;
		estBreakEvenTurns = bestTail.breakEvenTurns;
	} else if (curatable.length > foldStartIdx) {
		// Regime 2: Sawtooth fold [foldStart..cutIdx] keeping Hot Tail intact (never early-head nibble!)
		const startEntry = curatable[foldStartIdx]!;
		const endEntry = curatable[curatable.length - 1]!;
		const grossRemoved = suffixToksFrom(foldStartIdx) - suffixToksFrom(cutIdx + 1);
		const estSummary = Math.min(2_200, Math.max(400, Math.round(grossRemoved * 0.06)));
		const netSaved = Math.max(1, grossRemoved - estSummary);
		const rebuildSuffix = headSnapshotCache
			? Math.max(0, totalToks - netSaved)
			: suffixToksFrom(cutIdx + 1) + estSummary;
		estBreakEvenTurns = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
		suggestedCallArg = `{replaces:[${startEntry.id}, ${endEntry.id}], summary:"..."}`;
	} else if (outputs.length > 0 && !headSnapshotCache) {
		regime = "tail-surgical";
		suggestedCallArg = `{replaces:[${outputs[0]!.id}, ${outputs[0]!.id}], summary:"..."}`;
	} else {
		suggestedCallArg = '{replaces:[start, end], summary:"..."}';
	}

	const parts: string[] = [`mode: ${regime}${estBreakEvenTurns !== null ? ` (break-even ~${estBreakEvenTurns}t)` : ""}`];
	if (outputs.length > 0) {
		parts.push(
			`outputs: ${outputs.map((o) => `#${o.id}(~${formatCompactTokens(o.estTokens)}${o.superseded ? ",superseded" : ""})`).join(", ")}`,
		);
	}
	if (subtasks.length > 0) {
		parts.push(
			`subtasks: ${subtasks
				.slice(0, 3)
				.map((s) => `[#${s.startId}..#${s.endId} ~${formatCompactTokens(s.estTokens)} "${s.label}"]`)
				.join(", ")}`,
		);
	}
	if (protectedFromId !== null) {
		parts.push(`hot tail >=#${protectedFromId}`);
	}

	return {
		regime,
		estBreakEvenTurns,
		outputs,
		subtasks,
		protectedFromId,
		landmarks: parts.join(" | "),
		suggestedCallArg,
	};
}

export function buildCompactionLandmarks(entries: ActiveEntry[], excessTokens?: number): string {
	return planSurgicalCuration(entries, excessTokens).landmarks;
}

export interface StagedFoldFacts {
	earliestId: number;
	netSavedTokens: number;
	suffixRebuildTokens: number;
	breakEvenTurns: number;
}

/**
 * Break-even facts (Yang et al. Eq. 2) for a staged fold batch against the active entries:
 * the cache-bust cost is the suffix from the earliest edited entry onward, minus what the fold frees.
 */
export function computeStagedFoldFacts(
	entries: ActiveEntry[],
	earliestId: number,
	netSavedTokens: number,
	penaltyFactor = DEFAULT_CACHE_PENALTY_FACTOR,
	opts?: { headSnapshotCache?: boolean },
): StagedFoldFacts {
	const relevantTokens = (opts?.headSnapshotCache ? entries : entries.filter((e) => e.id >= earliestId))
		.reduce((s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars), 0);
	const rebuild = Math.max(0, relevantTokens - netSavedTokens);
	return {
		earliestId,
		netSavedTokens,
		suffixRebuildTokens: rebuild,
		breakEvenTurns: computeBreakEvenTurns(netSavedTokens, rebuild, penaltyFactor),
	};
}

/**
 * Advisory for a below-gate staged fold that fails the tail-surgical break-even law
 * (R* > 15 turns): the fold is accepted, but the model is told a sawtooth fold to the
 * hot tail frees more at the same cache-bust cost. Never fires when the gate is active
 * (over 15%, any shave is acceptable) or when the fold already passes break-even.
 */
export function buildBreakEvenAdvisory(
	facts: StagedFoldFacts,
	alternative: SurgicalCurationPlan | null,
): string | null {
	if (!Number.isFinite(facts.breakEvenTurns)) return null;
	if (facts.breakEvenTurns <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) return null;
	const alt =
		alternative && !alternative.suggestedCallArg.includes("start, end")
			? " A single sawtooth fold to the hot tail frees more at the same cache cost: compact_context(" +
				alternative.suggestedCallArg +
				")"
			: "";
	return (
		"[m] advisory: this fold frees ~" + formatCompactTokens(facts.netSavedTokens) +
		" but rebuilds ~" + formatCompactTokens(facts.suffixRebuildTokens) +
		" of cached suffix (break-even ~" + String(facts.breakEvenTurns) +
		"t > " + String(MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) + "t)." + alt
	);
}

/**
 * Escalation when a gate recovery barely shaved and re-crossed the budget quickly:
 * minimal shaves re-cross within a few turns and each re-crossing fold busts suffix
 * cache — one sawtooth fold (the full suggested span) reaches ~11% and stays there.
 */
export function buildGateEscalationNote(
	lastRecovery: { turn: number; ratioAfter: number } | null,
	currentTurn: number,
): string | null {
	if (!lastRecovery) return null;
	const turnsSince = currentTurn - lastRecovery.turn;
	if (turnsSince < 0 || turnsSince > 6) return null;
	if (lastRecovery.ratioAfter < 0.12) return null;
	return (
		"[m] escalation: the last shave left context at " + Math.round(lastRecovery.ratioAfter * 100) +
		"% and re-crossed within " + String(turnsSince) + "t; each re-crossing fold busts suffix cache. " +
		"One sawtooth fold (the full suggested span) reaches ~11% and breaks even immediately."
	);
}

/**
 * Below-gate opportunistic nudge: folding bulky outputs is cheap even under budget
 * (cached tokens still cost 0.1x each), so offer the planner's tail-surgical batch.
 */
export interface OpportunisticNoteOptions {
	/** True when prefix cache just re-primed (<50% hit) or model switched (w_bust is sunk -> free fold). */
	coldCache?: boolean;
	/** Effective c = w_read / w_bust for human-readable display (default 0.10). */
	cacheDiscount?: number;
}

export function buildOpportunisticNote(
	plan: SurgicalCurationPlan,
	bulkyTotalTokens: number,
	noticeCount = 1,
	opts?: OpportunisticNoteOptions,
): string | null {
	if (plan.suggestedCallArg.includes("start, end")) return null;
	const coldCache = Boolean(opts?.coldCache);
	if (!coldCache && plan.estBreakEvenTurns !== null && plan.estBreakEvenTurns > MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) {
		return null;
	}
	const minBulky = plan.regime === "tail-surgical" ? 6_000 : 12_000;
	if (!coldCache && bulkyTotalTokens < minBulky) return null;
	const discountLabel = (Math.round((opts?.cacheDiscount ?? CACHE_DISCOUNT_RATIO) * 100) / 100).toString() + "x";
	const nag = noticeCount >= 3
		? " (notice #" + String(noticeCount) + ": the CURATE GATE will force a fold at " + SOFT_PCT_LABEL + " regardless — folding the suggested batch now is cheaper than waiting)"
		: "";
	if (coldCache) {
		return (
			"[m] opportunistic (below gate, cold-cache free-fold window): prefix cache inactive across consecutive turns, so folding now adds ~0 extra cache-bust cost (" +
			plan.landmarks +
			"); optional compact_context(" + plan.suggestedCallArg + ")" + nag
		);
	}
	return (
		"[m] opportunistic (below gate): ~" + formatCompactTokens(bulkyTotalTokens) +
		" of bulky outputs can fold cheaply (" + plan.landmarks +
		") — cached tokens still cost " + discountLabel + "; optional compact_context(" + plan.suggestedCallArg + ")" + nag
	);
}

/**
 * Check whether a tool invocation performs mutating context curation (not a read-only recall).
 */
export function isCompactingToolCall(toolName: string, input: unknown): boolean {
	if (toolName === "ask_user_question") return true;
	if (!input || typeof input !== "object") return false;
	const rec = input as Record<string, unknown>;
	if (toolName === "compact_context") {
		const hasReplaces = Array.isArray(rec.replaces) && rec.replaces.length === 2;
		const hasEdits = Array.isArray(rec.edits) && rec.edits.length > 0;
		return hasReplaces || hasEdits;
	}
	if (toolName === "codemode" && typeof rec.code === "string") {
		if (rec.code.includes("transcript.jsonl")) return true;
		if (!/\bcompact_context\b/.test(rec.code)) return false;
		// Require mutating replaces/edits (a read-only recall-only script must not bypass an active gate)
		const hasMutatingField = /\b(replaces|edits)\s*:/.test(rec.code);
		const isRecallOnly = /\brecall\s*:/.test(rec.code) && !hasMutatingField;
		return !isRecallOnly;
	}
	if ((toolName === "bash" || toolName === "powershell") && typeof rec.command === "string") {
		return rec.command.includes("transcript.jsonl");
	}
	if ((toolName === "write" || toolName === "edit") && typeof rec.path === "string") {
		return rec.path.endsWith("transcript.jsonl");
	}
	return false;
}

/**
 * Deterministic, byte-identical prompt section (~105 tokens; TokenPilot cache-prefix stability).
 * Teaches prefix-cache geometry (tail-surgical vs sawtooth fold), the 4 summary anchors that
 * prevent 1.5-3x re-fetch loops, lossless recall:[start,end], and 0-turn codemode prepending.
 */
export function buildTranscriptSection(transcriptPath: string): string {
	return [
		`Working-memory compaction target: <=${SOFT_PCT_LABEL} of window (ctx X/Y-bud in [m]). Fold trigger only, never a task limit—continue working after folding.`,
		`- Sawtooth batching: skip warm below-budget [id,id] trims unless [m] suggests one; at >=${SOFT_PCT_LABEL} (!), fold completed prefix work via await tools.compact_context(...) prepended to your next codemode call (0 extra turns). After 3 uncurated turns >=${SOFT_PCT_LABEL} (or >=${HARD_PCT_LABEL} !!), non-curating calls pause.`,
		'- Keep 4 anchors in summaries: verbatim file paths/symbols, decisions + why, VERIFIED test/exit status separate from OPEN hypotheses, and next step (with standing session rules). Recall archived entries losslessly via compact_context({recall:[start,end], grep?}); pull prior-session continuity via read_ref({query}) or read_ref({id:"ledger"|"handoff"}).',
		`Backing log (JSONL, integer id per line): ${transcriptPath}`,
	].join("\n");
}

export interface FormatMeterOptions {
	idSpan?: [number, number] | null;
	landmarks?: string;
	suggestedCallArg?: string;
	suggestedSpan?: [number, number] | null;
	turnsOverSoftBudget?: number;
	nudge?: boolean;
	escalationNote?: string;
	/** Optional EOQ/ski-rental effective soft budget in tokens (defaults to SOFT_BUDGET_RATIO * contextWindow). */
	effectiveBudgetTokens?: number;
	/** Optional EOQ hard ceiling in tokens (defaults to HARD_GATE_RATIO * contextWindow). */
	effectiveHardGateTokens?: number;
	/** Optional EOQ target post-prune context in tokens (defaults to TARGET_POST_PRUNE_RATIO * contextWindow). */
	effectiveTargetTokens?: number;
	/** Force over-soft state when online ski-rental trigger fires below static threshold. */
	forceOverSoft?: boolean;
}

/**
 * Meter line denominated against the 15% soft working budget, showing exact excess,
 * cache-optimal curation candidate, and the 3-turn countdown ("!" grace, "!!" active gate).
 */
export function formatMeterWithFill(meta: SawtoothMeta, opts?: FormatMeterOptions | string): string {
	const resolved: FormatMeterOptions =
		typeof opts === "string" ? { nudge: true } : (opts ?? {});
	let line = formatStatusLine(meta);
	if (resolved.idSpan) {
		line = line.replace(/^(\[m\] t\d+)/, `$1 #${resolved.idSpan[0]}..${resolved.idSpan[1]}`);
	}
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
	if (gateActive) {
		return `${line}\n[m] CURATE GATE (target <${SOFT_PCT_LABEL}, shave ~${shaveStr})${suffix}: NON-CURATING CALLS PAUSED — prepend await tools.compact_context(${callArg}) first${esc}`;
	}
	const softFloorTok = Math.round(meta.contextWindow * SOFT_BUDGET_RATIO);
	const overLabel =
		ctxTok >= budTok
			? `OVER ${SOFT_PCT_LABEL}`
			: ctxTok >= softFloorTok
				? `OVER ${SOFT_PCT_LABEL} (ski-rental)`
				: "SKI-RENTAL";
	return `${line}\n[m] ${overLabel} (shave ~${shaveStr}; gate in ${remainingGrace}t)${suffix}: prepend await tools.compact_context(${callArg}) in next call (0 extra turns)${esc}`;
}

const SingleEditSchema = Type.Object({
	replaces: Type.Array(Type.Integer({ minimum: 0 }), {
		minItems: 2,
		maxItems: 2,
		description: "Inclusive [startId, endId] span ([id,id] trims one toolResult).",
	}),
	summary: Type.Optional(
		Type.String({
			description: "4-anchor summary; omit to drop span or stub bulky [id,id].",
		}),
	),
});

const ReadRefParams = Type.Object({
	id: Type.Optional(
		Type.String({
			description: 'Paged-out ref ("obs_001"), "manifest", "ledger", or "handoff".',
		}),
	),
	startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed start line." })),
	endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed end line." })),
	query: Type.Optional(
		Type.String({ description: "Cross-session BM25 + repo-verified LEDGER search query." }),
	),
	scope: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Literal("ledger"), Type.Literal("sessions")], {
			description: 'Search scope when query is provided (default "all").',
		}),
	),
	sessionId: Type.Optional(
		Type.String({ description: "Prior sessionId for cross-session #obs_NNN or JSONL span drill-down." }),
	),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 15, description: "Max search hits (default 5)." }),
	),
});

const LedgerWriteItemSchema = Type.Object({
	kind: Type.Union([Type.Literal("MUST"), Type.Literal("DECISION"), Type.Literal("DEAD_END")]),
	quote: Type.Optional(Type.String({ description: "Exact verbatim user constraint quote (MUST)." })),
	sourceId: Type.Optional(Type.Integer({ minimum: 0, description: "Entry #id containing the verbatim MUST quote." })),
	files: Type.Optional(Type.Array(Type.String(), { maxItems: 4, description: 'Repo files or "path#symbol" anchors.' })),
	choice: Type.Optional(Type.String({ description: "Chosen design/invariant (DECISION)." })),
	why: Type.Optional(Type.String({ description: "Rationale (DECISION)." })),
	tried: Type.Optional(Type.String({ description: "Rejected approach (DEAD_END)." })),
	failedBecause: Type.Optional(Type.String({ description: "Root cause / failure metric (DEAD_END)." })),
	revisitOnlyIf: Type.Optional(Type.String({ description: "Precondition to revisit (DEAD_END)." })),
});

const CompactContextParams = Type.Object({
	replaces: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Inclusive [startId, endId] span to fold/drop (omit when using edits/recall).",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "4-anchor handoff summary; omit to drop.",
		}),
	),
	edits: Type.Optional(
		Type.Array(SingleEditSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Batch non-overlapping trims in one commit.",
		}),
	),
	recall: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Read-only lossless recall of archived [startId, endId] from disk.",
		}),
	),
	grep: Type.Optional(Type.String({ description: "Regex/substring filter for recall (±1 line)." })),
	maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 32_000, description: "Recall char limit (default 8000)." })),
	ledger: Type.Optional(
		Type.Array(LedgerWriteItemSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Append typed <=10-line repo-verified MUST / DECISION / DEAD_END entries to project LEDGER.md.",
		}),
	),
});

type SawtoothBackend = NativeSessionBridge | TranscriptManager;

function isNativeBridge(b: SawtoothBackend): b is NativeSessionBridge {
	return "isNativeV2" in b && b.isNativeV2 === true;
}

function supportsNativeSessionBridge(ctx: ExtensionContext, sessionDir: string): boolean {
	const sm = ctx.sessionManager as Partial<ReadonlySessionManager> | undefined;
	if (!sm || typeof sm.getEntry !== "function" || typeof sm.getLeafId !== "function" || typeof sm.buildSessionProjection !== "function") {
		return false;
	}
	const proj = sm.buildSessionProjection();
	if (!proj || !Array.isArray(proj.entries)) {
		return false;
	}
	if (hasLegacyShadowEdits(sessionDir) && !hasNativeBranchEdits(sm.getBranch?.() ?? [])) {
		return false;
	}
	return true;
}

export default function sawtoothExtension(pi: ExtensionAPI): void {
	// Pi-Bolt: declare that this extension never modifies message objects in place, which
	// keeps Pi's request cache on and skips the per-request copy of the whole conversation.
	// The optional call is a no-op on Pi versions without registerCapabilities.
	(pi as unknown as { registerCapabilities?: (capabilities: { messagesReadOnly: boolean }) => void })
		.registerCapabilities?.({ messagesReadOnly: true });
	let manager: SawtoothBackend | null = null;
	let pagingEngine: VirtualPagingEngine | null = null;
	let footerEnabled = true;
	let observedFoldCount = 0;
	let gitStatusCache: FooterGitStatus | null = null;
	let gitProbeInFlight = false;
	let lastGitProbeAt = 0;
	let footerGitRefresh: (() => void) | null = null;
	let pagingSessionDir: string | null = null;
	let recordStore: ProjectRecordStore | null = null;
	let recordStoreKey: string | null = null;
	let lastIndexedEntryId = -1;
	let recentCommands: ResetCommand[] = [];
	let recentFilesWindow: Array<{ turn: number; files: string[] }> = [];
	let foldedPrefixFiles = new Set<string>();
	let lastResetSignalTurn: number | undefined = undefined;
	let ledgerCountCache = 0;
	let ledgerStaleCountCache = 0;
	let handoffPending = false;
	let resetAdvised = false;
	let emergencySweepCount = 0;
	const lcpMeter = new OwnCacheLcpMeter();
	const livelockMonitor = new LivelockProgressMonitor();
	let pendingLivelockNote: string | null = null;
	let stagedThisTurn = false;
	let turnsOverSoftBudget = 0;
	let graceUntilTurn: number | null = null;
	let consecutiveBlockedTurns = 0;
	let lastBlockedTurn: number | null = null;
	let lastGateRecovery: { turn: number; ratioAfter: number } | null = null;
	let lastCuratedTurn: number | null = null;
	let opportunisticNotices = 0;
	let consecutiveColdMissTurns = 0;
	let justSwitchedModel = false;
	let observedHeadSnapshotCache = false;
	let observedBilledCacheWrite = false;
	let stagedPreservedPrefixToks = 0;
	let checkPostEditCacheToks = 0;
	// v3 EOQ / ski-rental tracking state
	let growthEmaTokens = 3_500;
	let growthSumTokens = 3_500 * 3;
	let growthSamples = 3;
	let prevWarmCtxTokens = 0;
	let accumulatedExcessRentTokens = 0;
	let observedLandingEmaTokens: number | null = null;
	let lastSoftBudgetTokens: number | null = null;
	let lastBudgetWindow: number | null = null;
	let lastNudgeTurn: number | null = null;
	let lastNudgeReason: "nudge" | "ski-rental" | "gate" | "voluntary" = "voluntary";
	let lastFoldSummaryChars = 0;

	function ensurePagingEngine(sessionDir: string, cwd?: string): VirtualPagingEngine {
		if (!pagingEngine || pagingSessionDir !== sessionDir) {
			pagingEngine = new VirtualPagingEngine(sessionDir, cwd ? { cwd } : {});
			pagingSessionDir = sessionDir;
		} else if (cwd) {
			pagingEngine.setCwd(cwd);
		}
		return pagingEngine;
	}

	function refreshLedgerFooterCache(cwd: string, projectDir: string): { total: number; stale: number } {
		const ledgerPath = resolveLedgerPath(cwd, projectDir);
		if (!existsSync(ledgerPath)) {
			ledgerCountCache = 0;
			ledgerStaleCountCache = 0;
			return { total: 0, stale: 0 };
		}
		const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
		let stale = 0;
		for (const e of entries) {
			if (verifyLedgerEntry(e, cwd).status === "STALE") stale += 1;
		}
		ledgerCountCache = entries.length;
		ledgerStaleCountCache = stale;
		return { total: entries.length, stale };
	}

	function ensureRecordStore(ctx: ExtensionContext): { store: ProjectRecordStore; projectDir: string; sessionId: string } {
		const sessionId = ctx.sessionManager.getSessionId() || "ephemeral";
		const projectDir = resolveProjectStorageDir(ctx.cwd);
		const key = `${projectDir}::${sessionId}`;
		if (!recordStore || recordStoreKey !== key) {
			if (recordStore) recordStore.flushIfDirty();
			recordStore = new ProjectRecordStore(projectDir, sessionId);
			recordStoreKey = key;
			lastIndexedEntryId = -1;
		}
		return { store: recordStore, projectDir, sessionId };
	}

	function recordRecentFiles(turn: number, files: string[]): void {
		if (files.length === 0) return;
		const cur = recentFilesWindow.find((w) => w.turn === turn);
		if (cur) {
			for (const f of files) if (!cur.files.includes(f)) cur.files.push(f);
		} else {
			recentFilesWindow.push({ turn, files: [...new Set(files)] });
			if (recentFilesWindow.length > 16) recentFilesWindow = recentFilesWindow.slice(-16);
		}
	}

	function indexActiveDeltaEntries(ctx: ExtensionContext, m: SawtoothBackend, includeFoldSummaries = false): void {
		const { store, sessionId } = ensureRecordStore(ctx);
		const active = m.getActiveEntries(ctx.model);
		const sessionPath = existsSync(m.transcriptPath) ? m.transcriptPath : undefined;
		for (const entry of active) {
			const isFold = isCondensedSummaryEntry(entry);
			if (!includeFoldSummaries && entry.id <= lastIndexedEntryId) continue;
			if (includeFoldSummaries && !isFold && entry.id <= lastIndexedEntryId) continue;
			const { text } = entryTextPreview(entry);
			if (!text.trim()) continue;
			if (isFold) {
				const files = extractRepoFileTokens(text);
				for (const f of files) foldedPrefixFiles.add(f.split("#")[0]!);
				store.upsertDoc({
					docId: `${sessionId}:fold:${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "fold_summary",
					timestamp: Date.now(),
					files,
					snippet: text,
				});
				const l2Match = /^\[L2 files\]\s*(.+)$/m.exec(text);
				if (l2Match?.[1]) {
					const l2Files = extractRepoFileTokens(l2Match[1]);
					for (const f of l2Files) foldedPrefixFiles.add(f.split("#")[0]!);
					store.upsertDoc({
						docId: `${sessionId}:l2:${entry.id}`,
						sessionId,
						sessionPath,
						entryId: entry.id,
						kind: "l2_manifest",
						timestamp: Date.now(),
						files: l2Files,
						snippet: `[L2 files] ${l2Match[1]}`,
					});
				}
			} else if (entry.record.role === "user") {
				const files = extractRepoFileTokens(text);
				recordRecentFiles(m.meta.turn, files.map((f) => f.split("#")[0]!));
				store.upsertDoc({
					docId: `${sessionId}#${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "user_prompt",
					timestamp: Date.now(),
					files,
					snippet: text,
				});
			} else if (entry.record.role === "assistant") {
				const hasToolCalls =
					entry.message.role === "assistant" &&
					Array.isArray((entry.message as AssistantMessage).content) &&
					(entry.message as AssistantMessage).content.some((b) => b.type === "toolCall");
				if (!hasToolCalls || text.trim().length >= 80) {
					const files = extractRepoFileTokens(text);
					store.upsertDoc({
						docId: `${sessionId}#${entry.id}`,
						sessionId,
						sessionPath,
						entryId: entry.id,
						kind: "assistant_conclusion",
						timestamp: Date.now(),
						files,
						snippet: text,
					});
				}
			}
			if (entry.id > lastIndexedEntryId) lastIndexedEntryId = entry.id;
		}
	}

	function appendTelemetry(record: Record<string, unknown>): void {
		if (!TELEMETRY_PATH) return;
		try {
			appendFileSync(TELEMETRY_PATH, JSON.stringify({ ts: Date.now(), ...record }) + "\n", "utf8");
		} catch { /* telemetry must never break a run */ }
	}

	function remainingCalls(meta: SawtoothMeta): number | null {
		return EXPECTED_TURNS != null ? Math.max(0, EXPECTED_TURNS - meta.turn) : null;
	}

	function computeCacheWriteRatio(model?: ModelCostLike | null): number {
		// Implicit caches (Gemini/Qwen/OpenAI) have no write surcharge unless live usage
		// reports cacheWrite > 0 (e.g. OpenAI 12h extended tier or Gemini Hydrogen).
		if (!hasBilledCacheWrite(model, observedBilledCacheWrite)) return 1.0;
		const inp = model?.cost?.input ?? 0;
		const cw = model?.cost?.cacheWrite ?? 0;
		return inp > 0 && cw > inp ? cw / inp : 1.0;
	}

	function computeEffectiveBudget(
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
		const landingTokens = observedLandingEmaTokens ?? estimatedLanding;
		const cacheDiscount = computeEffectiveCacheDiscount(model, observedBilledCacheWrite);
		const cacheWriteRatio = computeCacheWriteRatio(model);
		const hasModelPricing = (model?.cost?.input ?? 0) > 0;
		const inp = model?.cost?.input ?? 0;
		const out = model?.cost?.output ?? 0;
		const outputInputRatio = inp > 0 && out > 0 ? out / inp : 4.0;
		const eoq = computeEoqSoftBudget({
			contextWindow: Math.max(8_192, win),
			landingTokens,
			growthPerTurn: growthEmaTokens,
			cacheDiscount,
			cacheWriteRatio,
			softOverrideRatio: SOFT_OVERRIDE,
			hasModelPricing,
			summaryOutputTokens: 1_000,
			outputInputRatio,
			expectedRefetchTokens: 1_000,
			expectedRemainingCalls: remainingCalls(meta),
		});
		const pinnedResidentTokens =
			pagingEngine && entries.length > 0
				? pagingEngine.estimatePinnedResidentTokens(entries.map((e) => e.message))
				: 0;
		const irreducibleFloor =
			pinnedResidentTokens > 0 && win > 0
				? Math.min(Math.round(win * 0.55), pinnedResidentTokens + landingTokens + 20_000)
				: 0;
		const livelockRelief = livelockMonitor.getActiveBudgetRelief(meta.turn);
		const budgetFloor = Math.max(irreducibleFloor, livelockRelief);

		let softBudgetTokens = eoq.softBudgetTokens;
		if (eoq.source === "eoq" && !eoq.foldDeferred) {
			// Hysteresis: clamp turn-to-turn soft-budget moves to +/-8% on the same window so a
			// noisy growth EMA cannot drop the displayed budget and ambush a fold mid-milestone.
			if (lastSoftBudgetTokens != null && lastBudgetWindow === win) {
				const lo = Math.round(lastSoftBudgetTokens * 0.92);
				const hi = Math.round(lastSoftBudgetTokens * 1.08);
				softBudgetTokens = Math.max(lo, Math.min(hi, softBudgetTokens));
			}
		}
		if (budgetFloor > softBudgetTokens) {
			softBudgetTokens = budgetFloor;
		}
		if (eoq.source === "eoq") {
			lastSoftBudgetTokens = softBudgetTokens;
			lastBudgetWindow = win;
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
			Math.max(softBudgetTokens + 25_000, Math.round(softBudgetTokens * (0.20 / 0.15))),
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

	function useHeadSnapshotCache(model?: ModelCostLike | null): boolean {
		const persisted = manager !== null && isNativeBridge(manager) && manager.observedHeadSnapshotCache;
		return observedHeadSnapshotCache || persisted || isHeadSnapshotCacheModel(model);
	}

	function resetGateState(): void {
		stagedThisTurn = false;
		turnsOverSoftBudget = 0;
		graceUntilTurn = null;
		consecutiveBlockedTurns = 0;
		lastBlockedTurn = null;
		lastGateRecovery = null;
		lastCuratedTurn = null;
		consecutiveColdMissTurns = 0;
		justSwitchedModel = false;
		observedHeadSnapshotCache = false;
		observedBilledCacheWrite = false;
		pendingLivelockNote = null;
		livelockMonitor.reset();
		stagedPreservedPrefixToks = 0;
		checkPostEditCacheToks = 0;
		growthEmaTokens = 3_500;
		growthSumTokens = 3_500 * 3;
		growthSamples = 3;
		prevWarmCtxTokens = 0;
		accumulatedExcessRentTokens = 0;
		observedLandingEmaTokens = null;
		lastSoftBudgetTokens = null;
		lastBudgetWindow = null;
		lastNudgeTurn = null;
		lastNudgeReason = "voluntary";
		lastFoldSummaryChars = 0;
		observedFoldCount = 0;
		lastIndexedEntryId = -1;
		recentCommands = [];
		recentFilesWindow = [];
		foldedPrefixFiles = new Set<string>();
		lastResetSignalTurn = undefined;
		resetAdvised = false;
	}

	function recordObservedFold(turn: number, applied: TranscriptEditEvent, assistantOutputTokens: number): void {
		observedFoldCount += 1;
		if (applied.tokensAfterEst != null && applied.tokensAfterEst > 0) {
			observedLandingEmaTokens =
				observedLandingEmaTokens == null
					? applied.tokensAfterEst
					: Math.round(0.5 * observedLandingEmaTokens + 0.5 * applied.tokensAfterEst);
		}
		const trigger = lastNudgeTurn != null && turn - lastNudgeTurn <= 3 ? lastNudgeReason : "voluntary";
		appendTelemetry({
			type: "fold",
			turn,
			trigger,
			tokensBefore: applied.tokensBefore,
			landingTokens: applied.tokensAfterEst,
			itemsBefore: applied.itemsBefore,
			itemsAfter: applied.itemsAfter,
			ranges: applied.ranges,
			summaryChars: lastFoldSummaryChars,
			summaryOutputTokensEst: Math.ceil(lastFoldSummaryChars / 3.8),
			assistantOutputTokens,
			observedLandingEma: observedLandingEmaTokens,
		});
		lastFoldSummaryChars = 0;
	}

	function recordSuccessfulCuration(currentTurn: number): void {
		turnsOverSoftBudget = 0;
		consecutiveBlockedTurns = 0;
		lastBlockedTurn = null;
		lastCuratedTurn = currentTurn;
		graceUntilTurn = currentTurn + POST_EDIT_GRACE_TURNS;
		accumulatedExcessRentTokens = 0;
		prevWarmCtxTokens = 0;
		lastSoftBudgetTokens = null;
		lastBudgetWindow = null;
		lastNudgeTurn = null;
		lastNudgeReason = "voluntary";
	}

	function recordModelSwitch(currentTurn: number, nativeBridge: boolean): void {
		// Mark the upcoming turn as a model-switch prime so its expected 0-cacheRead prefill
		// is not misclassified in turn_end as a user-idle TTL expiry.
		justSwitchedModel = true;
		// Clear prior-model excess rent, cache-mode probe, and EOQ hysteresis so stale state
		// from another provider/window cannot trigger false ski-rental nudges on turn 1.
		accumulatedExcessRentTokens = 0;
		prevWarmCtxTokens = 0;
		observedHeadSnapshotCache = false;
		observedBilledCacheWrite = false;
		lastSoftBudgetTokens = null;
		lastBudgetWindow = null;
		// Grant 1 turn of grace on model downsize (e.g. 1M -> 200k) so the agent receives
		// an updated [m] meter & suggestedCallArg before CURATE GATE blocks tool calls.
		// On NativeSessionBridge, syncFromSession() increments meta.turn when the next
		// assistant message is appended (before tool_call), so 1 grace turn needs turn + 2.
		const graceOffset = nativeBridge ? 2 : 1;
		graceUntilTurn = Math.max(graceUntilTurn ?? 0, currentTurn + graceOffset);
	}

	function evaluateOverSoftState(
		meta: SawtoothMeta,
		ctxTok: number,
		bud: ReturnType<typeof computeEffectiveBudget>,
		model?: ModelCostLike | null,
	): { skiTriggered: boolean; overSoft: boolean } {
		const win = meta.contextWindow ?? 0;
		const softFloorTokens = Math.round(win * SOFT_BUDGET_RATIO);
		const skiTriggered =
			SOFT_OVERRIDE == null &&
			win >= 400_000 &&
			ctxTok >= softFloorTokens &&
			!useHeadSnapshotCache(model) &&
			shouldTriggerSkiRental({
				accumulatedExcessRentTokens,
				currentCtxTokens: ctxTok,
				landingTokens: bud.landingTokens,
				cacheDiscount: bud.cacheDiscount,
				foldRewriteCostTokens: bud.foldRewriteCostTokens,
				expectedRemainingCalls: remainingCalls(meta),
			});
		const overSoft = win > 0 && (ctxTok >= bud.softBudgetTokens || skiTriggered);
		return { skiTriggered, overSoft };
	}

	function evaluateTurnEndStatus(
		meta: SawtoothMeta,
		entries: ActiveEntry[],
		idSpan: [number, number],
		didEdit: boolean,
		hadStagedEdit: boolean,
		assistant: AssistantMessage,
		model?: ModelCostLike | null,
	): string {
		const ratio = getContextFillRatio(meta);
		const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
		const bud = computeEffectiveBudget(meta, entries, model);

		// Update running-mean per-turn growth & online ski-rental excess-rent accumulator on warm non-edit turns
		if (!didEdit && !hadStagedEdit && ctxTok > 0) {
			if (prevWarmCtxTokens > 0 && ctxTok > prevWarmCtxTokens) {
				const delta = ctxTok - prevWarmCtxTokens;
				growthSumTokens += delta;
				growthSamples += 1;
				growthEmaTokens = Math.round(growthSumTokens / growthSamples);
			}
			prevWarmCtxTokens = ctxTok;
			if (!useHeadSnapshotCache(model) && ctxTok > bud.landingTokens) {
				accumulatedExcessRentTokens += ctxTok - bud.landingTokens;
			}
		}

		const { skiTriggered, overSoft } = evaluateOverSoftState(meta, ctxTok, bud, model);
		if (overSoft) {
			lastNudgeTurn = meta.turn;
			lastNudgeReason = skiTriggered ? "ski-rental" : "nudge";
		}
		if (!overSoft) {
			turnsOverSoftBudget = 0;
		} else if (!didEdit && !hadStagedEdit) {
			turnsOverSoftBudget += 1;
		}

		const targetTok = bud.targetPostPruneTokens;
		const excessTok = Math.max(4_000, ctxTok - targetTok);
		const penaltyFactor = computeCachePenaltyFactor(model, observedBilledCacheWrite);
		const headSnapshotCache = useHeadSnapshotCache(model);
		const postEditCooldown = lastCuratedTurn !== null && meta.turn - lastCuratedTurn <= 3;
		const isModelSwitchPrime = justSwitchedModel;
		justSwitchedModel = false;
		const promptToks = (assistant.usage?.input ?? 0) + (assistant.usage?.cacheRead ?? 0);
		const turnWasUncached =
			!isModelSwitchPrime &&
			!didEdit &&
			!hadStagedEdit &&
			!postEditCooldown &&
			promptToks >= 40_000 &&
			(assistant.usage?.cacheRead ?? 0) < promptToks * 0.25;
		consecutiveColdMissTurns = turnWasUncached ? consecutiveColdMissTurns + 1 : 0;
		// ContextPilot Proposition 6 (w-aware cold-cache rule):
		// - On explicit write-premium caches (w > 1, e.g. Anthropic), a single post-idle cold miss can
		//   profitably fold immediately when (w-1)*ctx > w*s + overhead.
		// - On implicit caches (w <= 1: Gemini/Qwen/OpenAI), a single cold miss ALREADY re-primed the
		//   prefix cache (sunk cost), so only >=2 consecutive misses get coldCache = true.
		const writePremiumColdFold =
			turnWasUncached &&
			shouldFoldOnColdCacheWritePremium({
				ctxTokens: ctxTok,
				landingTokens: bud.landingTokens,
				cacheWriteRatio: bud.cacheWriteRatio,
			});
		const coldCache = consecutiveColdMissTurns >= 2 || writePremiumColdFold;
		appendTelemetry({
			type: "turn",
			turn: meta.turn,
			ctxTokens: ctxTok,
			softBudgetTokens: bud.softBudgetTokens,
			landingTokens: bud.landingTokens,
			growthPerTurn: growthEmaTokens,
			cacheDiscount: bud.cacheDiscount,
			cacheWriteRatio: bud.cacheWriteRatio,
			foldRewriteCostTokens: bud.foldRewriteCostTokens,
			breakEvenCalls: bud.breakEvenCalls,
			foldDeferred: bud.foldDeferred,
			overSoft,
			skiTriggered,
			coldCache,
			observedLandingEma: observedLandingEmaTokens,
		});
		const allowBelowGateCheck = !headSnapshotCache || coldCache || turnWasUncached;
		const inPostEditCooldown = !coldCache && postEditCooldown;
		const supersededToolCallIds = pagingEngine?.getSupersededToolCallIds();
		const plan = overSoft
			? planSurgicalCuration(entries, excessTok, { penaltyFactor, headSnapshotCache, supersededToolCallIds })
			: null;
		let statusLine = formatMeterWithFill(meta, {
			idSpan,
			nudge: overSoft,
			turnsOverSoftBudget,
			landmarks: plan?.landmarks,
			suggestedCallArg: plan?.suggestedCallArg,
			escalationNote: overSoft ? (buildGateEscalationNote(lastGateRecovery, meta.turn) ?? undefined) : undefined,
			effectiveBudgetTokens: bud.softBudgetTokens,
			effectiveHardGateTokens: bud.hardGateTokens,
			effectiveTargetTokens: bud.targetPostPruneTokens,
			forceOverSoft: skiTriggered,
		});
		if (
			!overSoft &&
			!inPostEditCooldown &&
			allowBelowGateCheck &&
			ctxTok >= bud.softBudgetTokens * 0.5
		) {
			const surgicalOppPlan = planSurgicalCuration(entries, 6_000, {
				penaltyFactor,
				headSnapshotCache,
				supersededToolCallIds,
			});
			const oppPlan =
				!coldCache && surgicalOppPlan.regime === "tail-surgical"
					? surgicalOppPlan
					: planSurgicalCuration(entries, excessTok, {
							penaltyFactor: coldCache ? 0 : penaltyFactor,
							headSnapshotCache,
							supersededToolCallIds,
						});
			const bulkyTotal = oppPlan.outputs.reduce((s, o) => s + o.estTokens, 0);
			const note = buildOpportunisticNote(oppPlan, bulkyTotal, opportunisticNotices + 1, {
				coldCache,
				cacheDiscount: computeEffectiveCacheDiscount(model, observedBilledCacheWrite),
			});
			if (note) {
				opportunisticNotices += 1;
				statusLine += "\n" + note;
			}
		} else if (overSoft || ctxTok < bud.softBudgetTokens * 0.5) {
			opportunisticNotices = 0;
		}
		const recentTouchFiles = [
			...new Set(
				recentFilesWindow
					.filter((w) => w.turn >= meta.turn - 8)
					.flatMap((w) => w.files),
			),
		];
		const resetAdvice = evaluateSessionResetSignal({
			turn: meta.turn,
			transcriptEdits: meta.transcriptEdits,
			fillRatio: ratio ?? 0,
			recentCommands,
			recentFiles: recentTouchFiles,
			foldedPrefixFiles: [...foldedPrefixFiles],
			lastSignalTurn: lastResetSignalTurn,
		});
		if (resetAdvice.signal && resetAdvice.tip) {
			lastResetSignalTurn = meta.turn;
			resetAdvised = true;
			statusLine += "\n" + resetAdvice.tip;
		}
		if (pendingLivelockNote) {
			statusLine += "\n" + pendingLivelockNote;
			pendingLivelockNote = null;
		}
		return statusLine;
	}

	function ensureManager(ctx: ExtensionContext, loadFromDisk = false): SawtoothBackend {
		const sessionDir = getSessionDir(ctx.sessionManager.getSessionId() || "ephemeral");
		const wantNative = supportsNativeSessionBridge(ctx, sessionDir);
		const onImageUnavailable = () => {
			if (ctx.hasUI) ctx.ui.notify("Sawtooth: some saved images are unavailable. Using text placeholders.", "warning");
		};
		if (!manager || manager.sessionDir !== sessionDir || isNativeBridge(manager) !== wantNative) {
			if (wantNative) {
				manager = new NativeSessionBridge({
					sessionManager: ctx.sessionManager,
					sessionDir,
					cwd: ctx.cwd,
					contextWindow: ctx.model?.contextWindow ?? null,
				});
			} else {
				const tm = new TranscriptManager({
					sessionDir,
					cwd: ctx.cwd,
					contextWindow: ctx.model?.contextWindow ?? null,
					onImageUnavailable,
				});
				if (!loadFromDisk || !tm.loadExistingState(ctx.model)) {
					tm.resetFromMessages(getBranchMessages(ctx));
				}
				manager = tm;
			}
		} else if (isNativeBridge(manager)) {
			manager.configure({
				sessionManager: ctx.sessionManager,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
			});
			manager.syncFromSession(ctx.sessionManager, ctx.model);
		} else {
			manager.configure({ cwd: ctx.cwd, contextWindow: ctx.model?.contextWindow ?? null, onImageUnavailable });
		}
		return manager;
	}

	// ---- Native Curation + Lossless Recall Tool (works directly & inside codemode) ------ //

	pi.registerTool({
		name: "compact_context",
		label: "Compact or Recall Context",
		description: "Curate working memory (replaces/edits) or losslessly recall archived entries (recall:[start,end]).",
		parameters: CompactContextParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const m = ensureManager(ctx);
			const inputs: CompactionPatchInput[] = [];
			if (Array.isArray(params.edits) && params.edits.length > 0) {
				for (const item of params.edits) {
					inputs.push({ start: item.replaces[0]!, end: item.replaces[1]!, summary: item.summary });
				}
			}
			if (Array.isArray(params.replaces) && params.replaces.length === 2) {
				inputs.push({ start: params.replaces[0]!, end: params.replaces[1]!, summary: params.summary });
			}

			const hasLedgerWrites = Array.isArray(params.ledger) && params.ledger.length > 0;
			const commitLedgerWrites = (): string => {
				if (!hasLedgerWrites) return "";
				const { projectDir } = ensureRecordStore(ctx);
				const activeEntries = m.getActiveEntries(ctx.model);
				const prepared: LedgerEntryInput[] = params.ledger!.map((item) => {
					let sourceText: string | undefined;
					if (item.kind === "MUST") {
						if (item.sourceId != null) {
							const rec = m.recallEntries(item.sourceId, item.sourceId, { maxChars: 32_000 });
							sourceText = rec.text;
						} else {
							const userTexts = activeEntries
								.filter((e) => e.record.role === "user" && !isCondensedSummaryEntry(e))
								.map((e) => entryTextPreview(e).text);
							const maxId = Math.max(0, m.meta.nextEntryId);
							const archived = maxId > 0 ? m.recallEntries(0, maxId, { maxChars: 32_000 }).text : "";
							const combined = [...userTexts, archived].filter(Boolean).join("\n");
							if (combined) sourceText = combined;
						}
					}
					return {
						kind: item.kind,
						quote: item.quote,
						sourceId: item.sourceId,
						sourceText,
						files: item.files,
						choice: item.choice,
						why: item.why,
						tried: item.tried,
						failedBecause: item.failedBecause,
						revisitOnlyIf: item.revisitOnlyIf,
					};
				});
				const res = appendLedgerEntries(ctx.cwd, projectDir, prepared);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				return `Appended ${res.written} ledger entr${res.written === 1 ? "y" : "ies"} to ${res.path}${res.archived > 0 ? ` (archived ${res.archived})` : ""}.`;
			};

			// Pure read-only lossless recall mode (and/or standalone ledger append)
			if (inputs.length === 0 && (hasLedgerWrites || (Array.isArray(params.recall) && params.recall.length === 2))) {
				try {
					const parts: string[] = [];
					let details: Record<string, unknown> = {};
					if (hasLedgerWrites) {
						const ledgerMsg = commitLedgerWrites();
						parts.push(ledgerMsg);
						details.ledgerWritten = params.ledger!.length;
					}
					if (Array.isArray(params.recall) && params.recall.length === 2) {
						const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
							grep: params.grep,
							maxChars: params.maxChars,
						});
						parts.push(recalled.text);
						details = { ...recalled, ...details };
					}
					return {
						content: [{ type: "text", text: parts.join("\n\n") }],
						details,
					};
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
						details: { error: msg },
						isError: true,
					};
				}
			}

			if (inputs.length === 0) {
				const msg =
					"Pass replaces:[start,end], edits:[{replaces:[start,end], summary}], recall:[start,end], or ledger:[...]";
				return {
					content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}

			try {
				const ledgerAck = hasLedgerWrites ? commitLedgerWrites() : "";
				const entriesBeforeStage = m.getActiveEntries(ctx.model);
				// Folio L2 deterministic manifest + persistent [Dossier] standing-rule preservation (0 LLM cost)
				const unverifiedPaths = new Set<string>();
				for (const inp of inputs) {
					for (const p of findUnverifiedSummaryPaths(inp.summary, entriesBeforeStage, [inp.start, inp.end])) {
						unverifiedPaths.add(p);
					}
				}
				const enrichedInputs: CompactionPatchInput[] = inputs.map((inp) => ({
					...inp,
					summary: enrichSummaryWithFolioL2(inp.summary, entriesBeforeStage, [inp.start, inp.end]),
				}));
				const { store: foldStore, sessionId: foldSessionId } = ensureRecordStore(ctx);
				const foldSessionPath = existsSync(m.transcriptPath) ? m.transcriptPath : undefined;
				for (const inp of enrichedInputs) {
					if (inp.summary?.trim()) {
						const files = extractRepoFileTokens(inp.summary);
						for (const f of files) foldedPrefixFiles.add(f.split("#")[0]!);
						foldStore.upsertDoc({
							docId: `${foldSessionId}:fold:${inp.start}-${inp.end}`,
							sessionId: foldSessionId,
							sessionPath: foldSessionPath,
							entryId: inp.start,
							kind: "fold_summary",
							timestamp: Date.now(),
							files,
							snippet: inp.summary,
						});
					}
				}
				foldStore.flushIfDirty();
				lastFoldSummaryChars = enrichedInputs.reduce((s, inp) => s + (inp.summary?.length ?? 0), 0);
				const staged = m.stageCompactionPatches(enrichedInputs, ctx.model);
				const earliestStagedId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
				stagedPreservedPrefixToks = entriesBeforeStage
					.filter((e) => e.id < earliestStagedId)
					.reduce((s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars), 0);
				stagedThisTurn = true;
				recordSuccessfulCuration(m.meta.turn);
				const rangeDesc = staged.edits
					.map((e) => {
						const snapped =
							e.appliedRange[0] !== e.requestedRange[0] || e.appliedRange[1] !== e.requestedRange[1]
								? ` (auto-snapped from [${e.requestedRange[0]}..${e.requestedRange[1]}])`
								: "";
						return `[${e.appliedRange[0]}..${e.appliedRange[1]}]${snapped}`;
					})
					.join(", ");
				const deltaPct =
					staged.charsBefore > 0
						? ` (${Math.round(((staged.charsAfter - staged.charsBefore) / staged.charsBefore) * 100)}% chars, ~${formatCompactTokens(estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter)))} tok saved)`
						: "";
				let responseText = `Staged compaction ${rangeDesc}: ${staged.entriesBefore}->${staged.entriesAfter} entries${deltaPct}; applies next turn.`;
				// Access-frequency pinning (cf. TokenPilot): entries recalled >=2x must
				// survive the fold — tell the curator to preserve them verbatim.
				const pinned = m.pinnedEntryIds();
				if (pinned.length > 0) {
					const inFold = pinned.filter((id) =>
						staged.edits.some((e) => id >= e.appliedRange[0]! && id <= e.appliedRange[1]!),
					);
					if (inFold.length > 0) {
						responseText += `\n\u26a0 pinned (recalled >=2x): ${inFold.map((id) => `#${id}`).join(", ")} — preserve their content verbatim in the summary.`;
					}
				}
				// Below-gate break-even advisory: accept the fold, but flag nibbles that
				// fail Yang Eq. 2 (R* > 15t) and point at the sawtooth alternative.
				const ratioNow = getContextFillRatio(m.meta);
				if (unverifiedPaths.size > 0) {
					responseText += `\n⚠ unverified paths in summary (absent from archived range): ${[...unverifiedPaths].slice(0, 5).join(", ")}`;
				}
				if (ratioNow !== null && ratioNow < SOFT_BUDGET_RATIO) {
					const earliestId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
					const netSavedTok = estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter));
					const penaltyFactor = computeCachePenaltyFactor(ctx.model, observedBilledCacheWrite);
					const headSnapshotCache = useHeadSnapshotCache(ctx.model);
					const facts = computeStagedFoldFacts(entriesBeforeStage, earliestId, netSavedTok, penaltyFactor, {
						headSnapshotCache,
					});
					const advisory = buildBreakEvenAdvisory(
						facts,
						planSurgicalCuration(
							entriesBeforeStage,
							Math.max(
								4_000,
								(m.meta.contextEstimate ?? m.meta.lastContextTokens) -
									Math.round((m.meta.contextWindow ?? 0) * TARGET_POST_PRUNE_RATIO),
							),
							{ penaltyFactor, headSnapshotCache, supersededToolCallIds: pagingEngine?.getSupersededToolCallIds() },
						),
					);
					if (advisory) responseText += "\n" + advisory;
				}
				if (ledgerAck) {
					responseText += `\n${ledgerAck}`;
				}
				if (Array.isArray(params.recall) && params.recall.length === 2) {
					const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
						grep: params.grep,
						maxChars: params.maxChars,
					});
					responseText += `\n\n${recalled.text}`;
				}
				return {
					content: [{ type: "text", text: responseText }],
					details: staged,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		},
	});

	// ---- Post-15% Curation Gate (3-turn grace past 15%, or >=20% ceiling) --------------- //

	// ---- Lossless On-Demand Paging Tool (v4 hybrid L3/L2 read_ref) -------------------- //
	pi.registerTool({
		name: "read_ref",
		label: "Read Paged-Out Output or Project Continuity",
		description:
			'Page in #obs_NNN, "manifest", "ledger", or "handoff" at tail (100% prefix-cache-safe), or search/drill into prior project sessions.',
		parameters: ReadRefParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const m = ensureManager(ctx);
			const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
			const rawId = typeof params.id === "string" ? params.id.trim() : "";
			const rawQuery = typeof params.query === "string" ? params.query.trim() : "";
			const targetSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
			const limit = Math.max(1, Math.min(15, Math.floor(params.limit ?? 5)));

			// 1) Repo-verified Project Ledger read
			if (rawId === "ledger" && !targetSessionId) {
				const { projectDir } = ensureRecordStore(ctx);
				const ledgerPath = resolveLedgerPath(ctx.cwd, projectDir);
				if (!existsSync(ledgerPath)) {
					ledgerCountCache = 0;
					ledgerStaleCountCache = 0;
					return {
						content: [{ type: "text", text: `[Project Ledger | 0 entries | ${ledgerPath}]` }],
						details: { found: true, entries: 0, path: ledgerPath },
					};
				}
				const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
				let staleCount = 0;
				const blocks = entries.map((e) => {
					const v = verifyLedgerEntry(e, ctx.cwd);
					if (v.status === "STALE") staleCount += 1;
					return entryToBlock(e).replace(
						/^### \[([A-Z_]+)\]/,
						`### [$1] [${v.status}]`,
					);
				});
				ledgerCountCache = entries.length;
				ledgerStaleCountCache = staleCount;
				const allLines = blocks.join("\n\n").split("\n");
				const total = allLines.length;
				const s = Math.max(1, Math.floor(params.startLine ?? 1));
				const e = Math.min(total, Math.floor(params.endLine ?? total));
				const body = entries.length === 0 ? "(empty ledger)" : allLines.slice(s - 1, e).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `[Project Ledger | ${entries.length} entries | ${ledgerPath}]\n${body}`,
						},
					],
					details: { found: true, entries: entries.length, path: ledgerPath },
				};
			}

			// 2) Explicit /handoff baton read
			if (rawId === "handoff" && !targetSessionId) {
				const { projectDir } = ensureRecordStore(ctx);
				const handoff = readHandoffPacket(projectDir, ctx.cwd);
				handoffPending = false;
				if (!handoff.found) {
					return {
						content: [{ type: "text", text: "[HANDOFF | none]" }],
						details: { found: false },
					};
				}
				const gitTag =
					handoff.repoFreshness === "CURRENT"
						? ` | git=CURRENT (${handoff.gitHead})`
						: handoff.repoFreshness === "MOVED"
							? ` | git=MOVED (handoff=${handoff.gitHead} now=${handoff.currentGitHead})`
							: "";
				return {
					content: [
						{
							type: "text",
							text: `[HANDOFF | previous_session=${handoff.previousSessionId ?? "unknown"}${gitTag}]\n${handoff.text.trimEnd()}`,
						},
					],
					details: handoff,
				};
			}

			// 3) Cross-session BM25 + repo-verified LEDGER search
			if (rawQuery) {
				const { store, projectDir } = ensureRecordStore(ctx);
				store.flushIfDirty();
				const scope = params.scope ?? "all";
				const sections: string[] = [];
				let ledgerHitCount = 0;
				let sessionHitCount = 0;

				if (scope === "all" || scope === "ledger") {
					const lHits = searchLedger(ctx.cwd, projectDir, rawQuery, limit);
					ledgerHitCount = lHits.length;
					for (const h of lHits) {
						sections.push(
							entryToBlock(h.entry).replace(
								/^### \[([A-Z_]+)\]/,
								`[LEDGER:$1] [${h.status}] score=${h.score.toFixed(2)}`,
							),
						);
					}
				}
				if (scope === "all" || scope === "sessions") {
					const rawHits = store.search(rawQuery, {
						includeCurrent: Boolean(targetSessionId),
						limit: targetSessionId ? 50 : limit,
					});
					const sHits = targetSessionId
						? rawHits.filter((h) => h.doc.sessionId === targetSessionId).slice(0, limit)
						: rawHits;
					sessionHitCount = sHits.length;
					for (const h of sHits) {
						const refHint = h.doc.refId ? ` ref=#${h.doc.refId}` : "";
						const filesHint = h.doc.files.length > 0 ? ` files=[${h.doc.files.slice(0, 5).join(", ")}]` : "";
						sections.push(
							`[SESSION:${h.doc.sessionId}#${h.doc.entryId} | ${h.doc.kind} | score=${h.score.toFixed(2)}${refHint}${filesHint}]\n${h.doc.snippet}`,
						);
					}
				}

				const header = `[Project Continuity Search | query=${JSON.stringify(rawQuery)} | scope=${scope} | ledger=${ledgerHitCount} | sessions=${sessionHitCount}]`;
				const body =
					sections.length > 0
						? sections.join("\n\n")
						: "(no matching ledger notes or prior session records)";
				appendTelemetry({
					type: "continuity_search",
					query: rawQuery,
					scope,
					ledgerHitCount,
					sessionHitCount,
				});
				return {
					content: [{ type: "text", text: `${header}\n${body}` }],
					details: { found: true, query: rawQuery, scope, ledgerHitCount, sessionHitCount },
				};
			}

			// 4) Prior-session drill-down (#obs_NNN or archived JSONL line span)
			if (targetSessionId) {
				const { store } = ensureRecordStore(ctx);
				const prior = store.readPriorSessionSpan({
					sessionId: targetSessionId,
					id: rawId || undefined,
					startLine: params.startLine,
					endLine: params.endLine,
					agentDir: getAgentDir(),
				});
				return {
					content: [{ type: "text", text: prior.text }],
					details: prior,
					...(prior.found ? {} : { isError: true }),
				};
			}

			if (!rawId) {
				const msg = 'Pass id ("obs_NNN" | "manifest" | "ledger" | "handoff"), query, or sessionId.';
				return {
					content: [{ type: "text", text: `read_ref rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}

			// 5) Current-session L3/L2 paging read & cache-safe pin
			const res = pe.pageInAndPin(rawId, params.startLine, params.endLine);
			appendTelemetry({
				type: "paging_read_ref",
				refId: res.refId,
				found: res.found,
				pinned: res.pinned,
				faultRecorded: res.faultRecorded,
				artifactKey: res.artifactKey ?? null,
			});
			return {
				content: [{ type: "text", text: res.text }],
				details: res,
				...(res.found ? {} : { isError: true }),
			};
		},
	});

	// ---- Pre-Insertion HSA Empty-Result Hygiene + EPR-lite + L3 Paging Recorder -------- //
	pi.on("tool_result", (event, ctx) => {
		const m = ensureManager(ctx);
		const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
		const evAny = event as {
			toolCallId?: string;
			toolName: string;
			input?: Record<string, unknown>;
			content?: unknown;
			isError?: boolean;
			parentToolCallId?: string;
		};

		let currentContent: unknown = event.content;
		let replacedContent: Array<{ type: "text"; text: string }> | undefined;
		const tcId = typeof evAny.toolCallId === "string" && evAny.toolCallId ? evAny.toolCallId : `tc_${Date.now()}`;
		if (typeof evAny.input?.path === "string" && evAny.input.path.trim()) {
			recordRecentFiles(m.meta.turn, extractRepoFileTokens(evAny.input.path).map((f) => f.split("#")[0]!));
		}
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const cmdStr = typeof evAny.input?.command === "string" ? evAny.input.command.trim() : event.toolName;
			const outBlocks = Array.isArray(event.content)
				? event.content
						.filter(
							(b): b is { type: "text"; text: string } =>
								Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
						)
						.map((b) => b.text)
						.join("\n")
				: typeof event.content === "string"
					? event.content
					: "";
			const failed = Boolean(evAny.isError) || isShellErrorOutput(event.toolName, outBlocks);
			recentCommands.push({ command: cmdStr, failed, turn: m.meta.turn });
			if (recentCommands.length > 12) recentCommands = recentCommands.slice(-12);
			if (failed && cmdStr) {
				const { store, sessionId } = ensureRecordStore(ctx);
				const snippet = `${cmdStr}\n${outBlocks}`;
				store.upsertDoc({
					docId: `${sessionId}:cmd:${tcId}`,
					sessionId,
					sessionPath: existsSync(m.transcriptPath) ? m.transcriptPath : undefined,
					entryId: m.meta.nextEntryId,
					kind: "failed_command",
					timestamp: Date.now(),
					files: extractRepoFileTokens(snippet),
					snippet,
				});
			}
		}

		// 1. Pre-insertion EPR-lite for bulky shell logs (>= 4 KiB) before first prompt insertion
		if ((event.toolName === "bash" || event.toolName === "powershell") && Array.isArray(event.content) && event.content.length > 0) {
			const textBlocks = event.content.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
			);
			if (textBlocks.length > 0) {
				const rawText = textBlocks.map((b) => b.text).join("\n");
				const receipt = reduceBulkyShellOutput(event.toolName, rawText, { archiveDir: m.sessionDir });
				if (receipt) {
					appendTelemetry({
						type: "epr",
						toolName: event.toolName,
						rawBytes: receipt.rawBytes,
						receiptBytes: receipt.receiptBytes,
						rawLines: receipt.rawLines,
						sha8: receipt.sha8,
						archivePath: receipt.archivePath,
					});
					replacedContent = [{ type: "text" as const, text: receipt.receiptText }];
					currentContent = replacedContent;
				}
			}
		}

		// Track livelock progress signals (unseen mutating actions or unseen read payloads)
		const resultRawText = Array.isArray(currentContent)
			? currentContent
					.filter(
						(b): b is { type: "text"; text: string } =>
							Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
					)
					.map((b) => b.text)
					.join("\n")
			: typeof currentContent === "string"
				? currentContent
				: "";
		const isFailedAction = Boolean(evAny.isError) || isShellErrorOutput(event.toolName, resultRawText);
		livelockMonitor.recordWriteLikeAction(event.toolName, evAny.input, isFailedAction);
		if (!evAny.parentToolCallId && event.toolName !== "compact_context") {
			livelockMonitor.recordReadLikeOutput(event.toolName, resultRawText);
		}

		// 2. HSA empty-result envelope + L3 atomic archive + L2 manifest + fault-driven pinning
		const recorded = pe.recordAndWrapToolResult({
			toolCallId: tcId,
			toolName: event.toolName,
			input: evAny.input,
			content: currentContent,
			isError: evAny.isError,
			parentToolCallId: evAny.parentToolCallId,
		});
		if (recorded.didWrapHsa && recorded.wrappedContent) {
			replacedContent = recorded.wrappedContent;
			appendTelemetry({ type: "hsa_empty", toolName: event.toolName });
		}
		if (recorded.detectedFault) {
			appendTelemetry({
				type: "paging_fault",
				toolName: event.toolName,
				artifactKey: recorded.pinnedArtifactKey ?? null,
			});
		}

		if (replacedContent) {
			return { content: replacedContent };
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if ((event as { parentToolCallId?: string }).parentToolCallId) return;

		const m = ensureManager(ctx);
		const ratio = getContextFillRatio(m.meta);
		const activeForGate = m.getActiveEntries(ctx.model);
		const bud = computeEffectiveBudget(m.meta, activeForGate, ctx.model);
		const ctxTokGate = m.meta.contextEstimate ?? m.meta.lastContextTokens;
		const { overSoft } = evaluateOverSoftState(m.meta, ctxTokGate, bud, ctx.model);
		const overCeiling = (m.meta.contextWindow ?? 0) > 0 && ctxTokGate >= bud.hardGateTokens;
		const stallTriggered = overSoft && turnsOverSoftBudget >= OVER_BUDGET_GRACE_TURNS;
		if (overCeiling || stallTriggered) {
			lastNudgeTurn = m.meta.turn;
			lastNudgeReason = "gate";
		}

		if (!overCeiling && !stallTriggered) {
			consecutiveBlockedTurns = 0;
			lastBlockedTurn = null;
			return;
		}

		if (
			stagedThisTurn ||
			(graceUntilTurn !== null && m.meta.turn < graceUntilTurn) ||
			livelockMonitor.isBreakerGraceActive(m.meta.turn)
		) {
			return;
		}

		if (isCompactingToolCall(event.toolName, event.input)) {
			return;
		}

		const branch = getBranchMessages(ctx);
		const lastMsg = branch[branch.length - 1];
		if (lastMsg?.role === "assistant") {
			const hasSiblingCompaction = (lastMsg as AssistantMessage).content.some(
				(b) => b.type === "toolCall" && isCompactingToolCall(b.name, b.arguments),
			);
			if (hasSiblingCompaction) return;
		}

		if (lastBlockedTurn !== m.meta.turn && consecutiveBlockedTurns >= MAX_CONSECUTIVE_BLOCKED_TURNS) {
			consecutiveBlockedTurns = 0;
			lastBlockedTurn = null;
			graceUntilTurn = m.meta.turn + 1;
			return;
		}

		if (lastBlockedTurn !== m.meta.turn) {
			consecutiveBlockedTurns += 1;
			lastBlockedTurn = m.meta.turn;
		}

		const entries = activeForGate;
		const ctxTok = ctxTokGate;
		const winTok = m.meta.contextWindow ?? 0;
		const budTok = bud.softBudgetTokens;
		const targetTok = bud.targetPostPruneTokens;
		const excessTok = Math.max(4_000, ctxTok - targetTok);
		const plan = planSurgicalCuration(entries, excessTok, {
			penaltyFactor: computeCachePenaltyFactor(ctx.model, observedBilledCacheWrite),
			headSnapshotCache: useHeadSnapshotCache(ctx.model),
			supersededToolCallIds: pagingEngine?.getSupersededToolCallIds(),
		});
		const escalation = buildGateEscalationNote(lastGateRecovery, m.meta.turn);
		const pct = formatFillPercent(ratio) ?? `>=${SOFT_PCT_LABEL}`;
		const why = overCeiling
			? `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) reached the ${HARD_PCT_LABEL} ceiling (${SOFT_PCT_LABEL} budget = ${formatCompactTokens(budTok)})`
			: `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) exceeded the ${SOFT_PCT_LABEL} working budget (${formatCompactTokens(budTok)}) for ${turnsOverSoftBudget} turns without curation`;
		const action =
			event.toolName === "codemode"
				? `Prepend at the top of your codemode script (0 extra turns): await tools.compact_context(${plan.suggestedCallArg});`
				: `Call compact_context(${plan.suggestedCallArg}) before or alongside your next tool call.`;
		return {
			block: true,
			reason: `[m] Context curation required: ${why}. Cache-optimal plan (${plan.regime}): ${action}${plan.landmarks ? ` Landmarks — ${plan.landmarks}` : ""}${escalation ? " " + escalation : ""}`,
		};
	});

	// ---- Lifecycle ---------------------------------------------------------------------- //

	function installSawtoothFooter(ctx: ExtensionContext): void {
		if (!ctx.hasUI || typeof ctx.ui.setFooter !== "function") return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			const refreshGit = () => {
				const now = Date.now();
				if (gitProbeInFlight || now - lastGitProbeAt < 2000) return;
				lastGitProbeAt = now;
				gitProbeInFlight = true;
				execFile("git", ["status", "--porcelain=v2", "--branch"], { cwd: ctx.sessionManager.getCwd(), timeout: 3000 }, (err, stdout) => {
					gitProbeInFlight = false;
					gitStatusCache = err ? null : parseGitStatus(stdout);
					tui.requestRender();
				});
			};
			footerGitRefresh = refreshGit;
			const unsub = footerData.onBranchChange(() => { refreshGit(); tui.requestRender(); });
			refreshGit();
			const paint: FooterPaint = (kind, text) =>
				theme.fg(kind === "dim" ? "dim" : kind === "ok" ? "success" : kind === "warn" ? "warning" : "error", text);
			return {
				dispose() {
					footerGitRefresh = null;
					unsub();
				},
				invalidate() {},
				render(width: number): string[] {
					const meta = manager ? manager.meta : createInitialMeta(ctx.model?.contextWindow ?? null);
					return renderSawtoothFooter({
						width,
						cwd: ctx.sessionManager.getCwd(),
						home: process.env.HOME || process.env.USERPROFILE || null,
						branch: footerData.getGitBranch(),
						gitStatus: gitStatusCache,
						sessionName: ctx.sessionManager.getSessionName(),
						meta,
						softRatio: SOFT_BUDGET_RATIO,
						hardRatio: HARD_GATE_RATIO,
						foldCount: observedFoldCount,
						pinCount: pagingEngine ? pagingEngine.getStats().pinnedCount : 0,
						ledgerCount: ledgerCountCache,
						ledgerStaleCount: ledgerStaleCountCache,
						handoffPending,
						resetAdvised,
						emergencySweeps: emergencySweepCount,
						livelockActive: livelockMonitor.isLivelockWarningActive(),
						modelId: ctx.model?.id ?? null,
						modelProvider: ctx.model?.provider ?? null,
						reasoning: Boolean(ctx.model?.reasoning),
						thinkingLevel: ctx.thinkingLevel ?? null,
						providerCount: footerData.getAvailableProviderCount(),
						extensionStatuses: footerData.getExtensionStatuses(),
						paint,
					});
				},
			};
		});
	}
	let sessionDate = formatSessionDate();

	pi.on("session_start", (_event, ctx) => {
		sessionDate = formatSessionDate();
		if (recordStore) recordStore.flushIfDirty();
		manager = null;
		pagingEngine = null;
		pagingSessionDir = null;
		recordStore = null;
		recordStoreKey = null;
		lcpMeter.reset();
		resetGateState();
		// Always attempt the persisted-state load: a fresh process continuing a session
		// fires reason "startup" (not "resume"/"reload"), and skipping the disk load there
		// silently wiped folded transcripts and re-materialized the full raw history
		// (observed live: a folded ~8k-token state reset to 764k raw on restart, locking
		// the gate at 73% and paying a full uncached re-read). loadExistingState returns
		// false for genuinely new sessions (no state.json), so resetFromMessages remains
		// the correct fallback there.
		const m = ensureManager(ctx, true);
		const { projectDir, sessionId } = ensureRecordStore(ctx);
		refreshLedgerFooterCache(ctx.cwd, projectDir);
		emergencySweepCount = 0;
		handoffPending = false;
		const handoff = readHandoffPacket(projectDir);
		if (
			handoff.found &&
			(handoff.ageMs ?? Number.POSITIVE_INFINITY) < 24 * 3600 * 1000 &&
			handoff.previousSessionId !== sessionId
		) {
			handoffPending = true;
			const notice = `[m] handoff baton from ${handoff.previousSessionId ?? "prior session"} available via read_ref({id:"handoff"})`;
			m.queueNote(notice);
			if (ctx.hasUI) ctx.ui.notify(notice, "info");
		}
		if (footerEnabled) installSawtoothFooter(ctx);
	});

	pi.on("agent_end", () => {
		pagingEngine?.flushCheckpointIfDirty();
		recordStore?.flushIfDirty();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
		if (manager && !isNativeBridge(manager)) manager.saveState();
		if (pagingEngine) pagingEngine.saveCheckpoint();
		if (recordStore) recordStore.flushIfDirty();
		manager = null;
		pagingEngine = null;
		pagingSessionDir = null;
		recordStore = null;
		recordStoreKey = null;
		ledgerCountCache = 0;
		ledgerStaleCountCache = 0;
		handoffPending = false;
		emergencySweepCount = 0;
		lcpMeter.reset();
		resetGateState();
	});

	pi.on("session_tree", (_event, ctx) => {
		resetGateState();
		const m = ensureManager(ctx);
		if (isNativeBridge(m)) {
			m.discardStaged();
			m.syncFromSession(ctx.sessionManager, ctx.model);
		} else {
			m.resetFromMessages(getBranchMessages(ctx));
		}
	});

	pi.on("model_select", (event) => {
		if (manager) {
			recordModelSwitch(manager.meta.turn, isNativeBridge(manager));
		} else {
			justSwitchedModel = true;
			accumulatedExcessRentTokens = 0;
			prevWarmCtxTokens = 0;
			observedHeadSnapshotCache = false;
			observedBilledCacheWrite = false;
			lastSoftBudgetTokens = null;
			lastBudgetWindow = null;
		}
		manager?.configure({ contextWindow: event.model.contextWindow });
		if (manager && !isNativeBridge(manager)) manager.saveState();
	});

	pi.on("session_before_compact", (event) => {
		if (event.reason === "manual") return;
		return { cancel: true };
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!manager) return;
		resetGateState();
		if (isNativeBridge(manager)) {
			manager.discardStaged();
			manager.syncFromSession(ctx.sessionManager, ctx.model);
			manager.queueNote("[m] compacted; transcript resynced");
		} else {
			manager.resetFromMessages(getBranchMessages(ctx));
			manager.queueNote("[m] compacted; transcript resynced");
			manager.saveState();
		}
	});

	// ---- Prompt: append one byte-stable section; no prompt replacement ------------------ //

	pi.on("before_agent_start", (event, ctx) => {
		const m = ensureManager(ctx);
		livelockMonitor.recordUserPrompt();
		if (!event.systemPromptOptions) return;
		const prevSections = event.systemPromptOptions.sections ?? {};
		installCodemodeSectionCompactor(event.systemPromptOptions, {
			...prevSections,
			date: sessionDate,
			transcript: buildTranscriptSection(m.transcriptPath),
		});
	});

	// ---- Adoption: apply the model's transcript edits before each LLM call -------------- //

	pi.on("context", (event, ctx) => {
		const m = ensureManager(ctx);
		const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
		const headSnapshotCache = useHeadSnapshotCache(ctx.model);
		const cachePriceRatio = computeEffectiveCacheDiscount(ctx.model, observedBilledCacheWrite);
		const cacheWriteMultiplier = computeCacheWriteRatio(ctx.model);
		const remTurns = remainingCalls(m.meta);

		const runPagingAndLcp = (msgs: AgentMessage[]): { messages: AgentMessage[]; changed: boolean } => {
			const win = m.meta.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const pagingRuntime = {
				contextWindow: win,
				cachePriceRatio,
				cacheWriteMultiplier,
				headSnapshotCache,
				estimatedRemainingTurns: remTurns ?? undefined,
				turn: m.meta.turn,
				deferRentCheckpoint: true,
			};
			let proj = pe.projectMessages(
				msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
				pagingRuntime,
			);
			if (proj.didFlush) {
				accumulatedExcessRentTokens = 0;
				appendTelemetry({
					type: "paging_flush",
					turn: m.meta.turn,
					reason: proj.gateDecision.reason,
					foldedInBatch: proj.foldedInBatch,
					reclaimedTokens: proj.reclaimedTokens,
					coldTokensB: proj.gateDecision.coldTokensB,
					suffixTokensS: proj.gateDecision.suffixTokensS,
					expectedSavings: Math.round(proj.gateDecision.expectedSavings),
					recomputePenalty: Math.round(proj.gateDecision.recomputePenalty),
				});
			}
			let didEmergencyModify = false;
			if (win > 0) {
				const estTotal = proj.gateDecision.totalTokens - proj.reclaimedTokens;
				if (estTotal >= Math.floor(win * 0.92)) {
					const emerg = pe.forceEmergencySweep(proj.messages, pagingRuntime);
					if (emerg.foldedInBatch > 0) {
						emergencySweepCount += 1;
						didEmergencyModify = true;
						proj = pe.projectMessages(
							msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
							pagingRuntime,
						);
						appendTelemetry({
							type: "paging_emergency_sweep",
							turn: m.meta.turn,
							foldedInBatch: emerg.foldedInBatch,
							reclaimedTokens: emerg.reclaimedTokens,
						});
						const llEmerg = livelockMonitor.onCompactionEpoch({
							turn: m.meta.turn,
							tokensBefore: estTotal,
							softBudgetTokens: Math.round(win * SOFT_BUDGET_RATIO),
							contextWindow: win,
						});
						if (llEmerg.stage !== "healthy") {
							if (llEmerg.note) pendingLivelockNote = llEmerg.note;
							if (llEmerg.breakerGraceUntilTurn !== null) {
								graceUntilTurn = Math.max(graceUntilTurn ?? 0, llEmerg.breakerGraceUntilTurn);
							}
							appendTelemetry({
								type: llEmerg.stage === "breaker" ? "livelock_detected" : "livelock_relief",
								turn: m.meta.turn,
								consecutiveStalledEpochs: llEmerg.consecutiveStalledEpochs,
								budgetReliefTokens: llEmerg.budgetReliefTokens,
							});
						}
					}
				}
			}
			const lcp = lcpMeter.measure(proj.messages, { headSnapshotCache });
			appendTelemetry({
				type: "lcp",
				turn: m.meta.turn,
				promptTokens: lcp.promptTokens,
				lcpTokens: lcp.lcpTokens,
				hitRatio: lcp.hitRatio,
				prefixBroken: lcp.prefixBroken,
			});
			return { messages: proj.messages as unknown as AgentMessage[], changed: proj.didModify || didEmergencyModify };
		};

		if (isNativeBridge(m)) {
			// In v2 native mode, SessionManager.buildSessionProjection() owns committed context_edit
			// and compaction entries; v4 hybrid applies monotonic L3 tool-output paging on top.
			m.syncFromSession(ctx.sessionManager, ctx.model);
			const res = runPagingAndLcp(event.messages);
			return res.changed ? { messages: res.messages } : undefined;
		}
		const editCheck = m.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) {
			pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
			recordSuccessfulCuration(m.meta.turn);
			const ratioAfter = getContextFillRatio(m.meta);
			lastGateRecovery = ratioAfter !== null ? { turn: m.meta.turn, ratioAfter } : null;
			opportunisticNotices = 0;
		}
		m.syncWithSourceMessages(event.messages);
		m.flushNotes();
		m.saveState();
		const res = runPagingAndLcp(m.getActiveMessages(ctx.model));
		return { messages: res.messages };
	});

	pi.on("turn_end", (event, ctx) => {
		footerGitRefresh?.();
		const hadStagedEdit = stagedThisTurn;
		stagedThisTurn = false;
		const currentManager = manager ?? ensureManager(ctx);
		if (event.message.role !== "assistant") return;
		const assistant = event.message as AssistantMessage;

		if (isNativeBridge(currentManager)) {
			const canEmitBoundary = Array.isArray((event as Partial<TurnEndEvent>).entries);
			if (assistant.stopReason === "error") {
				currentManager.discardStaged();
				if (canEmitBoundary) {
					const dropDrafts: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
					if (event.messageEntryId) {
						dropDrafts.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
					}
					for (const trId of event.toolResultEntryIds ?? []) {
						dropDrafts.push({ type: "context_edit", targetId: trId, replacement: null });
					}
					if (dropDrafts.length > 0) {
						return { entries: [...event.entries, ...dropDrafts] };
					}
				}
				return;
			}
			if (assistant.stopReason === "aborted") {
				currentManager.discardStaged();
				if (canEmitBoundary) {
					return {
						entries: [
							...event.entries,
							{
								type: "custom_message",
								customType: NATIVE_METER_CUSTOM_TYPE,
								content: "[m] turn interrupted by user",
								display: false,
							},
						],
					};
				}
				return;
			}

			if ((assistant.usage?.cacheWrite ?? 0) > 0) observedBilledCacheWrite = true;
			recordTurnUsage(currentManager.meta, assistant.usage, ctx.model?.contextWindow ?? null);
			if (checkPostEditCacheToks >= 15_000) {
				if ((assistant.usage?.cacheRead ?? 0) < checkPostEditCacheToks * 0.25) {
					observedHeadSnapshotCache = true;
					currentManager.markObservedHeadSnapshotCache();
				}
				checkPostEditCacheToks = 0;
			}
			const { activeEntries, appliedEdit } = currentManager.prepareTurnEnd(ctx.model);
			if (appliedEdit) {
				checkPostEditCacheToks = stagedPreservedPrefixToks;
				stagedPreservedPrefixToks = 0;
				recordObservedFold(currentManager.meta.turn, appliedEdit, assistant.usage?.output ?? 0);
				recordSuccessfulCuration(currentManager.meta.turn);
				if (getContextFillRatio(currentManager.meta) !== null && getContextFillRatio(currentManager.meta)! < SOFT_BUDGET_RATIO) {
					resetAdvised = false;
				}
				const llFold = livelockMonitor.onCompactionEpoch({
					turn: currentManager.meta.turn,
					tokensBefore: appliedEdit.tokensBefore ?? currentManager.meta.lastContextTokens,
					softBudgetTokens: lastSoftBudgetTokens ?? Math.round((currentManager.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
					contextWindow: currentManager.meta.contextWindow ?? 0,
				});
				if (llFold.stage !== "healthy") {
					if (llFold.note) pendingLivelockNote = llFold.note;
					if (llFold.breakerGraceUntilTurn !== null) {
						graceUntilTurn = Math.max(graceUntilTurn ?? 0, llFold.breakerGraceUntilTurn);
					}
					appendTelemetry({
						type: llFold.stage === "breaker" ? "livelock_detected" : "livelock_relief",
						turn: currentManager.meta.turn,
						consecutiveStalledEpochs: llFold.consecutiveStalledEpochs,
						budgetReliefTokens: llFold.budgetReliefTokens,
					});
				}
				const ratioAfter = getContextFillRatio(currentManager.meta);
				lastGateRecovery = ratioAfter !== null ? { turn: currentManager.meta.turn, ratioAfter } : null;
				opportunisticNotices = 0;
				consecutiveColdMissTurns = 0;
			}

			const statusLine = evaluateTurnEndStatus(
				currentManager.meta,
				activeEntries,
				[activeEntries[0]?.id ?? 0, activeEntries[activeEntries.length - 1]?.id ?? (activeEntries[0]?.id ?? 0)],
				Boolean(appliedEdit),
				hadStagedEdit,
				assistant,
				ctx.model,
			);

			indexActiveDeltaEntries(ctx, currentManager, Boolean(appliedEdit));
			if (appliedEdit) recordStore?.flushIfDirty();
			const drafts = currentManager.finalizeTurnEnd(event, statusLine, appliedEdit);
			if (canEmitBoundary && drafts.length > 0) {
				return { entries: [...event.entries, ...drafts] };
			}
			return;
		}

		const legacy = currentManager;

		if (assistant.stopReason === "error") {
			legacy.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
			if (legacy.meta.editedPending) {
				const reason = assistant.errorMessage ?? "provider rejected edited transcript";
				const reverted = legacy.revertToLastGood(reason, ctx.model);
				if (reverted) {
					pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
					if (ctx.hasUI) ctx.ui.notify(`pi-sawtooth reverted transcript: ${reason.slice(0, 120)}`, "warning");
				}
			}
			legacy.saveState();
			return;
		}

		if (assistant.stopReason === "aborted") {
			const editCheck = legacy.detectAndApplyEdits(ctx.model);
			if (editCheck.applied) {
				pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
				recordSuccessfulCuration(legacy.meta.turn);
			}
			legacy.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
			legacy.queueNote("[m] turn interrupted by user");
			legacy.flushNotes();
			legacy.saveState();
			return;
		}

		if ((assistant.usage?.cacheWrite ?? 0) > 0) observedBilledCacheWrite = true;
		recordTurnUsage(legacy.meta, assistant.usage, ctx.model?.contextWindow ?? null);
		if (checkPostEditCacheToks >= 15_000) {
			if ((assistant.usage?.cacheRead ?? 0) < checkPostEditCacheToks * 0.25) {
				observedHeadSnapshotCache = true;
			}
			checkPostEditCacheToks = 0;
		}
		legacy.markAccepted();

		const editCheck = legacy.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) {
			checkPostEditCacheToks = stagedPreservedPrefixToks;
			stagedPreservedPrefixToks = 0;
			pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
			recordObservedFold(legacy.meta.turn, editCheck.applied, assistant.usage?.output ?? 0);
			recordSuccessfulCuration(legacy.meta.turn);
			if (getContextFillRatio(legacy.meta) !== null && getContextFillRatio(legacy.meta)! < SOFT_BUDGET_RATIO) {
				resetAdvised = false;
			}
			const llLegacy = livelockMonitor.onCompactionEpoch({
				turn: legacy.meta.turn,
				tokensBefore: editCheck.applied.tokensBefore ?? legacy.meta.lastContextTokens,
				softBudgetTokens: lastSoftBudgetTokens ?? Math.round((legacy.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
				contextWindow: legacy.meta.contextWindow ?? 0,
			});
			if (llLegacy.stage !== "healthy") {
				if (llLegacy.note) pendingLivelockNote = llLegacy.note;
				if (llLegacy.breakerGraceUntilTurn !== null) {
					graceUntilTurn = Math.max(graceUntilTurn ?? 0, llLegacy.breakerGraceUntilTurn);
				}
				appendTelemetry({
					type: llLegacy.stage === "breaker" ? "livelock_detected" : "livelock_relief",
					turn: legacy.meta.turn,
					consecutiveStalledEpochs: llLegacy.consecutiveStalledEpochs,
					budgetReliefTokens: llLegacy.budgetReliefTokens,
				});
			}
			const ratioAfter = getContextFillRatio(legacy.meta);
			lastGateRecovery = ratioAfter !== null ? { turn: legacy.meta.turn, ratioAfter } : null;
			opportunisticNotices = 0;
			consecutiveColdMissTurns = 0;
		}

		const activeBeforeTurn = legacy.getActiveEntries(ctx.model);
		const firstId = activeBeforeTurn[0]?.id ?? legacy.meta.nextEntryId;
		const lastId = legacy.meta.nextEntryId + event.toolResults.length;
		const statusLine = evaluateTurnEndStatus(
			legacy.meta,
			activeBeforeTurn,
			[firstId, lastId],
			Boolean(editCheck.applied),
			hadStagedEdit,
			assistant,
			ctx.model,
		);
		legacy.appendTurn(assistant, event.toolResults, statusLine);
		indexActiveDeltaEntries(ctx, legacy, Boolean(editCheck.applied));
		if (editCheck.applied) recordStore?.flushIfDirty();

		if (!legacy.meta.editedPending) legacy.markAccepted();
		legacy.saveState();
	});

	// ---- Command ------------------------------------------------------------------------ //

	pi.registerCommand("handoff", {
		description: "Compile <=40-line repo-verified HANDOFF.md baton for a fresh 0-carry session",
		handler: async (args, ctx) => {
			const m = ensureManager(ctx);
			indexActiveDeltaEntries(ctx, m, true);
			const { store, projectDir, sessionId } = ensureRecordStore(ctx);
			store.flushIfDirty();
			pagingEngine?.flushCheckpointIfDirty();
			const ledgerPath = resolveLedgerPath(ctx.cwd, projectDir);
			const entries: LedgerEntry[] = existsSync(ledgerPath) ? parseLedger(readFileSync(ledgerPath, "utf8")) : [];
			const musts = entries.filter((e) => e.kind === "MUST");
			const deadEnds = entries.filter(
				(e) => e.kind === "DEAD_END" && verifyLedgerEntry(e, ctx.cwd).status === "VERIFIED-CURRENT",
			);
			const active = m.getActiveEntries(ctx.model);
			let latestSummaryIdx = -1;
			for (let i = active.length - 1; i >= 0; i--) {
				if (isCondensedSummaryEntry(active[i]!)) {
					latestSummaryIdx = i;
					break;
				}
			}
			const latestSummary = latestSummaryIdx >= 0 ? active[latestSummaryIdx] : undefined;
			const state =
				latestSummary != null
					? sanitizeHandoffState(entryTextPreview(latestSummary).text, 10, 160)
					: `Active entries: ${active.length}; turns: ${m.meta.turn}; folds: ${m.meta.transcriptEdits}`;
			// Capture recent post-fold user/assistant turns so /handoff reflects work done after an older fold.
			const tailSlice = latestSummaryIdx >= 0 ? active.slice(latestSummaryIdx + 1) : active;
			const recentActivity: string[] = [];
			for (const entry of tailSlice) {
				const role = entry.record.role;
				if (role !== "user" && role !== "assistant") continue;
				if (isCondensedSummaryEntry(entry)) continue;
				const rawText = entryTextPreview(entry).text;
				const cleanedLines = rawText
					.split("\n")
					.map((l) => l.trim())
					.filter((l) => l.length > 0 && !l.startsWith("[m] t") && !l.startsWith("[sawtooth"));
				if (cleanedLines.length === 0) continue;
				const firstLine = cleanedLines[0]!;
				if (role === "user" && /^\/handoff\b/i.test(firstLine)) continue;
				const snippet = truncateHandoffLine(cleanedLines.slice(0, 2).join(" "), 140);
				if (snippet) recentActivity.push(`[${role} #${entry.id}] ${snippet}`);
			}
			const repo = collectRepoSnapshot(ctx.cwd);
			const handoffPath = writeHandoffPacket(projectDir, {
				sessionId,
				createdAt: new Date().toISOString().slice(0, 19) + "Z",
				repo,
				musts,
				state,
				recentActivity: recentActivity.slice(-6),
				deadEnds,
				nextStep: args.trim() || undefined,
			});
			resetAdvised = false;
			if (ctx.hasUI) {
				ctx.ui.notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`, "info");
			}
		},
	});
	pi.registerCommand("ledger", {
		description: "Inspect or search repo-verified project LEDGER.md (status|search <query>)",
		handler: async (args, ctx) => {
			const { projectDir } = ensureRecordStore(ctx);
			const ledgerPath = resolveLedgerPath(ctx.cwd, projectDir);
			const trimmed = args.trim();
			if (trimmed.toLowerCase().startsWith("search ")) {
				const q = trimmed.slice(7).trim();
				const hits = searchLedger(ctx.cwd, projectDir, q, 5);
				const msg =
					hits.length > 0
						? hits.map((h) => `[${h.entry.kind}] [${h.status}] ${h.entry.quote ?? h.entry.choice ?? h.entry.tried ?? ""}`).join("\n")
						: `No ledger matches for ${JSON.stringify(q)}.`;
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				return;
			}
			const { total, stale } = refreshLedgerFooterCache(ctx.cwd, projectDir);
			if (total === 0) {
				if (ctx.hasUI) ctx.ui.notify(`Project ledger (${ledgerPath}): 0 entries.`, "info");
				return;
			}
			const verified = total - stale;
			if (ctx.hasUI) {
				ctx.ui.notify(`Project ledger (${ledgerPath}): ${total} entries (${verified} current, ${stale} stale).`, "info");
			}
		},
	});
	pi.registerCommand("footer", {
		description: "Toggle sawtooth footer (off restores stock pi footer)",
		handler: async (_args, ctx) => {
			footerEnabled = !footerEnabled;
			if (footerEnabled) installSawtoothFooter(ctx);
			else if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
			if (ctx.hasUI) ctx.ui.notify(footerEnabled ? "Sawtooth footer enabled" : "Stock footer restored", "info");
		},
	});
	pi.registerCommand("transcript", {
		description: "Editable context log (status|edit|revert|reset)",
		handler: async (args, ctx) => {
			const [rawSub] = args.trim().split(/\s+/);
			switch ((rawSub ?? "").toLowerCase()) {
				case "":
				case "status": {
					const m = manager ?? ensureManager(ctx);
					const active = m.getActiveEntries(ctx.model);
					const idSpan: [number, number] | null =
						active.length > 0 ? [active[0]!.id, active[active.length - 1]!.id] : null;
					const modeTag = isNativeBridge(m) ? "native-v2 (SessionManager DAG)" : "legacy-v1 (shadow JSONL)";
					ctx.ui.notify(
						[
							`Transcript [${modeTag}]: ${m.transcriptPath}`,
							`Entries: ${active.length} active (${m.getLogRecordCount()} lines) · edits: ${m.meta.transcriptEdits} · reverts: ${m.meta.transcriptReverts} · turns>=15%: ${turnsOverSoftBudget}/${OVER_BUDGET_GRACE_TURNS}`,
							`Telemetry: ${formatFullMeterLine(m.meta)}`,
							`Model meter: ${formatMeterWithFill(m.meta, { idSpan, turnsOverSoftBudget })}`,
						].join("\n"),
						"info",
					);
					return;
				}
				case "edit": {
					if (!ctx.hasUI) {
						ctx.ui.notify("/transcript edit requires an interactive UI.", "warning");
						return;
					}
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						ctx.ui.notify("Native v2 stores context_edit nodes directly in the Pi session tree; use compact_context or /tree.", "info");
						return;
					}
					const current = existsSync(m.transcriptPath) ? readFileSync(m.transcriptPath, "utf8") : "";
					const edited = await ctx.ui.editor(`Edit ${m.transcriptPath}`, current);
					if (edited === undefined || edited === current) return;
					writeFileSync(m.transcriptPath, edited, "utf8");
					const res = m.detectAndApplyEdits(ctx.model);
					if (res.applied) {
						pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheckApplied(res.applied));
						recordSuccessfulCuration(m.meta.turn);
						m.saveState();
						ctx.ui.notify(`Applied edit (${res.applied.itemsBefore} → ${res.applied.itemsAfter} items).`, "info");
					} else if (res.errorNote) {
						ctx.ui.notify(res.errorNote, "error");
					}
					return;
				}
				case "revert": {
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						ctx.ui.notify("Native v2 edits are tree nodes in SessionManager; use /tree to branch before an edit.", "info");
						return;
					}
					const reverted = m.revertToLastGood("manual /transcript revert", ctx.model);
					if (reverted) {
						pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
						ctx.ui.notify(`Reverted transcript (${reverted.itemsRestored} items).`, "info");
					} else {
						ctx.ui.notify("No last-good snapshot available.", "warning");
					}
					return;
				}
				case "reset": {
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						m.discardStaged();
						m.syncFromSession(ctx.sessionManager, ctx.model);
						resetGateState();
						ctx.ui.notify(`Resynced native v2 projection (${m.getActiveEntries(ctx.model).length} active entries).`, "info");
						return;
					}
					const branch = getBranchMessages(ctx);
					m.resetFromMessages(branch);
					resetGateState();
					ctx.ui.notify(`Reset transcript.jsonl (${branch.length} messages).`, "info");
					return;
				}
				default:
					ctx.ui.notify("Usage: /transcript [status|edit|revert|reset]", "warning");
			}
		},
	});
}

function editCheckApplied(applied: TranscriptEditEvent): TranscriptEditEvent {
	return applied;
}
