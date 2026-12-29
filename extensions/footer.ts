/**
 * Two-row sawtooth footer mirroring stock pi's FooterComponent layout
 * (pi-coding-agent dist/modes/interactive/components/footer.js):
 *   row 1: cwd (branch) • sessionName           left | sawtooth counters right
 *   row 2: ↑ ↓ R W CH $ + budget-denominated ctx left | (provider) model • thinking right
 *   row 3: other extensions' setStatus() texts (only when present)
 *
 * Deltas vs stock: the context segment is denominated against the sawtooth soft
 * budget (not the raw window) with !/!! escalation flags, and row 1 right carries
 * fold / transcript-edit / pinned-ref counters plus an edit-pending warning.
 * Pure and testable: painting is injected, no TUI globals.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { safeRenderLines, sanitizeTerminalInlineText } from "./tui-safe.ts";
import type { SawtoothMeta } from "./meter.ts";

export type FooterPaintKind = "dim" | "ok" | "warn" | "bad";
export type FooterPaint = (kind: FooterPaintKind, text: string) => string;

export interface FooterGitStatus {
	dirty: boolean;
	ahead: number;
	behind: number;
	conflicts: number;
}

/** Parse `git status --porcelain=v2 --branch` output (one spawn yields all counts). */
export function parseGitStatus(output: string): FooterGitStatus {
	let dirty = false;
	let ahead = 0;
	let behind = 0;
	let conflicts = 0;
	for (const line of output.split("\n")) {
		if (line.startsWith("# branch.ab ")) {
			const m = line.match(/\+(\d+) -(\d+)/);
			if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
		} else if (line.startsWith("1 ") || line.startsWith("2 ")) {
			dirty = true;
			const xy = line.split(" ")[1] ?? "";
			if (xy.includes("U") || xy === "AA" || xy === "DD") conflicts += 1;
		} else if (line.startsWith("u ")) {
			dirty = true;
			conflicts += 1;
		} else if (line.startsWith("? ")) {
			dirty = true;
		}
	}
	return { dirty, ahead, behind, conflicts };
}
export interface SawtoothFooterInput {
	width: number;
	cwd: string;
	home?: string | null;
	branch?: string | null;
	gitStatus?: FooterGitStatus | null;
	sessionName?: string | null;
	meta: SawtoothMeta;
	softRatio: number;
	hardRatio: number;
	foldCount: number;
	pinCount: number;
	memoryCount?: number;
	memoryStaleCount?: number;
	memorySyncState?: "ok" | "dirty" | "ahead" | "behind" | "error" | "off";
	memorySyncCount?: number;
	ledgerCount?: number;
	ledgerStaleCount?: number;
	handoffPending?: boolean;
	resetAdvised?: boolean;
	emergencySweeps?: number;
	livelockActive?: boolean;
	modelId?: string | null;
	modelProvider?: string | null;
	reasoning?: boolean;
	thinkingLevel?: string | null;
	providerCount?: number;
	extensionStatuses?: ReadonlyMap<string, string>;
	paint?: FooterPaint;
}

/** Stock pi footer token formatting (1 decimal <10k, rounded k <1M, then M). */
export function formatFooterTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return (count / 1000).toFixed(1) + "k";
	if (count < 1000000) return Math.round(count / 1000) + "k";
	if (count < 10000000) return (count / 1000000).toFixed(1) + "M";
	return Math.round(count / 1000000) + "M";
}

/** Stock pi cwd shortening: home-relative paths render as ~/... */
export function formatCwdForFooter(cwd: string, home?: string | null): string {
	if (!home) return cwd;
	const rel = relative(resolve(home), resolve(cwd));
	const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
	if (!insideHome) return cwd;
	return rel === "" ? "~" : "~" + sep + rel;
}

/** Uncapped budget fill percent (formatFillPercent clamps at 100; escalation needs >100). */
function formatBudgetPercent(fill: number): string {
	const pct = Math.max(0, fill * 100);
	if (pct === 0) return "0%";
	return pct < 10 ? pct.toFixed(1) + "%" : Math.round(pct) + "%";
}

