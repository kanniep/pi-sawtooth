// Split from session-bridge.ts: fields, constructor, and core helpers for NativeSessionBridge.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model, TextContent } from "@earendil-works/pi-ai";
import type { CompactionEntryDraft, ContextEditEntryDraft } from "@earendil-works/pi-coding-agent";
import { createInitialMeta } from "./meter.ts";
import type { SawtoothMeta } from "./meter.ts";
import { estimateTokensNonNeg as estimateTokensFromChars } from "./lib.ts";
import { decomposeMessage, measureTextAndImages } from "./transcript.ts";
import { isEditableSessionEntry, NATIVE_METER_CUSTOM_TYPE } from "./session-bridge-utils.ts";
import type { NativeActiveEntry, RawIndexedEntry, PendingStageBatch, ReadonlySessionManager } from "./session-bridge-utils.ts";

export abstract class NativeBridgeBase {
	public readonly isNativeV2 = true;
	public readonly sessionDir: string;
	public meta: SawtoothMeta;

	protected sm: ReadonlySessionManager;
	protected cwd: string;
	protected rawEntries: RawIndexedEntry[] = [];
	protected intIdBySessionId = new Map<string, number>();
	protected syncedLeafId: string | null | undefined = undefined;
	protected usageHydratedLeafId: string | null | undefined = undefined;
	protected syncedBranchEntryIds: string[] = [];
	protected contextEstimateDirty = true;
	protected persistedPins: Record<string, number> | null = null;
	protected persistedHeadSnapshot = false;
	protected persistedEditCount = 0;
	protected branchUsageMeta: SawtoothMeta;
	protected pendingBatches: PendingStageBatch[] = [];
	protected pendingPinsDirty = false;
	protected pendingNotes: string[] = [];

	public constructor(options: {
		sessionManager: ReadonlySessionManager;
		sessionDir: string;
		cwd: string;
		contextWindow?: number | null;
	}) {
		this.sm = options.sessionManager;
		this.sessionDir = options.sessionDir;
		this.cwd = options.cwd;
		const win = options.contextWindow ?? null;
		this.meta = createInitialMeta(win);
		this.branchUsageMeta = createInitialMeta(win);
		this.syncFromSession(options.sessionManager);
	}

	public observedHeadSnapshotCache = false;

	public markObservedHeadSnapshotCache(): void {
		if (!this.observedHeadSnapshotCache) {
			this.observedHeadSnapshotCache = true;
			this.pendingPinsDirty = true;
		}
	}

	public get transcriptPath(): string {
		return this.sm.getSessionFile?.() ?? `${this.sessionDir}/session.jsonl (in-memory)`;
	}

	public configure(options: {
		sessionManager?: ReadonlySessionManager;
		cwd?: string;
		contextWindow?: number | null;
	}): void {
		if (options.sessionManager && options.sessionManager !== this.sm) {
			this.sm = options.sessionManager;
			this.syncedLeafId = undefined;
			this.syncedBranchEntryIds = [];
			this.contextEstimateDirty = true;
		}
		if (options.cwd) this.cwd = options.cwd;
		if (options.contextWindow !== undefined) {
			this.meta.contextWindow = options.contextWindow;
			this.branchUsageMeta.contextWindow = options.contextWindow;
		}
	}

	public getLogRecordCount(): number {
		return this.sm.getBranch().length;
	}

	public queueNote(note: string): void {
		if (note.trim()) this.pendingNotes.push(note.trim());
	}

	public discardStaged(): void {
		const hadBatches = this.pendingBatches.length > 0;
		const hadPinsDirty = this.pendingPinsDirty;
		this.pendingBatches = [];
		this.pendingPinsDirty = false;
		this.contextEstimateDirty = true;
		if (hadBatches && this.meta.lastContextTokens > 0) {
			this.meta.contextEstimate = this.branchUsageMeta.contextEstimate;
		}
		if (hadPinsDirty) {
			this.meta.recallCounts = this.persistedPins ? { ...this.persistedPins } : undefined;
			this.observedHeadSnapshotCache = this.persistedHeadSnapshot;
		}
	}

	protected applyBranchUsageToMeta(): void {
		const u = this.branchUsageMeta;
		this.meta.startedAt = u.startedAt;
		this.meta.turn = u.turn;
		this.meta.inputTokens = u.inputTokens;
		this.meta.cacheReadTokens = u.cacheReadTokens;
		this.meta.cacheWriteTokens = u.cacheWriteTokens;
		this.meta.outputTokens = u.outputTokens;
		this.meta.costUsd = u.costUsd;
		this.meta.lastContextTokens = u.lastContextTokens;
		this.meta.lastCacheReadTokens = u.lastCacheReadTokens;
		this.meta.lastCacheWriteTokens = u.lastCacheWriteTokens;
		this.meta.lastUncachedInputTokens = u.lastUncachedInputTokens;
		this.meta.contextEstimate = u.contextEstimate;
	}

