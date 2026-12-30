/** Shared types and helpers for the editable transcript (split from transcript.ts). */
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
export interface ResolvedEntry {
	record: TranscriptMessageRecord;
	sidecar?: StoredSidecar;
}

export interface ActiveEntry {
	id: number;
	record: TranscriptMessageRecord;
	message: AgentMessage;
}

export interface EditCheckResult {
	changed: boolean;
	applied?: TranscriptEditEvent;
	errorNote?: string;
}

export interface SnappedSpan {
	firstIdx: number;
	lastIdx: number;
	snappedStart: number;
	snappedEnd: number;
}

export interface CompactionPatchInput {
	start: number;
	end: number;
	summary?: string;
}

export interface StageCompactionResult {
	requestedRange: [number, number];
	appliedRange: [number, number];
	inPlaceToolTrim: boolean;
	entriesBefore: number;
	entriesAfter: number;
	charsBefore: number;
	charsAfter: number;
}

export interface StageCompactionBatchResult {
	edits: Array<{
		requestedRange: [number, number];
		appliedRange: [number, number];
		inPlaceToolTrim: boolean;
		charsBefore: number;
		charsAfter: number;
	}>;
	entriesBefore: number;
	entriesAfter: number;
	charsBefore: number;
	charsAfter: number;
}

export interface RecallEntriesOptions {
	grep?: string;
	maxChars?: number;
}

export interface RecallEntriesResult {
	range: [number, number];
	matchedIds: number[];
	truncated: boolean;
	text: string;
}

// Store the binding on the attachment itself. A rewrite can reuse both a record id
// and a filename for a new attachment. A null digest never follows a reused path.
export interface PersistedState {
	meta: SawtoothMeta;
	sidecars: Record<number, StoredSidecar>;
	absorbedKeys: string[];
	sourceFirstKey: string | null;
}

export interface LastGoodSnapshot {
	records: TranscriptLogRecord[];
	sidecars: Record<number, StoredSidecar>;
	nextEntryId: number;
}

