/**
 * Append-only JSONL editable transcript manager for pi-sawtooth.
 *
 * LEGACY FALLBACK (v5.2 audit): this sidecar transcript is the pre-1.10 storage path.
 * On Pi >= 1.10 the NativeSessionBridge (session-bridge.ts) is the standard transport and
 * this manager is retained only as a fallback for older hosts / offline replay. Do not add
 * new features here; extend the bridge instead. Kept intentionally for backward compat.
 */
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
import { sha256, atomicWrite, isExcludedBash, getMessageIdentityKey, measureTextAndImages, coalesceConsecutiveUserMessages, validateToolPairing, attachTrailerToToolResult } from "./transcript-utils.ts";
import type { ActiveEntry, EditCheckResult, PersistedState, LastGoodSnapshot } from "./transcript-utils.ts";
import { TranscriptCompaction } from "./transcript-compaction.ts";
export * from "./transcript-utils.ts";

export class TranscriptManager extends TranscriptCompaction {
	public configure(options: { cwd?: string; contextWindow?: number | null; onImageUnavailable?: () => void }): void {
		if (options.cwd) this.cwd = options.cwd;
		if (options.contextWindow && options.contextWindow > 0) this.meta.contextWindow = options.contextWindow;
		if (options.onImageUnavailable) this.onImageUnavailable = options.onImageUnavailable;
	}

	public queueNote(note: string): void {
		if (note.trim()) this.pendingNotes.push(note);
	}

	public loadExistingState(activeModel?: Model<any>): boolean {
		if (!existsSync(this.statePath)) return false;
		try {
			const state = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<PersistedState>;
			if (state.meta) this.meta = { ...this.meta, ...state.meta };
			this.sidecars = state.sidecars ?? {};
			this.absorbedKeys = new Set(state.absorbedKeys ?? []);
			this.sourceFirstKey = state.sourceFirstKey ?? null;
		} catch {
			return false;
		}
		if (!existsSync(this.transcriptPath)) return true;
		const raw = readFileSync(this.transcriptPath);
		try {
			this.records = this.parseBuffer(raw);
			this.savedSize = raw.length;
			this.savedPrefixSha = sha256(raw);
			const maxId = this.records.reduce((a, r) => Math.max(a, r.id), -1);
			if (this.meta.nextEntryId <= maxId) this.meta.nextEntryId = maxId + 1;
			const upgraded = this.pinImages(this.records);
			this.materialize(this.records, activeModel);
			if (upgraded) {
				// Migration is optional. A read-only directory does not mean corrupt history.
				try {
					this.rewriteDisk();
					this.upgradeLastGoodImages(raw);
				} catch {
					this.queueNote("[m] could not persist image references on resume");
				}
			}
			return true;
		} catch {
			return this.revertToLastGood("corrupted transcript.jsonl on resume", activeModel) !== null;
		}
	}

	private upgradeLastGoodImages(previous: Buffer): void {
		if (!existsSync(this.lastGoodPath)) return;
		const snap = JSON.parse(readFileSync(this.lastGoodPath, "utf8")) as LastGoodSnapshot;
		// The current transcript may include edits that the provider has not accepted.
		// Upgrade only matching original records, never replace the checkpoint wholesale.
		const upgraded = new Map<string, TranscriptLogRecord>();
		for (const [i, before] of this.parseBuffer(previous).entries()) {
			const key = serializeRecord(before);
			if (key !== serializeRecord(this.records[i]!)) upgraded.set(key, this.records[i]!);
		}
		snap.records = snap.records.map((record) => upgraded.get(serializeRecord(record)) ?? record);
		atomicWrite(this.lastGoodPath, `${JSON.stringify(snap)}\n`);
	}

	public saveState(): void {
		const state: PersistedState = {
			meta: this.meta,
			sidecars: this.sidecars,
			absorbedKeys: Array.from(this.absorbedKeys),
			sourceFirstKey: this.sourceFirstKey,
		};
		atomicWrite(this.statePath, `${JSON.stringify(state)}\n`);
	}

	public markAccepted(): void {
		this.meta.editedPending = false;
		const snap: LastGoodSnapshot = {
			records: this.records,
			sidecars: this.sidecars,
			nextEntryId: this.meta.nextEntryId,
		};
		atomicWrite(this.lastGoodPath, `${JSON.stringify(snap)}\n`);
	}

	public appendMessages(messages: AgentMessage[], markAbsorbed = true): TranscriptMessageRecord[] {
		if (messages.length === 0) return [];
		const appended: TranscriptMessageRecord[] = [];
		const lines: string[] = [];
		for (const msg of messages) {
			if (markAbsorbed) this.absorbedKeys.add(getMessageIdentityKey(msg));
			const id = this.meta.nextEntryId++;
			const { record, sidecar } = decomposeMessage(id, msg);
			this.pinImages([record]);
			this.records.push(record);
			this.sidecars[id] = sidecar;
			appended.push(record);
			lines.push(serializeRecord(record));
		}
		this.appendLines(lines);
		return appended;
	}

