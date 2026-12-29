/** Paging contracts: message/content shapes, ref + manifest records, config, runtime info, checkpoint. Split from v4-paging.ts. */
import type { BatchGateDecision, FreeSweepSpec } from "./paging-gate.ts";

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

export {
	type BatchGateDecision,
	type BatchGateInput,
	type FreeSweepSpec,
	type LazySweepCandidateInput,
	type LazySweepGateInput,
	computeAdaptiveMinBatchTokens,
	computeHotStartIndex,
	estimateIdleColdCacheProbability,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
} from "./paging-gate.ts";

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
	/** Monotonic head-snapshot first-projection EPR previews (toolCallId -> receipt text). */
	inlinePreviewMap?: Record<string, string>;
	/** ToolResult IDs already projected at least once (preserves 100% prefix monotonicity). */
	seenToolResultIds?: string[];
	/** Last mutation sequence number per canonical workspace path. */
	lastMutationSeq?: Record<string, number>;
	/** Monotonic workspace mutation epoch (bumped on successful edit/write). */
	workspaceEpoch?: number;
}

