import { join } from "node:path";
import { DEFAULT_PAGING_CONFIG } from "./paging-contracts.ts";
import type { PagingMessageLike, RefRecord, ManifestEntry, PagingConfig, FoldedCallArgEntry } from "./paging-contracts.ts";

// ---- Paging engine state object (explicit, shared by flow modules) ---- //

export class PagingState {
	readonly config: PagingConfig;
	readonly refsDir: string;
	readonly checkpointPath: string;
	nextRefSeq = 1;
	foldedMap: Record<string, string> = {};
	foldedCallArgsMap: Record<string, FoldedCallArgEntry> = {};
	foldedThinkingKeys: Record<string, true> = {};
	inlinePreviewMap: Record<string, string> = {};
	seenToolResultIds = new Set<string>();
	pendingHeadSnapPreview = new Map<string, string>();
	pinnedArtifacts = new Set<string>();
	refs: Record<string, RefRecord> = {};
	toolCallToRef: Record<string, string> = {};
	manifest: ManifestEntry[] = [];
	flushCount = 0;
	faultCount = 0;
	tokensSavedTotal = 0;
	paidRent: Record<string, number> = {};
	paidCallArgRent: Record<string, number> = {};
	paidThinkingRent: Record<string, number> = {};
	/** Savings folded via piggyback (keyed by tcId / thinking key). Added back for gate pricing so
	 * flush timing stays identical to the pre-piggyback engine (piggybacks are gate-blind). */
	pbFoldedSavings = new Map<string, number>();
	lastMutationSeq: Record<string, number> = {};
	workspaceEpoch = 0;
	cwd?: string;
	pendingChildren = new Map<string, { reads: Set<string>; writes: Set<string>; hasOtherCalls: boolean }>();
	lastRentTurn: number | null = null;
	checkpointDirty = false;
	refsDirEnsured = false;
	refsByArtifact = new Map<string, Set<string>>();
	manifestIndexByRefId = new Map<string, number>();
	pendingRefWrites = new Map<string, { filePath: string; content: string }>();
	inMemoryRefText = new Map<string, string>();
	foldedProjectionCache = new WeakMap<
		object,
		{ role: string; toolCallId: string; contentRef: unknown; handle: string; projected: PagingMessageLike }
	>();
	foldedAssistantProjectionCache = new WeakMap<
		object,
		{ contentRef: unknown; foldedSig: string; projected: PagingMessageLike }
	>();

	public constructor(sessionDir: string, configInput: Partial<PagingConfig> = {}) {
		this.config = { ...DEFAULT_PAGING_CONFIG, ...configInput };
		this.cwd = configInput.cwd;
		this.refsDir = join(sessionDir, "refs");
		this.checkpointPath = join(sessionDir, "v4-paging.json");
	}
}
