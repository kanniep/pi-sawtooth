import test from "node:test";
import assert from "node:assert/strict";
import { jiti, theme, makePi, assertBoxLines, localTime, stripAnsi } from "./helpers.mjs";

const mod = await jiti.import("../round-summary.ts");

function setup() {
	const pi = makePi();
	mod.default(pi);
	return pi;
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

test("entry renderer formats turns, tokens, cache hit, cost, aborted", () => {
	const pi = setup();
	const data = { turns: 1, durationMs: 42300, timestamp: Date.now(), input: 12500, output: 1200, cacheRead: 156000, cacheWrite: 0, cost: 0.42, aborted: true };
	const line = stripAnsi(pi.entryRenderer({ data }, {}, theme).render(120)[0]);
	assert.match(line, /⟲ 1 turn /);
	assert.match(line, /42\.3s/);
	assert.match(line, /in 12\.5k/);
	assert.match(line, /out 1\.2k/);
	assert.match(line, /cache 93% \(156\.0k\)/);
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
