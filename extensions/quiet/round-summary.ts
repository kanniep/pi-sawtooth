/**
 * Round summary.
 *
 * When the agent finishes a round and control returns to you, appends a
 * display-only entry (never sent to the model) with:
 *
 *   ⟲ 3 turns · 42.3s · in 12.5k · out 1.2k · cache 97% (156k) · $0.42
 *
 * plus a right-aligned completion timestamp (time-only for today).
 *
 * Usage accumulates from every assistant message and every tool result that
 * reports usage (nested model calls inside codemode scripts count too).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { safeTuiComponent } from "../tui-safe.ts";

interface RoundData {
	turns: number;
	startedAt: number | null;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

function freshRound(): RoundData {
	return { turns: 0, startedAt: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${n}`;
}

function fmtCost(cost: number): string {
	if (cost === 0) return "$0";
	if (cost < 0.01) return `$${cost.toPrecision(2)}`;
	return `$${cost.toFixed(2)}`;
}

/** Local timestamp: HH:MM:SS for today, YYYY-MM-DD HH:MM:SS otherwise. */
function fmtTimestamp(ms: number, now: number = Date.now()): string {
	const d = new Date(ms);
	const n = new Date(now);
	const p = (v: number) => String(v).padStart(2, "0");
	const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
	const sameDay =
		d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
	return sameDay ? time : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`;
}

function fmtDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	const totalSec = Math.round(ms / 1000);
	return `${Math.floor(totalSec / 60)}m${totalSec % 60}s`;
}

/** One shaded strip: left summary, optional right-aligned timestamp, filled edge to edge. */
class SummaryStrip implements Component {
	constructor(
		private left: string,
		private right: string,
		private bg: (s: string) => string,
	) {}
	invalidate() {}
	render(width: number): string[] {
		if (!this.right) {
			const padded = this.left + " ".repeat(Math.max(0, width - visibleWidth(this.left)));
			return [this.bg(truncateToWidth(padded, width))];
		}
		const rw = visibleWidth(this.right);
		const left = truncateToWidth(this.left, Math.max(0, width - rw - 1)).replace(/\x1b\[0?m/g, "\x1b[22;23;24;27;29;39m");
		const gap = Math.max(1, width - visibleWidth(left) - rw);
		return [this.bg(left + " ".repeat(gap) + this.right)];
	}
}

export default function (pi: ExtensionAPI) {
	let round = freshRound();

	pi.registerEntryRenderer("round-summary", (entry: any, _options: any, theme: any) => {
		const d = entry.data as {
			turns: number;
			durationMs: number;
			timestamp?: number;
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			cost: number;
			aborted: boolean;
		};

		const sep = theme.fg("muted", " · ");
		const parts: string[] = [];
		parts.push(theme.fg("muted", theme.bold(`⟲ ${d.turns} turn${d.turns === 1 ? "" : "s"}`)));
		parts.push(theme.fg("muted", fmtDuration(d.durationMs)));
		parts.push(theme.fg("muted", `in ${fmtTokens(d.input)}`));
		parts.push(theme.fg("muted", `out ${fmtTokens(d.output)}`));
		const cacheTotal = d.cacheRead + d.input;
		if (cacheTotal > 0 && d.cacheRead > 0) {
			const hit = Math.round((d.cacheRead / cacheTotal) * 100);
			parts.push(theme.fg("muted", `cache ${hit}% (${fmtTokens(d.cacheRead)})`));
		}
		if (d.cacheWrite > 0) parts.push(theme.fg("muted", `cache+write ${fmtTokens(d.cacheWrite)}`));
		parts.push(theme.fg("accent", fmtCost(d.cost)));
		if (d.aborted) parts.push(theme.fg("warning", "aborted"));

		// Completion time from the entry; for older entries fall back to the session entry timestamp.
		let ts = d.timestamp;
		if (ts === undefined && typeof entry?.timestamp === "string") {
			const parsed = Date.parse(entry.timestamp);
			if (Number.isFinite(parsed)) ts = parsed;
		}
		const right = ts !== undefined ? `${theme.fg("muted", fmtTimestamp(ts))} ` : "";

		// Shaded block so it reads as a status strip, not agent prose.
		return safeTuiComponent(
			() => new SummaryStrip(` ${parts.join(sep)}`, right, (text) => theme.bg("customMessageBg", text)),
			`⟲ ${d.turns} turns · ${fmtCost(d.cost)}`,
		);
	});

	pi.on("agent_start", async (_event: any, _ctx: any) => {
		if (round.startedAt === null) round.startedAt = Date.now();
	});

	pi.on("message_end", async (event: any, _ctx: any) => {
		const message = event?.message;
		if (!message) return;
		if (message.role === "assistant") round.turns++;
		const usage = message.usage;
		if (!usage) return;
		round.input += usage.input ?? 0;
		round.output += usage.output ?? 0;
		round.cacheRead += usage.cacheRead ?? 0;
		round.cacheWrite += usage.cacheWrite ?? 0;
		round.cost += usage.cost?.total ?? 0;
	});

	pi.on("agent_settled", async (event: any, _ctx: any) => {
		if (round.startedAt === null || round.turns === 0) return;
		const now = Date.now();
		pi.appendEntry("round-summary", {
			turns: round.turns,
			timestamp: now,
			durationMs: now - round.startedAt,
			input: round.input,
			output: round.output,
			cacheRead: round.cacheRead,
			cacheWrite: round.cacheWrite,
			cost: round.cost,
			aborted: Boolean(event?.aborted),
		});
		round = freshRound();
	});
}
