/**
 * TUI-only colored memory interaction renderer (v5.5+).
 *
 * Uses Pi's `pi.appendEntry()` + `pi.registerEntryRenderer()` so every memory
 * interaction is visible on screen at 0 LLM tokens, works inside `codemode`,
 * collapses to one aligned scannable line, and expands in place with full details.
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
	/** Short icon + verb shown bold in an aligned column, e.g. "↓ ledger", "↑ saved". */
	label: string;
	/** Primary single-line summary after the aligned label column. */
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

const LABEL_COL_WIDTH = 10;

export function singleLine(text: string, maxLen = 140): string {
	const cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
	return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + "…" : cleaned;
}

export function formatLedgerSummary(total: number, stale: number): string {
	if (total === 0) return "empty";
	if (stale === 0) return `${total} ${total === 1 ? "memory" : "memories"}`;
	const current = total - stale;
	return `${stale} stale (${current} current)`;
}

export function formatSearchSummary(
	query: string,
	counts: { ledger: number; mem?: number; tm?: number; sessions: number },
): string {
	const parts: string[] = [];
	const memHits = counts.ledger + (counts.mem ?? counts.tm ?? 0);
	if (memHits > 0) parts.push(`${memHits} ${memHits === 1 ? "note" : "notes"}`);
	if (counts.sessions > 0) parts.push(`${counts.sessions} ${counts.sessions === 1 ? "shard" : "shards"}`);
	const hits = parts.length > 0 ? parts.join(", ") : "no hits";
	return `"${singleLine(query, 48)}" → ${hits}`;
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
	const rawLabel = singleLine(event.label, 24);
	const paddedLabel = event.summary ? rawLabel.padEnd(LABEL_COL_WIDTH) : rawLabel;
	const label = style.fg(labelColor, style.bold(paddedLabel));
	const summaryColor: MemoryUiColorKind = event.kind === "sync_error" ? "error" : "dim";
	let head = `${prefix} ${label}`;
	if (event.summary) head += ` ${style.fg(summaryColor, singleLine(event.summary, 140))}`;
	if (event.badge) {
		const bColor = memoryUiBadgeColor(event.badge);
		head += "  " + style.fg(bColor, formatBadgeText(event.badge));
	}
	const lines = [head];
	if (options.expanded && event.details) {
		const entries = Object.entries(event.details).filter(([, v]) => v !== undefined && v !== "");
		const pad = Math.min(12, Math.max(0, ...entries.map(([k]) => k.length + 1)));
		for (const [k, v] of entries) {
			const keyStr = style.fg("muted", (k + ":").padEnd(pad));
			const valColor: MemoryUiColorKind = k === "stderr" || k === "error" ? "error" : "dim";
			lines.push(`  ${keyStr} ${style.fg(valColor, singleLine(v, 240))}`);
		}
	}
	return lines;
}
