/** Compaction staging + recall layer of the editable transcript (split from transcript.ts). */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Model,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import {
	createInitialMeta,
	formatCompactTokens,
	type SawtoothMeta,
	type TranscriptEditEvent,
	type TranscriptRevertEvent,
} from "./meter.ts";
import {
	buildStructuralStub,
	extractRawEntryText,
	STRUCTURAL_STUB_MIN_CHARS,
} from "./structural-stub.ts";

import { IMAGE_TOKENS_EST, IMAGE_MAX_BYTES, isObj, readImageFile, isImageBlock, imagePath, snapshotFor } from "./transcript-images.ts";
import type { ImageSnapshot, LoadImage, ImageFile } from "./transcript-images.ts";
import { serializeRecord, decomposeMessage, rehydrateMessage, parseRawObject } from "./transcript-records.ts";
import type { StoredSidecar, TranscriptMessageRecord, TranscriptPatchRecord, TranscriptLogRecord } from "./transcript-records.ts";
import { sha256, atomicWrite, resolveSnappedSpan, measureTextAndImages, validateToolPairing } from "./transcript-utils.ts";
import type { ActiveEntry, CompactionPatchInput, SnappedSpan, StageCompactionResult, StageCompactionBatchResult, RecallEntriesOptions, RecallEntriesResult } from "./transcript-utils.ts";
import { TranscriptPersist } from "./transcript-persist.ts";

