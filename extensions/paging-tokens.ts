/** Token + text estimation helpers and message fingerprints. Split from v4-paging.ts. */
import type { PagingMessageLike, RefRecord } from "./paging-contracts.ts";

// ---- Token & Text Helpers ---- //

export const MESSAGE_FRAMING_TOKENS = 4;
export const IMAGE_ESTIMATED_TOKENS = 1_200;
export const MIN_FOLDABLE_CALL_ARG_CHARS = 40;
export const MAX_MANIFEST_ENTRIES = 250;
export const MAX_RESIDENT_REFS = 300;
export const SHELL_ERROR_RE = /\b(?:command exited with code|exit code:)\s+[1-9]\d*\b/i;
export const SHELL_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);
export const HSA_TARGET_TOOLS = new Set(["grep", "find", "ls", "glob", "search", "read", "bash", "powershell"]);

export function estimateTextTokens(text: string, charsPerToken = 3.8): number {
	if (!text) return 0;
	const cpt = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 3.8;
	return Math.ceil(text.length / cpt);
}

export function extractTextAndMedia(content: unknown): { text: string; hasNonText: boolean } {
	if (typeof content === "string") return { text: content, hasNonText: false };
	if (!Array.isArray(content)) {
		return { text: content == null ? "" : JSON.stringify(content), hasNonText: false };
	}
	const parts: string[] = [];
	let hasNonText = false;
	for (const item of content) {
		if (typeof item === "string") {
			parts.push(item);
		} else if (item && typeof item === "object") {
			const blk = item as Record<string, unknown>;
			if (blk.type === "text" && typeof blk.text === "string") {
				parts.push(blk.text);
			} else if (blk.type === "thinking" && typeof blk.thinking === "string") {
				parts.push(blk.thinking);
			} else if (blk.type === "toolCall") {
				const name = typeof blk.name === "string" ? blk.name : "";
				const args = blk.arguments !== undefined ? JSON.stringify(blk.arguments) : "";
				parts.push(`${name}:${args}`);
			} else {
				hasNonText = true;
			}
		}
	}
	return { text: parts.join("\n"), hasNonText };
}

/** Extract image blocks (data-URL or path-backed) from a tool-result content array. */
export function extractImageInfo(content: unknown): {
	count: number;
	first: { data?: string; mimeType?: string; path?: string } | null;
} {
	if (!Array.isArray(content)) return { count: 0, first: null };
	let count = 0;
	let first: { data?: string; mimeType?: string; path?: string } | null = null;
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const blk = item as Record<string, unknown>;
		if (blk.type !== "image" && blk.type !== "input_image") continue;
		count += 1;
		if (first) continue;
		if (typeof blk.data === "string" && blk.data.length > 0) {
			first = { data: blk.data, mimeType: typeof blk.mimeType === "string" ? blk.mimeType : "image/png" };
		} else if (typeof blk.path === "string" && blk.path.length > 0) {
			first = { path: blk.path, mimeType: typeof blk.mimeType === "string" ? blk.mimeType : "image/png" };
		} else if (typeof blk.image_url === "string") {
			const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(blk.image_url.trim());
			if (m) first = { data: m[2]!, mimeType: m[1]! };
		}
	}
	return { count, first };
}

interface CachedMsgStats {
	role: string;
	toolCallId: string | undefined;
	contentRef: unknown;
	fingerprint?: string;
	tokensByCpt: Map<number, number>;
}

const MSG_STATS_CACHE = new WeakMap<object, CachedMsgStats>();

function getCachedMsgStats(msg: PagingMessageLike): CachedMsgStats {
	const key = msg as object;
	const existing = MSG_STATS_CACHE.get(key);
	if (
		existing !== undefined &&
		existing.role === msg.role &&
		existing.toolCallId === msg.toolCallId &&
		existing.contentRef === msg.content
	) {
		return existing;
	}
	const fresh: CachedMsgStats = {
		role: msg.role,
		toolCallId: msg.toolCallId,
		contentRef: msg.content,
		tokensByCpt: new Map<number, number>(),
	};
	MSG_STATS_CACHE.set(key, fresh);
	return fresh;
}

export function estimateMessageTokens(msg: PagingMessageLike, charsPerToken = 3.8): number {
	const cpt = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 3.8;
	if (!msg || typeof msg !== "object") {
		const raw = msg as Partial<PagingMessageLike> | null | undefined;
		const { text, hasNonText } = extractTextAndMedia(raw?.content);
		return MESSAGE_FRAMING_TOKENS + estimateTextTokens(text, cpt) + (hasNonText ? IMAGE_ESTIMATED_TOKENS : 0);
	}
	const stats = getCachedMsgStats(msg);
	const cached = stats.tokensByCpt.get(cpt);
	if (cached !== undefined) return cached;
	const { text, hasNonText } = extractTextAndMedia(msg.content);
	const tokens = MESSAGE_FRAMING_TOKENS + estimateTextTokens(text, cpt) + (hasNonText ? IMAGE_ESTIMATED_TOKENS : 0);
	stats.tokensByCpt.set(cpt, tokens);
	return tokens;
}

export function getMessageFingerprint(msg: PagingMessageLike): string {
	if (!msg || typeof msg !== "object") {
		const raw = msg as Partial<PagingMessageLike> | null | undefined;
		return JSON.stringify({ role: raw?.role, toolCallId: raw?.toolCallId, content: raw?.content });
	}
	const stats = getCachedMsgStats(msg);
	if (stats.fingerprint !== undefined) return stats.fingerprint;
	const fp = JSON.stringify({ role: msg.role, toolCallId: msg.toolCallId, content: msg.content });
	stats.fingerprint = fp;
	return fp;
}

import type { FoldableCallArgInfo } from "./paging-provenance.ts";
export interface ColdCandidate {
	kind: "toolResult" | "toolCall" | "thinking";
	index: number;
	toolCallId: string;
	/** Unique key in paidRent ("<toolCallId>", "call:<toolCallId>", or "think:<key>"). */
	rentKey: string;
	ref?: RefRecord;
	callArg?: FoldableCallArgInfo;
	thinkingKey?: string;
	savingsTokens: number;
	retainedAfterTokens: number;
}

