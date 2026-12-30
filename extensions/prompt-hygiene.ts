/**
 * Prompt hygiene helpers for pi-sawtooth:
 * - Session-pinned ISO date (<date>) for temporal grounding with 100% prefix-cache stability.
 * - Compact single-block TypeScript declarations for <codemode> (XML-clean, ~80-86% smaller),
 *   passing through any unknown/MCP tool blocks or preamble untouched.
 */

const COMPACT_TOOL_SIGNATURES: Record<string, string> = {
	read: 'read(args: { path: string; offset?: number /* 1-indexed */; limit?: number }): Promise<string | { type: "image"; data: string; mimeType: string; note: string }>; // text (<=2000L/50KB) or image block',
	bash: "bash(args: { command: string; timeout?: number /* s */ }): Promise<{ output: string; exit_code: number; truncated: boolean; full_output_path?: string; full_output_error?: string; wall_time_seconds: number } | string>; // string when EPR receipts large output",
	edit: "edit(args: { path: string; edits: Array<{ oldText: string; newText: string }> }): Promise<string>; // exact unique non-overlapping replacements against original file; merge nearby changes",
	write: "write(args: { path: string; content: string }): Promise<string>; // create or overwrite file (auto-mkdir)",
	grep: "grep(args: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number }): Promise<string>;",
	find: "find(args: { pattern: string; path?: string; limit?: number }): Promise<string>;",
	ls: "ls(args: { path?: string; limit?: number }): Promise<string>;",
	compact_context:
		'compact_context(args: { replaces?: [number, number]; summary?: string; edits?: Array<{ replaces: [number, number]; summary?: string }>; recall?: [number, number]; grep?: string; maxChars?: number; ledger?: Array<{ kind: "MUST" | "DECISION" | "DEAD_END"; quote?: string; sourceId?: number; files?: string[]; choice?: string; why?: string; tried?: string; failedBecause?: string; revisitOnlyIf?: string }>; memoryAction?: { verify?: string; archive?: string } }): Promise<string>; // curate [start,end]/[id,id], lossless recall, append LEDGER, or maintain memory',
	read_ref:
		'read_ref(args: { id?: string; startLine?: number; endLine?: number; query?: string; scope?: "all" | "ledger" | "sessions"; sessionId?: string; limit?: number }): Promise<string>; // page in #obs_NNN/"manifest"/"ledger"/"handoff" or search prior sessions',
};

const TOOL_HEADING_RE = /^### `([^\s`]+)`\s*$/gm;

/** Format a local calendar date (YYYY-MM-DD) for session-pinned temporal grounding. */
export function formatSessionDate(now: Date = new Date()): string {
	const y = String(now.getFullYear()).padStart(4, "0");
	const m = String(now.getMonth() + 1).padStart(2, "0");
	const d = String(now.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

/**
 * Compact Pi's built-in <codemode> section by replacing verbose per-tool Markdown/TS blocks
 * for known tools with one dense `declare const tools` block, preserving any preamble
 * (e.g. MCP namespaces) and any unknown/third-party tool blocks verbatim.
 *
 * Idempotent: returns `raw` unchanged when no known `### \`name\`` blocks are present.
 */
export function compactCodemodeSection(raw: string): string {
	if (!raw || typeof raw !== "string") return raw;

	const matches: Array<{ name: string; index: number }> = [];
	TOOL_HEADING_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = TOOL_HEADING_RE.exec(raw)) !== null) {
		matches.push({ name: m[1]!, index: m.index });
	}
	if (matches.length === 0) return raw;

	const preamble = raw.slice(0, matches[0]!.index).trim();
	const knownLines: string[] = [];
	const unknownBlocks: string[] = [];

	for (let i = 0; i < matches.length; i++) {
		const cur = matches[i]!;
		const end = i + 1 < matches.length ? matches[i + 1]!.index : raw.length;
		const sig = COMPACT_TOOL_SIGNATURES[cur.name];
		if (sig) {
			knownLines.push(`  ${sig}`);
		} else {
			unknownBlocks.push(raw.slice(cur.index, end).trim());
		}
	}

	if (knownLines.length === 0) return raw;

	const parts: string[] = [];
	if (preamble) parts.push(preamble);
	parts.push(`declare const tools: {\n${knownLines.join("\n")}\n};`);
	if (unknownBlocks.length > 0) parts.push(unknownBlocks.join("\n\n"));
	return parts.join("\n\n");
}

function wrapSectionsProxy(target: Record<string, string>): Record<string, string> {
	if (typeof target.codemode === "string") {
		target.codemode = compactCodemodeSection(target.codemode);
	}
	return new Proxy(target, {
		set(obj, prop, value, receiver) {
			const nextVal = prop === "codemode" && typeof value === "string" ? compactCodemodeSection(value) : value;
			return Reflect.set(obj, prop, nextVal, receiver);
		},
	});
}

/**
 * Attach a transparent compaction interceptor on `systemPromptOptions.sections` during
 * `before_agent_start`. Because Pi loads user/package extensions before `builtin:*` extensions
 * (`resource-loader.js`), `builtin:codemode` writes `sections.codemode` *after* user hooks run.
 * Intercepting both direct property writes (`sections.codemode = ...`) and whole-object
 * reassignments (`options.sections = { ..., codemode }`) guarantees compaction regardless of
 * handler order while keeping all own enumerable keys plain strings for `Object.entries()`.
 */
export function installCodemodeSectionCompactor(
	options: { sections?: Record<string, string> },
	initialSections: Record<string, string>,
): void {
	let current = wrapSectionsProxy({ ...initialSections });
	Object.defineProperty(options, "sections", {
		configurable: true,
		enumerable: true,
		get() {
			return current;
		},
		set(next: Record<string, string> | undefined) {
			current = wrapSectionsProxy({ ...(next ?? {}) });
		},
	});
}