/** Sanitize extension status text for a single-line display (stock semantics + ANSI/OSC/bidi strip). */
function sanitizeStatusText(text: string): string {
	return sanitizeTerminalInlineText(text).replace(/ +/g, " ").trim();
}

/** Right-align right against left within width; truncate left first, then right (stock rules). */
function joinLeftRight(left: string, right: string, width: number, ellipsis: string, priority: "left" | "right" = "left"): string {
	let leftStr = left;
	let leftW = visibleWidth(leftStr);
	let rightStr = right;
	let rightW = visibleWidth(rightStr);
	if (leftW + 2 + rightW <= width) {
		return leftStr + " ".repeat(width - leftW - rightW) + rightStr;
	}
	if (priority === "right") {
		const availLeft = width - rightW - 2;
		if (availLeft > 0) {
			leftStr = truncateToWidth(leftStr, availLeft, ellipsis);
			leftW = visibleWidth(leftStr);
			return leftStr + " ".repeat(Math.max(2, width - leftW - rightW)) + rightStr;
		}
		rightStr = truncateToWidth(rightStr, width, ellipsis);
		return rightStr + " ".repeat(Math.max(0, width - visibleWidth(rightStr)));
	}
	const availRight = width - leftW - 2;
	if (availRight > 0) {
		rightStr = truncateToWidth(rightStr, availRight, "");
		rightW = visibleWidth(rightStr);
		return leftStr + " ".repeat(Math.max(0, width - leftW - rightW)) + rightStr;
	}
	return leftStr;
}

export function renderSawtoothFooter(input: SawtoothFooterInput): string[] {
	return safeRenderLines(() => renderSawtoothFooterInner(input), `🪚 ${input.modelId ?? "pi"}`, input.width);
}

