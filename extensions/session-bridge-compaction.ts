// Split from session-bridge.ts: compaction patch staging and recall for NativeSessionBridge.
import type { Model } from "@earendil-works/pi-ai";
import type { CompactionEntryDraft, ContextEditEntryDraft } from "@earendil-works/pi-coding-agent";
import { buildStructuralStub, extractRawEntryText, STRUCTURAL_STUB_MIN_CHARS } from "./structural-stub.ts";
import { measureTextAndImages, resolveSnappedSpan, validateToolPairing } from "./transcript.ts";
import type { CompactionPatchInput, RecallEntriesOptions, RecallEntriesResult, StageCompactionBatchResult } from "./transcript.ts";
import { NativeBridgeSync } from "./session-bridge-sync.ts";

export abstract class NativeBridgeCompaction extends NativeBridgeSync {
	/**
	 * Stage one or more surgical observation masks ([id,id]) or sawtooth folds ([start,end])
	 * as native Pi 1.10 ContextEditEntryDraft / CompactionEntryDraft boundary entries.
	 */
	public stageCompactionPatches(
		inputs: CompactionPatchInput[],
		activeModel?: Model<any>,
	): StageCompactionBatchResult {
		if (inputs.length === 0) {
			throw new Error("compact_context requires replaces or a non-empty edits array");
		}
		this.syncFromSession(undefined, activeModel);
		const rawActive = this.getActiveEntries(activeModel);
		// Protect any trailing in-flight assistant message whose toolCalls have not yet
		// produced toolResults (AgentSession appends assistant before executing tools).
		let editableLen = rawActive.length;
		while (editableLen > 0) {
			const tail = rawActive[editableLen - 1]!;
			if (tail.record.role === "assistant" && Array.isArray(tail.record.content) && tail.record.content.some((b) => b.type === "toolCall")) {
				editableLen -= 1;
				continue;
			}
			break;
		}
		const active = rawActive.slice(0, editableLen);

		const resolved = inputs.map((input) => {
			let trimmed = input.summary?.trim();
			const singleIdx = input.start === input.end ? active.findIndex((e) => e.id === input.start) : -1;
			const singleEntry = singleIdx >= 0 ? active[singleIdx]! : null;

			// Tier 0 deterministic structural stub: when [id, id] targets a bulky toolResult
			// and summary is omitted or "auto", synthesize a <900-char structural handle (0 LLM tokens).
			let autoStubbed = false;
			if (singleEntry && singleEntry.record.role === "toolResult") {
				const rawText = extractRawEntryText(singleEntry.record.content);
				const wantsAuto =
					trimmed === "auto" || ((!trimmed || trimmed.length === 0) && rawText.length >= STRUCTURAL_STUB_MIN_CHARS);
				if (wantsAuto) {
					trimmed = buildStructuralStub(rawText, {
						id: singleEntry.id,
						toolName: singleEntry.record.toolName,
						isError: singleEntry.record.isError,
					});
					autoStubbed = true;
				}
			}

			const hasSummary = Boolean(trimmed && trimmed.length > 0);
			const inPlaceToolTrim =
				singleEntry !== null && singleEntry.record.role === "toolResult" && singleEntry.editable && hasSummary;
			const span = resolveSnappedSpan(active, input.start, input.end, { preserveExact: inPlaceToolTrim });
			if (!span) {
				throw new Error(`replaces [${input.start},${input.end}] matched no active entries`);
			}
			const replacedEntries = active.slice(span.firstIdx, span.lastIdx + 1);
			const charsBefore = measureTextAndImages(replacedEntries.map((e) => e.message)).chars;
			const charsAfter = hasSummary
				? measureTextAndImages([{ role: "user", content: trimmed!, timestamp: 0 }]).chars
				: 0;
			if (hasSummary && !autoStubbed && charsAfter > charsBefore && charsAfter - charsBefore > 200) {
				throw new Error(
					`compaction [${input.start},${input.end}] grew replaced span (${charsBefore} -> ${charsAfter} chars); pass a shorter summary or widen [start, end]`,
				);
			}
			return { input, trimmed, hasSummary, autoStubbed, inPlaceToolTrim, span, charsBefore, charsAfter };
		});

		const sortedAsc = [...resolved].sort((a, b) => a.span.firstIdx - b.span.firstIdx);
		for (let i = 1; i < sortedAsc.length; i++) {
			const prev = sortedAsc[i - 1]!;
			const curr = sortedAsc[i]!;
			if (prev.span.lastIdx >= curr.span.firstIdx) {
				throw new Error(
					`overlapping edit spans [${prev.span.snappedStart}..${prev.span.snappedEnd}] and [${curr.span.snappedStart}..${curr.span.snappedEnd}]; merge them into one edit`,
				);
			}
		}

		const drafts: Array<ContextEditEntryDraft | CompactionEntryDraft> = [];
		for (const item of sortedAsc) {
			const sStart = item.span.snappedStart;
			const sEnd = item.span.snappedEnd;
			const replaced = active.slice(item.span.firstIdx, item.span.lastIdx + 1);
			let taggedSummary = "";
			if (item.hasSummary) {
				const rawText = item.trimmed!;
				const alreadyAnchored = rawText.includes("recall:") || rawText.includes(`#${sStart}`);
				const archiveTag = alreadyAnchored
					? ""
					: sStart === sEnd
						? `\n[raw #${sStart} archived — recall via compact_context({recall:[${sStart},${sEnd}]})]`
						: `\n[raw #${sStart}..#${sEnd} archived — recall via compact_context({recall:[${sStart},${sEnd}]})]`;
				taggedSummary = `${rawText}${archiveTag}`;
			}

			if (item.inPlaceToolTrim) {
				const target = replaced[0]!;
				drafts.push({
					type: "context_edit",
					targetId: target.sessionEntryId,
					replacement: { content: [{ type: "text", text: taggedSummary }] },
				});
				continue;
			}

			const allEditable = replaced.every((e) => e.editable);
			if (allEditable) {
				if (item.hasSummary) {
					const userAnchor = replaced.find(
						(e) => e.message.role === "user" || e.message.role === "custom",
					);
					// If replaced contains only [assistant, toolResult, ...] turns with no user/custom
					// message, anchor the summary on the last assistant+toolResult pair instead of turning
					// replaced[0] into a bare assistant message (which would collide with a following assistant!).
					let lastToolAsstIdx = -1;
					if (!userAnchor) {
						for (let k = replaced.length - 2; k >= 0; k--) {
							if (replaced[k]!.message.role === "assistant" && replaced[k + 1]!.message.role === "toolResult") {
								lastToolAsstIdx = k;
								break;
							}
						}
					}
					if (!userAnchor && lastToolAsstIdx >= 0) {
						for (let k = 0; k < lastToolAsstIdx; k++) {
							drafts.push({
								type: "context_edit",
								targetId: replaced[k]!.sessionEntryId,
								replacement: null,
							});
						}
						// Keep replaced[lastToolAsstIdx] (assistant toolCall frame) intact and put summary on its toolResult(s)
						let placedPrimary = false;
						for (let k = lastToolAsstIdx + 1; k < replaced.length; k++) {
							const entry = replaced[k]!;
							if (entry.message.role === "toolResult") {
								const txt = !placedPrimary ? taggedSummary : "[omitted — see condensed summary above]";
								placedPrimary = true;
								drafts.push({
									type: "context_edit",
									targetId: entry.sessionEntryId,
									replacement: { content: [{ type: "text", text: txt }] },
								});
							} else {
								drafts.push({
									type: "context_edit",
									targetId: entry.sessionEntryId,
									replacement: null,
								});
							}
						}
					} else {
						const anchor = userAnchor ?? replaced[0]!;
						for (const entry of replaced) {
							if (entry.sessionEntryId === anchor.sessionEntryId) {
								const needsBlocks =
									entry.message.role === "assistant" || entry.message.role === "toolResult";
								drafts.push({
									type: "context_edit",
									targetId: entry.sessionEntryId,
									replacement: {
										content: needsBlocks ? [{ type: "text", text: taggedSummary }] : taggedSummary,
									},
								});
							} else {
								drafts.push({
									type: "context_edit",
									targetId: entry.sessionEntryId,
									replacement: null,
								});
							}
						}
					}
				} else {
					for (const entry of replaced) {
						drafts.push({
							type: "context_edit",
							targetId: entry.sessionEntryId,
							replacement: null,
						});
					}
				}
			} else {
				// Spans a non-editable compaction or branch_summary entry: roll prefix [0..lastIdx]
				// into a native CompactionEntryDraft up to firstKeptEntryId.
				const preservedPrefix =
					item.span.firstIdx > 0
						? active
								.slice(0, item.span.firstIdx)
								.map((e) => extractRawEntryText(e.record.content).trim())
								.filter(Boolean)
						: [];
				const mergedSummary = [...preservedPrefix, ...(taggedSummary ? [taggedSummary] : [])].join("\n\n");
				const nextKept = active[item.span.lastIdx + 1];
				drafts.push({
					type: "compaction",
					summary: mergedSummary || "[Compacted prefix]",
					firstKeptEntryId: nextKept?.sessionEntryId ?? null,
					details: { source: "pi-sawtooth", range: [0, sEnd] },
				});
			}
		}

		const simulatedAfter = this.applyDraftsToActive(active, drafts);
		const pairingErr = validateToolPairing(simulatedAfter);
		if (pairingErr) throw new Error(pairingErr);

		const totalBefore = sortedAsc.reduce((s, x) => s + x.charsBefore, 0);
		const totalAfter = sortedAsc.reduce((s, x) => s + x.charsAfter, 0);

		this.pendingBatches.push({
			drafts,
			ranges: sortedAsc.map((x) => [x.span.snappedStart, x.span.snappedEnd]),
			charsBefore: totalBefore,
			charsAfter: totalAfter,
			entriesBefore: active.length,
			entriesAfter: simulatedAfter.length,
		});
		this.contextEstimateDirty = true;

		return {
			edits: sortedAsc.map((x) => ({
				requestedRange: [x.input.start, x.input.end],
				appliedRange: [x.span.snappedStart, x.span.snappedEnd],
				inPlaceToolTrim: x.inPlaceToolTrim,
				charsBefore: x.charsBefore,
				charsAfter: x.charsAfter,
			})),
			entriesBefore: active.length,
			entriesAfter: simulatedAfter.length,
			charsBefore: totalBefore,
			charsAfter: totalAfter,
		};
	}

