import test from "node:test";
import assert from "node:assert/strict";
import { Box } from "@earendil-works/pi-tui";
import { jiti, theme, makePi, sleep, assertBoxLines, localTime, stripAnsi } from "./helpers.mjs";

const mod = await jiti.import("../compact-codemode.ts");

function setup() {
	const pi = makePi();
	mod.default(pi);
	return { pi, r: pi.renderers.codemode };
}

const okResult = { content: [{ type: "text", text: "ok" }], details: { calls: [{ status: "ok" }] } };

test("collapsed call label counts lines, pluralizes, skips @options/blank, shows identity", () => {
	const { r } = setup();
	const ctx = {};
	const one = stripAnsi(r.renderCall({ code: "return 1;" }, theme, ctx).render(80)[0]);
	assert.match(one, /\(1 line\)/);
	assert.doesNotMatch(one, /tools\./);
	assert.ok(ctx.state.startedAt > 0);
	const two = stripAnsi(r.renderCall({ code: "// @options: {}\n\nconst a = 1;\nreturn a;" }, theme, {}).render(80)[0]);
	assert.match(two, /\(2 lines\)/);
	const id = stripAnsi(r.renderCall({ code: "const x = await tools.bash({ command: \"ls\" });\nreturn x;" }, theme, {}).render(80)[0]);
	assert.match(id, /\(2 lines\) · tools\.bash/);
});

test("result timestamp is completion time, frozen across re-renders", async () => {
	const { r } = setup();
	const ctx = {};
	r.renderCall({ code: "return 1;" }, theme, ctx);
	const started = ctx.state.startedAt;
	await sleep(30);
	const a = stripAnsi(r.renderResult(okResult, { isPartial: false, expanded: false }, theme, ctx).render(80)[0]);
	const ended = ctx.state.endedAt;
	assert.ok(ended > started);
	assert.ok(a.endsWith(localTime(ended)));
	await sleep(20);
	const b = stripAnsi(r.renderResult(okResult, { isPartial: false, expanded: true }, theme, ctx).render(80)[0]);
	assert.equal(ctx.state.endedAt, ended);
	assert.ok(b.endsWith(localTime(ended)));
});

test("elapsed prefers header wall time, strips header from output count", () => {
	const { r } = setup();
	const ctx = {};
	r.renderCall({ code: "x" }, theme, ctx);
	const res = {
		content: [
			{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
			{ type: "text", text: "hello" },
		],
		details: { calls: [{ status: "ok" }] },
	};
	const line = r.renderResult(res, { isPartial: false, expanded: false }, theme, ctx).render(80)[0];
	assert.match(line, /· 200ms/);
	assert.match(line, /· hello/);
	assert.doesNotMatch(line, /Script completed/);
	assert.doesNotMatch(line, /output line/);
});

test("elapsed falls back to context.durationMs", () => {
	const { r } = setup();
	const line = r.renderResult(okResult, { isPartial: false, expanded: false }, theme, { durationMs: 1500 }).render(80)[0];
	assert.match(line, /· 1\.5s/);
});

test("collapsed errors surface failing call name and first error line", () => {
	const { r } = setup();
	const res = {
		content: [{ type: "text", text: "boom line1\nline2" }],
		details: { calls: [{ name: "bash", status: "error", error: "boom line1\nline2" }] },
	};
	const lines = r.renderResult(res, { isPartial: false, expanded: false }, theme, { isError: true }).render(120).map(stripAnsi);
	assert.match(lines[0], /✗/);
	assert.match(lines[0], /1 call \(1 failed\)/);
	assert.doesNotMatch(lines[0], /output line/);
	assert.match(lines[1], /bash: boom line1/);
	assert.doesNotMatch(lines.join("\n"), /line2/);
});

test("nested bash exit error prefers trailing exit line and matches green outer glyph", () => {
	const { r } = setup();
	const res = {
		content: [{ type: "text", text: "exit=0" }],
		details: {
			calls: [
				{ name: "edit", status: "ok" },
				{ name: "bash", status: "error", error: "exit=0\n# tests 19\n# pass 19\n# fail 0\n0\n\n\nCommand exited with code 1" },
			],
		},
	};
	const lines = r.renderResult(res, { isPartial: false, expanded: false }, theme, { isError: false }).render(120).map(stripAnsi);
	assert.match(lines[0], /✓ 2 calls \(1 failed\)/);
	assert.doesNotMatch(lines[0], /✗/);
	assert.match(lines[1], /bash: Command exited with code 1/);
	assert.doesNotMatch(lines[1], /exit=0/);
});

test("hydrates real timestamps from session history on resume/reload", async () => {
	const { pi, r } = setup();
	const startIso = "2026-12-22T09:51:26.760Z";
	const endIso = "2026-12-22T09:51:33.663Z";
	const startMs = Date.parse(startIso);
	const endMs = Date.parse(endIso);
	await pi.emit("session_start", { reason: "resume" }, {
		sessionManager: {
			getEntries: () => [
				{ type: "message", timestamp: startIso, message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "codemode" }] } },
				{ type: "message", timestamp: endIso, message: { role: "toolResult", toolCallId: "call_1", timestamp: endMs } },
			],
		},
	});
	const ctx = { toolCallId: "call_1", durationMs: 6903, isError: false };
	const callLine = stripAnsi(r.renderCall({ code: "await tools.edit({});" }, theme, ctx).render(100)[0]);
	const resLine = stripAnsi(r.renderResult(okResult, { isPartial: false, expanded: false }, theme, ctx).render(100)[0]);
	assert.ok(callLine.endsWith(localTime(startMs)), `expected start ${localTime(startMs)} in: ${callLine}`);
	assert.ok(resLine.endsWith(localTime(endMs)), `expected end ${localTime(endMs)} in: ${resLine}`);
	assert.equal(ctx.state.startedAt, startMs);
	assert.equal(ctx.state.endedAt, endMs);
});