	/** Append a completed turn, attaching queued notes + meter onto the last toolResult when present. */
	public appendTurn(assistant: AssistantMessage, toolResults: ToolResultMessage[], statusLine?: string): void {
		const trailer = this.drainNotes(statusLine);
		if (toolResults.length > 0) {
			const batch: AgentMessage[] = [assistant, ...toolResults];
			if (trailer) batch[batch.length - 1] = attachTrailerToToolResult(toolResults[toolResults.length - 1]!, trailer);
			this.appendMessages(batch, true);
			return;
		}
		this.appendMessages([assistant], true);
		if (trailer) this.appendMessages([{ role: "user", content: trailer, timestamp: Date.now() }], false);
	}

	public flushNotes(statusLine?: string): boolean {
		const trailer = this.drainNotes(statusLine);
		if (!trailer) return false;
		this.appendMessages([{ role: "user", content: trailer, timestamp: Date.now() }], false);
		return true;
	}

	public markSourceMessageSkipped(message: AgentMessage): void {
		this.absorbedKeys.add(getMessageIdentityKey(message));
	}

	public syncWithSourceMessages(sourceMessages: AgentMessage[]): { resynced: boolean; added: number } {
		const firstKey = sourceMessages.length > 0 ? getMessageIdentityKey(sourceMessages[0]!) : null;
		const branchChanged =
			this.meta.sourceWatermark > sourceMessages.length ||
			(this.sourceFirstKey !== null && firstKey !== null && firstKey !== this.sourceFirstKey) ||
			(this.meta.sourceWatermark > 0 && sourceMessages.length === 0);

		if (branchChanged) {
			this.resetFromMessages(sourceMessages);
			return { resynced: true, added: sourceMessages.length };
		}
		if (this.sourceFirstKey === null && firstKey !== null) this.sourceFirstKey = firstKey;

		const delta: AgentMessage[] = [];
		for (let i = this.meta.sourceWatermark; i < sourceMessages.length; i++) {
			const msg = sourceMessages[i]!;
			if (!isExcludedBash(msg) && !this.absorbedKeys.has(getMessageIdentityKey(msg))) delta.push(msg);
		}
		if (delta.length > 0) this.appendMessages(delta, true);
		this.meta.sourceWatermark = sourceMessages.length;
		if (!existsSync(this.transcriptPath)) this.rewriteDisk();
		return { resynced: false, added: delta.length };
	}

	public resetFromMessages(sourceMessages: AgentMessage[]): void {
		this.records = [];
		this.sidecars = {};
		this.absorbedKeys.clear();
		this.pendingNotes = [];
		this.meta.nextEntryId = 0;
		this.meta.editedPending = false;
		this.meta.contextEstimate = null;
		this.meta.lastEditDeltaPercent = null;
		this.sourceFirstKey = sourceMessages.length > 0 ? getMessageIdentityKey(sourceMessages[0]!) : null;

		for (const msg of sourceMessages) {
			this.absorbedKeys.add(getMessageIdentityKey(msg));
			if (isExcludedBash(msg)) continue;
			const id = this.meta.nextEntryId++;
			const { record, sidecar } = decomposeMessage(id, msg);
			this.pinImages([record]);
			this.records.push(record);
			this.sidecars[id] = sidecar;
		}
		this.meta.sourceWatermark = sourceMessages.length;
		this.rewriteDisk();
		this.markAccepted();
		this.saveState();
	}

