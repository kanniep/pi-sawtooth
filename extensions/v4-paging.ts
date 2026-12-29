/**
 * pi-sawtooth v4 hybrid core: zero-dependency programmatic L3/L2 tool-output paging,
 * cache-aware batch break-even gate (R * c * B > (w - c) * S), fault-driven pinning,
 * HSA empty-result envelopes, and own-cache LCP metering.
 *
 * Designed to pair with pi-sawtooth's EOQ/sawtooth LLM prose folds:
 * - Programmatic paging handles cold raw tool outputs (L3) with 0 LLM latency and
 *   strict safety invariants (errors, non-text, pinned artifacts, and hot recency
 *   window are never folded; historical turns are never rehydrated in-place).
 * - LLM sawtooth folds (compact_context) remain available for assistant prose / decisions.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMutatingShellCommand } from "./livelock.ts";
import { redactSecrets } from "./secret-scan.ts";

// ---- Message / Content Contracts (Pi-agnostic) ---- //

export interface PagingTextBlock {
	type: "text";
	text: string;
}

export interface PagingMessageLike {
	role: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	timestamp?: number;
}

export interface RefRecord {
	refId: string;
	toolCallId: string;
	toolName: string;
	artifactKey: string;
	summaryTarget: string;
	filePath: string;
	lines: number;
	bytes: number;
	estimatedTokens: number;
	isError: boolean;
	foldable: boolean;
	createdAt: string;
	handle: string;
	/** Monotonic sequence counter at record creation (used for edit-supersession ordering). */
	seq?: number;
	/** Workspace mutation epoch at record creation (prevents post-edit verification cmd false-faults). */
	epoch?: number;
	/** Canonical workspace-relative file paths read by this tool call (single-file or pure-read codemode). */
	readPaths?: string[];
	/** True when superseded by a subsequent file edit/write or fresher identical observation. */
	superseded?: boolean;
	/** Archived image snapshot for multimodal tool results (cold-image paging, MMPact arXiv:2611.36644). */
	image?: { path: string; mimeType: string; count: number };
}

export interface ManifestEntry {
	seq: number;
	refId: string;
	toolCallId: string;
	toolName: string;
	artifactKey: string;
	summaryTarget: string;
	lines: number;
	bytes: number;
	isError: boolean;
	status: "resident" | "folded" | "pinned" | "error" | "superseded";
	timestamp: string;
}

export type PagingSchedulingPolicy = "lazysweep" | "fixed_horizon";

export interface PagingConfig {
	schedulingPolicy: PagingSchedulingPolicy;
	/** Optional dimensionless forward payback cap for LazySweep (turns = K / (r*B)). */
	maxPaybackTurns?: number;
	hotWindowTurns: number;
	minHotWindowTurns: number;
	/** Short hot-window guard (turns) for superseded pre-edit reads / duplicate command logs. */
	supersededHotTurns: number;
	hotWindowMaxRatio: number;
	minBatchTokens: number;
	estimatedRemainingTurns: number;
	hardCeilingRatio: number;
	minFoldableTokens: number;
	enableHsaEmptyWrap: boolean;
	/** Optional workspace root for canonicalizing absolute vs relative file paths. */
	cwd?: string;
}

export const DEFAULT_PAGING_CONFIG: PagingConfig = {
	schedulingPolicy: "lazysweep",
	maxPaybackTurns: 50,
	hotWindowTurns: 8,
	minHotWindowTurns: 2,
	supersededHotTurns: 2,
	hotWindowMaxRatio: 0.30,
	minBatchTokens: 20_000,
	estimatedRemainingTurns: 12,
	hardCeilingRatio: 0.80,
	minFoldableTokens: 120,
	enableHsaEmptyWrap: true,
};

export interface BatchGateInput {
	coldTokensB: number;
	suffixTokensS: number;
	totalTokens: number;
	contextWindow: number;
	/** Effective cache read ratio c = cacheRead / bustRate (implicit-cache aware). */
	cachePriceRatio: number;
	/** Effective cache write ratio w = cacheWrite / input (>=1.0; 1.0 on implicit caches). */
	cacheWriteMultiplier: number;
	estimatedRemainingTurns: number;
	minBatchTokens: number;
	hardCeilingRatio: number;
}

export interface FreeSweepSpec {
	/** Probability in (0, 1] that the provider cache is already cold from minCandidateIndex onward. */
	coldProbability: number;
	/** Lowest message index eligible for free sweep (0 when entire cache is cold; >= edit index on partial LCP fold). */
	minCandidateIndex?: number;
	/** Gate reason emitted when the free sweep fires. */
	reason: "idle_ttl_free_sweep" | "post_compact_piggyback";
	/** Optional tighter hot window (in turns) used exclusively for the free sweep pass. */
	hotTurnsOverride?: number;
}

export interface BatchGateDecision {
	shouldFlush: boolean;
	reason: "no_candidates" | "below_min_batch" | "hard_ceiling" | "break_even" | "not_profitable" | "lazysweep_rent" | "rent_accruing" | "deferred_near_fold" | "idle_ttl_free_sweep" | "post_compact_piggyback";
	coldTokensB: number;
	suffixTokensS: number;
	totalTokens: number;
	contextWindow: number;
	expectedSavings: number;
	recomputePenalty: number;
	/** Index into ordered candidates where LazySweep cuts (undefined unless lazysweep_rent/hard_ceiling/freeSweep). */
	sweepStartCandidateIdx?: number;
}

export interface LazySweepCandidateInput {
	toolCallId: string;
	savingsTokens: number;
	/** Accumulated cache-read rent p_i already paid by this unswept dead segment on prior calls. */
	paidRentTokens: number;
	/** Retained tokens A_t(c) after this candidate (full retained prompt on head-snapshot caches). */
	retainedAfterTokens: number;
	/** Message index in the projected transcript (used to enforce prefix-monotonic minCandidateIndex). */
	messageIndex?: number;
}

export interface LazySweepGateInput {
	candidates: readonly LazySweepCandidateInput[];
	totalTokens: number;
	contextWindow: number;
	/** Effective cache read ratio r = cacheRead / input. */
	cachePriceRatio: number;
	/** Effective cache write multiplier w = cacheWrite / input (>= 1.0). */
	cacheWriteMultiplier: number;
	hardCeilingRatio: number;
	maxPaybackTurns?: number;
	/** Optional active Sawtooth soft budget for fold-coordinated deferral (avoids double cache-bust). */
	softBudgetTokens?: number;
	/** Optional EMA prompt growth per turn used to estimate turns until next Sawtooth fold. */
	growthPerTurn?: number;
	/** True on head-snapshot cache models where standalone LazySweep pays a full prompt rebuild. */
	headSnapshotCache?: boolean;
	/** Optional zero/reduced-penalty free sweep when provider cache is already cold (idle TTL or post-compact). */
	freeSweep?: FreeSweepSpec;
}

export interface PagingRuntimeInfo {
	contextWindow: number;
	cachePriceRatio: number;
	cacheWriteMultiplier: number;
	headSnapshotCache?: boolean;
	estimatedRemainingTurns?: number;
	charsPerToken?: number;
	turn?: number;
	deferRentCheckpoint?: boolean;
	/**
	 * Whether historical assistant thinking blocks are re-billed in prompt tokens on this model/provider.
	 * Default true (DeepSeek, Qwen, Claude, OpenAI-compat); false on Google/Gemini where raw thinking
	 * text is not sent back in subsequent prompt turns.
	 */
	thinkingBilledInPrompt?: boolean;
	/** Active Sawtooth soft budget in tokens so LazySweep defers instead of double-busting right before a fold. */
	softBudgetTokens?: number;
	/** Observed EMA prompt growth per turn for fold-horizon payback capping. */
	growthPerTurn?: number;
	/** Optional zero/reduced-penalty free sweep when provider cache is already cold (idle TTL or post-compact). */
	freeSweep?: FreeSweepSpec;
}

export interface RecordToolResultInput {
	toolCallId: string;
	toolName: string;
	input?: Record<string, unknown>;
	content: unknown;
	isError?: boolean;
	parentToolCallId?: string;
	/** Defer v4-paging.json + foldable obs_NNN.txt disk writes until fold / flushCheckpointIfDirty() (v5.5). */
	deferCheckpoint?: boolean;
}

export interface RecordToolResultOutput {
	refRecord?: RefRecord;
	wrappedContent?: PagingTextBlock[];
	didWrapHsa: boolean;
	detectedFault: boolean;
	pinnedArtifactKey?: string;
}

export interface ProjectMessagesResult<T extends PagingMessageLike> {
	messages: T[];
	didFlush: boolean;
	didModify: boolean;
	foldedInBatch: number;
	reclaimedTokens: number;
	gateDecision: BatchGateDecision;
}

export interface PageInResult {
	found: boolean;
	isManifest: boolean;
	refId: string;
	text: string;
	pinned: boolean;
	faultRecorded: boolean;
	artifactKey?: string;
	imageBlock?: { type: "image"; data: string; mimeType: string };
}

export type FoldedCallArgField = "code" | "content" | "edits" | "edit_flat" | "command";

export interface FoldedCallArgEntry {
	refId: string;
	toolName: string;
	handle: string;
	field: FoldedCallArgField;
}

export interface PagingCheckpoint {
	version: 1;
	nextRefSeq: number;
	foldedMap: Record<string, string>;
	/** Monotonic map of folded cold toolCall arguments (toolCallId -> lossless #call_NNN stub). */
	foldedCallArgsMap?: Record<string, FoldedCallArgEntry>;
	/** Monotonic set of cold assistant messages whose historical thinking blocks were pruned. */
	foldedThinkingKeys?: Record<string, true>;
	pinnedArtifacts: string[];
	refs: Record<string, RefRecord>;
	toolCallToRef: Record<string, string>;
	manifest: ManifestEntry[];
	flushCount: number;
	faultCount: number;
	tokensSavedTotal: number;
	/** Accumulated LazySweep rent p_i (input-token-equivalent) per unswept toolCallId (toolResults). */
	paidRent?: Record<string, number>;
	/** Accumulated LazySweep rent p_i per unswept cold toolCall argument (toolCallId). */
	paidCallArgRent?: Record<string, number>;
	/** Accumulated LazySweep rent p_i per unswept cold assistant thinking message. */
	paidThinkingRent?: Record<string, number>;
	/** Piggyback-folded savings by tcId / thinking key (gate-blind add-back for flush-timing parity). */
	pbSavings?: Record<string, number>;
	/** Piggyback-folded assistant text blocks (key -> handle). */
	foldedTextBlocks?: Record<string, string>;
	/** Last mutation sequence number per canonical workspace path. */
	lastMutationSeq?: Record<string, number>;
	/** Monotonic workspace mutation epoch (bumped on successful edit/write). */
	workspaceEpoch?: number;
}

// ---- Token & Text Helpers ---- //

const MESSAGE_FRAMING_TOKENS = 4;
const IMAGE_ESTIMATED_TOKENS = 1_200;
const MIN_FOLDABLE_CALL_ARG_CHARS = 40;
const MIN_FOLDABLE_TEXT_CHARS = 100;
const MAX_MANIFEST_ENTRIES = 250;
const MAX_RESIDENT_REFS = 300;
const SHELL_ERROR_RE = /\b(?:command exited with code|exit code:)\s+[1-9]\d*\b/i;
const SHELL_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);
const HSA_TARGET_TOOLS = new Set(["grep", "find", "ls", "glob", "search", "read", "bash", "powershell"]);

export function estimateTextTokens(text: string, charsPerToken = 3.8): number {
	if (!text) return 0;
	const cpt = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 3.8;
	return Math.ceil(text.length / cpt);
}

export function extractTextAndMedia(content: unknown): { text: string; hasNonText: boolean } {
	if (typeof content === "string") return { text: content, hasNonText: false };
	if (!Array.isArray(content)) {
		return { text: content == null ? "" : JSON.stringify(content), hasNonText: false };
	}
	const parts: string[] = [];
	let hasNonText = false;
	for (const item of content) {
		if (typeof item === "string") {
			parts.push(item);
		} else if (item && typeof item === "object") {
			const blk = item as Record<string, unknown>;
			if (blk.type === "text" && typeof blk.text === "string") {
				parts.push(blk.text);
			} else if (blk.type === "thinking" && typeof blk.thinking === "string") {
				parts.push(blk.thinking);
			} else if (blk.type === "toolCall") {
				const name = typeof blk.name === "string" ? blk.name : "";
				const args = blk.arguments !== undefined ? JSON.stringify(blk.arguments) : "";
				parts.push(`${name}:${args}`);
			} else {
				hasNonText = true;
			}
		}
	}
	return { text: parts.join("\n"), hasNonText };
}

/** Extract image blocks (data-URL or path-backed) from a tool-result content array. */
export function extractImageInfo(content: unknown): {
	count: number;
	first: { data?: string; mimeType?: string; path?: string } | null;
} {
	if (!Array.isArray(content)) return { count: 0, first: null };
	let count = 0;
	let first: { data?: string; mimeType?: string; path?: string } | null = null;
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const blk = item as Record<string, unknown>;
		if (blk.type !== "image" && blk.type !== "input_image") continue;
		count += 1;
		if (first) continue;
		if (typeof blk.data === "string" && blk.data.length > 0) {
			first = { data: blk.data, mimeType: typeof blk.mimeType === "string" ? blk.mimeType : "image/png" };
		} else if (typeof blk.path === "string" && blk.path.length > 0) {
			first = { path: blk.path, mimeType: typeof blk.mimeType === "string" ? blk.mimeType : "image/png" };
		} else if (typeof blk.image_url === "string") {
			const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(blk.image_url.trim());
			if (m) first = { data: m[2]!, mimeType: m[1]! };
		}
	}
	return { count, first };
}

