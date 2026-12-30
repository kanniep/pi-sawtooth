/**
 * v6.29 A+B: codemode syntax preflight (zero false positives on valid bodies)
 * and soft dup-call guard (never blocks; one-shot note with prior result head).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { preflightCodemode } from "../../extensions/sawtooth/preflight.ts";
import { createDupGuard, dupKey, noteDuplicate, recordDupCall, recordDupResult } from "../../extensions/sawtooth/dup-guard.ts";
import { createSawtoothState } from "../../extensions/sawtooth/state.ts";

describe("preflightCodemode", () => {
	it("passes plain return", () => {
		assert.equal(preflightCodemode("return 42;").ok, true);
	});
	it("passes top-level await + Promise.allSettled", () => {
		const code = 'const [a, b] = await Promise.allSettled([tools.read({ path: "x" }), tools.bash({ command: "ls" })]);\nreturn { a, b };';
		assert.equal(preflightCodemode(code).ok, true);
	});
	it("passes // @options first line", () => {
		assert.equal(preflightCodemode('// @options: {"timeout_ms": 60000}\nreturn await tools.bash({ command: "ls" });').ok, true);
	});
	it("passes multi-line compact_context ledger with VERIFIED claim strings", () => {
		const code = 'await tools.compact_context({\n  ledger: [{\n    kind: "DECISION",\n    choice: "marauder r2 VERIFIED via artifact spot-check",\n    why: "multiline repro",\n  }],\n});\nreturn "ok";';
		assert.equal(preflightCodemode(code).ok, true);
	});
	it("passes template literals, regex, trailing line comment", () => {
		const code = 'const s = `a${1 + 1}b`;\nconst re = /"x\\)/g;\nreturn s.replace(re, ""); // trailing';
		assert.equal(preflightCodemode(code).ok, true);
	});
	it("passes empty and whitespace code", () => {
		assert.equal(preflightCodemode("").ok, true);
		assert.equal(preflightCodemode("  \n ").ok, true);
	});
	it("catches unexpected ) with script-relative line", () => {
		const r = preflightCodemode("const a = 1;\nreturn );");
		assert.equal(r.ok, false);
		assert.match(r.message ?? "", /SyntaxError|Unexpected/);
		assert.equal(r.line, 2);
	});
	it("catches unclosed brace", () => {
		assert.equal(preflightCodemode("if (true) {\nreturn 1;").ok, false);
	});
	it("catches unterminated string", () => {
		assert.equal(preflightCodemode('return "abc;').ok, false);
	});
	it("catches missing operand", () => {
		assert.equal(preflightCodemode("const x = ;").ok, false);
	});
});

describe("dupGuard (soft, never blocks)", () => {
	it("only guards bash with a non-empty command", () => {
		assert.equal(dupKey("read", { path: "x" }), null);
		assert.equal(dupKey("codemode", { code: "x" }), null);
		assert.equal(dupKey("bash", { command: "" }), null);
		assert.equal(dupKey("bash", { command: "ls" }), "ls");
	});
	it("no note on first call or before result", () => {
		const g = createDupGuard();
		assert.equal(noteDuplicate(g, "ls", 1), null);
		recordDupCall(g, "ls", 1, "tc1");
		assert.equal(noteDuplicate(g, "ls", 2), null);
	});
	it("notes once after prior success, with turn + snippet", () => {
		const g = createDupGuard();
		recordDupCall(g, "ls", 1, "tc1");
		recordDupResult(g, "tc1", true, "file-a file-b");
		const note = noteDuplicate(g, "ls", 5);
		assert.ok(note);
		assert.match(note, /turn 1/);
		assert.match(note, /file-a file-b/);
		assert.match(note, /never blocked/);
		recordDupCall(g, "ls", 5, "tc2");
		recordDupResult(g, "tc2", true, "file-a file-b");
		assert.equal(noteDuplicate(g, "ls", 9), null);
	});
	it("no note after prior failure (retry is legitimate)", () => {
		const g = createDupGuard();
		recordDupCall(g, "make test", 1, "tc1");
		recordDupResult(g, "tc1", false, "Error");
		assert.equal(noteDuplicate(g, "make test", 2), null);
	});
	it("no note for a different command", () => {
		const g = createDupGuard();
		recordDupCall(g, "ls", 1, "tc1");
		recordDupResult(g, "tc1", true, "out");
		assert.equal(noteDuplicate(g, "ls -la", 2), null);
	});
	it("no note beyond the age window", () => {
		const g = createDupGuard();
		recordDupCall(g, "ls", 1, "tc1");
		recordDupResult(g, "tc1", true, "out");
		assert.equal(noteDuplicate(g, "ls", 300), null);
	});
	it("evicts oldest keys beyond cap", () => {
		const g = createDupGuard();
		for (let i = 0; i < 300; i++) {
			recordDupCall(g, "cmd" + i, i, "tc" + i);
			recordDupResult(g, "tc" + i, true, "out");
		}
		assert.ok(g.byKey.size <= 256);
		assert.equal(noteDuplicate(g, "cmd0", 301), null);
		assert.ok(noteDuplicate(g, "cmd299", 301));
	});
	it("unknown toolCallId result is a no-op", () => {
		const g = createDupGuard();
		recordDupResult(g, "nope", true, "x");
		assert.equal(g.pending.size, 0);
	});
	it("state initializes dupGuard", () => {
		const sst = createSawtoothState();
		assert.ok(sst.dupGuard);
		assert.equal(sst.dupGuard.byKey.size, 0);
	});
});
