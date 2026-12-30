/** Persistence + image layer of the editable transcript (split from transcript.ts). */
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
import { sha256, atomicWrite, resolveSnappedSpanEntries } from "./transcript-utils.ts";
import type { ResolvedEntry, ActiveEntry } from "./transcript-utils.ts";

export class TranscriptPersist {
	public readonly sessionDir: string;
	public readonly transcriptPath: string;
	public meta: SawtoothMeta;

	protected readonly statePath: string;
	protected readonly lastGoodPath: string;
	protected readonly imageDir: string;
	protected onImageUnavailable?: () => void;
	protected imageUnavailableNotified = false;
	protected cwd: string;
	protected imageMaxBytes: number;
	protected records: TranscriptLogRecord[] = [];
	protected sidecars: Record<number, StoredSidecar> = {};
	protected absorbedKeys = new Set<string>();
	protected sourceFirstKey: string | null = null;
	protected savedSize = 0;
	protected savedPrefixSha = sha256("");
	protected pendingNotes: string[] = [];

	constructor(options: {
		sessionDir: string;
		cwd: string;
		contextWindow?: number | null;
		imageMaxBytes?: number;
		onImageUnavailable?: () => void;
	}) {
		this.sessionDir = options.sessionDir;
		this.transcriptPath = join(this.sessionDir, "transcript.jsonl");
		const stateDir = join(this.sessionDir, ".state");
		this.statePath = join(stateDir, "state.json");
		this.lastGoodPath = join(stateDir, "last_good.json");
		this.imageDir = join(stateDir, "images");
		this.onImageUnavailable = options.onImageUnavailable;
		this.cwd = options.cwd;
		this.imageMaxBytes = options.imageMaxBytes ?? IMAGE_MAX_BYTES;
		this.meta = createInitialMeta(options.contextWindow ?? null);
		mkdirSync(stateDir, { recursive: true });
	}

	protected drainNotes(statusLine?: string): string {
		const notes = [...this.pendingNotes];
		this.pendingNotes = [];
		if (statusLine?.trim()) notes.push(statusLine);
		return notes.join("\n");
	}

	protected parseJsonLine(line: string, label: string): unknown {
		try {
			return JSON.parse(line);
		} catch (err) {
			throw new Error(`${label} invalid JSON (${err instanceof Error ? err.message : String(err)})`);
		}
	}

	protected parseBuffer(buf: Buffer): TranscriptLogRecord[] {
		const text = buf.toString("utf8").trim();
		if (!text) return [];
		if (text.startsWith("[") || (text.startsWith("{") && text.includes("\n"))) {
			try {
				const whole = JSON.parse(text) as unknown;
				const list = Array.isArray(whole) ? whole : isObj(whole) && Array.isArray(whole.items) ? whole.items : null;
				if (list) return list.map((item, idx) => parseRawObject(item, idx));
			} catch {
				// Fall through to JSONL parsing.
			}
		}
		return text
			.split(/\r?\n/)
			.filter((l) => l.trim().length > 0)
			.map((line, i) => parseRawObject(this.parseJsonLine(line, `line ${i + 1}`), i));
	}

	protected saveImage(digest: string, bytes: Buffer): void {
		mkdirSync(this.imageDir, { recursive: true, mode: 0o700 });
		atomicWrite(join(this.imageDir, digest), bytes);
	}

	protected unavailableImage(path: string): TextContent {
		// Report the problem once, not on every context request or for every missing file.
		if (!this.imageUnavailableNotified) {
			this.imageUnavailableNotified = true;
			this.onImageUnavailable?.();
		}
		return { type: "text", text: `[Sawtooth: image unavailable: ${basename(path)}]` };
	}

	protected captureImage(path: string, pending?: Map<string, ImageFile>): ImageSnapshot {
		let image: ImageFile;
		try {
			image = readImageFile(resolve(this.cwd, path), this.imageMaxBytes);
		} catch (err) {
			if (pending) throw err; // A bad path in a new edit must reject the edit.
			return { path, digest: null };
		}
		const digest = sha256(image.bytes);
		if (pending) {
			pending.set(digest, image);
		} else {
			try {
				this.saveImage(digest, image.bytes);
			} catch {
				// A legacy attachment may still be readable. Only retry with the same bytes.
				return { path, digest, retry: true };
			}
		}
		return { path, digest };
	}

	/** Bind new blocks only. A retained block carries its own binding through edits and undo. */
	protected pinImages(history: TranscriptLogRecord[], pending?: Map<string, ImageFile>, appends?: TranscriptLogRecord[] | null): boolean {
		let changed = false;
		let visible: Set<unknown> | undefined;
		for (const record of appends ?? history) {
			for (const field of record.kind === "patch" ? record.replacements : [record]) {
				const content = field.content;
				if (!Array.isArray(content) || !content.some(isImageBlock)) continue;
				// Copy changed blocks rather than modifying the message owned by Pi.
				field.content = content.map((part) => {
					if (!isImageBlock(part)) return part;
					const path = imagePath(part);
					// Appended entries request a new capture, even if copied from an older line.
					if (path === undefined || (!appends && snapshotFor(part, path))) return part;
					visible ??= new Set(this.resolvePatches(history).map((e) => e.record.content));
					// A path already hidden on first import has no known bytes. Don't open it
					// now or silently attach a different file if the patch is later removed.
					const hidden = !visible.has(content);
					const snapshot = hidden ? { path, digest: null } : this.captureImage(path, pending);
					changed = true;
					return { ...part, snapshot };
				});
			}
		}
		return changed;
	}

