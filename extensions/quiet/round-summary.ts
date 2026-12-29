/**
 * Round summary.
 *
 * While a round is running, shows a plain-text status line in footer row 3
 * (via ctx.ui.setStatus) that ticks once per second:
 *
 *   ⟳ 2 turns · 5.2s · cache 97% · $0.03
 *
 * When the agent settles and control returns to you, appends a display-only
 * entry (never sent to the model) with the same compact summary plus a
 * right-aligned completion timestamp (time-only for today):
 *
 *   ⟲ 3 turns · 42.3s · cache 97% · $0.42
 *
 * Usage accumulates from every assistant message and every tool result that
 * reports usage (nested model calls inside codemode scripts count too).
 * In/out tokens and absolute cache reads stay in the entry data but are not
 * shown in the line because the footer already reports them.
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

interface RoundSummaryData {
	turns: number;
	durationMs: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	aborted: boolean;
}

interface RoundTheme {
	fg: (kind: string, text: string) => string;
	bold: (text: string) => string;
}

function freshRound(): RoundData {
	return { turns: 0, startedAt: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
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

/**
 * Shared compact formatter for the live footer status and settled entry strip.
 * Omit theme for plain text (setStatus is sanitized by the footer, which strips ANSI).
 */
function formatRoundLine(d: RoundSummaryData, icon: string, theme?: RoundTheme): string {
	const sep = theme ? theme.fg("muted", " · ") : " · ";
	const parts: string[] = [];
	const turns = `${icon} ${d.turns} turn${d.turns === 1 ? "" : "s"}`;
	parts.push(theme ? theme.fg("muted", theme.bold(turns)) : turns);
	const duration = fmtDuration(d.durationMs);
	parts.push(theme ? theme.fg("muted", duration) : duration);
	const cacheTotal = d.cacheRead + d.input;
	if (cacheTotal > 0 && d.cacheRead > 0) {
		const hit = Math.round((d.cacheRead / cacheTotal) * 100);
		const cache = `cache ${hit}%`;
		parts.push(theme ? theme.fg("muted", cache) : cache);
	}
	const cost = fmtCost(d.cost);
	parts.push(theme ? theme.fg("accent", cost) : cost);
	if (d.aborted) parts.push(theme ? theme.fg("warning", "aborted") : "aborted");
	return parts.join(sep);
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
	let ticker: ReturnType<typeof setInterval> | null = null;
	let statusUi: any = null;

	const setStatus = (ui: any, text: string | undefined) => {
		if (!ui || typeof ui.setStatus !== "function") return;
		try {
			ui.setStatus("round-summary", text);
		} catch {
			// UI may be unavailable during teardown.
		}
	};

	const stopTicker = () => {
		if (ticker !== null) {
			clearInterval(ticker);
			ticker = null;
		}
	};

	const renderLiveStatus = () => {
		if (round.startedAt === null) return;
		setStatus(
			statusUi,
			formatRoundLine(
				{
					turns: round.turns,
					durationMs: Math.max(0, Date.now() - round.startedAt),
					input: round.input,
					output: round.output,
					cacheRead: round.cacheRead,
					cacheWrite: round.cacheWrite,
					cost: round.cost,
					aborted: false,
				},
				"⟳",
			),
		);
	};

	const startLiveStatus = (ctx: any) => {
		const ui = ctx?.ui;
		if (ui && typeof ui.setStatus === "function") statusUi = ui;
		if (round.startedAt === null) return;
		renderLiveStatus();
		if (ticker === null) {
			ticker = setInterval(renderLiveStatus, 1000);
			(ticker as any).unref?.();
		}
	};

	const clearLiveStatus = (ctx?: any) => {
		stopTicker();
		const ui = ctx?.ui && typeof ctx.ui.setStatus === "function" ? ctx.ui : statusUi;
		setStatus(ui, undefined);
		statusUi = null;
	};

	pi.registerEntryRenderer("round-summary", (entry: any, _options: any, theme: any) => {
		const d = entry.data as RoundSummaryData & { timestamp?: number };

		// Completion time from the entry; for older entries fall back to the session entry timestamp.
		let ts = d.timestamp;
		if (ts === undefined && typeof entry?.timestamp === "string") {
			const parsed = Date.parse(entry.timestamp);
			if (Number.isFinite(parsed)) ts = parsed;
		}
		const right = ts !== undefined ? `${theme.fg("muted", fmtTimestamp(ts))} ` : "";

		// Shaded block so it reads as a status strip, not agent prose.
		return safeTuiComponent(
			() => new SummaryStrip(` ${formatRoundLine(d, "⟲", theme)}`, right, (text) => theme.bg("customMessageBg", text)),
			`⟲ ${d.turns} turns · ${fmtCost(d.cost)}`,
		);
	});

	pi.on("agent_start", async (_event: any, ctx: any) => {
		if (round.startedAt === null) round.startedAt = Date.now();
		startLiveStatus(ctx);
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		const message = event?.message;
		if (!message) return;
		if (message.role === "assistant") round.turns++;
		const usage = message.usage;
		if (usage) {
			round.input += usage.input ?? 0;
			round.output += usage.output ?? 0;
			round.cacheRead += usage.cacheRead ?? 0;
			round.cacheWrite += usage.cacheWrite ?? 0;
			round.cost += usage.cost?.total ?? 0;
		}
		if (round.startedAt !== null && (message.role === "assistant" || usage)) startLiveStatus(ctx);
	});

	pi.on("agent_settled", async (event: any, ctx: any) => {
		clearLiveStatus(ctx);
		if (round.startedAt !== null && round.turns > 0) {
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
		}
		round = freshRound();
	});

	pi.on("session_shutdown", async (_event: any, ctx: any) => {
		clearLiveStatus(ctx);
		round = freshRound();
	});
}