	public detectAndApplyEdits(activeModel?: Model<any>): EditCheckResult {
		if (!existsSync(this.transcriptPath)) return { changed: false };
		const fileBuf = readFileSync(this.transcriptPath);
		if (fileBuf.length === this.savedSize && sha256(fileBuf) === this.savedPrefixSha) return { changed: false };

		// The estimate needs only the image count. Do not open files about to be pruned.
		const countImage: LoadImage = () => ({ type: "image", mimeType: "", data: "" });
		const beforeActive = this.resolvePatches(this.records).map(({ record, sidecar }) =>
			rehydrateMessage(record, sidecar, activeModel, countImage),
		);
		const isAppendOnly = fileBuf.length > this.savedSize && sha256(fileBuf.subarray(0, this.savedSize)) === this.savedPrefixSha;

		try {
			let candidate: TranscriptLogRecord[];
			let appends: TranscriptLogRecord[] | null = null;
			let nextId = Math.max(this.meta.nextEntryId, this.records.reduce((a, r) => Math.max(a, r.id), -1) + 1);

			if (isAppendOnly) {
				const rawLines = fileBuf.subarray(this.savedSize).toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
				if (rawLines.length === 0) {
					this.savedSize = fileBuf.length;
					this.savedPrefixSha = sha256(fileBuf);
					return { changed: false };
				}
				appends = rawLines.map((line, i) => {
					const rec = parseRawObject(this.parseJsonLine(line, `appended line ${i + 1}`), nextId);
					if (rec.id < nextId || this.records.some((r) => r.id === rec.id)) rec.id = nextId;
					nextId = Math.max(nextId, rec.id + 1);
					return rec;
				});
				candidate = [...this.records, ...appends];
			} else {
				candidate = this.parseBuffer(fileBuf);
				nextId = Math.max(nextId, candidate.reduce((a, r) => Math.max(a, r.id), -1) + 1);
			}

			const pending = new Map<string, ImageFile>();
			const changedImages = this.pinImages(candidate, pending, appends);
			const afterActive = this.materialize(candidate, activeModel, pending);
			const pairingErr = validateToolPairing(afterActive);
			if (pairingErr) throw new Error(pairingErr);

			const b = measureTextAndImages(beforeActive);
			const a = measureTextAndImages(afterActive.map((e) => e.message));
			const tokensBefore = this.meta.contextEstimate ?? (this.meta.lastContextTokens || null);
			const tokensAfterEst =
				tokensBefore && b.chars
					? Math.round((Math.max(tokensBefore - b.images * IMAGE_TOKENS_EST, 0) * a.chars) / b.chars + a.images * IMAGE_TOKENS_EST)
					: null;
			// Write bytes first, then publish their references with the transcript. A stale
			// saveState() cannot overwrite these bindings. Publish in-memory state last.
			for (const [digest, image] of pending) this.saveImage(digest, image.bytes);
			let committed = fileBuf;
			if (appends) {
				const prefix = fileBuf.subarray(0, this.savedSize);
				const tail = appends.map(serializeRecord).join("\n") + "\n";
				committed = Buffer.concat([prefix, Buffer.from(tail)]);
			} else if (changedImages) {
				committed = Buffer.from(candidate.map(serializeRecord).join("\n") + "\n");
			}
			if (committed !== fileBuf) atomicWrite(this.transcriptPath, committed);
			this.savedSize = committed.length;
			this.savedPrefixSha = sha256(committed);
			this.records = candidate;
			this.meta.nextEntryId = nextId;
			this.meta.editedPending = true;
			this.meta.transcriptEdits += 1;
			this.meta.contextEstimate = tokensAfterEst;
			this.meta.lastEditDeltaPercent =
				tokensBefore && tokensAfterEst !== null && tokensBefore > 0
					? Math.round(((tokensAfterEst - tokensBefore) / tokensBefore) * 100)
					: null;

			const ranges = (appends ?? candidate)
				.filter((r): r is TranscriptPatchRecord => r.kind === "patch")
				.map((p): [number, number] => [p.start, p.end]);
			const addedImages = Math.max(0, a.images - b.images);
			const rangeDesc = ranges.length ? ` [${ranges.map(([s, e]) => `${s}..${e}`).join(",")}]` : "";
			const tokDesc = tokensBefore && tokensAfterEst !== null ? ` (~${formatCompactTokens(tokensBefore)}->~${formatCompactTokens(tokensAfterEst)})` : "";
			this.queueNote(`[m] edit${rangeDesc}: ${beforeActive.length}->${afterActive.length}${tokDesc}${addedImages ? ` +${addedImages}img` : ""}`);

			return {
				changed: true,
				applied: { mode: appends ? "append" : "rewrite", ranges, itemsBefore: beforeActive.length, itemsAfter: afterActive.length, tokensBefore, tokensAfterEst, addedImages },
			};
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			try {
				if (isAppendOnly) truncateSync(this.transcriptPath, this.savedSize);
				else this.rewriteDisk();
			} catch {
				this.rewriteDisk();
			}
			const errorNote = `[m] edit rejected (${reason}); kept previous`;
			this.queueNote(errorNote);
			return { changed: false, errorNote };
		}
	}

	public revertToLastGood(reason: string, activeModel?: Model<any>): TranscriptRevertEvent | null {
		if (!existsSync(this.lastGoodPath)) return null;
		try {
			const snap = JSON.parse(readFileSync(this.lastGoodPath, "utf8")) as LastGoodSnapshot;
			this.pinImages(snap.records);
			this.records = snap.records;
			this.sidecars = snap.sidecars ?? {};
			this.meta.nextEntryId = snap.nextEntryId;
			this.meta.editedPending = false;
			this.meta.contextEstimate = null;
			this.meta.lastEditDeltaPercent = null;
			this.meta.transcriptReverts += 1;
			this.rewriteDisk();
			const active = this.materialize(this.records, activeModel);
			this.queueNote(`[m] reverted (${active.length} items): ${reason.slice(0, 200)}`);
			this.saveState();
			return { reason, itemsRestored: active.length };
		} catch {
			return null;
		}
	}

	public getActiveEntries(activeModel?: Model<any>): ActiveEntry[] {
		return this.materialize(this.records, activeModel);
	}

	public getActiveMessages(activeModel?: Model<any>): AgentMessage[] {
		return coalesceConsecutiveUserMessages(this.materialize(this.records, activeModel).map((e) => structuredClone(e.message)));
	}

	public getLogRecordCount(): number {
		return this.records.length;
	}

}

export * from "./transcript-images.ts";
export * from "./transcript-records.ts";
