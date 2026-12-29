import { createJiti } from "jiti";
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";

export const jiti = createJiti(import.meta.url);

/** Fake theme emitting real ANSI so background-preservation bugs are observable. */
export const theme = {
	fg: (_k, s) => `\x1b[32m${s}\x1b[39m`,
	bold: (s) => `\x1b[1m${s}\x1b[22m`,
	bg: (_k, s) => `\x1b[42m${s}\x1b[49m`,
};

/** Minimal ExtensionAPI double capturing handlers, entries, and renderers. */
export function makePi() {
	const handlers = {};
	const entries = [];
	const renderers = {};
	let entryRenderer;
	return {
		handlers,
		entries,
		renderers,
		get entryRenderer() { return entryRenderer; },
		on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
		appendEntry: (type, data) => entries.push({ type, data }),
		registerToolRenderer: (fn) => { renderers.codemode = fn("codemode", () => undefined); },
		registerEntryRenderer: (_k, fn) => { entryRenderer = fn; },
		emit: async (ev, e, ctx = {}) => { for (const fn of handlers[ev] ?? []) await fn(e, ctx); },
	};
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Drop SGR sequences for content assertions (width/bg assertions use raw lines). */
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Every Box-rendered line must be exactly width cells and never contain a full SGR reset. */
export function assertBoxLines(lines, width) {
	assert.ok(lines.length > 0, "expected rendered lines");
	for (const line of lines) {
		assert.ok(!/\x1b\[0?m/.test(line), `full SGR reset leaks background: ${JSON.stringify(line)}`);
		assert.equal(visibleWidth(line), width, `wrong visible width: ${JSON.stringify(line)}`);
	}
}

/** Local HH:MM:SS, mirroring fmtTimestamp for today. */
export function localTime(ms) {
	const d = new Date(ms);
	const p = (v) => String(v).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