function renderSawtoothFooterInner(input: SawtoothFooterInput): string[] {
	const paint: FooterPaint = input.paint ?? ((_kind, text) => text);
	const { meta, width } = input;
	const ellipsis = paint("dim", "...");

	// ---- Row 1: identity left, sawtooth counters right ----
	let left1 = paint("dim", formatCwdForFooter(input.cwd, input.home));
	if (input.branch) {
		const gs = input.gitStatus;
		let suffix = "";
		if (gs && gs.conflicts > 0) suffix += " " + paint("bad", "✗" + gs.conflicts);
		else if (gs && gs.dirty) suffix += paint("warn", "*");
		if (gs && gs.ahead > 0) suffix += " " + paint("dim", "↑" + gs.ahead);
		if (gs && gs.behind > 0) suffix += " " + paint("dim", "↓" + gs.behind);
		left1 += paint("dim", " (" + input.branch) + suffix + paint("dim", ")");
	}
	if (input.sessionName) left1 += paint("dim", " • " + input.sessionName);
	const totalFolds = Math.max(input.foldCount, meta.transcriptEdits);
	const counters = totalFolds > 0 ? "🪚 ⟲" + totalFolds : "🪚";
	const right1Parts: string[] = [paint("dim", counters)];
	const memCount = input.memoryCount ?? input.ledgerCount ?? 0;
	const memStaleCount = input.memoryStaleCount ?? input.ledgerStaleCount ?? 0;
	const memSyncState = input.memorySyncState;
	const memSyncCount = input.memorySyncCount ?? 0;
	if (memSyncState === "off" && memCount === 0) {
		right1Parts.push(paint("dim", "M:off"));
	} else if (memCount > 0 || (memSyncState && memSyncState !== "ok" && memSyncState !== "off")) {
		let badge = paint("dim", "M" + memCount);
		if (memStaleCount > 0) badge += paint("warn", "!" + memStaleCount);
		if (memSyncState === "dirty") badge += paint("warn", "*");
		else if (memSyncState === "ahead") badge += paint("warn", "↑" + (memSyncCount > 0 ? memSyncCount : ""));
		else if (memSyncState === "behind") badge += paint("warn", "↓" + (memSyncCount > 0 ? memSyncCount : ""));
		else if (memSyncState === "error") badge += paint("bad", "✗");
		right1Parts.push(badge);
	}
	const emergencySweeps = input.emergencySweeps ?? 0;
	if (emergencySweeps > 0) right1Parts.push(paint("bad", "EMG:" + emergencySweeps));
	if (input.livelockActive) right1Parts.push(paint("bad", "LL!"));
	const right1 = right1Parts.join(" ");
	const row1 = joinLeftRight(left1, right1, width, ellipsis, "right");

	// ---- Row 2: usage stats + budget ctx left, model right ----
	const parts: string[] = [];
	const uncached = Math.max(0, meta.inputTokens - meta.cacheReadTokens - meta.cacheWriteTokens);
	if (uncached > 0) parts.push(paint("dim", "↑" + formatFooterTokens(uncached)));
	if (meta.outputTokens > 0) parts.push(paint("dim", "↓" + formatFooterTokens(meta.outputTokens)));
	if (meta.cacheReadTokens > 0) parts.push(paint("dim", "R" + formatFooterTokens(meta.cacheReadTokens)));
	if (meta.cacheWriteTokens > 0) parts.push(paint("dim", "W" + formatFooterTokens(meta.cacheWriteTokens)));
	if ((meta.cacheReadTokens > 0 || meta.cacheWriteTokens > 0) && meta.lastContextTokens > 0) {
		const hit = (meta.lastCacheReadTokens / meta.lastContextTokens) * 100;
		parts.push(paint("dim", "CH" + hit.toFixed(1) + "%"));
	}
	if (meta.costUsd > 0) parts.push(paint("dim", "$" + meta.costUsd.toFixed(3)));

	const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
	const isEst = meta.contextEstimate !== null;
	if (meta.contextWindow && meta.contextWindow > 0 && input.softRatio > 0) {
		const budTok = Math.round(meta.contextWindow * input.softRatio);
		const fill = budTok > 0 ? ctxTok / budTok : 0;
		const hardTok = Math.round(meta.contextWindow * input.hardRatio);
		const flag = hardTok > 0 && ctxTok >= hardTok ? "!!" : ctxTok >= budTok ? "!" : "";
		const kind: FooterPaintKind = fill >= 1 ? "bad" : fill >= 0.6 ? "warn" : "dim";
		parts.push(paint(kind, (isEst ? "~" : "") + formatBudgetPercent(fill) + "/" + formatFooterTokens(budTok) + "-bud" + flag));
	} else {
		parts.push(paint("dim", "ctx " + (isEst ? "~" : "") + formatFooterTokens(ctxTok)));
	}
	let statsLeft = parts.join(" ");
	let statsLeftW = visibleWidth(statsLeft);
	if (statsLeftW > width) {
		statsLeft = truncateToWidth(statsLeft, width, ellipsis);
		statsLeftW = visibleWidth(statsLeft);
	}

	let right2 = input.modelId || "no-model";
	if (input.reasoning) {
		right2 = input.thinkingLevel && input.thinkingLevel !== "off"
			? right2 + " • " + input.thinkingLevel
			: right2 + " • thinking off";
	}
	let right2Str = paint("dim", right2);
	if ((input.providerCount ?? 1) > 1 && input.modelProvider) {
		const withProvider = paint("dim", "(" + input.modelProvider + ") " + right2);
		if (statsLeftW + 2 + visibleWidth(withProvider) <= width) right2Str = withProvider;
	}
	const row2 = joinLeftRight(statsLeft, right2Str, width, ellipsis);

	const lines = [row1, row2];

	// ---- Row 3: other extensions' statuses (stock semantics) ----
	const statuses = input.extensionStatuses;
	if (statuses && statuses.size > 0) {
		const joined = Array.from(statuses.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, text]) => sanitizeStatusText(text))
			.join(" ");
		lines.push(truncateToWidth(joined, width, ellipsis));
	}
	return lines;
}
