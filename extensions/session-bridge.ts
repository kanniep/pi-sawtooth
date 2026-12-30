/**
 * Native Pi 1.10 SessionManager DAG Bridge (pi-sawtooth v2).
 *
 * Stores all observation masks and sawtooth prefix folds directly as first-class
 * Pi 1.10 SessionBoundaryDrafts (ContextEditEntryDraft + CompactionEntryDraft +
 * CustomEntryDraft) committed at turn_end:
 * - Preserves toolCallId / role / metadata in-place via SessionManager.projectContextEntry()
 * - Gives automatic /tree branch isolation & zero external state.json / shadow-log desync
 * - Keeps estimateProjectedContextTokens() synchronized with pi-sawtooth
 * - Provides lossless recall directly from SessionManager.getBranch() raw entries
 * - Persists TokenPilot recallCounts (>=2x pinning) as 0-token custom branch entries
 */

import type { Model, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEditEntryDraft, CustomEntryDraft, CustomMessageEntryDraft, SessionBoundaryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { formatCompactTokens, recordTurnUsage } from "./meter.ts";
import type { TranscriptEditEvent } from "./meter.ts";
import { estimateTokensNonNeg as estimateTokensFromChars } from "./lib.ts";
import { attachTrailerToToolResult, measureTextAndImages } from "./transcript.ts";
import { NATIVE_PINS_CUSTOM_TYPE, NATIVE_METER_CUSTOM_TYPE, NATIVE_EDIT_CUSTOM_TYPE } from "./session-bridge-utils.ts";
import type { NativeActiveEntry } from "./session-bridge-utils.ts";
import { NativeBridgeCompaction } from "./session-bridge-compaction.ts";
export * from "./session-bridge-utils.ts";

export class NativeSessionBridge extends NativeBridgeCompaction {
	/**
	 * Prepare post-turn active entries and compute any staged edit summary before
	 * formatting the [m] meter line on turn_end.
	 */
	public prepareTurnEnd(
		activeModel?: Model<any>,
	): { activeEntries: NativeActiveEntry[]; appliedEdit: TranscriptEditEvent | null } {
		// Sync raw branch (which in Pi 1.10 already includes the persisted assistant & toolResults).
		const savedBatches = [...this.pendingBatches];
		const savedPinsDirty = this.pendingPinsDirty;
		const savedPins = this.meta.recallCounts ? { ...this.meta.recallCounts } : undefined;
		const savedHeadSnapshot = this.observedHeadSnapshotCache;
		this.syncFromSession(undefined, activeModel);
		this.pendingBatches = savedBatches;
		this.pendingPinsDirty = savedPinsDirty;
		if (savedPins) this.meta.recallCounts = savedPins;
		if (savedHeadSnapshot) this.observedHeadSnapshotCache = true;

		const activeAfter = this.getActiveEntries(activeModel);
		let appliedEdit: TranscriptEditEvent | null = null;

		if (this.pendingBatches.length > 0) {
			const beforeMeasured = this.sm.buildSessionProjection().messages;
			const beforeStats = measureTextAndImages(beforeMeasured);
			const afterStats = measureTextAndImages(activeAfter.map((e) => e.message));
			const estBefore = estimateTokensFromChars(beforeStats.chars) + beforeStats.images * 1_200;
			const estAfter = estimateTokensFromChars(afterStats.chars) + afterStats.images * 1_200;
			const itemsBefore = this.pendingBatches[0]!.entriesBefore;
			const itemsAfter = activeAfter.length;

			const calibratedBefore =
				this.meta.lastContextTokens > 0 ? this.meta.lastContextTokens : estBefore;
			const calibratedAfter =
				this.meta.lastContextTokens > 0 && estBefore > 0
					? Math.round(this.meta.lastContextTokens * (estAfter / estBefore))
					: estAfter;
			this.meta.transcriptEdits += 1;
			this.meta.contextEstimate = calibratedAfter;

			const ranges = this.pendingBatches.flatMap((b) => b.ranges);
			const spanTag =
				ranges.length > 0
					? ` [${ranges.map(([a, b]) => (a === b ? `${a}` : `${a}..${b}`)).join(",")}]`
					: "";
			this.queueNote(
				`[m] edit${spanTag}: ${itemsBefore}->${itemsAfter} (~${formatCompactTokens(calibratedBefore)}->~${formatCompactTokens(calibratedAfter)})`,
			);

			appliedEdit = {
				mode: "append",
				ranges,
				itemsBefore,
				itemsAfter,
				tokensBefore: calibratedBefore,
				tokensAfterEst: calibratedAfter,
				addedImages: Math.max(0, afterStats.images - beforeStats.images),
			};
		} else if (this.meta.lastContextTokens === 0) {
			// Only estimate from chars before the first provider usage arrives; once recordTurnUsage
			// has exact provider tokens, leave contextEstimate === null so chars/4 never inflates ctx.
			const afterStats = measureTextAndImages(activeAfter.map((e) => e.message));
			this.meta.contextEstimate = estimateTokensFromChars(afterStats.chars) + afterStats.images * 1_200;
		}

		return { activeEntries: activeAfter, appliedEdit };
	}

	/**
	 * Drain all staged compaction drafts, recall-pin updates, edit telemetry, and the
	 * [m] meter trailer into a single atomic SessionBoundaryDraft[] batch for turn_end.
	 */
	public finalizeTurnEnd(
		event: Pick<TurnEndEvent, "toolResults" | "toolResultEntryIds">,
		statusLine: string,
		appliedEdit: TranscriptEditEvent | null,
	): SessionBoundaryDraft[] {
		const drafts: SessionBoundaryDraft[] = [];

		for (const batch of this.pendingBatches) {
			drafts.push(...batch.drafts);
		}
		this.pendingBatches = [];

		if (appliedEdit) {
			const editMetaDraft: CustomEntryDraft = {
				type: "custom",
				customType: NATIVE_EDIT_CUSTOM_TYPE,
				data: appliedEdit,
			};
			drafts.push(editMetaDraft);
		}

		if (this.pendingPinsDirty && (this.meta.recallCounts || this.observedHeadSnapshotCache)) {
			const pinDraft: CustomEntryDraft = {
				type: "custom",
				customType: NATIVE_PINS_CUSTOM_TYPE,
				data: {
					...(this.meta.recallCounts ? { recallCounts: { ...this.meta.recallCounts } } : {}),
					...(this.observedHeadSnapshotCache ? { headSnapshotCache: true } : {}),
				},
			};
			drafts.push(pinDraft);
			this.pendingPinsDirty = false;
		}

		const trailerParts = [...this.pendingNotes];
		this.pendingNotes = [];
		if (statusLine.trim()) trailerParts.push(statusLine.trim());
		const trailer = trailerParts.join("\n");

		if (trailer) {
			const trIds = event.toolResultEntryIds ?? [];
			if (trIds.length > 0 && event.toolResults.length === trIds.length) {
				const lastTrId = trIds[trIds.length - 1]!;
				const lastTr = event.toolResults[event.toolResults.length - 1]!;
				// Check if an earlier draft in this same batch already edited lastTrId
				const existingIdx = drafts.findIndex(
					(d) => d.type === "context_edit" && d.targetId === lastTrId,
				);
				if (existingIdx >= 0) {
					const existing = drafts[existingIdx] as ContextEditEntryDraft;
					if (existing.replacement !== null) {
						const baseTr: ToolResultMessage = {
							...lastTr,
							content:
								typeof existing.replacement.content === "string"
									? [{ type: "text", text: existing.replacement.content }]
									: (existing.replacement.content as ToolResultMessage["content"]),
						};
						drafts[existingIdx] = {
							type: "context_edit",
							targetId: lastTrId,
							replacement: { content: attachTrailerToToolResult(baseTr, trailer).content },
						};
					}
				} else {
					drafts.push({
						type: "context_edit",
						targetId: lastTrId,
						replacement: { content: attachTrailerToToolResult(lastTr, trailer).content },
					});
				}
			} else {
				const meterMsg: CustomMessageEntryDraft = {
					type: "custom_message",
					customType: NATIVE_METER_CUSTOM_TYPE,
					content: trailer,
					display: false,
				};
				drafts.push(meterMsg);
			}
		}

		return drafts;
	}
}