	protected syncPersistedPinsAndEdits(): void {
		if (!this.pendingPinsDirty) {
			this.meta.recallCounts = this.persistedPins ? { ...this.persistedPins } : undefined;
		} else if (this.persistedPins) {
			const merged: Record<string, number> = { ...this.persistedPins };
			for (const [k, v] of Object.entries(this.meta.recallCounts ?? {})) {
				merged[k] = Math.max(merged[k] ?? 0, v);
			}
			this.meta.recallCounts = merged;
		}
		this.observedHeadSnapshotCache =
			this.persistedHeadSnapshot || (this.pendingPinsDirty && this.observedHeadSnapshotCache);
		this.meta.transcriptEdits = this.persistedEditCount;
	}

	protected maybeRecomputeContextEstimate(): void {
		if (!this.contextEstimateDirty) return;
		if (this.meta.lastContextTokens === 0 || this.pendingBatches.length > 0) {
			const active = this.getActiveEntries();
			const measured = measureTextAndImages(active.map((e) => e.message));
			this.meta.contextEstimate = estimateTokensFromChars(measured.chars) + measured.images * 1_200;
		}
		this.contextEstimateDirty = false;
	}

	/**
	 * Build active model-visible entries from SessionManager.buildSessionProjection(),
	 * overlaid with any drafts staged earlier in the current turn.
	 */
	public getActiveEntries(_activeModel?: Model<any>): NativeActiveEntry[] {
		const projection = this.sm.buildSessionProjection();
		let entries: NativeActiveEntry[] = [];

		for (const pe of projection.entries) {
			if (!pe.messages || pe.messages.length === 0) continue;
			const src = pe.sourceEntry;
			let intId: number | undefined;
			if (src.type === "compaction") {
				let firstKeptIntId: number | undefined;
				for (const other of projection.entries) {
					if (other.sourceEntry.id === src.id || !other.messages || other.messages.length === 0) continue;
					const candidate = this.intIdBySessionId.get(other.sourceEntry.id);
					if (candidate !== undefined) {
						firstKeptIntId = candidate;
						break;
					}
				}
				intId =
					firstKeptIntId !== undefined
						? Math.max(0, firstKeptIntId - 1)
						: (this.intIdBySessionId.get(src.id) ?? 0);
			} else {
				intId = this.intIdBySessionId.get(src.id);
			}
			if (intId === undefined) continue;
			const msg = pe.messages[pe.messages.length - 1]!;
			if (msg.role === "custom" && (msg as unknown as { customType?: string }).customType === NATIVE_METER_CUSTOM_TYPE) {
				// Still include standalone meter messages so range folds [start..end] sweep them cleanly,
				// matching v1 TranscriptManager behavior.
			}
			const { record } = decomposeMessage(intId, msg);
			entries.push({
				id: intId,
				record,
				message: msg,
				sessionEntryId: src.id,
				editable: isEditableSessionEntry(src),
			});
		}

		// Overlay any uncommitted drafts staged earlier in the current turn so chained
		// compact_context calls and immediate break-even advisories see post-stage state.
		for (const batch of this.pendingBatches) {
			entries = this.applyDraftsToActive(entries, batch.drafts);
		}
		return entries;
	}

	protected applyDraftsToActive(
		current: NativeActiveEntry[],
		drafts: ReadonlyArray<ContextEditEntryDraft | CompactionEntryDraft>,
	): NativeActiveEntry[] {
		let list = [...current];
		for (const draft of drafts) {
			if (draft.type === "compaction") {
				const keptIdx = draft.firstKeptEntryId
					? list.findIndex((e) => e.sessionEntryId === draft.firstKeptEntryId)
					: -1;
				const tail = keptIdx >= 0 ? list.slice(keptIdx) : [];
				const compMsg: AgentMessage = {
					role: "compactionSummary",
					summary: draft.summary,
					tokensBefore: 0,
					timestamp: Date.now(),
				} as unknown as AgentMessage;
				const compId = tail[0] !== undefined ? Math.max(0, tail[0].id - 1) : 0;
				const { record } = decomposeMessage(compId, compMsg);
				list = [
					{
						id: compId,
						record,
						message: compMsg,
						sessionEntryId: "__staged_compaction__",
						editable: false,
					},
					...tail,
				];
			} else if (draft.type === "context_edit") {
				const idx = list.findIndex((e) => e.sessionEntryId === draft.targetId);
				if (idx < 0) continue;
				if (draft.replacement === null) {
					list.splice(idx, 1);
				} else {
					const target = list[idx]!;
					const rawContent = draft.replacement.content;
					const normalizedContent =
						(target.message.role === "assistant" || target.message.role === "toolResult") &&
						typeof rawContent === "string"
							? ([{ type: "text", text: rawContent }] as TextContent[])
							: rawContent;
					const updatedMsg = { ...target.message, content: normalizedContent } as AgentMessage;
					const { record } = decomposeMessage(target.id, updatedMsg);
					list[idx] = { ...target, record, message: updatedMsg };
				}
			}
		}
		return list;
	}

	public abstract syncFromSession(sm?: ReadonlySessionManager, _activeModel?: Model<any>): void;
}