interface CachedMsgStats {
	role: string;
	toolCallId: string | undefined;
	contentRef: unknown;
	fingerprint?: string;
	tokensByCpt: Map<number, number>;
}

const MSG_STATS_CACHE = new WeakMap<object, CachedMsgStats>();

function getCachedMsgStats(msg: PagingMessageLike): CachedMsgStats {
	const key = msg as object;
	const existing = MSG_STATS_CACHE.get(key);
	if (
		existing !== undefined &&
		existing.role === msg.role &&
		existing.toolCallId === msg.toolCallId &&
		existing.contentRef === msg.content
	) {
		return existing;
	}
	const fresh: CachedMsgStats = {
		role: msg.role,
		toolCallId: msg.toolCallId,
		contentRef: msg.content,
		tokensByCpt: new Map<number, number>(),
	};
	MSG_STATS_CACHE.set(key, fresh);
	return fresh;
}

export function estimateMessageTokens(msg: PagingMessageLike, charsPerToken = 3.8): number {
	const cpt = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 3.8;
	if (!msg || typeof msg !== "object") {
		const raw = msg as Partial<PagingMessageLike> | null | undefined;
		const { text, hasNonText } = extractTextAndMedia(raw?.content);
		return MESSAGE_FRAMING_TOKENS + estimateTextTokens(text, cpt) + (hasNonText ? IMAGE_ESTIMATED_TOKENS : 0);
	}
	const stats = getCachedMsgStats(msg);
	const cached = stats.tokensByCpt.get(cpt);
	if (cached !== undefined) return cached;
	const { text, hasNonText } = extractTextAndMedia(msg.content);
	const tokens = MESSAGE_FRAMING_TOKENS + estimateTextTokens(text, cpt) + (hasNonText ? IMAGE_ESTIMATED_TOKENS : 0);
	stats.tokensByCpt.set(cpt, tokens);
	return tokens;
}

export function getMessageFingerprint(msg: PagingMessageLike): string {
	if (!msg || typeof msg !== "object") {
		const raw = msg as Partial<PagingMessageLike> | null | undefined;
		return JSON.stringify({ role: raw?.role, toolCallId: raw?.toolCallId, content: raw?.content });
	}
	const stats = getCachedMsgStats(msg);
	if (stats.fingerprint !== undefined) return stats.fingerprint;
	const fp = JSON.stringify({ role: msg.role, toolCallId: msg.toolCallId, content: msg.content });
	stats.fingerprint = fp;
	return fp;
}

export function isShellErrorOutput(toolName: string, text: string): boolean {
	if (!SHELL_TOOLS.has(toolName.trim().toLowerCase())) return false;
	return SHELL_ERROR_RE.test(text);
}

// ---- HSA Explicit Empty-Result Envelopes ---- //

export function applyHsaEmptyWrapper(
	toolName: string,
	content: unknown,
	isError?: boolean,
): { wrapped: boolean; content?: PagingTextBlock[] } {
	if (isError) return { wrapped: false };
	const normalizedTool = toolName.trim().toLowerCase();
	if (!HSA_TARGET_TOOLS.has(normalizedTool)) return { wrapped: false };
	const { text, hasNonText } = extractTextAndMedia(content);
	if (hasNonText) return { wrapped: false };
	const trimmed = text.trim();
	const isSilentEmpty = trimmed === "" || trimmed === "[]" || trimmed === "{}";
	if (!isSilentEmpty) return { wrapped: false };
	const rawLabel = trimmed === "" ? "empty string" : trimmed;
	return {
		wrapped: true,
		content: [
			{
				type: "text",
				text: `[EMPTY_RESULT tool=${toolName} status=ok] Tool succeeded with no output (${rawLabel}).`,
			},
		],
	};
}

// ---- Batch Break-Even Gate (R * c * B > (w - c) * S) ---- //

export function computeAdaptiveMinBatchTokens(contextWindow: number, capTokens = DEFAULT_PAGING_CONFIG.minBatchTokens): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return capTokens;
	const scaled = contextWindow <= 60_000
		? Math.floor(contextWindow * 0.35)
		: Math.floor(contextWindow * 0.04);
	return Math.min(capTokens, Math.max(4_000, scaled));
}

export function evaluateBatchPagingGate(input: BatchGateInput): BatchGateDecision {
	const c = Math.max(0.005, Math.min(1, Number.isFinite(input.cachePriceRatio) ? input.cachePriceRatio : 0.05));
	const w = Math.max(1.0, Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier : 1.0);
	const r = Math.max(0, Number.isFinite(input.estimatedRemainingTurns) ? input.estimatedRemainingTurns : 12);
	const expectedSavings = r * c * input.coldTokensB;
	const recomputePenalty = Math.max(0, w - c) * input.suffixTokensS;

	if (input.coldTokensB <= 0) {
		return {
			shouldFlush: false,
			reason: "no_candidates",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	// Imminent overflow (>= 95% of window): flush any available cold tokens to prevent hard API failure.
	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * 0.95) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	if (input.coldTokensB < input.minBatchTokens) {
		return {
			shouldFlush: false,
			reason: "below_min_batch",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * input.hardCeilingRatio) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	const tol = Math.max(1e-9, recomputePenalty * 1e-9);
	if (expectedSavings - recomputePenalty > tol) {
		return {
			shouldFlush: true,
			reason: "break_even",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	return {
		shouldFlush: false,
		reason: "not_profitable",
		coldTokensB: input.coldTokensB,
		suffixTokensS: input.suffixTokensS,
		totalTokens: input.totalTokens,
		contextWindow: input.contextWindow,
		expectedSavings,
		recomputePenalty,
	};
}

/**
 * Parameter-free LazySweep scheduler (Jia, Yang, Liu & Luo, arXiv:2612.28038 Algorithm 1).
 * Scans ordered unswept dead segments c_1 < ... < c_k deepest-first and sweeps the deepest
 * suffix c_j satisfying R_t(c_j) = sum_{i>=j}(p_i + r*g_i) >= K_t(c_j) = (w - r) * A_t(c_j).
 * On head-snapshot caches, callers pass A_t(c_j) = A_t(0) (all retained tokens), collapsing
 * cleanly to full-batch sweeping.
 */
export function evaluateLazySweepGate(input: LazySweepGateInput): BatchGateDecision {
	const cands = input.candidates;
	if (cands.length === 0) {
		return {
			shouldFlush: false,
			reason: "no_candidates",
			coldTokensB: 0,
			suffixTokensS: 0,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings: 0,
			recomputePenalty: 0,
		};
	}

	const r = Math.max(0.005, Math.min(1, Number.isFinite(input.cachePriceRatio) ? input.cachePriceRatio : 0.05));
	const w = Math.max(1.0, Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier : 1.0);
	const rewriteRate = Math.max(0, w - r);

	const n = cands.length;
	const suffixRent = new Array<number>(n);
	const suffixCold = new Array<number>(n);
	let accRent = 0;
	let accCold = 0;
	for (let i = n - 1; i >= 0; i--) {
		const cand = cands[i]!;
		const g = Math.max(0, cand.savingsTokens);
		const p = Math.max(0, cand.paidRentTokens);
		accRent += p + r * g;
		accCold += g;
		suffixRent[i] = accRent;
		suffixCold[i] = accCold;
	}

	const fullPenalty = rewriteRate * Math.max(0, cands[0]!.retainedAfterTokens);
	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * Math.min(0.95, input.hardCeilingRatio)) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: suffixCold[0]!,
			suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings: suffixRent[0]!,
			recomputePenalty: fullPenalty,
			sweepStartCandidateIdx: 0,
		};
	}

	// Zero/reduced-penalty free sweep when provider cache is already cold (post-compact piggyback or idle TTL expiry).
	// Uses strict 1-turn Bayesian EV: pCold * w * B >= (1 - pCold) * (w - r) * A (positive EV even with 0 future turns).
	if (input.freeSweep && Number.isFinite(input.freeSweep.coldProbability) && input.freeSweep.coldProbability > 0) {
		const pCold = Math.max(0, Math.min(1, input.freeSweep.coldProbability));
		const minIdx = input.freeSweep.minCandidateIndex ?? 0;
		let startJ = -1;
		for (let j = 0; j < n; j++) {
			if ((cands[j]!.messageIndex ?? 0) >= minIdx) {
				startJ = j;
				break;
			}
		}
		if (startJ >= 0) {
			const B = suffixCold[startJ]!;
			const A = Math.max(0, cands[startJ]!.retainedAfterTokens);
			const immediateSave = pCold * w * B;
			const expectedBust = (1 - pCold) * rewriteRate * A;
			if (B >= 400 && immediateSave + 1e-9 >= expectedBust) {
				return {
					shouldFlush: true,
					reason: input.freeSweep.reason,
					coldTokensB: B,
					suffixTokensS: A,
					totalTokens: input.totalTokens,
					contextWindow: input.contextWindow,
					expectedSavings: immediateSave,
					recomputePenalty: expectedBust,
					sweepStartCandidateIdx: startJ,
				};
			}
		}
	}

	// Fold-coordinated deferral: avoid paying a standalone LazySweep cache bust right before
	// an imminent Sawtooth compact_context fold (eliminates double cache-bust on head-snapshot caches).
	let effectiveMaxPayback = input.maxPaybackTurns;
	if (input.softBudgetTokens != null && input.softBudgetTokens > 0) {
		if (input.headSnapshotCache && input.totalTokens >= input.softBudgetTokens * 0.65) {
			return {
				shouldFlush: false,
				reason: "deferred_near_fold",
				coldTokensB: suffixCold[0]!,
				suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
				totalTokens: input.totalTokens,
				contextWindow: input.contextWindow,
				expectedSavings: suffixRent[0]!,
				recomputePenalty: fullPenalty,
			};
		}
		const headroom = Math.max(0, input.softBudgetTokens - input.totalTokens);
		const growth = Math.max(1_000, input.growthPerTurn ?? 2_500);
		const estTurnsToFold = headroom / growth;
		const horizonCap = Math.max(2, Math.floor(estTurnsToFold * 0.75));
		effectiveMaxPayback =
			effectiveMaxPayback != null && effectiveMaxPayback > 0
				? Math.min(effectiveMaxPayback, horizonCap)
				: horizonCap;
	}

	for (let j = 0; j < n; j++) {
		const R = suffixRent[j]!;
		const B = suffixCold[j]!;
		const A = Math.max(0, cands[j]!.retainedAfterTokens);
		const K = rewriteRate * A;
		const tol = Math.max(1e-9, K * 1e-9);
		const paybackOk =
			effectiveMaxPayback == null || effectiveMaxPayback <= 0
				? true
				: r * B > 0 && K <= effectiveMaxPayback * r * B + tol;
		if (R + tol >= K && paybackOk) {
			return {
				shouldFlush: true,
				reason: "lazysweep_rent",
				coldTokensB: suffixCold[j]!,
				suffixTokensS: A,
				totalTokens: input.totalTokens,
				contextWindow: input.contextWindow,
				expectedSavings: R,
				recomputePenalty: K,
				sweepStartCandidateIdx: j,
			};
		}
	}

	return {
		shouldFlush: false,
		reason: "rent_accruing",
		coldTokensB: suffixCold[0]!,
		suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
		totalTokens: input.totalTokens,
		contextWindow: input.contextWindow,
		expectedSavings: suffixRent[0]!,
		recomputePenalty: fullPenalty,
	};
}

/**
 * Empirically calibrated probability in [0, 1] that the provider's prompt cache has expired
 * after an idle gap of idleGapMs (calibrated across 60 real Pi sessions; conservative thresholds
 * so warm caches are not disturbed).
 */
export function estimateIdleColdCacheProbability(input: {
	idleGapMs: number;
	modelId?: string;
	provider?: string;
	cacheWriteMultiplier?: number;
}): number {
	const gapMin = Number.isFinite(input.idleGapMs) && input.idleGapMs > 0 ? input.idleGapMs / 60_000 : 0;
	if (gapMin < 5.5) return 0;
	const id = (input.modelId ?? "").toLowerCase();
	const prov = (input.provider ?? "").toLowerCase();
	// DeepSeek implicit cache stays 87.5%+ hot even past 60 min — never idle-sweep.
	if (id.includes("deepseek") || prov.includes("deepseek")) return 0;
	const w = Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier! : 1.0;
	// Explicit 1-hour extended cache-write tier (e.g. Anthropic 2.0x write).
	if (w >= 1.75) return gapMin >= 61 ? 0.95 : 0;
	// Explicit 5-minute ephemeral cache-write tier (e.g. Anthropic 1.25x write) or Claude.
	if (w >= 1.05 || id.includes("claude") || prov.includes("anthropic")) return gapMin >= 5.5 ? 0.95 : 0;
	// Gemini implicit cache: 71.1% cold at 30-60m, 86.5% cold at 60m+.
	if (prov === "google" || id.includes("gemini")) {
		if (gapMin >= 60) return 0.86;
		if (gapMin >= 35) return 0.72;
		return 0;
	}
	// Qwen, GLM, OpenAI, and other implicit-cache providers: ~100% cold at 60m+.
	return gapMin >= 60 ? 0.95 : 0;
}

// ---- Hot Recency Window ---- //

export function computeHotStartIndex(
	messages: readonly PagingMessageLike[],
	hotWindowTurns: number,
	options: { projectedTokensPerMessage?: readonly number[]; maxHotTokens?: number; minHotTurns?: number } = {},
): number {
	if (hotWindowTurns <= 0) return messages.length;
	const minHotTurns = Math.min(hotWindowTurns, Math.max(1, options.minHotTurns ?? 2));
	const maxHotTokens =
		options.maxHotTokens !== undefined && Number.isFinite(options.maxHotTokens) && options.maxHotTokens > 0
			? options.maxHotTokens
			: undefined;

	let turnsSeen = 0;
	let hotTokens = 0;
	let lastTurnStartIndex = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		hotTokens += options.projectedTokensPerMessage?.[i] ?? 0;
		if (msg && msg.role === "assistant") {
			if (
				maxHotTokens !== undefined &&
				turnsSeen >= minHotTurns &&
				hotTokens > maxHotTokens &&
				lastTurnStartIndex < messages.length
			) {
				return lastTurnStartIndex;
			}
			turnsSeen += 1;
			lastTurnStartIndex = i;
			if (turnsSeen >= hotWindowTurns) return i;
		}
	}
	return 0;
}