test("collapsed outcome shows return value and (+N earlier) disclosure", () => {
	const { r } = setup();
	const multi = {
		content: [{ type: "text", text: "a\nb\nworld\n" }],
		details: { calls: [{ status: "ok" }, { status: "ok" }] },
	};
	const line = stripAnsi(r.renderResult(multi, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.match(line, /✓ 2 calls/);
	assert.match(line, /· world \(\+2 earlier\)/);
	assert.doesNotMatch(line, /output line/);
	const single = stripAnsi(r.renderResult(okResult, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.match(single, /· ok/);
	assert.doesNotMatch(single, /earlier/);
	const empty = stripAnsi(r.renderResult({ content: [{ type: "text", text: "" }], details: { calls: [{ status: "ok" }] } }, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.doesNotMatch(empty, /output line|earlier/);
});

test("long outcome truncates inside Box without breaking width or bg", () => {
	const { r } = setup();
	const ctx = { expanded: false };
	const box = new Box(1, 1, (s) => theme.bg("toolSuccessBg", s));
	box.addChild(r.renderCall({ code: "return 1;" }, theme, ctx));
	box.addChild(r.renderResult(
		{ content: [{ type: "text", text: "y".repeat(120) }], details: { calls: [{ status: "ok" }] } },
		{ isPartial: false, expanded: false }, theme, ctx,
	));
	const lines = box.render(60);
	assertBoxLines(lines, 60);
	assert.equal(lines.length, 4); // padding + call + result + padding
	assert.ok(lines.some((l) => l.includes("...")));
});

test("running row shows done/total progress only with multiple calls", () => {
	const { r } = setup();
	const multi = { details: { calls: [{ status: "ok" }, { status: "ok" }, { name: "bash", status: "running" }, { status: "pending" }] } };
	const line = stripAnsi(r.renderResult(multi, { isPartial: true }, theme, {}).render(80)[0]);
	assert.match(line, /… running bash · 2\/4/);
	const single = { details: { calls: [{ name: "bash", status: "running" }] } };
	const one = stripAnsi(r.renderResult(single, { isPartial: true }, theme, {}).render(80)[0]);
	assert.match(one, /… running bash/);
	assert.doesNotMatch(one, /0\/1/);
});

test("punctuation-only tail falls back to first informative line (+N more)", () => {
	const { r } = setup();
	const json = { content: [{ type: "text", text: '{\n  "a": 1\n}' }], details: { calls: [{ status: "ok" }] } };
	const line = stripAnsi(r.renderResult(json, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.match(line, /· "a": 1 \(\+2 more\)/);
	const short = { content: [{ type: "text", text: "x\n}" }], details: { calls: [{ status: "ok" }] } };
	const two = stripAnsi(r.renderResult(short, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.match(two, /· x \(\+1 more\)/);
	const punctOnly = { content: [{ type: "text", text: "}" }], details: { calls: [{ status: "ok" }] } };
	const solo = stripAnsi(r.renderResult(punctOnly, { isPartial: false, expanded: false }, theme, {}).render(120)[0]);
	assert.match(solo, /· }/);
	assert.doesNotMatch(solo, /more|earlier/);
});

test("partial row ticks live and timer stops on completion", async () => {
	const { r } = setup();
	let ticks = 0;
	const context = { invalidate: () => { ticks++; } };
	r.renderCall({ code: "x" }, theme, context);
	const partial = { details: { calls: [{ name: "bash", status: "running" }] } };
	const line = r.renderResult(partial, { isPartial: true }, theme, context).render(80)[0];
	assert.match(line, /… running bash/);
	assert.ok(context.state.timer, "timer started");
	await sleep(600);
	assert.ok(ticks >= 2, `expected live ticks, got ${ticks}`);
	r.renderResult(okResult, { isPartial: false }, theme, context);
	assert.equal(context.state.timer, undefined);
	const frozen = ticks;
	await sleep(350);
	assert.equal(ticks, frozen, "no ticks after completion");
});

test("agent_end clears active timers", async () => {
	const { pi, r } = setup();
	let ticks = 0;
	const context = { invalidate: () => { ticks++; } };
	r.renderCall({ code: "x" }, theme, context);
	r.renderResult({ details: { calls: [] } }, { isPartial: true }, theme, context);
	await sleep(300);
	await pi.emit("agent_end", {});
	const frozen = ticks;
	await sleep(350);
	assert.equal(ticks, frozen);
});

test("minute boundary rounds to 2m0s, never 1m60s", () => {
	const { r } = setup();
	const context = { state: { startedAt: Date.now() - 119_600 } };
	const line = r.renderResult({ details: { calls: [] } }, { isPartial: true }, theme, context).render(80)[0];
	assert.match(line, /2m0s/);
	assert.doesNotMatch(line, /60s/);
});

test("expanded rows inside Box: exact width, bg preserved, long lines wrap", () => {
	const { r } = setup();
	const ctx = { expanded: true };
	const box = new Box(1, 1, (s) => theme.bg("toolSuccessBg", s));
	const longCode = 'const res = await tools.bash({ command: "echo hello world from a very long command line that exceeds box width" });';
	box.addChild(r.renderCall({ code: longCode }, theme, ctx));
	box.addChild(r.renderResult(
		{
			content: [{ type: "text", text: "out1\x1b[0mreset\n" + "x".repeat(90) }],
			details: { calls: [{ name: "bash", args: '{"command":"' + "a".repeat(80) + '"}', status: "error", error: "e1\ne2", durationMs: 100 }] },
		},
		{ isPartial: false, expanded: true }, theme, ctx,
	));
	const lines = box.render(60);
	assertBoxLines(lines, 60);
	assert.ok(lines.length > 8, "long lines wrapped, not truncated");
	assert.ok(lines.some((l) => l.includes("xxxxx")), "wrapped tail of long output present");
});

test("collapsed narrow Box: truncation keeps ellipsis, width, and bg", () => {
	const { r } = setup();
	const ctx = { expanded: false };
	const box = new Box(1, 1, (s) => theme.bg("toolErrorBg", s));
	box.addChild(r.renderCall({ code: "return 1;" }, theme, ctx));
	box.addChild(r.renderResult(
		{
			content: [{ type: "text", text: "err" }],
			details: { calls: [{ name: "very_long_tool_name", status: "error", error: "some really long error message that will definitely truncate", durationMs: 10 }] },
		},
		{ isPartial: false, expanded: false }, theme, ctx,
	));
	const lines = box.render(35);
	assertBoxLines(lines, 35);
	assert.ok(lines.some((l) => l.includes("...")), "ellipsis present");
});