export class TranscriptCompaction extends TranscriptPersist {
	/**
	 * Validate one or more non-overlapping surgical compaction edits, auto-snap each
	 * to atomic tool-turn boundaries, check shrink budget, verify combined tool pairing,
	 * and atomically append the patch records to transcript.jsonl for next-turn adoption.
	 */
	public stageCompactionPatches(
		inputs: CompactionPatchInput[],
		activeModel?: Model<any>,
	): StageCompactionBatchResult {
		if (inputs.length === 0) {
			throw new Error("compact_context requires replaces or a non-empty edits array");
		}
		const currentRecords = existsSync(this.transcriptPath)
			? this.parseBuffer(readFileSync(this.transcriptPath))
			: [...this.records];
		const active = this.materialize(currentRecords, activeModel);

		const resolved = inputs.map((input) => {
			let trimmed = input.summary?.trim();
			const singleIdx = input.start === input.end ? active.findIndex((e) => e.id === input.start) : -1;
			const singleEntry = singleIdx >= 0 ? active[singleIdx]! : null;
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
			const inPlaceToolTrim = singleIdx >= 0 && active[singleIdx]!.record.role === "toolResult" && hasSummary;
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
			return { input, trimmed, hasSummary, inPlaceToolTrim, span, charsBefore, charsAfter };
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

		// Apply back-to-front so earlier active entry indices/IDs are undisturbed by later patches.
		let nextId = Math.max(
			this.meta.nextEntryId,
			currentRecords.reduce((a, r) => Math.max(a, r.id), -1) + 1,
		);
		const patchObjects: Array<Record<string, unknown>> = [];
		const candidatePatches: TranscriptLogRecord[] = [];
		for (const item of [...sortedAsc].reverse()) {
			const sStart = item.span.snappedStart;
			const sEnd = item.span.snappedEnd;
			const patchObj: Record<string, unknown> = {
				replaces: [sStart, sEnd],
			};
			if (item.hasSummary) {
				if (!item.inPlaceToolTrim) patchObj.role = "user";
				const rawText = item.trimmed!;
				const alreadyAnchored =
					rawText.includes("recall:") || rawText.includes(`#${sStart}`);
				const archiveTag = alreadyAnchored
					? ""
					: sStart === sEnd
						? `\n[raw #${sStart} archived — recall via compact_context({recall:[${sStart},${sEnd}]})]`
						: `\n[raw #${sStart}..#${sEnd} archived — recall via compact_context({recall:[${sStart},${sEnd}]})]`;
				patchObj.content = `${rawText}${archiveTag}`;
			}
			patchObjects.push(patchObj);
			candidatePatches.push(parseRawObject(patchObj, nextId++));
		}

		const afterActive = this.materialize([...currentRecords, ...candidatePatches], activeModel, new Map<string, ImageFile>());
		const pairingErr = validateToolPairing(afterActive);
		if (pairingErr) throw new Error(pairingErr);

		const payload = `${patchObjects.map((p) => JSON.stringify(p)).join("\n")}\n`;
		if (existsSync(this.transcriptPath)) appendFileSync(this.transcriptPath, payload, "utf8");
		else writeFileSync(this.transcriptPath, payload, "utf8");

		const totalBefore = sortedAsc.reduce((s, x) => s + x.charsBefore, 0);
		const totalAfter = sortedAsc.reduce((s, x) => s + x.charsAfter, 0);

		return {
			edits: sortedAsc.map((x) => ({
				requestedRange: [x.input.start, x.input.end],
				appliedRange: [x.span.snappedStart, x.span.snappedEnd],
				inPlaceToolTrim: x.inPlaceToolTrim,
				charsBefore: x.charsBefore,
				charsAfter: x.charsAfter,
			})),
			entriesBefore: active.length,
			entriesAfter: afterActive.length,
			charsBefore: totalBefore,
			charsAfter: totalAfter,
		};
	}

	/**
	 * Track per-entry recall counts (access-frequency signal, cf. TokenPilot's
	 * ingestion gate: content recalled >=2x is "pinned" — folds must preserve it).
	 * Pruned to the top 200 counts once past 400 tracked entries.
	 */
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
	}

	/** Entry IDs recalled >= minCount times ("pinned": folds must preserve them). */
	public pinnedEntryIds(minCount = 2): number[] {
		const counts = this.meta.recallCounts;
		if (!counts) return [];
		return Object.entries(counts)
			.filter(([, c]) => c >= minCount)
			.map(([k]) => Number(k))
			.sort((a, b) => a - b);
	}

	/**
	 * Losslessly recall original raw message records from the append-only transcript.jsonl
	 * log by entry ID span [startId, endId], even after arbitrary rounds of compaction.
	 * Optional `grep` filters matching lines (±1 context line); `maxChars` bounds output.
	 */
	public recallEntries(
		startId: number,
		endId: number,
		opts?: RecallEntriesOptions,
	): RecallEntriesResult {
		const lo = Math.min(startId, endId);
		const hi = Math.max(startId, endId);
		const maxChars = Math.min(32_000, Math.max(500, Math.round(opts?.maxChars ?? 8_000)));
		const currentRecords = existsSync(this.transcriptPath)
			? this.parseBuffer(readFileSync(this.transcriptPath))
			: [...this.records];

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
		for (const rec of currentRecords) {
			if (rec.kind !== "message" || rec.id < lo || rec.id > hi) continue;
			const rawContent =
				typeof rec.content === "string"
					? rec.content
					: Array.isArray(rec.content)
						? rec.content
								.map((b) => {
									if (typeof b === "string") return b;
									if (isObj(b)) {
										if (typeof b.text === "string") return b.text;
										if (b.type === "toolCall") {
											return `[toolCall ${String(b.name ?? "")}(${JSON.stringify(b.arguments ?? b.input ?? {}).slice(0, 400)})]`;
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

			matchedIds.push(rec.id);
			const roleTag = rec.toolName ? `${rec.role}:${rec.toolName}` : rec.role;
			blocks.push(`=== #${rec.id} [${roleTag}] ===\n${body}`);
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
		const sliced = joined.slice(0, maxChars);
		return {
			range: [lo, hi],
			matchedIds,
			truncated: true,
			text: `${sliced}\n... [truncated at ${maxChars} of ${joined.length} chars across ${matchedIds.length} entries; narrow recall:[start,end], pass grep:"...", or read_ref({id}) for large single-line blobs (no char cap)]`,
		};
	}

	/**
	 * Single-span wrapper over stageCompactionPatches.
	 */
	public stageCompactionPatch(
		input: CompactionPatchInput,
		activeModel?: Model<any>,
	): StageCompactionResult {
		const res = this.stageCompactionPatches([input], activeModel);
		const only = res.edits[0]!;
		return {
			requestedRange: only.requestedRange,
			appliedRange: only.appliedRange,
			inPlaceToolTrim: only.inPlaceToolTrim,
			entriesBefore: res.entriesBefore,
			entriesAfter: res.entriesAfter,
			charsBefore: res.charsBefore,
			charsAfter: res.charsAfter,
		};
	}

}