// ---- Artifact Key + Handle Formatting ---- //

function extractCodeSummaryTarget(code: string): string {
	for (const rawLine of code.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("//")) continue;
		return line.replace(/\s+/g, " ").slice(0, 48);
	}
	return "script";
}

function shortStableHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

const SHELL_PATH_TOKEN_RE =
	/^[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]{1,10}$|^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_./@-]*$/;

/**
 * Deterministically extract file paths targeted by common mutating shell forms
 * (sed -i / perl -i, rm/mv/cp/touch/truncate/patch/install, > / >> / tee redirects).
 * Conservative: only path-like tokens; unknown forms fall back to epoch-only advance.
 */
export function extractShellMutationPaths(command: string): string[] {
	const paths = new Set<string>();
	const addToken = (tok: string): void => {
		const t = tok.replace(/^["']|["']$/g, "");
		if (!t || t.startsWith("-") || t.startsWith("$") || /[*|;&<>]/.test(t)) return;
		if (SHELL_PATH_TOKEN_RE.test(t)) paths.add(t);
	};
	for (const m of command.matchAll(/(?:^|[\s;|])>{1,2}\s*([^\s;|&]+)/g)) addToken(m[1]!);
	for (const m of command.matchAll(/\btee\s+(?:-a\s+)?([^\s;|&]+)/g)) addToken(m[1]!);
	const sedMatch = command.match(/\b(?:sed|perl)\s+((?:-[^\s]+\s+)+)(?:'[^']*'|"[^"]*"|\S+)\s+([^;|&]+)/i);
	if (sedMatch && /i/.test(sedMatch[1]!)) for (const tok of sedMatch[2]!.trim().split(/\s+/)) addToken(tok);
	const fileOpMatch = command.match(/\b(?:rm|mv|cp|touch|truncate|patch|install)\s+([^;|&]+)/i);
	if (fileOpMatch) for (const tok of fileOpMatch[1]!.trim().split(/\s+/)) addToken(tok);
	return [...paths];
}

export function normalizeRepoPath(rawPath: string, cwd?: string): string {
	let norm = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	if (cwd) {
		const normCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		if (normCwd && norm.startsWith(normCwd + "/")) {
			norm = norm.slice(normCwd.length + 1);
		}
	}
	return norm;
}

export function extractArtifactInfo(
	toolName: string,
	input?: Record<string, unknown>,
	toolCallId?: string,
	cwd?: string,
): {
	artifactKey: string;
	summaryTarget: string;
	readPaths: string[];
	writePaths: string[];
	isFullFileRead: boolean;
} {
	const t = toolName.trim().toLowerCase();
	if (input && typeof input === "object") {
		const rawPath =
			typeof input.path === "string"
				? input.path
				: typeof input.file_path === "string"
					? input.file_path
					: undefined;
		if (rawPath && rawPath.trim().length > 0) {
			const norm = normalizeRepoPath(rawPath, cwd);
			if (t === "edit" || t === "write") {
				const unique = toolCallId || shortStableHash(JSON.stringify(input));
				return {
					artifactKey: `write:${t}:${norm}:${unique}`,
					summaryTarget: norm,
					readPaths: [],
					writePaths: [norm],
					isFullFileRead: false,
				};
			}
			const offset = input.offset !== undefined ? `:${String(input.offset)}` : "";
			const isFullFileRead = t === "read" && input.offset === undefined && input.limit === undefined;
			return {
				artifactKey: `file:${norm}`,
				summaryTarget: `${norm}${offset}`,
				readPaths: t === "read" ? [norm] : [],
				writePaths: [],
				isFullFileRead,
			};
		}
		if (typeof input.command === "string") {
			const fullCmd = input.command.trim();
			const firstLine = redactSecrets(fullCmd.split("\n")[0]!).text.slice(0, 64);
			return {
				artifactKey: `cmd:${shortStableHash(fullCmd)}`,
				summaryTarget: firstLine,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
		if (typeof input.pattern === "string") {
			const pat = input.pattern.slice(0, 48);
			const keys = Object.keys(input).sort();
			let serialized = pat;
			try {
				serialized = JSON.stringify(input, keys);
			} catch {
				serialized = pat;
			}
			return {
				artifactKey: `search:${t}:${shortStableHash(serialized)}`,
				summaryTarget: pat,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
		if (typeof input.code === "string" && input.code.trim().length > 0) {
			const normCode = input.code.trim();
			const readPaths: string[] = [];
			const writePaths: string[] = [];
			if (t === "codemode") {
				const writeSet = new Set<string>();
				for (const m of normCode.matchAll(/\btools\.(?:edit|write)\s*\(\s*\{[^}]*?\b(?:path|file_path)\s*:\s*["'`]([^"'`\n]+)["'`]/g)) {
					const norm = normalizeRepoPath(m[1]!, cwd);
					if (norm) writeSet.add(norm);
				}
				for (const p of writeSet) writePaths.push(p);
				const hasSideEffect = /\btools\.(?:edit|write|bash|powershell|compact_context)\s*\(/.test(normCode);
				if (!hasSideEffect && writePaths.length === 0) {
					const readSet = new Set<string>();
					for (const m of normCode.matchAll(/\btools\.read\s*\(\s*\{[^}]*?\b(?:path|file_path)\s*:\s*["'`]([^"'`\n]+)["'`]/g)) {
						const norm = normalizeRepoPath(m[1]!, cwd);
						if (norm) readSet.add(norm);
					}
					// Only bind single-file pure-read scripts so editing one file in a multi-file batch never prematurely supersedes sibling reads.
					if (readSet.size === 1) {
						for (const p of readSet) readPaths.push(p);
					}
				}
			}
			return {
				artifactKey: `${t}:${shortStableHash(normCode)}`,
				summaryTarget: extractCodeSummaryTarget(redactSecrets(normCode).text),
				readPaths,
				writePaths,
				isFullFileRead: false,
			};
		}
		const keys = Object.keys(input).sort();
		if (keys.length > 0) {
			let serialized = "";
			try {
				serialized = JSON.stringify(input, keys);
			} catch {
				serialized = keys.join(",");
			}
			return {
				artifactKey: `${t}:${shortStableHash(serialized)}`,
				summaryTarget: t,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
	}
	if (toolCallId) {
		return {
			artifactKey: `call:${t}:${toolCallId}`,
			summaryTarget: t,
			readPaths: [],
			writePaths: [],
			isFullFileRead: false,
		};
	}
	return {
		artifactKey: `tool:${t}`,
		summaryTarget: t,
		readPaths: [],
		writePaths: [],
		isFullFileRead: false,
	};
}

/** Generic fallback artifact keys (tool:<name>) must never be pinned globally. */
export function isGenericFallbackArtifactKey(artifactKey: string): boolean {
	return artifactKey.startsWith("tool:");
}

function formatRefId(seq: number): string {
	return `obs_${String(seq).padStart(3, "0")}`;
}

function formatCallRefId(seq: number): string {
	return `call_${String(seq).padStart(3, "0")}`;
}

function formatPagedOutHandle(
	refId: string,
	toolName: string,
	target: string,
	lines: number,
	bytes: number,
	supersededTag?: string,
	imageCount?: number,
): string {
	const kb = (bytes / 1024).toFixed(1);
	const tag = supersededTag ? ` (${supersededTag})` : "";
	const img = imageCount && imageCount > 0 ? ` | ${imageCount} image(s)` : "";
	return `[Paged out #${refId}${tag} | ${toolName} ${target} | ${lines} lines, ${kb}KB${img} | read_ref({id:"${refId}"})]`;
}

interface FoldableCallArgInfo {
	toolCallId: string;
	toolName: string;
	field: FoldedCallArgField;
	rawText: string;
	summaryTarget: string;
	lines: number;
	bytes: number;
}

function extractFoldableCallArg(block: Record<string, unknown>, cwd?: string): FoldableCallArgInfo | null {
	if (block.type !== "toolCall") return null;
	const toolCallId = typeof block.id === "string" && block.id.length > 0 ? block.id : "";
	const toolName = typeof block.name === "string" ? block.name.trim().toLowerCase() : "";
	const args = block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : null;
	if (!toolCallId || !toolName || !args) return null;

	let field: FoldedCallArgField | null = null;
	let rawText = "";
	let summaryTarget = toolName;

	if (toolName === "codemode" && typeof args.code === "string" && args.code.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "code";
		rawText = args.code;
		summaryTarget = extractCodeSummaryTarget(redactSecrets(args.code).text);
	} else if ((toolName === "bash" || toolName === "powershell") && typeof args.command === "string" && args.command.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "command";
		rawText = args.command;
		summaryTarget = args.command.trim().split("\n")[0]!.replace(/\s+/g, " ").slice(0, 48) || "shell";
	} else if (toolName === "write" && typeof args.content === "string" && args.content.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "content";
		rawText = args.content;
		const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "file";
		summaryTarget = normalizeRepoPath(p, cwd) || "file";
	} else if (toolName === "edit") {
		const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "file";
		summaryTarget = normalizeRepoPath(p, cwd) || "file";
		if (Array.isArray(args.edits)) {
			const serialized = JSON.stringify(args.edits, null, 2);
			if (serialized.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
				field = "edits";
				rawText = serialized;
			}
		} else if (typeof args.oldText === "string" || typeof args.newText === "string") {
			const serialized = JSON.stringify({ oldText: args.oldText, newText: args.newText }, null, 2);
			if (serialized.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
				field = "edit_flat";
				rawText = serialized;
			}
		}
	}
	if (!field || !rawText) return null;
	const lines = rawText.split("\n").length;
	const bytes = Buffer.byteLength(rawText, "utf8");
	return { toolCallId, toolName, field, rawText, summaryTarget, lines, bytes };
}

function applyFoldedCallArgToBlock(block: Record<string, unknown>, entry: FoldedCallArgEntry): Record<string, unknown> {
	const args = block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : {};
	let nextArgs: Record<string, unknown>;
	if (entry.field === "code") {
		nextArgs = { ...args, code: `// ${entry.handle}` };
	} else if (entry.field === "command") {
		nextArgs = { ...args, command: entry.handle };
	} else if (entry.field === "content") {
		nextArgs = { ...args, content: entry.handle };
	} else if (entry.field === "edits") {
		nextArgs = { ...args, edits: [{ oldText: `[Paged out #${entry.refId}]`, newText: entry.handle }] };
	} else {
		nextArgs = { ...args, oldText: `[Paged out #${entry.refId}]`, newText: entry.handle };
	}
	// Strip thoughtSignature when folding cold toolCall args so Gemini 3/4 uses Pi-AI's
	// skip_thought_signature_validator sentinel and drops multi-KB stale signature blobs.
	const { thoughtSignature: _droppedSig, ...rest } = block;
	return { ...rest, arguments: nextArgs };
}

function atomicWriteText(filePath: string, content: string): void {
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

// ---- VirtualPagingEngine (L3 Store + L2 Manifest + Monotonic foldedMap) ---- //

const MIN_FOLDABLE_THINKING_CHARS = 40;

interface FoldableThinkingInfo {
	key: string;
	thinkingChars: number;
}

/**
 * Compute a deterministic, prefix-cache-stable identity key for an assistant message that
 * carries historical thinking blocks alongside at least one non-thinking block (text or toolCall).
 * Never returns a key if stripping thinking would leave the assistant message with empty content.
 */
function extractFoldableAssistantThinking(msg: PagingMessageLike): FoldableThinkingInfo | null {
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return null;
	let thinkingChars = 0;
	let hasNonThinking = false;
	let firstToolCallId = "";
	const hashSamples: string[] = [];
	for (const item of msg.content) {
		if (!item || typeof item !== "object") continue;
		const blk = item as Record<string, unknown>;
		if (blk.type === "thinking" && typeof blk.thinking === "string") {
			thinkingChars += blk.thinking.length;
			if (hashSamples.length < 2 && blk.thinking.length > 0) hashSamples.push(blk.thinking.slice(0, 256));
		} else {
			hasNonThinking = true;
			if (blk.type === "toolCall" && typeof blk.id === "string" && blk.id && !firstToolCallId) {
				firstToolCallId = blk.id;
			} else if (blk.type === "text" && typeof blk.text === "string" && hashSamples.length < 3 && blk.text.length > 0) {
				hashSamples.push(blk.text.slice(0, 256));
			}
		}
	}
	if (!hasNonThinking || thinkingChars < MIN_FOLDABLE_THINKING_CHARS) return null;
	const key = firstToolCallId
		? `tc:${firstToolCallId}`
		: `msg:${createHash("sha256").update(hashSamples.join("|")).digest("hex").slice(0, 16)}`;
	return { key, thinkingChars };
}

function textBlockKey(text: string): string {
	return `txt:${createHash("sha256").update(text.slice(0, 256) + ":" + text.length).digest("hex").slice(0, 16)}`;
}

interface ColdCandidate {
	kind: "toolResult" | "toolCall" | "thinking" | "text";
	index: number;
	toolCallId: string;
	/** Unique key in paidRent ("<toolCallId>", "call:<toolCallId>", or "think:<key>"). */
	rentKey: string;
	ref?: RefRecord;
	callArg?: FoldableCallArgInfo;
	thinkingKey?: string;
	textKey?: string;
	textRaw?: string;
	savingsTokens: number;
	retainedAfterTokens: number;
}

export class VirtualPagingEngine {
	public readonly config: PagingConfig;
	public readonly refsDir: string;
	public readonly checkpointPath: string;
	private nextRefSeq = 1;
	private foldedMap: Record<string, string> = {};
	private foldedCallArgsMap: Record<string, FoldedCallArgEntry> = {};
	private foldedThinkingKeys: Record<string, true> = {};
	/** Monotonic map of piggyback-folded long assistant text blocks (key -> lossless stub handle). */
	private foldedTextBlocks: Record<string, string> = {};
	private pinnedArtifacts = new Set<string>();
	private refs: Record<string, RefRecord> = {};
	private toolCallToRef: Record<string, string> = {};
	private manifest: ManifestEntry[] = [];
	private flushCount = 0;
	private faultCount = 0;
	private tokensSavedTotal = 0;
	private paidRent: Record<string, number> = {};
	private paidCallArgRent: Record<string, number> = {};
	private paidThinkingRent: Record<string, number> = {};
	/** Savings folded via piggyback (keyed by tcId / thinking key). Added back for gate pricing so
	 * flush timing stays identical to the pre-piggyback engine (piggybacks are gate-blind). */
	private pbFoldedSavings = new Map<string, number>();
	private lastMutationSeq: Record<string, number> = {};
	private workspaceEpoch = 0;
	private cwd?: string;
	private pendingChildren = new Map<string, { reads: Set<string>; writes: Set<string>; hasOtherCalls: boolean }>();
	private lastRentTurn: number | null = null;
	private checkpointDirty = false;
	private refsDirEnsured = false;
	private refsByArtifact = new Map<string, Set<string>>();
	private manifestIndexByRefId = new Map<string, number>();
	private pendingRefWrites = new Map<string, { filePath: string; content: string }>();
	private inMemoryRefText = new Map<string, string>();
	private foldedProjectionCache = new WeakMap<
		object,
		{ role: string; toolCallId: string; contentRef: unknown; handle: string; projected: PagingMessageLike }
	>();
	private foldedAssistantProjectionCache = new WeakMap<
		object,
		{ contentRef: unknown; foldedSig: string; projected: PagingMessageLike }
	>();

	public constructor(sessionDir: string, configInput: Partial<PagingConfig> = {}) {
		this.config = { ...DEFAULT_PAGING_CONFIG, ...configInput };
		this.cwd = configInput.cwd;
		this.refsDir = join(sessionDir, "refs");
		this.checkpointPath = join(sessionDir, "v4-paging.json");
		this.ensureRefsDir();
		this.loadCheckpoint();
	}

	private ensureRefsDir(): void {
		if (this.refsDirEnsured) return;
		mkdirSync(this.refsDir, { recursive: true });
		this.refsDirEnsured = true;
	}

	private indexRefArtifact(refId: string, artifactKey: string): void {
		let bucket = this.refsByArtifact.get(artifactKey);
		if (!bucket) {
			bucket = new Set<string>();
			this.refsByArtifact.set(artifactKey, bucket);
		}
		bucket.add(refId);
	}

	private rebuildLookupIndices(): void {
		this.refsByArtifact.clear();
		this.manifestIndexByRefId.clear();
		for (const ref of Object.values(this.refs)) {
			this.indexRefArtifact(ref.refId, ref.artifactKey);
		}
		for (let i = 0; i < this.manifest.length; i++) {
			this.manifestIndexByRefId.set(this.manifest[i]!.refId, i);
		}
	}

	private flushPendingRefWrites(): void {
		if (this.pendingRefWrites.size === 0) return;
		this.ensureRefsDir();
		for (const [refId, item] of this.pendingRefWrites) {
			try {
				atomicWriteText(item.filePath, item.content);
				this.pendingRefWrites.delete(refId);
			} catch {
				// keep buffered in memory if disk write fails
			}
		}
	}

	public setCwd(cwd?: string): void {
		if (cwd) this.cwd = cwd;
	}

	public getManifest(): readonly ManifestEntry[] {
		return this.manifest;
	}

	/**
	 * Return toolCallIds of resident (unfolded) refs marked superseded by a later edit
	 * or fresher duplicate observation so surgical curation can prioritize them.
	 */
	public getSupersededToolCallIds(): Set<string> {
		const out = new Set<string>();
		for (const ref of Object.values(this.refs)) {
			if (!ref.superseded) continue;
			if (Object.prototype.hasOwnProperty.call(this.foldedMap, ref.toolCallId)) continue;
			out.add(ref.toolCallId);
		}
		return out;
	}

	public getStats() {
		return {
			flushCount: this.flushCount,
			faultCount: this.faultCount,
			tokensSavedTotal: this.tokensSavedTotal,
			foldedCount: Object.keys(this.foldedMap).length,
			foldedCallArgsCount: Object.keys(this.foldedCallArgsMap).length,
			foldedThinkingCount: Object.keys(this.foldedThinkingKeys).length,
			pinnedCount: this.pinnedArtifacts.size,
			manifestCount: this.manifest.length,
		};
	}

	public loadCheckpoint(): boolean {
		if (!existsSync(this.checkpointPath)) return false;
		try {
			const raw = JSON.parse(readFileSync(this.checkpointPath, "utf8")) as Partial<PagingCheckpoint>;
			if (raw.version !== 1 || !raw.foldedMap || !raw.refs || !raw.toolCallToRef || !Array.isArray(raw.manifest)) {
				return false;
			}
			this.nextRefSeq = typeof raw.nextRefSeq === "number" ? raw.nextRefSeq : 1;
			this.foldedMap = { ...raw.foldedMap };
			this.foldedCallArgsMap =
				raw.foldedCallArgsMap && typeof raw.foldedCallArgsMap === "object" ? { ...raw.foldedCallArgsMap } : {};
			this.foldedThinkingKeys =
				raw.foldedThinkingKeys && typeof raw.foldedThinkingKeys === "object" ? { ...raw.foldedThinkingKeys } : {};
			const rawPinned = Array.isArray(raw.pinnedArtifacts) ? raw.pinnedArtifacts : [];
			const filteredPinned = rawPinned.filter(
				(k) => typeof k === "string" && !isGenericFallbackArtifactKey(k) && !k.startsWith("epr:"),
			);
			const purgedGenericPins = filteredPinned.length !== rawPinned.length;
			this.pinnedArtifacts = new Set(filteredPinned);
			this.refs = { ...raw.refs };
			this.toolCallToRef = { ...raw.toolCallToRef };
			this.manifest = [...raw.manifest];
			this.flushCount = typeof raw.flushCount === "number" ? raw.flushCount : 0;
			this.faultCount = typeof raw.faultCount === "number" ? raw.faultCount : 0;
			this.tokensSavedTotal = typeof raw.tokensSavedTotal === "number" ? raw.tokensSavedTotal : 0;
			this.paidRent = raw.paidRent && typeof raw.paidRent === "object" ? { ...raw.paidRent } : {};
			this.paidCallArgRent =
				raw.paidCallArgRent && typeof raw.paidCallArgRent === "object" ? { ...raw.paidCallArgRent } : {};
			this.paidThinkingRent =
				raw.paidThinkingRent && typeof raw.paidThinkingRent === "object" ? { ...raw.paidThinkingRent } : {};
			this.pbFoldedSavings =
				raw.pbSavings && typeof raw.pbSavings === "object" ? new Map(Object.entries(raw.pbSavings as Record<string, number>)) : new Map();
			this.foldedTextBlocks =
				raw.foldedTextBlocks && typeof raw.foldedTextBlocks === "object" ? { ...raw.foldedTextBlocks } : {};
			this.lastMutationSeq = raw.lastMutationSeq && typeof raw.lastMutationSeq === "object" ? { ...raw.lastMutationSeq } : {};
			this.workspaceEpoch = typeof raw.workspaceEpoch === "number" ? raw.workspaceEpoch : 0;
			this.rebuildLookupIndices();
			this.checkpointDirty = purgedGenericPins;
			return true;
		} catch {
			return false;
		}
	}

	public saveCheckpoint(): void {
		this.checkpointDirty = false;
		this.flushPendingRefWrites();
		const cp: PagingCheckpoint = {
			version: 1,
			nextRefSeq: this.nextRefSeq,
			foldedMap: { ...this.foldedMap },
			...(Object.keys(this.foldedCallArgsMap).length > 0
				? { foldedCallArgsMap: { ...this.foldedCallArgsMap } }
				: {}),
			...(Object.keys(this.foldedThinkingKeys).length > 0
				? { foldedThinkingKeys: { ...this.foldedThinkingKeys } }
				: {}),
			pinnedArtifacts: [...this.pinnedArtifacts],
			refs: { ...this.refs },
			toolCallToRef: { ...this.toolCallToRef },
			manifest: [...this.manifest],
			flushCount: this.flushCount,
			faultCount: this.faultCount,
			tokensSavedTotal: this.tokensSavedTotal,
			paidRent: { ...this.paidRent },
			...(Object.keys(this.paidCallArgRent).length > 0 ? { paidCallArgRent: { ...this.paidCallArgRent } } : {}),
			...(Object.keys(this.paidThinkingRent).length > 0 ? { paidThinkingRent: { ...this.paidThinkingRent } } : {}),
			...(this.pbFoldedSavings.size > 0 ? { pbSavings: Object.fromEntries(this.pbFoldedSavings) } : {}),
			...(Object.keys(this.foldedTextBlocks).length > 0 ? { foldedTextBlocks: { ...this.foldedTextBlocks } } : {}),
			lastMutationSeq: { ...this.lastMutationSeq },
			workspaceEpoch: this.workspaceEpoch,
		};
		try {
			this.ensureRefsDir();
			atomicWriteText(this.checkpointPath, redactSecrets(JSON.stringify(cp)).text);
		} catch {
			// best-effort persistence
		}
	}

	public flushCheckpointIfDirty(): boolean {
		if (!this.checkpointDirty && this.pendingRefWrites.size === 0) return false;
		this.saveCheckpoint();
		return true;
	}

	private hasFoldedArtifact(artifactKey: string): boolean {
		const ids = this.refsByArtifact.get(artifactKey);
		if (!ids || ids.size === 0) return false;
		const isEpochScoped = artifactKey.startsWith("cmd:") || artifactKey.startsWith("search:");
		for (const refId of ids) {
			const ref = this.refs[refId];
			if (!ref || ref.superseded) continue;
			if (!Object.prototype.hasOwnProperty.call(this.foldedMap, ref.toolCallId)) continue;
			if (isEpochScoped && ref.epoch !== undefined && ref.epoch !== this.workspaceEpoch) continue;
			return true;
		}
		return false;
	}

	private updateManifestStatus(refId: string, status: ManifestEntry["status"]): void {
		const idx = this.manifestIndexByRefId.get(refId);
		if (idx !== undefined && this.manifest[idx]) this.manifest[idx]!.status = status;
	}

	private markRefSuperseded(ref: RefRecord, tag: string): void {
		if (ref.superseded) return;
		ref.superseded = true;
		// Prefix-cache monotonicity invariant: NEVER mutate an already-committed foldedMap handle.
		if (!Object.prototype.hasOwnProperty.call(this.foldedMap, ref.toolCallId)) {
			ref.handle = formatPagedOutHandle(ref.refId, ref.toolName, ref.summaryTarget, ref.lines, ref.bytes, tag, ref.image?.count);
			const idx = this.manifestIndexByRefId.get(ref.refId);
			const entry = idx !== undefined ? this.manifest[idx] : undefined;
			if (entry && (entry.status === "resident" || entry.status === "pinned")) entry.status = "superseded";
		}
	}

	/**
	 * Record a successful file mutation (direct edit/write or nested codemode child edit/write):
	 * - Bumps workspaceEpoch & lastMutationSeq[normPath].
	 * - Clears stale pre-edit file pin and prior-epoch cmd/search pins.
	 * - Marks earlier snapshots superseded iff EVERY path in ref.readPaths has been mutated after ref.seq.
	 */
	public recordFileMutation(rawPath: string): void {
		const norm = normalizeRepoPath(rawPath, this.cwd);
		if (!norm) return;
		const mutSeq = this.nextRefSeq++;
		this.lastMutationSeq[norm] = mutSeq;
		this.workspaceEpoch += 1;

		this.pinnedArtifacts.delete(`file:${norm}`);
		for (const pinnedKey of [...this.pinnedArtifacts]) {
			if (pinnedKey.startsWith("cmd:") || pinnedKey.startsWith("search:")) {
				this.pinnedArtifacts.delete(pinnedKey);
			}
		}

		for (const ref of Object.values(this.refs)) {
			if (ref.superseded || !ref.readPaths || ref.readPaths.length === 0) continue;
			const refSeq = ref.seq ?? 0;
			if (ref.readPaths.every((p) => (this.lastMutationSeq[p] ?? 0) > refSeq)) {
				this.markRefSuperseded(ref, "superseded by edit");
			}
		}
		this.checkpointDirty = true;
	}

	private clearCommandPins(): void {
		for (const pinnedKey of [...this.pinnedArtifacts]) {
			if (pinnedKey.startsWith("cmd:") || pinnedKey.startsWith("search:")) {
				this.pinnedArtifacts.delete(pinnedKey);
			}
		}
	}

	/**
	 * Record a successful mutating shell command (bash/powershell):
	 * - Broad git working-tree ops (checkout/switch/reset/pull/merge/rebase/revert/apply/stash)
	 *   advance the epoch, clear cmd/search pins, and supersede live file-read snapshots.
	 * - Path-targeted mutations (sed -i, rm, mv, cp, touch, truncate, patch, > redirects)
	 *   route extracted paths through recordFileMutation.
	 * - Other mutating commands (npm install, make, docker, ...) advance the epoch and clear
	 *   cmd/search pins so post-run verification never permanently pins stale logs.
	 */
	public recordShellMutation(command: string): void {
		if (!command || !isMutatingShellCommand(command)) return;
		if (/\bgit\s+(?:checkout|switch|reset|pull|merge|rebase|revert|apply|stash)\b/i.test(command)) {
			this.workspaceEpoch += 1;
			this.clearCommandPins();
			for (const ref of Object.values(this.refs)) {
				if (!ref.superseded && ref.readPaths && ref.readPaths.length > 0) {
					this.markRefSuperseded(ref, "superseded by shell");
				}
			}
			this.checkpointDirty = true;
			return;
		}
		const paths = extractShellMutationPaths(command);
		if (paths.length > 0) {
			for (const p of paths) this.recordFileMutation(p);
			return;
		}
		// Dependency installs change the workspace tree; pure verification runs
		// (npm run/test/build, make, tsc, git add/commit/push) do NOT advance the epoch
		// so legitimate build-log working-set fault pinning is preserved.
		const installLike =
			/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|ci)\b|\b(?:cargo|go)\s+(?:install|get|mod)\b|\bpip3?\s+install\b/i.test(
				command,
			);
		if (!installLike) return;
		this.workspaceEpoch += 1;
		this.clearCommandPins();
		this.checkpointDirty = true;
	}

	/**
	 * Register an externally archived payload (e.g. EPR full log) under a stable refId so
	 * read_ref can recall it losslessly. Never touches foldedMap, fault counters, or the
	 * monotonic ref sequence.
	 */
	public registerExternalRef(input: {
		refId: string;
		toolName: string;
		summaryTarget: string;
		filePath: string;
		bytes: number;
		lines: number;
	}): void {
		if (this.refs[input.refId]) return;
		const timestamp = new Date().toISOString();
		const handle = `[EPR archive #${input.refId} | ${input.toolName} ${input.summaryTarget} | ${input.lines} lines, ${input.bytes}B | recall: read_ref({id:"${input.refId}"})]`;
		this.refs[input.refId] = {
			refId: input.refId,
			toolCallId: `external:${input.refId}`,
			toolName: input.toolName,
			artifactKey: `epr:${input.refId}`,
			summaryTarget: input.summaryTarget,
			filePath: input.filePath,
			lines: input.lines,
			bytes: input.bytes,
			estimatedTokens: Math.ceil(input.bytes / 3.8),
			isError: false,
			foldable: false,
			createdAt: timestamp,
			handle,
			seq: this.nextRefSeq,
			epoch: this.workspaceEpoch,
		};
		this.indexRefArtifact(input.refId, `epr:${input.refId}`);
		this.manifestIndexByRefId.set(input.refId, this.manifest.length);
		this.manifest.push({
			seq: this.nextRefSeq,
			refId: input.refId,
			toolCallId: `external:${input.refId}`,
			toolName: input.toolName,
			artifactKey: `epr:${input.refId}`,
			summaryTarget: input.summaryTarget,
			lines: input.lines,
			bytes: input.bytes,
			isError: false,
			status: "resident",
			timestamp,
		});
		this.checkpointDirty = true;
	}

	public estimatePinnedResidentTokens(messages: readonly PagingMessageLike[], charsPerToken = 3.8): number {
		let total = 0;
		for (const msg of messages) {
			if (msg.role !== "toolResult" || !msg.toolCallId) continue;
			if (Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)) continue;
			const refId = this.toolCallToRef[msg.toolCallId];
			if (!refId) continue;
			const ref = this.refs[refId];
			if (!ref || ref.superseded || !this.pinnedArtifacts.has(ref.artifactKey)) continue;
			total += estimateMessageTokens(msg, charsPerToken);
		}
		return total;
	}

	public recordAndWrapToolResult(input: RecordToolResultInput): RecordToolResultOutput {
		let effectiveContent: unknown = input.content;
		let wrappedContent: PagingTextBlock[] | undefined;
		let didWrapHsa = false;

		if (this.config.enableHsaEmptyWrap) {
			const hsa = applyHsaEmptyWrapper(input.toolName, input.content, input.isError);
			if (hsa.wrapped && hsa.content) {
				effectiveContent = hsa.content;
				wrappedContent = hsa.content;
				didWrapHsa = true;
			}
		}

		// Nested calls inside codemode: aggregate file read/write provenance and record mutations immediately.
		if (input.parentToolCallId) {
			let bucket = this.pendingChildren.get(input.parentToolCallId);
			if (!bucket) {
				bucket = { reads: new Set<string>(), writes: new Set<string>(), hasOtherCalls: false };
				this.pendingChildren.set(input.parentToolCallId, bucket);
				if (this.pendingChildren.size > 64) {
					const oldest = this.pendingChildren.keys().next().value;
					if (oldest !== undefined) this.pendingChildren.delete(oldest);
				}
			}
			const childTool = input.toolName.trim().toLowerCase();
			const rawChildPath =
				typeof input.input?.path === "string"
					? input.input.path
					: typeof input.input?.file_path === "string"
						? input.input.file_path
						: undefined;
			const childPath = rawChildPath && rawChildPath.trim() ? normalizeRepoPath(rawChildPath, this.cwd) : undefined;
			if (
				!input.isError &&
				(childTool === "bash" || childTool === "powershell") &&
				typeof input.input?.command === "string"
			) {
				this.recordShellMutation(input.input.command);
			}
			if (!input.isError && childTool === "read" && childPath) {
				bucket.reads.add(childPath);
			} else if (!input.isError && (childTool === "edit" || childTool === "write") && childPath) {
				bucket.writes.add(childPath);
				this.recordFileMutation(childPath);
			} else if (childTool !== "grep" && childTool !== "find" && childTool !== "ls") {
				bucket.hasOtherCalls = true;
			}
			return { wrappedContent, didWrapHsa, detectedFault: false };
		}

		if (input.toolName === "read_ref" || input.toolName === "compact_context") {
			return { wrappedContent, didWrapHsa, detectedFault: false };
		}

		const { text: rawText, hasNonText } = extractTextAndMedia(effectiveContent);
		// v6.6: persisted recall artifacts never carry secrets (prompt content is untouched).
		const safeRawText = redactSecrets(rawText).text;
		const imageInfo = extractImageInfo(effectiveContent);
		const info = extractArtifactInfo(input.toolName, input.input, input.toolCallId, this.cwd);
		const artifactKey = info.artifactKey;
		const summaryTarget = redactSecrets(info.summaryTarget).text;
		const isErrorPayload = Boolean(input.isError) || isShellErrorOutput(input.toolName, rawText);

		// Consume any buffered nested codemode provenance for this outer tool call.
		const childProv = this.pendingChildren.get(input.toolCallId);
		if (childProv) this.pendingChildren.delete(input.toolCallId);

		// Direct edit/write triggers file-mutation supersession & workspace epoch advance.
		if (!isErrorPayload && info.writePaths.length > 0) {
			for (const wp of info.writePaths) this.recordFileMutation(wp);
		}

		// Mutating shell commands advance workspace provenance too (git checkout, sed -i, rm, ...).
		if (
			!isErrorPayload &&
			(input.toolName === "bash" || input.toolName === "powershell") &&
			typeof input.input?.command === "string"
		) {
			this.recordShellMutation(input.input.command);
		}

		let readPaths = info.readPaths;
		if (
			!isErrorPayload &&
			readPaths.length === 0 &&
			childProv &&
			childProv.reads.size > 0 &&
			childProv.writes.size === 0 &&
			!childProv.hasOtherCalls
		) {
			readPaths = [...childProv.reads];
		}

		// Fault detection: re-reading an already-folded non-superseded artifact pins it without mutating handles.
		// Never fault/pin on generic fallback keys (tool:<name>) which would brick paging for the whole tool.
		let detectedFault = false;
		if (!isGenericFallbackArtifactKey(artifactKey) && this.hasFoldedArtifact(artifactKey)) {
			detectedFault = true;
			this.faultCount += 1;
			this.pinnedArtifacts.add(artifactKey);
		}

		// Fresher non-error duplicate cmd:<fullHash> or full/identical-slice file read supersedes older unfolded copies (O(1) artifact bucket).
		const siblingIds = !isErrorPayload ? this.refsByArtifact.get(artifactKey) : undefined;
		if (siblingIds && siblingIds.size > 0) {
			const isBroad = artifactKey.startsWith("cmd:") || (artifactKey.startsWith("file:") && info.isFullFileRead);
			if (isBroad) {
				for (const id of siblingIds) {
					const prev = this.refs[id];
					if (prev && prev.toolCallId !== input.toolCallId && !prev.superseded) {
						this.markRefSuperseded(prev, "superseded");
					}
				}
			} else if (artifactKey.startsWith("file:")) {
				for (const id of siblingIds) {
					const prev = this.refs[id];
					if (prev && prev.summaryTarget === summaryTarget && prev.toolCallId !== input.toolCallId && !prev.superseded) {
						this.markRefSuperseded(prev, "superseded");
					}
				}
			}
		}

		const existingRefId = this.toolCallToRef[input.toolCallId];
		if (existingRefId && this.refs[existingRefId]) {
			if (detectedFault || this.checkpointDirty) {
				if (input.deferCheckpoint) this.checkpointDirty = true;
				else this.saveCheckpoint();
			}
			return {
				refRecord: this.refs[existingRefId],
				wrappedContent,
				didWrapHsa,
				detectedFault,
				pinnedArtifactKey: detectedFault ? artifactKey : undefined,
			};
		}

		const seq = this.nextRefSeq++;
		const refId = formatRefId(seq);
		const filePath = join(this.refsDir, `${refId}.txt`);
		const lines = rawText.length === 0 ? 0 : rawText.split("\n").length;
		const bytes = Buffer.byteLength(rawText, "utf8");

		// Cold-image paging: archive the first image snapshot so the whole multimodal
		// toolResult becomes foldable; read_ref pages the image back losslessly.
		let imageArchive: RefRecord["image"] | undefined;
		if (!isErrorPayload && imageInfo.count > 0 && imageInfo.first) {
			const img = imageInfo.first;
			try {
				this.ensureRefsDir();
				if (typeof img.data === "string" && img.data.length > 0) {
					const ext = (img.mimeType ?? "image/png").split("/")[1]?.split("+")[0] ?? "png";
					const imgPath = join(this.refsDir, `${refId}.img.${ext}`);
					writeFileSync(imgPath, Buffer.from(img.data, "base64"));
					imageArchive = { path: imgPath, mimeType: img.mimeType ?? "image/png", count: imageInfo.count };
				} else if (typeof img.path === "string" && existsSync(img.path)) {
					imageArchive = { path: img.path, mimeType: img.mimeType ?? "image/png", count: imageInfo.count };
				}
			} catch {
				// archive failed -> keep multimodal result resident (non-foldable)
			}
		}

		const estimatedTokens =
			estimateTextTokens(rawText) + (imageArchive ? IMAGE_ESTIMATED_TOKENS * imageInfo.count : 0);
		const handle = formatPagedOutHandle(refId, input.toolName, summaryTarget, lines, bytes, undefined, imageArchive?.count);
		const handleTokens = estimateTextTokens(handle);
		const foldable =
			!isErrorPayload &&
			(!hasNonText || imageArchive != null) &&
			estimatedTokens >= this.config.minFoldableTokens &&
			estimatedTokens > handleTokens;

		if (foldable) {
			if (input.deferCheckpoint) {
				this.pendingRefWrites.set(refId, { filePath, content: safeRawText });
			} else {
				try {
					this.ensureRefsDir();
					atomicWriteText(filePath, safeRawText);
				} catch {
					this.pendingRefWrites.set(refId, { filePath, content: safeRawText });
				}
			}
		} else {
			// Non-foldable outputs never page out; keep bounded in-memory copy for explicit read_ref without disk churn.
			if (this.inMemoryRefText.size >= 256) {
				const oldest = this.inMemoryRefText.keys().next().value;
				if (oldest !== undefined) this.inMemoryRefText.delete(oldest);
			}
			this.inMemoryRefText.set(refId, safeRawText);
		}

		const timestamp = new Date().toISOString();
		const record: RefRecord = {
			refId,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			artifactKey,
			summaryTarget,
			filePath,
			lines,
			bytes,
			estimatedTokens,
			isError: isErrorPayload,
			foldable,
			createdAt: timestamp,
			handle,
			seq,
			epoch: this.workspaceEpoch,
			...(readPaths.length > 0 ? { readPaths } : {}),
			...(imageArchive ? { image: imageArchive } : {}),
		};

		this.refs[refId] = record;
		this.toolCallToRef[input.toolCallId] = refId;
		this.indexRefArtifact(refId, artifactKey);
		this.manifestIndexByRefId.set(refId, this.manifest.length);
		this.manifest.push({
			seq,
			refId,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			artifactKey,
			summaryTarget,
			lines,
			bytes,
			isError: isErrorPayload,
			status: isErrorPayload ? "error" : this.pinnedArtifacts.has(artifactKey) ? "pinned" : "resident",
			timestamp,
		});
		if (input.deferCheckpoint) {
			this.checkpointDirty = true;
		} else {
			this.saveCheckpoint();
		}

		return {
			refRecord: record,
			wrappedContent,
			didWrapHsa,
			detectedFault,
			pinnedArtifactKey: detectedFault ? artifactKey : undefined,
		};
	}

	private projectAssistantMessage<T extends PagingMessageLike>(msg: T): { projected: T; changed: boolean } {
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) return { projected: msg, changed: false };
		const foldedMap = this.foldedCallArgsMap;
		const thinkInfo = extractFoldableAssistantThinking(msg);
		const stripThinking = Boolean(
			thinkInfo && Object.prototype.hasOwnProperty.call(this.foldedThinkingKeys, thinkInfo.key),
		);
		let foldedSig = stripThinking ? `think:${thinkInfo!.key};` : "";
		for (const item of msg.content) {
			if (!item || typeof item !== "object") continue;
			const blk = item as Record<string, unknown>;
			if (blk.type === "toolCall" && typeof blk.id === "string" && Object.prototype.hasOwnProperty.call(foldedMap, blk.id)) {
				foldedSig += `${blk.id}:${foldedMap[blk.id]!.refId};`;
			} else if (blk.type === "text" && typeof blk.text === "string" && blk.text.length >= MIN_FOLDABLE_TEXT_CHARS) {
				const key = textBlockKey(blk.text);
				if (Object.prototype.hasOwnProperty.call(this.foldedTextBlocks, key)) foldedSig += `txt:${key};`;
			}
		}
		if (!foldedSig) return { projected: msg, changed: false };
		const cached = this.foldedAssistantProjectionCache.get(msg as object);
		if (cached && cached.contentRef === msg.content && cached.foldedSig === foldedSig) {
			return { projected: cached.projected as T, changed: true };
		}
		const mapped: unknown[] = [];
		for (const item of msg.content) {
			if (!item || typeof item !== "object") {
				mapped.push(item);
				continue;
			}
			const blk = item as Record<string, unknown>;
			if (stripThinking && blk.type === "thinking") continue;
			if (blk.type === "text" && typeof blk.text === "string" && blk.text.length >= MIN_FOLDABLE_TEXT_CHARS) {
				const handle = this.foldedTextBlocks[textBlockKey(blk.text)];
				if (handle) {
					mapped.push({ ...blk, text: handle });
					continue;
				}
			}
			if (blk.type === "toolCall" && typeof blk.id === "string" && Object.prototype.hasOwnProperty.call(foldedMap, blk.id)) {
				mapped.push(applyFoldedCallArgToBlock(blk, foldedMap[blk.id]!));
			} else {
				mapped.push(item);
			}
		}
		// Safety guard: never emit an empty assistant content array.
		const finalContent = mapped.length > 0 ? mapped : msg.content;
		const projected: T = { ...msg, content: finalContent };
		this.foldedAssistantProjectionCache.set(msg as object, {
			contentRef: msg.content,
			foldedSig,
			projected,
		});
		return { projected, changed: true };
	}

	/** Fold one piggyback candidate (sub-threshold call arg / thinking). Returns true if newly folded. */
	private foldPiggyback(pb: ColdCandidate): boolean {
		if (pb.kind === "thinking" && pb.thinkingKey) {
			if (this.foldedThinkingKeys[pb.thinkingKey]) return false;
			this.foldedThinkingKeys[pb.thinkingKey] = true;
			this.pbFoldedSavings.set(pb.thinkingKey, pb.savingsTokens);
			return true;
		}
		if (pb.kind === "toolCall" && pb.callArg) {
			if (Object.prototype.hasOwnProperty.call(this.foldedCallArgsMap, pb.toolCallId)) return false;
			this.commitCallArgFold(pb.callArg);
			this.pbFoldedSavings.set(pb.toolCallId, pb.savingsTokens);
			return true;
		}
		if (pb.kind === "text" && pb.textKey && pb.textRaw !== undefined) {
			if (Object.prototype.hasOwnProperty.call(this.foldedTextBlocks, pb.textKey)) return false;
			this.commitTextFold(pb.textKey, pb.textRaw);
			this.pbFoldedSavings.set(pb.textKey, pb.savingsTokens);
			return true;
		}
		return false;
	}

	private createFoldRef(info: FoldableCallArgInfo): { refId: string; handle: string } {
		const seq = this.nextRefSeq++;
		const refId = formatCallRefId(seq);
		const filePath = join(this.refsDir, `${refId}.txt`);
		const safeRawText = redactSecrets(info.rawText).text;
		const safeSummaryTarget = redactSecrets(info.summaryTarget).text;
		const lines = safeRawText.length === 0 ? 0 : safeRawText.split("\n").length;
		const bytes = Buffer.byteLength(safeRawText, "utf8");
		const handle = formatPagedOutHandle(refId, info.toolName, safeSummaryTarget, lines, bytes);
		const timestamp = new Date().toISOString();
		const artifactKey = `call:${info.toolName}:${info.toolCallId}`;

		this.inMemoryRefText.set(refId, safeRawText);
		this.pendingRefWrites.set(refId, { filePath, content: safeRawText });

		const record: RefRecord = {
			refId,
			toolCallId: info.toolCallId,
			toolName: info.toolName,
			artifactKey,
			summaryTarget: safeSummaryTarget,
			filePath,
			lines,
			bytes,
			estimatedTokens: estimateTextTokens(safeRawText),
			isError: false,
			foldable: true,
			createdAt: timestamp,
			handle,
			seq,
			epoch: this.workspaceEpoch,
		};
		this.refs[refId] = record;
		this.indexRefArtifact(refId, artifactKey);
		this.manifestIndexByRefId.set(refId, this.manifest.length);
		this.manifest.push({
			seq,
			refId,
			toolCallId: info.toolCallId,
			toolName: info.toolName,
			artifactKey,
			summaryTarget: safeSummaryTarget,
			lines,
			bytes,
			isError: false,
			status: "folded",
			timestamp,
		});

		return { refId, handle };
	}

	private commitCallArgFold(info: FoldableCallArgInfo): FoldedCallArgEntry {
		const { refId, handle } = this.createFoldRef(info);
		const entry: FoldedCallArgEntry = {
			refId,
			toolName: info.toolName,
			handle,
			field: info.field,
		};
		this.foldedCallArgsMap[info.toolCallId] = entry;
		return entry;
	}

	/** Piggyback-only fold of a long assistant text block (fault-free: not in foldedMap/foldedCallArgsMap). */
	private commitTextFold(key: string, rawText: string): void {
		const summaryTarget = rawText.trim().split("\n")[0]!.replace(/\s+/g, " ").slice(0, 48) || "text";
		const { handle } = this.createFoldRef({
			toolCallId: key,
			toolName: "assistant_text",
			field: "content",
			rawText,
			summaryTarget,
			lines: rawText.length === 0 ? 0 : rawText.split("\n").length,
			bytes: Buffer.byteLength(rawText, "utf8"),
		});
		this.foldedTextBlocks[key] = handle;
	}

	/**
	 * Keep checkpoint metadata bounded across 1,000+ turn sessions without breaking
	 * /tree rewind safety or lossless read_ref (refs/*.txt stay on disk forever).
	 */
	private pruneCheckpointState(activeToolCallIds: Set<string>): boolean {
		let pruned = false;
		if (this.manifest.length > MAX_MANIFEST_ENTRIES) {
			this.manifest = this.manifest.slice(-MAX_MANIFEST_ENTRIES);
			this.manifestIndexByRefId.clear();
			for (let i = 0; i < this.manifest.length; i++) {
				this.manifestIndexByRefId.set(this.manifest[i]!.refId, i);
			}
			pruned = true;
		}
		const refEntries = Object.values(this.refs);
		if (refEntries.length > MAX_RESIDENT_REFS) {
			// Preserve all active toolCallIds, all foldedMap/foldedCallArgsMap refs, and the newest MAX_RESIDENT_REFS.
			const sortedBySeqDesc = [...refEntries].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
			const keepRefIds = new Set<string>();
			for (let i = 0; i < Math.min(MAX_RESIDENT_REFS, sortedBySeqDesc.length); i++) {
				keepRefIds.add(sortedBySeqDesc[i]!.refId);
			}
			// Only protect refs currently present in the active message window; historical foldedMap/foldedCallArgsMap
			// remain intact for /tree monotonicity and compacted refs stay 100% lossless via on-disk fallback in pageInAndPin.
			for (const ref of refEntries) {
				if (activeToolCallIds.has(ref.toolCallId)) {
					keepRefIds.add(ref.refId);
				}
			}
			if (keepRefIds.size < refEntries.length) {
				for (const ref of refEntries) {
					if (keepRefIds.has(ref.refId)) continue;
					delete this.refs[ref.refId];
					this.inMemoryRefText.delete(ref.refId);
					if (this.toolCallToRef[ref.toolCallId] === ref.refId) {
						delete this.toolCallToRef[ref.toolCallId];
					}
				}
				this.rebuildLookupIndices();
				pruned = true;
			}
		}
		return pruned;
	}

	private analyzeColdCandidates(
		messages: readonly PagingMessageLike[],
		runtime: PagingRuntimeInfo,
		hotRatioOverride?: number,
		hotTurnsOverride?: number,
	): {
		candidates: ColdCandidate[];
		piggybacks: ColdCandidate[];
		coldTokensB: number;
		suffixTokensS: number;
		totalTokens: number;
		activeToolCallIds: Set<string>;
		activeThinkingKeys: Set<string>;
	} {
		const cpt = runtime.charsPerToken ?? 3.8;
		const len = messages.length;
		const projectedTokensPerMessage = new Array<number>(len);
		// Gate-blind view: piggyback folds added back so gate pricing / hot window / flush timing
		// stay identical to the pre-piggyback engine.
		const gateTokensPerMessage = new Array<number>(len);
		const activeToolCallIds = new Set<string>();
		const activeThinkingKeys = new Set<string>();
		const errorToolCallIds = new Set<string>();
		let totalTokens = 0;
		for (let i = 0; i < len; i++) {
			const m = messages[i]!;
			if (m.role === "toolResult" && m.toolCallId) {
				activeToolCallIds.add(m.toolCallId);
				const refId = this.toolCallToRef[m.toolCallId];
				const ref = refId ? this.refs[refId] : undefined;
				if (m.isError || ref?.isError) {
					errorToolCallIds.add(m.toolCallId);
				} else if (m.toolName && SHELL_TOOLS.has(m.toolName.trim().toLowerCase())) {
					const { text } = extractTextAndMedia(m.content);
					if (isShellErrorOutput(m.toolName, text)) errorToolCallIds.add(m.toolCallId);
				}
			} else if (m.role === "assistant" && Array.isArray(m.content)) {
				for (const item of m.content) {
					if (item && typeof item === "object") {
						const blk = item as Record<string, unknown>;
						if (blk.type === "toolCall" && typeof blk.id === "string" && blk.id) {
							activeToolCallIds.add(blk.id);
						}
					}
				}
				const thinkInfo = extractFoldableAssistantThinking(m);
				if (thinkInfo) activeThinkingKeys.add(thinkInfo.key);
			}
			let tok: number;
			let gateAdd = 0;
			if (m.role === "toolResult" && m.toolCallId && Object.prototype.hasOwnProperty.call(this.foldedMap, m.toolCallId)) {
				tok = MESSAGE_FRAMING_TOKENS + estimateTextTokens(this.foldedMap[m.toolCallId]!, cpt);
			} else if (m.role === "assistant") {
				const proj = this.projectAssistantMessage(m);
				tok = estimateMessageTokens(proj.projected, cpt);
				if (this.pbFoldedSavings.size > 0 && Array.isArray(m.content)) {
					const ti = extractFoldableAssistantThinking(m);
					if (ti) gateAdd += this.pbFoldedSavings.get(ti.key) ?? 0;
					for (const item of m.content) {
						if (!item || typeof item !== "object") continue;
						const blk = item as Record<string, unknown>;
						if (blk.type === "toolCall" && typeof blk.id === "string") gateAdd += this.pbFoldedSavings.get(blk.id) ?? 0;
						else if (blk.type === "text" && typeof blk.text === "string" && blk.text.length >= MIN_FOLDABLE_TEXT_CHARS) gateAdd += this.pbFoldedSavings.get(textBlockKey(blk.text)) ?? 0;
					}
				}
			} else {
				tok = estimateMessageTokens(m, cpt);
			}
			projectedTokensPerMessage[i] = tok;
			gateTokensPerMessage[i] = tok + gateAdd;
			totalTokens += tok + gateAdd;
		}
		const hotTurns = hotTurnsOverride ?? this.config.hotWindowTurns;
		const hotRatio = hotRatioOverride ?? this.config.hotWindowMaxRatio;
		const maxHotTokens =
			hotTurnsOverride !== undefined
				? undefined
				: runtime.contextWindow > 0
					? Math.floor(runtime.contextWindow * hotRatio)
					: undefined;
		const hotStartIdx = computeHotStartIndex(messages, hotTurns, {
			projectedTokensPerMessage: gateTokensPerMessage,
			maxHotTokens,
			minHotTurns: Math.min(hotTurns, Math.max(1, this.config.minHotWindowTurns)),
		});
		const supHotTurns =
			hotTurnsOverride !== undefined
				? Math.min(hotTurnsOverride, Math.max(0, this.config.supersededHotTurns))
				: Math.max(1, this.config.supersededHotTurns);
		const supersededHotStartIdx = computeHotStartIndex(messages, supHotTurns, {
			minHotTurns: supHotTurns,
		});
		// v6.19: decouple fault-free assistant text/thinking hot windows from args/TRs.
		// Text/thinking recall via foldedTextBlocks/foldedThinkingKeys never faults; shrinking their
		// hot window lets recent blocks piggyback on existing sweeps (no extra busts/faults).
		const textHotStartIdx = computeHotStartIndex(messages, 1, { minHotTurns: 1 });
		const thinkHotStartIdx = computeHotStartIndex(messages, 4, { minHotTurns: 2 });
		const assistHotStartIdx = Math.max(textHotStartIdx, thinkHotStartIdx);
		const scanLimit = Math.max(hotStartIdx, supersededHotStartIdx, assistHotStartIdx);

		const candidates: ColdCandidate[] = [];
		const piggybacks: ColdCandidate[] = [];
		const earlyBand: ColdCandidate[] = [];

		const thinkingBilled = runtime.thinkingBilledInPrompt !== false;
		const minThinkingSavings = Math.min(this.config.minFoldableTokens, 160);
		for (let i = 0; i < scanLimit; i++) {
			const msg = messages[i]!;
			if (msg.role === "assistant" && i < assistHotStartIdx && Array.isArray(msg.content)) {
				if (thinkingBilled && i < thinkHotStartIdx) {
					const thinkInfo = extractFoldableAssistantThinking(msg);
					if (thinkInfo && !Object.prototype.hasOwnProperty.call(this.foldedThinkingKeys, thinkInfo.key)) {
						const savingsTokens = Math.ceil(thinkInfo.thinkingChars / cpt);
						if (savingsTokens >= minThinkingSavings || savingsTokens >= 2) {
							const tc: ColdCandidate = {
								kind: "thinking",
								index: i,
								toolCallId: thinkInfo.key,
								rentKey: `think:${thinkInfo.key}`,
								thinkingKey: thinkInfo.key,
								savingsTokens,
								retainedAfterTokens: 0,
							};
							if (thinkInfo.thinkingChars >= 600 && savingsTokens >= minThinkingSavings && i < hotStartIdx) candidates.push(tc);
							else piggybacks.push(tc);
						}
					}
				}
				if (i < hotStartIdx) for (const item of msg.content) {
					if (!item || typeof item !== "object") continue;
					const blk = item as Record<string, unknown>;
					if (blk.type !== "toolCall" || typeof blk.id !== "string" || !blk.id) continue;
					if (Object.prototype.hasOwnProperty.call(this.foldedCallArgsMap, blk.id)) continue;
					if (errorToolCallIds.has(blk.id)) continue;
					const info = extractFoldableCallArg(blk, this.cwd);
					if (!info) continue;
					const previewHandle = formatPagedOutHandle("call_000", info.toolName, info.summaryTarget, info.lines, info.bytes);
					const rawTok = estimateTextTokens(info.rawText, cpt);
					const stubTok = estimateTextTokens(previewHandle, cpt) + 4;
					const savingsTokens = Math.max(0, rawTok - stubTok);
					if (savingsTokens < 2) continue;
					const cc: ColdCandidate = {
						kind: "toolCall",
						index: i,
						toolCallId: info.toolCallId,
						rentKey: `call:${info.toolCallId}`,
						callArg: info,
						savingsTokens,
						retainedAfterTokens: 0,
					};
					const gateEligible =
						info.rawText.length >= 1_200 &&
						savingsTokens >= this.config.minFoldableTokens &&
						info.toolName !== "bash" &&
						info.toolName !== "powershell";
					if (gateEligible) candidates.push(cc);
					else piggybacks.push(cc);
				}
				if (i < textHotStartIdx) for (const item of msg.content) {
					if (!item || typeof item !== "object") continue;
					const blk = item as Record<string, unknown>;
					if (blk.type !== "text" || typeof blk.text !== "string" || blk.text.length < MIN_FOLDABLE_TEXT_CHARS) continue;
					const key = textBlockKey(blk.text);
					if (Object.prototype.hasOwnProperty.call(this.foldedTextBlocks, key)) continue;
					const savingsTokens = Math.max(0, Math.ceil(blk.text.length / cpt) - 30);
					if (savingsTokens < 2) continue;
					piggybacks.push({ kind: "text", index: i, toolCallId: key, rentKey: `text:${key}`, textKey: key, textRaw: blk.text, savingsTokens, retainedAfterTokens: 0 });
				}
				continue;
			}
			if (msg.role !== "toolResult" || !msg.toolCallId) continue;
			if (Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)) continue;
			const refId = this.toolCallToRef[msg.toolCallId];
			if (!refId) continue;
			const ref = this.refs[refId];
			if (!ref || !ref.foldable || ref.isError) continue;
			if (ref.superseded) {
				if (i >= supersededHotStartIdx) continue;
			} else {
				if (i >= hotStartIdx) continue;
				if (this.pinnedArtifacts.has(ref.artifactKey)) continue;
			}

			const curTok = projectedTokensPerMessage[i]!;
			const handleTok = MESSAGE_FRAMING_TOKENS + estimateTextTokens(ref.handle, cpt);
			const savingsTokens = Math.max(0, curTok - handleTok);
			if (savingsTokens <= 0) continue;

			const cand: ColdCandidate = {
				kind: "toolResult",
				index: i,
				toolCallId: msg.toolCallId,
				rentKey: msg.toolCallId,
				ref,
				savingsTokens,
				retainedAfterTokens: 0,
			};
			// Superseded refs inside the normal hot window (early-exit band) only join a sweep
			// when piggybacking on regular cold candidates or when their combined savings clear
			// 2x the adaptive min-batch floor — prevents end-of-session solo micro-flushes.
			if (ref.superseded && i >= hotStartIdx) earlyBand.push(cand);
			else candidates.push(cand);
		}

		const earlySavings = earlyBand.reduce((s, c) => s + c.savingsTokens, 0);
		const bandMinBatch = computeAdaptiveMinBatchTokens(runtime.contextWindow, this.config.minBatchTokens);
		if (earlyBand.length > 0 && (candidates.length > 0 || earlySavings >= 2 * bandMinBatch)) {
			candidates.push(...earlyBand);
		}
		if (candidates.length > 1) {
			candidates.sort((a, b) => a.index - b.index);
		}
		let coldTokensB = 0;
		let earliestIdx = -1;
		for (const c of candidates) {
			coldTokensB += c.savingsTokens;
			if (earliestIdx < 0) earliestIdx = c.index;
		}

		let suffixTokensS = 0;
		if (earliestIdx >= 0) {
			if (runtime.headSnapshotCache) {
				// Head-snapshot implicit caches (Gemini): any mutation behind head recomputes the
				// entire dynamic prefix. A sweep starting at candidate j removes only savings[j..n-1],
				// so its rewrite cost is totalTokens - sum(savings[j..n-1]); partial suffixes are
				// never cheaper than the full sweep and must not be priced as if they were.
				let coldFromJ = 0;
				for (let j = candidates.length - 1; j >= 0; j--) {
					const c = candidates[j]!;
					coldFromJ += c.savingsTokens;
					c.retainedAfterTokens = Math.max(0, totalTokens - coldFromJ);
				}
				suffixTokensS = candidates[0]!.retainedAfterTokens;
			} else {
				// LCP caches (Qwen, Claude, OpenAI): compute exact retained suffix A_t(c_j) from each candidate onward.
				const suffixRawFrom = new Array<number>(messages.length + 1).fill(0);
				for (let i = messages.length - 1; i >= earliestIdx; i--) {
					suffixRawFrom[i] = suffixRawFrom[i + 1]! + gateTokensPerMessage[i]!;
				}
				let coldFromJ = 0;
				for (let j = candidates.length - 1; j >= 0; j--) {
					const c = candidates[j]!;
					coldFromJ += c.savingsTokens;
					c.retainedAfterTokens = Math.max(0, suffixRawFrom[c.index]! - coldFromJ);
				}
				suffixTokensS = candidates[0]!.retainedAfterTokens;
			}
		}

		if (piggybacks.length > 1) piggybacks.sort((a, b) => a.index - b.index);
		return { candidates, piggybacks, coldTokensB, suffixTokensS, totalTokens, activeToolCallIds, activeThinkingKeys };
	}

	public projectMessages<T extends PagingMessageLike>(
		messages: readonly T[],
		runtime: PagingRuntimeInfo,
	): ProjectMessagesResult<T> {
		const minBatchTokens = computeAdaptiveMinBatchTokens(runtime.contextWindow, this.config.minBatchTokens);
		const remTurns =
			runtime.estimatedRemainingTurns !== undefined
				? Math.max(0, Math.min(this.config.estimatedRemainingTurns, runtime.estimatedRemainingTurns))
				: this.config.estimatedRemainingTurns;

		const getCandidateRent = (c: ColdCandidate): number =>
			c.kind === "thinking"
				? (this.paidThinkingRent[c.thinkingKey!] ?? 0)
				: c.kind === "toolCall"
					? (this.paidCallArgRent[c.toolCallId] ?? 0)
					: (this.paidRent[c.toolCallId] ?? 0);
		const addCandidateRent = (c: ColdCandidate, delta: number): void => {
			if (c.kind === "thinking" && c.thinkingKey) {
				this.paidThinkingRent[c.thinkingKey] = (this.paidThinkingRent[c.thinkingKey] ?? 0) + delta;
			} else if (c.kind === "toolCall") {
				this.paidCallArgRent[c.toolCallId] = (this.paidCallArgRent[c.toolCallId] ?? 0) + delta;
			} else {
				this.paidRent[c.toolCallId] = (this.paidRent[c.toolCallId] ?? 0) + delta;
			}
		};
		const clearCandidateRent = (c: ColdCandidate): void => {
			if (c.kind === "thinking" && c.thinkingKey) delete this.paidThinkingRent[c.thinkingKey];
			else if (c.kind === "toolCall") delete this.paidCallArgRent[c.toolCallId];
			else delete this.paidRent[c.toolCallId];
		};

		const evaluateGate = (
			a: ReturnType<VirtualPagingEngine["analyzeColdCandidates"]>,
			freeSweepOverride?: FreeSweepSpec,
		): BatchGateDecision => {
			if (this.config.schedulingPolicy === "lazysweep") {
				return evaluateLazySweepGate({
					candidates: a.candidates.map((c) => ({
						toolCallId: c.rentKey,
						savingsTokens: c.savingsTokens,
						paidRentTokens: getCandidateRent(c),
						retainedAfterTokens: c.retainedAfterTokens,
						messageIndex: c.index,
					})),
					totalTokens: a.totalTokens,
					contextWindow: runtime.contextWindow,
					cachePriceRatio: runtime.cachePriceRatio,
					cacheWriteMultiplier: runtime.cacheWriteMultiplier,
					hardCeilingRatio: this.config.hardCeilingRatio,
					maxPaybackTurns: this.config.maxPaybackTurns,
					softBudgetTokens: runtime.softBudgetTokens,
					growthPerTurn: runtime.growthPerTurn,
					headSnapshotCache: runtime.headSnapshotCache,
					freeSweep: freeSweepOverride,
				});
			}
			return evaluateBatchPagingGate({
				coldTokensB: a.coldTokensB,
				suffixTokensS: a.suffixTokensS,
				totalTokens: a.totalTokens,
				contextWindow: runtime.contextWindow,
				cachePriceRatio: runtime.cachePriceRatio,
				cacheWriteMultiplier: runtime.cacheWriteMultiplier,
				estimatedRemainingTurns: remTurns,
				minBatchTokens,
				hardCeilingRatio: this.config.hardCeilingRatio,
			});
		};

		let analysis = this.analyzeColdCandidates(messages, runtime);
		let gateDecision = evaluateGate(analysis, runtime.freeSweep?.hotTurnsOverride === undefined ? runtime.freeSweep : undefined);

		// When a free sweep specifies a tighter hot window (e.g. post-compact piggyback keeping last 2 turns),
		// evaluate it separately and only adopt if the free sweep itself fires so normal LazySweep rent is untouched.
		if (runtime.freeSweep && runtime.freeSweep.hotTurnsOverride !== undefined && !gateDecision.shouldFlush) {
			const freeAnalysis = this.analyzeColdCandidates(messages, runtime, undefined, runtime.freeSweep.hotTurnsOverride);
			const freeDecision = evaluateGate(freeAnalysis, runtime.freeSweep);
			if (freeDecision.shouldFlush && freeDecision.reason === runtime.freeSweep.reason) {
				analysis = freeAnalysis;
				gateDecision = freeDecision;
			}
		}

		// On forced hard ceiling, narrow hot window to 15% (min 2 turns) to take one deep flush instead of bouncing.
		const deepHotRatio = Math.min(this.config.hotWindowMaxRatio, 0.15);
		const atForcedCeiling =
			(gateDecision.reason === "hard_ceiling" ||
				(gateDecision.reason === "below_min_batch" &&
					runtime.contextWindow > 0 &&
					analysis.totalTokens >= runtime.contextWindow * this.config.hardCeilingRatio)) &&
			deepHotRatio < this.config.hotWindowMaxRatio;

		if (atForcedCeiling) {
			const deepAnalysis = this.analyzeColdCandidates(messages, runtime, deepHotRatio);
			const deepDecision = evaluateGate(deepAnalysis);
			if (deepDecision.shouldFlush && deepAnalysis.candidates.length > 0) {
				analysis = deepAnalysis;
				gateDecision = deepDecision;
			}
		}

		// Prune stale paidRent / paidCallArgRent keys for toolCallIds removed by LLM folds or compactions.
		let prunedStaleState = false;
		for (const tcId of Object.keys(this.paidRent)) {
			if (!analysis.activeToolCallIds.has(tcId)) {
				delete this.paidRent[tcId];
				prunedStaleState = true;
			}
		}
		for (const tcId of Object.keys(this.paidCallArgRent)) {
			if (!analysis.activeToolCallIds.has(tcId)) {
				delete this.paidCallArgRent[tcId];
				prunedStaleState = true;
			}
		}
		for (const tk of Object.keys(this.paidThinkingRent)) {
			if (!analysis.activeThinkingKeys.has(tk)) {
				delete this.paidThinkingRent[tk];
				prunedStaleState = true;
			}
		}
		if (messages.length > 0 && this.pruneCheckpointState(analysis.activeToolCallIds)) {
			prunedStaleState = true;
		}

		const shouldAccrueRent = runtime.turn === undefined || this.lastRentTurn !== runtime.turn;
		let didFlush = false;
		let foldedInBatch = 0;
		let reclaimedTokens = 0;
		const sweepStart = gateDecision.sweepStartCandidateIdx ?? 0;
		if (gateDecision.shouldFlush && analysis.candidates.length > 0) {
			const toSweep = analysis.candidates.slice(sweepStart);
			for (const c of toSweep) {
				if (c.kind === "thinking" && c.thinkingKey) {
					this.foldedThinkingKeys[c.thinkingKey] = true;
				} else if (c.kind === "toolCall" && c.callArg) {
					this.commitCallArgFold(c.callArg);
				} else if (c.ref) {
					this.foldedMap[c.toolCallId] = c.ref.handle;
					this.updateManifestStatus(c.ref.refId, "folded");
				}
				clearCandidateRent(c);
				reclaimedTokens += c.savingsTokens;
				foldedInBatch += 1;
			}
			const pbStartIdx = analysis.candidates[sweepStart]?.index ?? 0;
			for (const pb of analysis.piggybacks) {
				if (pb.index < pbStartIdx) continue;
				if (this.foldPiggyback(pb)) {
					reclaimedTokens += pb.savingsTokens;
					foldedInBatch += 1;
				}
			}
			if (this.config.schedulingPolicy === "lazysweep" && sweepStart > 0 && shouldAccrueRent) {
				const r = Math.max(0.005, Math.min(1, Number.isFinite(runtime.cachePriceRatio) ? runtime.cachePriceRatio : 0.05));
				for (let i = 0; i < sweepStart; i++) {
					const c = analysis.candidates[i]!;
					addCandidateRent(c, r * c.savingsTokens);
				}
			}
			if (this.config.schedulingPolicy === "lazysweep" && shouldAccrueRent && runtime.turn !== undefined) {
				this.lastRentTurn = runtime.turn;
			}
			this.flushCount += 1;
			this.tokensSavedTotal += reclaimedTokens;
			didFlush = true;
			this.saveCheckpoint();
		} else if (this.config.schedulingPolicy === "lazysweep" && analysis.candidates.length > 0) {
			if (shouldAccrueRent) {
				const r = Math.max(0.005, Math.min(1, Number.isFinite(runtime.cachePriceRatio) ? runtime.cachePriceRatio : 0.05));
				for (const c of analysis.candidates) {
					addCandidateRent(c, r * c.savingsTokens);
				}
				if (runtime.turn !== undefined) {
					this.lastRentTurn = runtime.turn;
				}
				if (runtime.deferRentCheckpoint === true) {
					this.checkpointDirty = true;
				} else {
					this.saveCheckpoint();
				}
			} else if (prunedStaleState) {
				if (runtime.deferRentCheckpoint === true) this.checkpointDirty = true;
				else this.saveCheckpoint();
			}
		} else if (prunedStaleState) {
			if (runtime.deferRentCheckpoint === true) this.checkpointDirty = true;
			else this.saveCheckpoint();
		}

		let didModify = false;
		const projected = new Array<T>(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i]!;
			if (msg.role === "toolResult" && msg.toolCallId && Object.prototype.hasOwnProperty.call(this.foldedMap, msg.toolCallId)) {
				didModify = true;
				const handle = this.foldedMap[msg.toolCallId]!;
				const cached = this.foldedProjectionCache.get(msg as object);
				if (
					cached !== undefined &&
					cached.role === msg.role &&
					cached.toolCallId === msg.toolCallId &&
					cached.contentRef === msg.content &&
					cached.handle === handle
				) {
					projected[i] = cached.projected as T;
				} else {
					const foldedMsg: T = {
						...msg,
						content: [{ type: "text", text: handle }],
					};
					this.foldedProjectionCache.set(msg as object, {
						role: msg.role,
						toolCallId: msg.toolCallId,
						contentRef: msg.content,
						handle,
						projected: foldedMsg,
					});
					projected[i] = foldedMsg;
				}
			} else if (msg.role === "assistant") {
				const proj = this.projectAssistantMessage(msg);
				if (proj.changed) didModify = true;
				projected[i] = proj.projected;
			} else {
				projected[i] = msg;
			}
		}

		return {
			messages: projected,
			didFlush,
			didModify,
			foldedInBatch,
			reclaimedTokens,
			gateDecision,
		};
	}

	public forceEmergencySweep(
		messages: readonly PagingMessageLike[],
		runtime: PagingRuntimeInfo,
	): { reclaimedTokens: number; foldedInBatch: number } {
		const minHotTurns = Math.max(0, this.config.minHotWindowTurns);
		const analysis = this.analyzeColdCandidates(messages, runtime, undefined, minHotTurns);
		let reclaimedTokens = 0;
		let foldedInBatch = 0;

		for (const c of analysis.candidates) {
			if (c.kind === "thinking" && c.thinkingKey) {
				this.foldedThinkingKeys[c.thinkingKey] = true;
				delete this.paidThinkingRent[c.thinkingKey];
			} else if (c.kind === "toolCall" && c.callArg) {
				this.commitCallArgFold(c.callArg);
				delete this.paidCallArgRent[c.toolCallId];
			} else if (c.ref) {
				this.foldedMap[c.toolCallId] = c.ref.handle;
				this.updateManifestStatus(c.ref.refId, "folded");
				delete this.paidRent[c.toolCallId];
			}
			reclaimedTokens += c.savingsTokens;
			foldedInBatch += 1;
		}

		for (const pb of analysis.piggybacks) {
			if (this.foldPiggyback(pb)) {
				reclaimedTokens += pb.savingsTokens;
				foldedInBatch += 1;
			}
		}

		if (foldedInBatch > 0) {
			this.flushCount += 1;
			this.tokensSavedTotal += reclaimedTokens;
		}
		this.saveCheckpoint();

		return { reclaimedTokens, foldedInBatch };
	}

	public pageInAndPin(refId: string, startLine?: number, endLine?: number): PageInResult {
		const trimmed = refId.trim();
		if (trimmed === "manifest") {
			const lines = this.manifest.map(
				(e) => `${e.refId} [${e.status}] ${e.toolName} ${e.summaryTarget} (${e.lines}L, ${e.bytes}B)`,
			);
			const total = lines.length;
			const s = Math.max(1, Math.floor(startLine ?? 1));
			const e = Math.min(total, Math.floor(endLine ?? total));
			const slice = total > 0 ? lines.slice(s - 1, e) : ["(empty manifest)"];
			return {
				found: true,
				isManifest: true,
				refId: "manifest",
				text: `[L2 Manifest | ${total} entries (showing ${Math.min(s, total)}-${e})]\n${slice.join("\n")}`,
				pinned: false,
				faultRecorded: false,
			};
		}

		const ref = this.refs[trimmed];
		const buffered = ref ? (this.pendingRefWrites.get(trimmed)?.content ?? this.inMemoryRefText.get(trimmed)) : undefined;
		if (!ref) {
			// Fallback to on-disk archived ref file (for compacted obs/call/epr/cm refs pruned from v4-paging.json).
			let fallbackDiskPath: string | null = null;
			if (/^(?:obs|call)_\d+$/.test(trimmed)) {
				fallbackDiskPath = join(this.refsDir, `${trimmed}.txt`);
			} else if (/^cm_[0-9a-f]{8}$/.test(trimmed)) {
				fallbackDiskPath = join(dirname(this.refsDir), "epr", `codemode-${trimmed.slice(3)}.txt`);
			} else if (/^epr_[0-9a-f]{8}$/.test(trimmed)) {
				const eprDir = join(dirname(this.refsDir), "epr");
				const sha = trimmed.slice(4);
				const bashPath = join(eprDir, `bash-${sha}.log`);
				const psPath = join(eprDir, `powershell-${sha}.log`);
				fallbackDiskPath = existsSync(bashPath) ? bashPath : psPath;
			}
			if (fallbackDiskPath && existsSync(fallbackDiskPath)) {
				const diskPath = fallbackDiskPath;
				if (existsSync(diskPath)) {
					const raw = readFileSync(diskPath, "utf8");
					const allLines = raw.split("\n");
					const total = allLines.length;
					const s = Math.max(1, Math.floor(startLine ?? 1));
					const e = Math.min(total, Math.floor(endLine ?? Math.min(total, s + 249)));
					const body = allLines.slice(s - 1, e).join("\n");
					return {
						found: true,
						isManifest: false,
						refId: trimmed,
						text: `[Ref #${trimmed} | archived | lines ${s}-${e} of ${total}]\n${body}`,
						pinned: false,
						faultRecorded: false,
					};
				}
			}
			let hint = "";
			if (/^[a-f0-9]{16}$/i.test(trimmed)) {
				hint = ` Note: 16-hex hashes look like rtk recall IDs — run 'rtk recall ${trimmed}' via bash instead of read_ref.`;
			} else if (/^(?:epr|cm|obs|call)_?$/i.test(trimmed)) {
				const prefix = trimmed.toLowerCase().endsWith("_") ? trimmed.toLowerCase() : `${trimmed.toLowerCase()}_`;
				const recent = this.manifest
					.filter((e) => e.refId.toLowerCase().startsWith(prefix))
					.slice(-3)
					.map((e) => e.refId);
				hint = recent.length > 0
					? ` Recent matching refs: ${recent.join(", ")}.`
					: ' Pass id:"manifest" to list available refs.';
			}
			return {
				found: false,
				isManifest: false,
				refId: trimmed,
				text: `Reference "${trimmed}" not found.${hint}`,
				pinned: false,
				faultRecorded: false,
			};
		}
		if (buffered === undefined && !existsSync(ref.filePath)) {
			return {
				found: false,
				isManifest: false,
				refId: trimmed,
				text: `Reference "${trimmed}" not found.`,
				pinned: false,
				faultRecorded: false,
			};
		}

		const raw = buffered !== undefined ? buffered : readFileSync(ref.filePath, "utf8");
		const allLines = raw.split("\n");
		const total = allLines.length;
		const s = Math.max(1, Math.floor(startLine ?? 1));
		const e = Math.min(total, Math.floor(endLine ?? Math.min(total, s + 249)));
		const body = allLines.slice(s - 1, e).join("\n");

		let imageBlock: PageInResult["imageBlock"];
		if (ref.image && existsSync(ref.image.path)) {
			try {
				imageBlock = {
					type: "image",
					data: readFileSync(ref.image.path).toString("base64"),
					mimeType: ref.image.mimeType,
				};
			} catch {
				// text-only fallback
			}
		}

		// Cache-safe fault pinning: NEVER remove ref.toolCallId from foldedMap or foldedCallArgsMap.
		// Never pin non-foldable external epr:* refs or generic fallback keys (tool:*).
		const canPin = ref.foldable && !ref.artifactKey.startsWith("epr:") && !isGenericFallbackArtifactKey(ref.artifactKey);
		if (canPin) this.pinnedArtifacts.add(ref.artifactKey);
		const faultRecorded =
			Object.prototype.hasOwnProperty.call(this.foldedMap, ref.toolCallId) ||
			Object.prototype.hasOwnProperty.call(this.foldedCallArgsMap, ref.toolCallId);
		if (faultRecorded) this.faultCount += 1;
		this.updateManifestStatus(ref.refId, "pinned");
		this.saveCheckpoint();

		return {
			found: true,
			isManifest: false,
			refId: trimmed,
			text: `[Ref #${trimmed} | ${ref.toolName} ${ref.summaryTarget} | lines ${s}-${e} of ${total}]\n${body}`,
			pinned: true,
			faultRecorded,
			artifactKey: ref.artifactKey,
			...(imageBlock ? { imageBlock } : {}),
		};
	}
}

// ---- Own-Cache LCP Meter (H_t = min(P_t, LCP_t)) ---- //

export interface LcpMeasurement {
	promptTokens: number;
	lcpTokens: number;
	hitRatio: number;
	prefixBroken: boolean;
}

export class OwnCacheLcpMeter {
	private prevSerialized: string[] = [];
	private prevTokens: number[] = [];

	public reset(): void {
		this.prevSerialized = [];
		this.prevTokens = [];
	}

	public measure(
		messages: readonly PagingMessageLike[],
		opts?: { charsPerToken?: number; headSnapshotCache?: boolean },
	): LcpMeasurement {
		const cpt = opts?.charsPerToken ?? 3.8;
		const len = messages.length;
		const curSerialized = new Array<string>(len);
		const curTokens = new Array<number>(len);
		let promptTokens = 0;
		for (let i = 0; i < len; i++) {
			const m = messages[i]!;
			curSerialized[i] = getMessageFingerprint(m);
			const tok = estimateMessageTokens(m, cpt);
			curTokens[i] = tok;
			promptTokens += tok;
		}

		if (this.prevSerialized.length === 0) {
			this.prevSerialized = curSerialized;
			this.prevTokens = curTokens;
			return { promptTokens, lcpTokens: 0, hitRatio: 0, prefixBroken: false };
		}

		let matchCount = 0;
		const limit = Math.min(this.prevSerialized.length, curSerialized.length);
		while (matchCount < limit && this.prevSerialized[matchCount] === curSerialized[matchCount]) {
			matchCount += 1;
		}

		const prefixBroken = matchCount < this.prevSerialized.length;
		let lcpTokens = 0;
		if (opts?.headSnapshotCache && prefixBroken) {
			// Head-snapshot implicit cache: any mutation behind previous head busts dynamic transcript cache.
			lcpTokens = 0;
		} else {
			for (let i = 0; i < matchCount; i++) lcpTokens += curTokens[i]!;
		}
		lcpTokens = Math.min(promptTokens, lcpTokens);
		const hitRatio = promptTokens > 0 ? Math.round((lcpTokens / promptTokens) * 10000) / 10000 : 0;

		this.prevSerialized = curSerialized;
		this.prevTokens = curTokens;

		return { promptTokens, lcpTokens, hitRatio, prefixBroken };
	}
}
