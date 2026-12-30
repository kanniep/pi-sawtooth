/**
 * Pure stateless artifact provenance, hashing, handle formatting, HSA empty-result
 * envelopes, and foldable call-arg / thinking block extractors for VirtualPagingEngine.
 */

import { createHash } from "node:crypto";

import { redactSecrets } from "./secret-scan.ts";
import { extractTextAndMedia, type FoldedCallArgEntry, type FoldedCallArgField, type PagingMessageLike, type PagingTextBlock } from "./v4-paging.ts";

const MIN_FOLDABLE_CALL_ARG_CHARS = 40;
// v6.28.1: also match codemode bash JSON receipts ("exit_code": N > 0).
const SHELL_ERROR_RE = /\b(?:command exited with code|exit code:)\s+[1-9]\d*\b|"?exit_code"?\s*:\s*[1-9]\d*\b/i;
const SHELL_TOOLS = new Set(["bash", "powershell", "exec", "shell"]);
const HSA_TARGET_TOOLS = new Set(["grep", "find", "ls", "glob", "search", "read", "bash", "powershell"]);

export function isShellErrorOutput(toolName: string, text: string): boolean {
	if (!SHELL_TOOLS.has(toolName.trim().toLowerCase())) return false;
	return SHELL_ERROR_RE.test(text);
}

// ---- HSA Explicit Empty-Result Envelopes ---- //

export function applyHsaEmptyWrapper(
	toolName: string,
	content: unknown,
	isError?: boolean,
): { wrapped: boolean; content?: PagingTextBlock[] } {
	if (isError) return { wrapped: false };
	const normalizedTool = toolName.trim().toLowerCase();
	if (!HSA_TARGET_TOOLS.has(normalizedTool)) return { wrapped: false };
	const { text, hasNonText } = extractTextAndMedia(content);
	if (hasNonText) return { wrapped: false };
	const trimmed = text.trim();
	const isSilentEmpty = trimmed === "" || trimmed === "[]" || trimmed === "{}";
	if (!isSilentEmpty) return { wrapped: false };
	const rawLabel = trimmed === "" ? "empty string" : trimmed;
	return {
		wrapped: true,
		content: [
			{
				type: "text",
				text: `[EMPTY_RESULT tool=${toolName} status=ok] Tool succeeded with no output (${rawLabel}).`,
			},
		],
	};
}

// ---- Artifact Key + Handle Formatting ---- //

function extractCodeSummaryTarget(code: string): string {
	for (const rawLine of code.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("//")) continue;
		return line.replace(/\s+/g, " ").slice(0, 48);
	}
	return "script";
}

function shortStableHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function stableStringify(val: unknown, depth = 0): string {
	if (val === null || val === undefined) return String(val);
	if (typeof val !== "object") return JSON.stringify(val);
	if (depth > 6) return "[max_depth]";
	if (Array.isArray(val)) {
		return "[" + val.map((item) => stableStringify(item, depth + 1)).join(",") + "]";
	}
	const obj = val as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return (
		"{" +
		keys
			.filter((k) => obj[k] !== undefined)
			.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k], depth + 1))
			.join(",") +
		"}"
	);
}

const SHELL_PATH_TOKEN_RE =
	/^[A-Za-z0-9_.@/-]+\.[A-Za-z0-9]{1,10}$|^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_./@-]*$/;

/**
 * Deterministically extract file paths targeted by common mutating shell forms
 * (sed -i / perl -i, rm/mv/cp/touch/truncate/patch/install, > / >> / tee redirects).
 * Conservative: only path-like tokens; unknown forms fall back to epoch-only advance.
 */