export function sha256(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

export function atomicWrite(filePath: string, content: string | Buffer): void {
	const tmp = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
		renameSync(tmp, filePath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") rmSync(tmp, { force: true });
		throw err;
	}
}

export function isExcludedBash(msg: AgentMessage): boolean {
	return msg.role === "bashExecution" && Boolean((msg as { excludeFromContext?: boolean }).excludeFromContext);
}

export function getMessageIdentityKey(message: AgentMessage): string {
	const m = message as Record<string, unknown>;
	const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
	if (message.role === "toolResult") return `toolResult:${(message as ToolResultMessage).toolCallId}:${ts}`;
	if (message.role === "assistant") {
		const am = message as AssistantMessage;
		return `assistant:${ts}:${am.responseId ?? ""}:${am.content.length}`;
	}
	const extra =
		message.role === "custom"
			? `${String(m.customType ?? "")}:${JSON.stringify(m.content ?? "")}`
			: message.role === "bashExecution"
				? String(m.command ?? "")
				: JSON.stringify(m.content ?? "");
	return `${message.role}:${ts}:${sha256(extra).slice(0, 12)}`;
}

export function measureTextAndImages(messages: AgentMessage[]): { chars: number; images: number } {
	let images = 0;
	const stripped = messages.map((msg) => {
		const c = (msg as { content?: unknown }).content;
		if (!Array.isArray(c)) return msg;
		return {
			...msg,
			content: c.map((p) => (isObj(p) && p.type === "image" ? ((images += 1), { type: "image" }) : p)),
		};
	});
	return { chars: JSON.stringify(stripped).length, images };
}

export function coalesceConsecutiveUserMessages(messages: AgentMessage[]): AgentMessage[] {
	const out: AgentMessage[] = [];
	for (const msg of messages) {
		const prev = out[out.length - 1];
		if (prev?.role === "user" && msg.role === "user") {
			const a = prev as UserMessage;
			const b = msg as UserMessage;
			if (typeof a.content === "string" && typeof b.content === "string") {
				a.content = `${a.content}\n\n${b.content}`;
			} else {
				const left = typeof a.content === "string" ? [{ type: "text" as const, text: a.content }] : a.content;
				const right = typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : b.content;
				a.content = [...left, ...right];
			}
			a.timestamp = b.timestamp;
			continue;
		}
		out.push(msg);
	}
	return out;
}

/**
 * Resolve [start, end] entry IDs onto chronological indices in `active`, and
 * (unless `preserveExact` is set) expand boundaries so toolCall/toolResult groups
 * are never split across a patch boundary.
 */
interface SnapEntry {
	id: number;
	role: string;
	hasToolCall: boolean;
}

export function resolveSnappedSpanEntries(
	active: SnapEntry[],
	start: number,
	end: number,
	opts?: { preserveExact?: boolean },
): SnappedSpan | null {
	let firstIdx = -1;
	let lastIdx = -1;
	const lastIndexOf = (id: number): number => {
		for (let i = active.length - 1; i >= 0; i--) {
			if (active[i]!.id === id) return i;
		}
		return -1;
	};
	const exactStart = active.findIndex((e) => e.id === start);
	const exactEnd = active.findIndex((e) => e.id === end);
	const exactStartLast = exactStart >= 0 ? lastIndexOf(start) : -1;
	const exactEndLast = exactEnd >= 0 ? lastIndexOf(end) : -1;
	if (exactStart >= 0 && exactEnd >= 0) {
		firstIdx = Math.min(exactStart, exactEnd);
		lastIdx = Math.max(exactStartLast, exactEndLast);
	} else {
		const lo = Math.min(start, end);
		const hi = Math.max(start, end);
		for (let i = 0; i < active.length; i++) {
			const id = active[i]!.id;
			if (id >= lo && id <= hi) {
				if (firstIdx === -1) firstIdx = i;
				lastIdx = i;
			}
		}
		if (exactStart >= 0) {
			firstIdx = firstIdx === -1 ? exactStart : Math.min(firstIdx, exactStart);
			lastIdx = Math.max(lastIdx, exactStartLast);
		} else if (lo === 0 && active.length > 0 && lastIdx >= 0) {
			// If #0 was replaced earlier by a higher-ID summary sitting at active[0], [0, end] still starts at index 0.
			firstIdx = 0;
		}
		if (exactEnd >= 0) {
			firstIdx = firstIdx === -1 ? exactEnd : Math.min(firstIdx, exactEnd);
			lastIdx = Math.max(lastIdx, exactEndLast);
		}
	}
	if (firstIdx === -1 || lastIdx === -1) return null;

	if (!opts?.preserveExact) {
		while (firstIdx > 0 && active[firstIdx]!.role === "toolResult") {
			firstIdx -= 1;
		}
		const lastEntry = active[lastIdx]!;
		if (lastEntry.hasToolCall || lastEntry.role === "toolResult") {
			while (lastIdx + 1 < active.length && active[lastIdx + 1]!.role === "toolResult") {
				lastIdx += 1;
			}
		}
	}

	return {
		firstIdx,
		lastIdx,
		snappedStart: active[firstIdx]!.id,
		snappedEnd: active[lastIdx]!.id,
	};
}

export function resolveSnappedSpan(
	active: ActiveEntry[],
	start: number,
	end: number,
	opts?: { preserveExact?: boolean },
): SnappedSpan | null {
	return resolveSnappedSpanEntries(
		active.map((e) => {
			const msg = e.message;
			return {
				id: e.id,
				role: msg.role,
				hasToolCall: msg.role === "assistant" && (msg as AssistantMessage).content.some((b) => b.type === "toolCall"),
			};
		}),
		start,
		end,
		opts,
	);
}

export function validateToolPairing(entries: ActiveEntry[]): string | null {
	const pending = new Map<string, number>();
	// v6.6: a toolCall followed by a non-toolResult message (or end of transcript) with no
	// matching result anywhere is an aborted/interrupted call (e.g. user sent a message mid-tool).
	// It is valid history and must not block compaction; a call whose result exists elsewhere is a split.
	const allResults = new Set<string>();
	for (const entry of entries) {
		if (entry.message.role === "toolResult") allResults.add((entry.message as ToolResultMessage).toolCallId);
	}
	for (const entry of entries) {
		const msg = entry.message;
		if (msg.role === "toolResult") {
			const tr = msg as ToolResultMessage;
			if (!pending.has(tr.toolCallId)) return `orphaned toolResult ${tr.toolCallId} in id ${entry.id}`;
			pending.delete(tr.toolCallId);
			continue;
		}
		if (pending.size > 0) {
			for (const [callId] of [...pending]) {
				if (!allResults.has(callId)) pending.delete(callId);
			}
			if (pending.size > 0) {
				const [callId, ownerId] = pending.entries().next().value as [string, number];
				return `unpaired toolCall ${callId} in id ${ownerId}`;
			}
		}
		if (msg.role === "assistant") {
			for (const block of (msg as AssistantMessage).content) {
				if (block.type === "toolCall") pending.set(block.id, entry.id);
			}
		}
	}
	if (pending.size > 0) {
		const [callId, ownerId] = pending.entries().next().value as [string, number];
		return `unpaired toolCall ${callId} in id ${ownerId}`;
	}
	return null;
}

export function hasLegacyShadowEdits(sessionDir: string): boolean {
	const statePath = join(sessionDir, ".state", "state.json");
	if (!existsSync(statePath)) return false;
	try {
		const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { meta?: { transcriptEdits?: number } };
		return typeof parsed.meta?.transcriptEdits === "number" && parsed.meta.transcriptEdits > 0;
	} catch {
		return false;
	}
}

export function attachTrailerToToolResult(tr: ToolResultMessage, trailer: string): ToolResultMessage {
	const blocks = [...tr.content];
	const last = blocks[blocks.length - 1];
	if (last?.type === "text" && !last.textSignature) {
		blocks[blocks.length - 1] = { type: "text", text: last.text ? `${last.text}\n${trailer}` : trailer };
	} else {
		blocks.push({ type: "text", text: trailer });
	}
	return { ...tr, content: blocks };
}

