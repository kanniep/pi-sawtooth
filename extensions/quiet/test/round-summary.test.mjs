import test from "node:test";
import assert from "node:assert/strict";
import { jiti, theme, makePi, assertBoxLines, localTime, stripAnsi } from "./helpers.mjs";

const mod = await jiti.import("../round-summary.ts");

function setup() {
	const pi = makePi();
	mod.default(pi);
	return pi;
}

function statusCtx() {
	const statuses = [];
	return {
		statuses,
		ctx: { ui: { setStatus: (key, text) => statuses.push([key, text]) } },
	};
}

const usage = (input, output, cacheRead, cost, cacheWrite = 0) => ({
	message: { role: "assistant", usage: { input, output, cacheRead, cacheWrite, cost: { total: cost } } },
});

test("accumulates usage across turns and appends completion entry on settle", async () => {
	const pi = setup();
	await pi.emit("agent_start", {});
	await pi.emit("message_end", usage(100, 20, 900, 0.02, 5));
	await pi.emit("message_end", usage(50, 10, 400, 0.01));
	const before = Date.now();
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(pi.entries.length, 1);
	const d = pi.entries[0].data;
	assert.equal(pi.entries[0].type, "round-summary");
	assert.equal(d.turns, 2);
	assert.equal(d.input, 150);
	assert.equal(d.output, 30);
	assert.equal(d.cacheRead, 1300);
	assert.equal(d.cacheWrite, 5);
	assert.ok(Math.abs(d.cost - 0.03) < 1e-9);
	assert.ok(d.timestamp >= before && d.timestamp <= Date.now());
	assert.ok(d.durationMs >= 0);
	assert.equal(d.aborted, false);
	// Round reset: settling again without a new start appends nothing.
	await pi.emit("agent_settled", {});
	assert.equal(pi.entries.length, 1);
});

test("no entry when no assistant turns", async () => {
	const pi = setup();
	await pi.emit("agent_start", {});
	await pi.emit("agent_settled", {});
	assert.equal(pi.entries.length, 0);
});

test("live status uses shared compact line, ticks, and clears on settle", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
	const pi = setup();
	const { statuses, ctx } = statusCtx();

	await pi.emit("agent_start", {}, ctx);
	assert.deepEqual(statuses.at(-1), ["round-summary", "⟳ 0 turns · 0ms · $0"]);

	t.mock.timers.tick(1000);
	assert.equal(statuses.at(-1)[1], "⟳ 0 turns · 1.0s · $0");

	await pi.emit("message_end", usage(100, 20, 900, 0.02, 5), ctx);
	const running = statuses.at(-1)[1];
	assert.equal(running, "⟳ 1 turn · 1.0s · cache 90% · $0.02");
	assert.ok(!running.includes("\x1b"), "live status is plain text");

	await pi.emit("agent_settled", { aborted: false }, ctx);
	assert.deepEqual(statuses.at(-1), ["round-summary", undefined]);
	assert.equal(pi.entries.length, 1);

	const after = statuses.length;
	t.mock.timers.tick(2000);
	assert.equal(statuses.length, after, "ticker cleared on settle");
});

test("settle with zero turns clears live status and resets round", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 2_000_000 });
	const pi = setup();
	const { statuses, ctx } = statusCtx();

	await pi.emit("agent_start", {}, ctx);
	t.mock.timers.tick(1500);
	await pi.emit("agent_settled", {}, ctx);
	assert.equal(pi.entries.length, 0);
	assert.deepEqual(statuses.at(-1), ["round-summary", undefined]);

	t.mock.timers.tick(2000);
	await pi.emit("agent_start", {}, ctx);
	await pi.emit("message_end", usage(100, 20, 900, 0.02), ctx);
	await pi.emit("agent_settled", {}, ctx);
	assert.equal(pi.entries.length, 1);
	assert.equal(pi.entries[0].data.turns, 1);
	assert.ok(pi.entries[0].data.durationMs < 1000, "new round duration excludes the zero-turn round");
});

test("session_shutdown clears live status and ticker", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 3_000_000 });
	const pi = setup();
	const { statuses, ctx } = statusCtx();

	await pi.emit("agent_start", {}, ctx);
	assert.equal(statuses.length, 1);
	await pi.emit("session_shutdown", {}, ctx);
	assert.deepEqual(statuses.at(-1), ["round-summary", undefined]);

	const after = statuses.length;
	t.mock.timers.tick(2000);
	assert.equal(statuses.length, after, "ticker cleared on shutdown");
});

test("entry renderer formats compact turns, duration, cache hit, cost, aborted", () => {
	const pi = setup();
	const data = { turns: 1, durationMs: 42300, timestamp: Date.now(), input: 12500, output: 1200, cacheRead: 156000, cacheWrite: 5, cost: 0.42, aborted: true };
	const line = stripAnsi(pi.entryRenderer({ data }, {}, theme).render(120)[0]);
	assert.match(line, /⟲ 1 turn /);
	assert.match(line, /42\.3s/);
	assert.match(line, /cache 93%/);
	assert.doesNotMatch(line, /in 12\.5k/);
	assert.doesNotMatch(line, /out 1\.2k/);
	assert.doesNotMatch(line, /156\.0k/);
	assert.doesNotMatch(line, /cache\+write/);
	assert.match(line, /\$0\.42/);
	assert.match(line, /aborted/);
});

test("timestamp falls back to session entry ISO timestamp", () => {
	const pi = setup();
	const iso = "2026-12-22T12:34:47.000Z";
	const data = { turns: 2, durationMs: 1000, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, aborted: false };
	const line = stripAnsi(pi.entryRenderer({ data, timestamp: iso }, {}, theme).render(120)[0]);
	assert.ok(line.includes(localTime(Date.parse(iso))), "uses parsed entry.timestamp");
});

test("minute boundary rounds to 2m0s, never 1m60s", () => {
	const pi = setup();
	const data = { turns: 1, durationMs: 119_600, timestamp: Date.now(), input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, aborted: false };
	const line = stripAnsi(pi.entryRenderer({ data }, {}, theme).render(120)[0]);
	assert.match(line, /2m0s/);
	assert.doesNotMatch(line, /60s/);
});

test("strip keeps exact width and bg at wide and narrow widths", () => {
	const pi = setup();
	const data = { turns: 4, durationMs: 22700, timestamp: Date.now(), input: 31300, output: 974, cacheRead: 601000, cacheWrite: 0, cost: 0.089, aborted: false };
	for (const width of [100, 30]) {
		const lines = pi.entryRenderer({ data }, {}, theme).render(width);
		assert.equal(lines.length, 1);
		assertBoxLines(lines, width);
	}
	const narrow = pi.entryRenderer({ data }, {}, theme).render(30)[0];
	assert.ok(narrow.includes("..."), "narrow truncation ellipsis");
});
