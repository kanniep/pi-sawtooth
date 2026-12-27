/**
 * TUI-only colored memory interaction renderer (v5.5+).
 *
 * Uses Pi's `pi.appendEntry()` + `pi.registerEntryRenderer()` so every memory
 * interaction is visible on screen at 0 LLM tokens, works inside `codemode`,
 * collapses to one scannable line, and expands in place with full provenance.
 * Pure and testable: styling is injected, no TUI globals.
 */

export const MEM_UI_ENTRY_TYPE = "sawtooth-mem";

export type MemoryUiVerbosity = "off" | "events" | "all";

export type MemoryUiColorKind = "accent" | "success" | "warning" | "error" | "dim" | "muted";

export interface MemoryUiStyle {
	fg(kind: MemoryUiColorKind, text: string): string;
	bold(text: string): string;
}

export type MemoryUiKind =
	| "startup"
	| "disabled"
	| "save"
	| "dup"
	| "skip"
	| "fault_in"
	| "recall"
	| "handoff"
	| "sync"
	| "sync_error"
	| "migrate";

export interface MemoryUiEvent {
	kind: MemoryUiKind;
	/** Short status verb shown bold right after `[mem]`, e.g. "+1 saved". */
	label: string;
	/** Primary single-line summary after the separator. */
	summary: string;
	/** Optional verification or freshness badge (rendered with semantic color). */
	badge?: string;
	/** Extra key-value metadata shown only when expanded. */
	details?: Record<string, string>;
	/** When true, only emitted when verbosity is "all". */
	verboseOnly?: boolean;
	/** Epoch ms when emitted. */
	ts: number;
}

export function singleLine(text: string, maxLen = 140): string {
	const cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
	return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + "…" : cleaned;
}

export function shouldEmitMemoryUiEvent(event: MemoryUiEvent, verbosity: MemoryUiVerbosity): boolean {
	if (verbosity === "off") return false;
	if (verbosity === "events" && event.verboseOnly) return false;
	return true;
}

export function memoryUiLabelColor(kind: MemoryUiKind): MemoryUiColorKind {
	switch (kind) {
		case "save":
		case "handoff":
		case "sync":
		case "migrate":
			return "success";
		case "disabled":
		case "skip":
			return "warning";
		case "sync_error":
			return "error";
		case "fault_in":
		case "recall":
			return "accent";
		case "dup":
			return "muted";
		case "startup":
		default:
			return "dim";
	}
}

export function memoryUiBadgeColor(badge: string): MemoryUiColorKind {
	const upper = badge.toUpperCase();
	if (upper.includes("VERIFIED") || upper === "CURRENT") return "success";
	if (upper.includes("SYM") || upper.includes("MOVED") || upper.includes("PARTIAL")) return "warning";
	if (upper.includes("STALE") || upper.includes("ERROR") || upper.includes("FAIL")) return "error";
	return "muted";
}

function formatBadgeText(badge: string): string {
	if (badge === "VERIFIED-CURRENT") return "[VERIFIED]";
	if (badge === "MODIFIED-SYMBOL-PRESENT") return "[~sym]";
	if (badge === "UNVERIFIED") return "[unverified]";
	return `[${singleLine(badge, 24)}]`;
}

export function renderMemoryUiLines(
	event: MemoryUiEvent,
	options: { expanded: boolean },
	style: MemoryUiStyle,
): string[] {
	const prefix = style.fg("accent", "[mem]");
	const labelColor = memoryUiLabelColor(event.kind);
	const label = style.fg(labelColor, style.bold(singleLine(event.label, 32)));
	const sep = style.fg("dim", " · ");
	const summaryColor: MemoryUiColorKind = event.kind === "sync_error" ? "error" : "dim";
	let head = `${prefix} ${label}`;
	if (event.summary) head += `${sep}${style.fg(summaryColor, singleLine(event.summary, 140))}`;
	if (event.badge) {
		const bColor = memoryUiBadgeColor(event.badge);
		head += " " + style.fg(bColor, formatBadgeText(event.badge));
	}
	const lines = [head];
	if (options.expanded && event.details) {
		const entries = Object.entries(event.details).filter(([, v]) => v !== undefined && v !== "");
		const pad = Math.min(12, Math.max(0, ...entries.map(([k]) => k.length + 1)));
		for (const [k, v] of entries) {
			const keyStr = style.fg("muted", (k + ":").padEnd(pad));
			const valColor: MemoryUiColorKind = k === "stderr" || k === "error" ? "error" : "dim";
			lines.push(`  ${keyStr} ${style.fg(valColor, singleLine(v, 220))}`);
		}
	}
	return lines;
}