export function extractShellMutationPaths(command: string): string[] {
	const paths = new Set<string>();
	const addToken = (tok: string): void => {
		const t = tok.replace(/^["']|["']$/g, "");
		if (!t || t.startsWith("-") || t.startsWith("$") || /[*|;&<>]/.test(t)) return;
		if (SHELL_PATH_TOKEN_RE.test(t)) paths.add(t);
	};
	for (const m of command.matchAll(/(?:^|[\s;|])>{1,2}\s*([^\s;|&]+)/g)) addToken(m[1]!);
	for (const m of command.matchAll(/\btee\s+(?:-a\s+)?([^\s;|&]+)/g)) addToken(m[1]!);
	const sedMatch = command.match(/\b(?:sed|perl)\s+((?:-[^\s]+\s+)+)(?:'[^']*'|"[^"]*"|\S+)\s+([^;|&]+)/i);
	if (sedMatch && /i/.test(sedMatch[1]!)) for (const tok of sedMatch[2]!.trim().split(/\s+/)) addToken(tok);
	const fileOpMatch = command.match(/\b(?:rm|mv|cp|touch|truncate|patch|install)\s+([^;|&]+)/i);
	if (fileOpMatch) for (const tok of fileOpMatch[1]!.trim().split(/\s+/)) addToken(tok);
	return [...paths];
}

export function normalizeRepoPath(rawPath: string, cwd?: string): string {
	let norm = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");

	if (cwd) {
		const normCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		if (normCwd && norm.startsWith(normCwd + "/")) {
			norm = norm.slice(normCwd.length + 1);
		}
	}
	return norm;
}

export function extractArtifactInfo(
	toolName: string,
	input?: Record<string, unknown>,
	toolCallId?: string,
	cwd?: string,
): {
	artifactKey: string;
	summaryTarget: string;
	readPaths: string[];
	writePaths: string[];
	isFullFileRead: boolean;
} {
	const t = toolName.trim().toLowerCase();
	if (input && typeof input === "object") {
		const rawPath =
			typeof input.path === "string"
				? input.path
				: typeof input.file_path === "string"
					? input.file_path
					: undefined;
		if (rawPath && rawPath.trim().length > 0) {
			const norm = normalizeRepoPath(rawPath, cwd);
			if (t === "edit" || t === "write") {
				const unique = toolCallId || shortStableHash(JSON.stringify(input));
				return {
					artifactKey: `write:${t}:${norm}:${unique}`,
					summaryTarget: norm,
					readPaths: [],
					writePaths: [norm],
					isFullFileRead: false,
				};
			}
			const offset = input.offset !== undefined ? `:${String(input.offset)}` : "";
			const isFullFileRead = t === "read" && input.offset === undefined && input.limit === undefined;
			return {
				artifactKey: `file:${norm}`,
				summaryTarget: `${norm}${offset}`,
				readPaths: t === "read" ? [norm] : [],
				writePaths: [],
				isFullFileRead,
			};
		}
		if (typeof input.command === "string") {
			const fullCmd = input.command.trim();
			const firstLine = redactSecrets(fullCmd.split("\n")[0]!).text.slice(0, 64);
			return {
				artifactKey: `cmd:${shortStableHash(fullCmd)}`,
				summaryTarget: firstLine,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
		if (typeof input.pattern === "string") {
			const pat = input.pattern.slice(0, 48);
			const keys = Object.keys(input).sort();
			let serialized = pat;
			try {
				serialized = JSON.stringify(input, keys);
			} catch {
				serialized = pat;
			}
			return {
				artifactKey: `search:${t}:${shortStableHash(serialized)}`,
				summaryTarget: pat,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
		if (typeof input.code === "string" && input.code.trim().length > 0) {
			const normCode = input.code.trim();
			const readPaths: string[] = [];
			const writePaths: string[] = [];
			if (t === "codemode") {
				const writeSet = new Set<string>();
				for (const m of normCode.matchAll(/\btools\.(?:edit|write)\s*\(\s*\{[^}]*?\b(?:path|file_path)\s*:\s*["'`]([^"'`\n]+)["'`]/g)) {
					const norm = normalizeRepoPath(m[1]!, cwd);
					if (norm) writeSet.add(norm);
				}
				for (const p of writeSet) writePaths.push(p);
				const hasSideEffect = /\btools\.(?:edit|write|bash|powershell|compact_context)\s*\(/.test(normCode);
				if (!hasSideEffect && writePaths.length === 0) {
					const readSet = new Set<string>();
					for (const m of normCode.matchAll(/\btools\.read\s*\(\s*\{[^}]*?\b(?:path|file_path)\s*:\s*["'`]([^"'`\n]+)["'`]/g)) {
						const norm = normalizeRepoPath(m[1]!, cwd);
						if (norm) readSet.add(norm);
					}
					// Only bind single-file pure-read scripts so editing one file in a multi-file batch never prematurely supersedes sibling reads.
					if (readSet.size === 1) {
						for (const p of readSet) readPaths.push(p);
					}
				}
			}
			return {
				artifactKey: `${t}:${shortStableHash(normCode)}`,
				summaryTarget: extractCodeSummaryTarget(redactSecrets(normCode).text),
				readPaths,
				writePaths,
				isFullFileRead: false,
			};
		}
		const keys = Object.keys(input).sort();
		if (keys.length > 0) {
			let serialized = "";
			try {
				serialized = stableStringify(input);
			} catch {
				serialized = keys.join(",");
			}
			return {
				artifactKey: `${t}:${shortStableHash(serialized)}`,
				summaryTarget: t,
				readPaths: [],
				writePaths: [],
				isFullFileRead: false,
			};
		}
	}
	if (toolCallId) {
		return {
			artifactKey: `call:${t}:${toolCallId}`,
			summaryTarget: t,
			readPaths: [],
			writePaths: [],
			isFullFileRead: false,
		};
	}
	return {
		artifactKey: `tool:${t}`,
		summaryTarget: t,
		readPaths: [],
		writePaths: [],
		isFullFileRead: false,
	};
}

/** Generic fallback artifact keys (tool:<name>) must never be pinned globally. */
export function isGenericFallbackArtifactKey(artifactKey: string): boolean {
	return artifactKey.startsWith("tool:");
}

export function formatRefId(seq: number): string {
	return `obs_${String(seq).padStart(3, "0")}`;
}

export function formatCallRefId(seq: number): string {
	return `call_${String(seq).padStart(3, "0")}`;
}

export function formatPagedOutHandle(
	refId: string,
	toolName: string,
	target: string,
	lines: number,
	bytes: number,
	supersededTag?: string,
	imageCount?: number,
): string {
	const kb = (bytes / 1024).toFixed(1);
	const tag = supersededTag ? ` (${supersededTag})` : "";
	const img = imageCount && imageCount > 0 ? ` | ${imageCount} image(s)` : "";
	return `[Paged out #${refId}${tag} | ${toolName} ${target} | ${lines} lines, ${kb}KB${img} | read_ref({id:"${refId}"})]`;
}

export interface FoldableCallArgInfo {
	toolCallId: string;
	toolName: string;
	field: FoldedCallArgField;
	rawText: string;
	summaryTarget: string;
	lines: number;
	bytes: number;
}

export function extractFoldableCallArg(block: Record<string, unknown>, cwd?: string): FoldableCallArgInfo | null {
	if (block.type !== "toolCall") return null;
	const toolCallId = typeof block.id === "string" && block.id.length > 0 ? block.id : "";
	const toolName = typeof block.name === "string" ? block.name.trim().toLowerCase() : "";
	const args = block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : null;
	if (!toolCallId || !toolName || !args || toolName === "ask_user_question") return null;

	let field: FoldedCallArgField | null = null;
	let rawText = "";
	let summaryTarget = toolName;

	if (toolName === "codemode" && typeof args.code === "string" && args.code.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "code";
		rawText = args.code;
		summaryTarget = extractCodeSummaryTarget(redactSecrets(args.code).text);
	} else if ((toolName === "bash" || toolName === "powershell") && typeof args.command === "string" && args.command.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "command";
		rawText = args.command;
		summaryTarget = args.command.trim().split("\n")[0]!.replace(/\s+/g, " ").slice(0, 48) || "shell";
	} else if (toolName === "write" && typeof args.content === "string" && args.content.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
		field = "content";
		rawText = args.content;
		const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "file";
		summaryTarget = normalizeRepoPath(p, cwd) || "file";
	} else if (toolName === "edit") {
		const p = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "file";
		summaryTarget = normalizeRepoPath(p, cwd) || "file";
		if (Array.isArray(args.edits)) {
			const serialized = JSON.stringify(args.edits, null, 2);
			if (serialized.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
				field = "edits";
				rawText = serialized;
			}
		} else if (typeof args.oldText === "string" || typeof args.newText === "string") {
			const serialized = JSON.stringify({ oldText: args.oldText, newText: args.newText }, null, 2);
			if (serialized.length >= MIN_FOLDABLE_CALL_ARG_CHARS) {
				field = "edit_flat";
				rawText = serialized;
			}
		}
	}
	if (!field || !rawText) return null;
	const lines = rawText.split("\n").length;
	const bytes = Buffer.byteLength(rawText, "utf8");
	return { toolCallId, toolName, field, rawText, summaryTarget, lines, bytes };
}

export function applyFoldedCallArgToBlock(block: Record<string, unknown>, entry: FoldedCallArgEntry): Record<string, unknown> {
	const args = block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : {};
	let nextArgs: Record<string, unknown>;
	if (entry.field === "code") {
		nextArgs = { ...args, code: `// ${entry.handle}` };
	} else if (entry.field === "command") {
		nextArgs = { ...args, command: entry.handle };
	} else if (entry.field === "content") {
		nextArgs = { ...args, content: entry.handle };
	} else if (entry.field === "edits") {
		nextArgs = { ...args, edits: [{ oldText: `[Paged out #${entry.refId}]`, newText: entry.handle }] };
	} else {
		nextArgs = { ...args, oldText: `[Paged out #${entry.refId}]`, newText: entry.handle };
	}
	// Keep the original thoughtSignature when folding cold toolCall args. Upstream contract
	// (pi-ai google-shared.js protocol note): "signature-bearing parts must be preserved as-is".
	// The generative-ai send path forwards per-part signatures only when present — no sentinel
	// fallback (skip_thought_signature_validator lives in google-interactions.js and only covers
	// current-turn unsigned calls). Stripping here 400'd replayed history: INVALID_ARGUMENT
	// "Function call is missing a thought_signature in functionCall parts". Wire-level regression:
	// test/sawtooth/fold-wire-signature.test.ts (runs pi-ai's real convertMessages, $0 offline).
	return { ...block, arguments: nextArgs };
}

export { atomicWriteText } from "./lib.ts";

// ---- VirtualPagingEngine (L3 Store + L2 Manifest + Monotonic foldedMap) ---- //

const MIN_FOLDABLE_THINKING_CHARS = 40;

export interface FoldableThinkingInfo {
	key: string;
	thinkingChars: number;
}

/**
 * Compute a deterministic, prefix-cache-stable identity key for an assistant message that
 * carries historical thinking blocks alongside at least one non-thinking block (text or toolCall).
 * Never returns a key if stripping thinking would leave the assistant message with empty content.
 */
export function extractFoldableAssistantThinking(msg: PagingMessageLike): FoldableThinkingInfo | null {
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return null;
	let thinkingChars = 0;
	let hasNonThinking = false;
	let firstToolCallId = "";
	const hashSamples: string[] = [];
	for (const item of msg.content) {
		if (!item || typeof item !== "object") continue;
		const blk = item as Record<string, unknown>;
		if (blk.type === "thinking" && typeof blk.thinking === "string") {
			thinkingChars += blk.thinking.length;
			if (hashSamples.length < 2 && blk.thinking.length > 0) hashSamples.push(blk.thinking.slice(0, 256));
		} else {
			hasNonThinking = true;
			if (blk.type === "toolCall" && typeof blk.id === "string" && blk.id && !firstToolCallId) {
				firstToolCallId = blk.id;
			} else if (blk.type === "text" && typeof blk.text === "string" && hashSamples.length < 3 && blk.text.length > 0) {
				hashSamples.push(blk.text.slice(0, 256));
			}
		}
	}
	if (!hasNonThinking || thinkingChars < MIN_FOLDABLE_THINKING_CHARS) return null;
	const key = firstToolCallId
		? `tc:${firstToolCallId}`
		: `msg:${createHash("sha256").update(hashSamples.join("|")).digest("hex").slice(0, 16)}`;
	return { key, thinkingChars };
}

export function textBlockKey(text: string): string {
	return `txt:${createHash("sha256").update(text.slice(0, 256) + ":" + text.length).digest("hex").slice(0, 16)}`;
}
