// Split from session-bridge.ts: syncFromSession for NativeSessionBridge.
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createInitialMeta, recordTurnUsage } from "./meter.ts";
import type { TranscriptEditEvent } from "./meter.ts";
import { decomposeMessage } from "./transcript.ts";
import { isEditableSessionEntry, isRawIndexableEntry, rawEntryToMessage, NATIVE_PINS_CUSTOM_TYPE, NATIVE_EDIT_CUSTOM_TYPE } from "./session-bridge-utils.ts";
import type { RawIndexedEntry, ReadonlySessionManager } from "./session-bridge-utils.ts";
import { NativeBridgeBase } from "./session-bridge-base.ts";

export abstract class NativeBridgeSync extends NativeBridgeBase {
	/**
	 * 3-tier incremental sync of deterministic #intId <-> SessionEntry.id mapping,
	 * recall pins, edit counts, and usage telemetry from SessionManager.getBranch():
	 * - Tier 1 O(1): unchanged non-null leaf on same SessionManager -> skip branch walk.
	 * - Tier 2 O(delta): linear descendant append -> process only branch.slice(prevLen).
	 * - Tier 3 O(N): full rebuild fallback on startup, /reload, /tree branch jump, or compaction.
	 */
	public syncFromSession(sm?: ReadonlySessionManager, _activeModel?: Model<any>): void {
		const smChanged = Boolean(sm && sm !== this.sm);
		if (sm && sm !== this.sm) {
			this.sm = sm;
			this.syncedLeafId = undefined;
			this.syncedBranchEntryIds = [];
			this.contextEstimateDirty = true;
		}

		const leafId = this.sm.getLeafId?.() ?? null;

		// Tier 1 O(1): unchanged non-null leaf on same SessionManager.
		if (!smChanged && leafId !== null && leafId === this.syncedLeafId) {
			if (this.meta.turn !== this.branchUsageMeta.turn) {
				this.applyBranchUsageToMeta();
			}
			this.maybeRecomputeContextEstimate();
			return;
		}

		const branch = this.sm.getBranch();
		const prevLen = this.syncedBranchEntryIds.length;
		let canIncrementalAppend =
			!smChanged &&
			prevLen > 0 &&
			branch.length >= prevLen &&
			branch[prevLen - 1]?.id === this.syncedLeafId;

		if (canIncrementalAppend) {
			for (let i = prevLen; i < branch.length; i++) {
				if (branch[i]?.type === "compaction") {
					canIncrementalAppend = false;
					break;
				}
			}
		}

		// Tier 2 O(delta): linear descendant append.
		if (canIncrementalAppend) {
			let usageOrEditEstimateChanged = false;
			this.branchUsageMeta.contextWindow = this.meta.contextWindow;
			for (let i = prevLen; i < branch.length; i++) {
				const entry = branch[i]!;
				this.syncedBranchEntryIds.push(entry.id);
				if (isRawIndexableEntry(entry)) {
					const msg = rawEntryToMessage(entry);
					if (msg) {
						const intId = this.rawEntries.length;
						const { record } = decomposeMessage(intId, msg);
						this.rawEntries.push({
							id: intId,
							sessionEntryId: entry.id,
							entry,
							record,
							editable: isEditableSessionEntry(entry),
						});
						this.intIdBySessionId.set(entry.id, intId);
					}
					if (entry.type === "message" && entry.message.role === "assistant") {
						const a = entry.message as AssistantMessage;
						if (a.stopReason !== "error" && a.stopReason !== "aborted") {
							recordTurnUsage(this.branchUsageMeta, a.usage, this.meta.contextWindow);
							usageOrEditEstimateChanged = true;
						}
					}
				} else if (entry.type === "custom" && entry.customType === NATIVE_PINS_CUSTOM_TYPE) {
					const data = entry.data as { recallCounts?: Record<string, number>; headSnapshotCache?: boolean } | undefined;
					if (data?.recallCounts && typeof data.recallCounts === "object") {
						this.persistedPins = { ...data.recallCounts };
					}
					if (data?.headSnapshotCache === true) {
						this.persistedHeadSnapshot = true;
					}
				} else if (entry.type === "custom" && entry.customType === NATIVE_EDIT_CUSTOM_TYPE) {
					this.persistedEditCount += 1;
					const editData = entry.data as Partial<TranscriptEditEvent> | undefined;
					if (typeof editData?.tokensAfterEst === "number" && Number.isFinite(editData.tokensAfterEst)) {
						this.branchUsageMeta.contextEstimate = editData.tokensAfterEst;
						usageOrEditEstimateChanged = true;
					}
				}
			}

			this.meta.nextEntryId = this.rawEntries.length;
			this.syncPersistedPinsAndEdits();
			if (usageOrEditEstimateChanged || this.meta.turn !== this.branchUsageMeta.turn) {
				this.applyBranchUsageToMeta();
			}
			this.syncedLeafId = leafId;
			this.usageHydratedLeafId = leafId;
			this.contextEstimateDirty = true;
			this.maybeRecomputeContextEstimate();
			return;
		}

		// Tier 3 O(N): full rebuild fallback (startup, /reload, /tree branch jump, or compaction).
		const raw: RawIndexedEntry[] = [];
		const idMap = new Map<string, number>();
		const branchIds = new Array<string>(branch.length);
		let persistedPins: Record<string, number> | null = null;
		let persistedHeadSnapshot = false;
		let editCount = 0;

		const win = this.meta.contextWindow;
		const freshUsage = createInitialMeta(win);
		const firstTs = branch[0]?.timestamp ? Date.parse(branch[0].timestamp) : NaN;
		if (Number.isFinite(firstTs)) freshUsage.startedAt = firstTs;

		for (let i = 0; i < branch.length; i++) {
			const entry = branch[i]!;
			branchIds[i] = entry.id;
			if (isRawIndexableEntry(entry)) {
				const msg = rawEntryToMessage(entry);
				if (msg) {
					const intId = raw.length;
					const { record } = decomposeMessage(intId, msg);
					raw.push({
						id: intId,
						sessionEntryId: entry.id,
						entry,
						record,
						editable: isEditableSessionEntry(entry),
					});
					idMap.set(entry.id, intId);
				}
				if (entry.type === "message" && entry.message.role === "assistant") {
					const a = entry.message as AssistantMessage;
					if (a.stopReason !== "error" && a.stopReason !== "aborted") {
						recordTurnUsage(freshUsage, a.usage, win);
					}
				}
			} else if (entry.type === "custom" && entry.customType === NATIVE_PINS_CUSTOM_TYPE) {
				const data = entry.data as { recallCounts?: Record<string, number>; headSnapshotCache?: boolean } | undefined;
				if (data?.recallCounts && typeof data.recallCounts === "object") {
					persistedPins = { ...data.recallCounts };
				}
				if (data?.headSnapshotCache === true) {
					persistedHeadSnapshot = true;
				}
			} else if (entry.type === "custom" && entry.customType === NATIVE_EDIT_CUSTOM_TYPE) {
				editCount += 1;
				const editData = entry.data as Partial<TranscriptEditEvent> | undefined;
				if (typeof editData?.tokensAfterEst === "number" && Number.isFinite(editData.tokensAfterEst)) {
					freshUsage.contextEstimate = editData.tokensAfterEst;
				}
			}
		}

		this.rawEntries = raw;
		this.intIdBySessionId = idMap;
		this.syncedBranchEntryIds = branchIds;
		this.persistedPins = persistedPins;
		this.persistedHeadSnapshot = persistedHeadSnapshot;
		this.persistedEditCount = editCount;
		this.branchUsageMeta = freshUsage;
		this.meta.nextEntryId = raw.length;

		if (leafId !== this.syncedLeafId) {
			this.syncPersistedPinsAndEdits();
			this.applyBranchUsageToMeta();
			this.syncedLeafId = leafId;
			this.usageHydratedLeafId = leafId;
			this.contextEstimateDirty = true;
		} else if (this.meta.turn !== this.branchUsageMeta.turn) {
			this.applyBranchUsageToMeta();
		}

		this.maybeRecomputeContextEstimate();
	}
}