	private trackRecalls(ids: number[]): void {
		const counts = (this.meta.recallCounts ??= {});
		for (const id of ids) {
			const key = String(id);
			counts[key] = (counts[key] ?? 0) + 1;
		}
		const keys = Object.keys(counts);
		if (keys.length > 400) {
			for (const k of keys.sort((a, b) => (counts[a] ?? 0) - (counts[b] ?? 0)).slice(0, keys.length - 200)) {
				delete counts[k];
			}
		}
		this.pendingPinsDirty = true;
	}

	public pinnedEntryIds(minCount = 2): number[] {
		const counts = this.meta.recallCounts;
		if (!counts) return [];
		return Object.entries(counts)
			.filter(([, c]) => c >= minCount)
			.map(([k]) => Number(k))
			.sort((a, b) => a - b);
	}

	/**
	 * Losslessly recall original unedited messages directly from SessionManager.getBranch()
	 * by integer ID span [startId, endId], even after arbitrary context_edit masks or compactions.
	 */
	public recallEntries(
		startId: number,
		endId: number,
		opts?: RecallEntriesOptions,
	): RecallEntriesResult {
		this.syncFromSession();
		const lo = Math.min(startId, endId);
		const hi = Math.max(startId, endId);
		const maxChars = Math.min(32_000, Math.max(500, Math.round(opts?.maxChars ?? 8_000)));

		let matcher: ((line: string) => boolean) | null = null;
		const pattern = opts?.grep?.trim();
		if (pattern) {
			try {
				const re = new RegExp(pattern, "i");
				matcher = (line: string) => re.test(line);
			} catch {
				const needle = pattern.toLowerCase();
				matcher = (line: string) => line.toLowerCase().includes(needle);
			}
		}

		const matchedIds: number[] = [];
		const blocks: string[] = [];
		for (const item of this.rawEntries) {
			if (item.id < lo || item.id > hi) continue;
			const rec = item.record;
			const rawContent =
				typeof rec.content === "string"
					? rec.content
					: Array.isArray(rec.content)
						? rec.content
								.map((b) => {
									if (typeof b === "string") return b;
									if (typeof b === "object" && b !== null) {
										const obj = b as Record<string, unknown>;
										if (typeof obj.text === "string") return obj.text;
										if (obj.type === "toolCall") {
											return `[toolCall ${String(obj.name ?? "")}(${JSON.stringify(obj.arguments ?? obj.input ?? {}).slice(0, 400)})]`;
										}
									}
									return JSON.stringify(b);
								})
								.join("\n")
						: JSON.stringify(rec.content ?? "");

			if (lo !== hi && rec.role === "user" && rawContent.trimStart().startsWith("[m] t")) {
				continue;
			}

			let body = rawContent;
			if (matcher) {
				const lines = rawContent.split(/\r?\n/);
				const keep = new Set<number>();
				for (let i = 0; i < lines.length; i++) {
					if (matcher(lines[i]!)) {
						if (i > 0) keep.add(i - 1);
						keep.add(i);
						if (i + 1 < lines.length) keep.add(i + 1);
					}
				}
				if (keep.size === 0) continue;
				const sortedIdx = Array.from(keep).sort((a, b) => a - b);
				body = sortedIdx.map((idx) => `L${idx + 1}: ${lines[idx]}`).join("\n");
			}

			matchedIds.push(item.id);
			const roleTag = rec.toolName ? `${rec.role}:${rec.toolName}` : rec.role;
			blocks.push(`=== #${item.id} [${roleTag}] ===\n${body}`);
		}

		if (matchedIds.length > 0) this.trackRecalls(matchedIds);

		if (blocks.length === 0) {
			const note = pattern
				? `No raw entries in #${lo}..#${hi} matched grep "${pattern}".`
				: `No raw message entries found in #${lo}..#${hi}.`;
			return { range: [lo, hi], matchedIds: [], truncated: false, text: note };
		}

		const joined = blocks.join("\n\n");
		if (joined.length <= maxChars) {
			return { range: [lo, hi], matchedIds, truncated: false, text: joined };
		}
		return {
			range: [lo, hi],
			matchedIds,
			truncated: true,
			text: `${joined.slice(0, maxChars)}\n… [truncated at ${maxChars} chars; narrow [startId,endId] or pass grep:"pattern"]`,
		};
	}
}
