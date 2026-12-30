// Split from session-bridge.ts: shared types, constants, and helpers for the native session bridge.
export type ReadonlySessionManager = ExtensionContext["sessionManager"];

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CompactionEntryDraft, ContextEditEntryDraft, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ActiveEntry, TranscriptMessageRecord } from "./transcript.ts";

export const NATIVE_PINS_CUSTOM_TYPE = "pi-sawtooth:pins";
export const NATIVE_METER_CUSTOM_TYPE = "pi-sawtooth:meter";
export const NATIVE_EDIT_CUSTOM_TYPE = "sawtooth-edit";

export interface NativeActiveEntry extends ActiveEntry {
	sessionEntryId: string;
	editable: boolean;
}

export interface RawIndexedEntry {
	id: number;
	sessionEntryId: string;
	entry: SessionEntry;
	record: TranscriptMessageRecord;
	editable: boolean;
}

export interface PendingStageBatch {
	drafts: Array<ContextEditEntryDraft | CompactionEntryDraft>;
	ranges: Array<[number, number]>;
	charsBefore: number;
	charsAfter: number;
	entriesBefore: number;
	entriesAfter: number;
}

export function isEditableSessionEntry(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return true;
	if (entry.type === "message") {
		const r = entry.message.role;
		return r === "user" || r === "assistant" || r === "toolResult";
	}
	return false;
}

export function isRawIndexableEntry(entry: SessionEntry): boolean {
	if (isEditableSessionEntry(entry)) return true;
	if (entry.type === "branch_summary") return true;
	return false;
}

export function rawEntryToMessage(entry: SessionEntry): AgentMessage | null {
	if (entry.type === "message") return entry.message as AgentMessage;
	if (entry.type === "custom_message") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content ?? [],
			display: entry.display,
			details: entry.details,
			timestamp: new Date(entry.timestamp).getTime(),
		} as unknown as AgentMessage;
	}
	if (entry.type === "branch_summary") {
		return {
			role: "branchSummary",
			summary: entry.summary ?? "",
			fromId: entry.fromId,
			timestamp: new Date(entry.timestamp).getTime(),
		} as unknown as AgentMessage;
	}
	return null;
}

/** Check whether a branch already contains native pi-sawtooth v2 boundary entries. */
export function hasNativeBranchEdits(branch: readonly SessionEntry[]): boolean {
	// Note: NATIVE_EDIT_CUSTOM_TYPE ("sawtooth-edit") was also appended by legacy v1,
	// so only match entry types exclusively emitted by native v2.
	return branch.some(
		(e) =>
			e.type === "context_edit" ||
			(e.type === "custom" && e.customType === NATIVE_PINS_CUSTOM_TYPE) ||
			(e.type === "custom_message" && e.customType === NATIVE_METER_CUSTOM_TYPE),
	);
}