	protected loadImage(path: string, snapshot?: ImageSnapshot, pending?: Map<string, ImageFile>): ImageContent | TextContent {
		if (!snapshot?.digest) return this.unavailableImage(path);
		const { digest } = snapshot;
		try {
			let image = pending?.get(digest);
			if (!image) {
				const cached = join(this.imageDir, digest);
				const retry = snapshot.retry && !existsSync(cached);
				image = readImageFile(retry ? resolve(this.cwd, path) : cached, this.imageMaxBytes);
				if (sha256(image.bytes) !== digest) return this.unavailableImage(path);
				if (retry) {
					try {
						this.saveImage(digest, image.bytes);
					} catch {
						// Keep serving the verified original while the cache is unwritable.
					}
				}
			}
			return { type: "image", mimeType: image.mimeType, data: image.bytes.toString("base64") };
		} catch {
			return this.unavailableImage(path);
		}
	}

	// Apply all replacements before rehydrating messages: a later patch may drop an image.
	protected resolvePatches(records: TranscriptLogRecord[], strict = false): ResolvedEntry[] {
		let active: ResolvedEntry[] = [];
		for (const rec of records) {
			if (rec.kind === "message") {
				active.push({ record: rec, sidecar: this.sidecars[rec.id] });
				continue;
			}
			const exactSingleIdx = rec.start === rec.end ? active.findIndex((e) => e.record.id === rec.start) : -1;
			const rawSingle = exactSingleIdx >= 0 ? active[exactSingleIdx]! : null;
			const rawRole = rawSingle?.record.role;
			const isToolRecord = rawRole === "toolResult" || rawRole === "tool";
			const isSingleToolTrim =
				rawSingle !== null &&
				isToolRecord &&
				rec.replacements.length === 1 &&
				(!rec.replacements[0]!.role || rec.replacements[0]!.role === "toolResult");
			const isBareSingleDrop = rawSingle !== null && rec.replacements.length === 0;
			const hasExplicitToolItems = rec.replacements.some(
				(r) =>
					r.role === "toolResult" ||
					(r.role === "assistant" &&
						Array.isArray(r.content) &&
						r.content.some((b) => isObj(b) && b.type === "toolCall")),
			);
			const span = resolveSnappedSpanEntries(
				active.map((e) => {
					const record = e.record;
					const role = record.role === "tool" || record.role === "toolResult" ? "toolResult" : record.role;
					const hasToolCall =
						record.role === "assistant" &&
						Array.isArray(record.content) &&
						record.content.some((b) => isObj(b) && b.type === "toolCall");
					return { id: record.id, role, hasToolCall };
				}),
				rec.start,
				rec.end,
				{ preserveExact: isSingleToolTrim || isBareSingleDrop || hasExplicitToolItems },
			);
			if (!span) {
				if (strict) throw new Error(`replaces [${rec.start},${rec.end}] matched no active entries`);
				continue;
			}
			const single = span.firstIdx === span.lastIdx ? active[span.firstIdx]! : null;
			const inserted: ResolvedEntry[] = rec.replacements.map((rep) => {
				const keepTool = !rep.role && (single?.record.role === "toolResult" || single?.record.role === "tool");
				const msgRec: TranscriptMessageRecord = {
					kind: "message",
					id: rec.id,
					role: rep.role ?? (keepTool ? "toolResult" : "user"),
					content: rep.content,
					toolCallId: rep.toolCallId ?? (keepTool ? single!.record.toolCallId : undefined),
					toolName: rep.toolName ?? (keepTool ? single!.record.toolName : undefined),
					...(rep.isError ?? (keepTool ? single!.record.isError : false) ? { isError: true } : {}),
				};
				return { record: msgRec };
			});
			active = [...active.slice(0, span.firstIdx), ...inserted, ...active.slice(span.lastIdx + 1)];
		}
		return active;
	}

	protected materialize(records: TranscriptLogRecord[], activeModel?: Model<any>, pending?: Map<string, ImageFile>): ActiveEntry[] {
		return this.resolvePatches(records, pending !== undefined).map(({ record, sidecar }) => ({
			id: record.id,
			record,
			message: rehydrateMessage(record, sidecar, activeModel, (path, snapshot) => this.loadImage(path, snapshot, pending)),
		}));
	}

	protected appendLines(lines: string[]): void {
		if (lines.length === 0) return;
		const payload = `${lines.join("\n")}\n`;
		if (existsSync(this.transcriptPath)) appendFileSync(this.transcriptPath, payload, "utf8");
		else writeFileSync(this.transcriptPath, payload, "utf8");
		const buf = readFileSync(this.transcriptPath);
		this.savedSize = buf.length;
		this.savedPrefixSha = sha256(buf);
	}

	protected rewriteDisk(): void {
		const content = this.records.length ? `${this.records.map(serializeRecord).join("\n")}\n` : "";
		atomicWrite(this.transcriptPath, content);
		const buf = Buffer.from(content, "utf8");
		this.savedSize = buf.length;
		this.savedPrefixSha = sha256(buf);
	}
}
