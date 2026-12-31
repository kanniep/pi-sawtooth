import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preflightEdit } from "../../extensions/sawtooth/edit-preflight.ts";
import { codemodeFailureHint } from "../../extensions/sawtooth/codemode-hints.ts";

const dir = mkdtempSync(join(tmpdir(), "ep-test-"));
const mk = (name: string, content: string): string => {
	const p = join(dir, name);
	writeFileSync(p, content);
	return p;
};
const ed = (path: string, edits: Array<{ oldText: string; newText: string }>) => ({ path, edits });

test("preflight: valid unique edit passes", () => {
	const p = mk("a.txt", "alpha\nbeta\ngamma\n");
	assert.equal(preflightEdit(ed(p, [{ oldText: "beta", newText: "BETA" }]), dir).ok, true);
});

test("preflight: not-found oldText blocked", () => {
	const p = mk("b.txt", "alpha\nbeta\n");
	const r = preflightEdit(ed(p, [{ oldText: "delta", newText: "x" }]), dir);
	assert.equal(r.ok, false);
	assert.equal(r.occurrences, 0);
	assert.match(r.message ?? "", /not found/);
});

test("preflight: ambiguous oldText blocked with count", () => {
	const p = mk("c.txt", "foo\nfoo\n");
	const r = preflightEdit(ed(p, [{ oldText: "foo", newText: "bar" }]), dir);
	assert.equal(r.ok, false);
	assert.equal(r.occurrences, 2);
	assert.match(r.message ?? "", /Found 2 occurrences/);
});

test("preflight: overlapping edits blocked", () => {
	const p = mk("d.txt", "abcdef\n");
	const r = preflightEdit(ed(p, [{ oldText: "abc", newText: "x" }, { oldText: "bcd", newText: "y" }]), dir);
	assert.equal(r.ok, false);
	assert.match(r.message ?? "", /overlap/);
});

test("preflight: empty oldText blocked", () => {
	const p = mk("e.txt", "abc\n");
	const r = preflightEdit(ed(p, [{ oldText: "", newText: "x" }]), dir);
	assert.equal(r.ok, false);
	assert.match(r.message ?? "", /empty/);
});

test("preflight: whitespace-only oldText blocked", () => {
	const p = mk("f.txt", "abc\n");
	const r = preflightEdit(ed(p, [{ oldText: "   ", newText: "x" }]), dir);
	assert.equal(r.ok, false);
	assert.match(r.message ?? "", /whitespace-only/);
});

test("preflight: CRLF file matches LF oldText", () => {
	const p = mk("g.txt", "alpha\r\nbeta\r\n");
	assert.equal(preflightEdit(ed(p, [{ oldText: "beta", newText: "x" }]), dir).ok, true);
});

test("preflight: trailing whitespace tolerance", () => {
	const p = mk("h.txt", "foo   \nbar\n");
	assert.equal(preflightEdit(ed(p, [{ oldText: "foo\n", newText: "x\n" }]), dir).ok, true);
});

test("preflight: missing file passes through", () => {
	assert.equal(preflightEdit(ed(join(dir, "nope.txt"), [{ oldText: "x", newText: "y" }]), dir).ok, true);
});

test("preflight: invalid args pass through", () => {
	assert.equal(preflightEdit(null, dir).ok, true);
	assert.equal(preflightEdit({ path: 123 }, dir).ok, true);
	assert.equal(preflightEdit({ path: "x", edits: [] }, dir).ok, true);
});

test("preflight: sequential-dependency edit blocked (validated vs original)", () => {
	const p = mk("i.txt", "aaa\n");
	const r = preflightEdit(ed(p, [{ oldText: "aaa", newText: "bbb" }, { oldText: "bbb", newText: "ccc" }]), dir);
	assert.equal(r.ok, false);
	assert.equal(r.editIndex, 1);
});

test("preflight: two non-overlapping edits pass", () => {
	const p = mk("j.txt", "aaa\nbbb\nccc\n");
	assert.equal(preflightEdit(ed(p, [{ oldText: "aaa", newText: "x" }, { oldText: "ccc", newText: "y" }]), dir).ok, true);
});

test("preflight: leading whitespace is significant", () => {
	const p = mk("k.txt", "abc\n");
	const r = preflightEdit(ed(p, [{ oldText: "\tabc", newText: "x" }]), dir);
	assert.equal(r.ok, false);
});

test("hint: sandbox setTimeout ReferenceError", () => {
	assert.match(codemodeFailureHint("ReferenceError: setTimeout is not defined") ?? "", /sandbox/);
});

test("hint: sandbox require ReferenceError", () => {
	assert.match(codemodeFailureHint("ReferenceError: require is not defined") ?? "", /sandbox/);
});

test("hint: unknown global returns null", () => {
	assert.equal(codemodeFailureHint("ReferenceError: myVar is not defined"), null);
});

test("hint: bash-shape TypeError reading output", () => {
	assert.match(codemodeFailureHint("TypeError: Cannot read properties of undefined (reading 'output')") ?? "", /tool-shape/);
});

test("hint: bash-shape TypeError reading slice", () => {
	assert.match(codemodeFailureHint("TypeError: Cannot read properties of undefined (reading 'slice')") ?? "", /tool-shape/);
});

test("hint: inner edit not-found", () => {
	assert.match(codemodeFailureHint("Error: Could not find edits[0] in foo.ts") ?? "", /edit failed/);
});

test("hint: inner edit ambiguous count", () => {
	assert.match(codemodeFailureHint("Found 3 occurrences of edits[1]") ?? "", /edit failed/);
});

test("hint: inner edit must be unique", () => {
	assert.match(codemodeFailureHint("each oldText must be unique") ?? "", /edit failed/);
});

test("hint: inner edit overlap", () => {
	assert.match(codemodeFailureHint("edits[0] and edits[1] overlap in foo.ts") ?? "", /edit failed/);
});

test("hint: unrelated error returns null", () => {
	assert.equal(codemodeFailureHint("Error: boom"), null);
	assert.equal(codemodeFailureHint(""), null);
});

test("cleanup", () => {
	rmSync(dir, { recursive: true, force: true });
});
