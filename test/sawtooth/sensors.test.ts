/**
 * Zero-bloat single-agent sensors (v6.28):
 * 1. !unverified — successful edits sticky until a passing verification command.
 * 2. !err×N — consecutive identical normalized tool-error streak (>= 2 to surface).
 * Healthy turns must stay byte-identical (0 extra tokens, 0 prefix-cache mutation).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LivelockProgressMonitor, isVerificationCommand } from "../../extensions/livelock.ts";
import { createInitialMeta, formatMeterWithFill } from "../../extensions/meter.ts";

const ERR = "Error: boom\n\tat fn (file.ts:1:1)";

describe("!unverified sensor (unverified-edit tracker)", () => {
	it("successful edit/write sets the flag; failed edit does not", () => {
		const m = new LivelockProgressMonitor();
		assert.equal(m.hasUnverifiedEdits(), false);
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
		assert.equal(m.hasUnverifiedEdits(), true);
		m.reset();
		m.recordToolSensors("edit", { path: "a.ts" }, "error", true);
		assert.equal(m.hasUnverifiedEdits(), false);
		m.recordToolSensors("write", { path: "b.ts" }, "ok", false);
		assert.equal(m.hasUnverifiedEdits(), true);
	});

	it("mutating shell sets it; read-only shell leaves it untouched", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "echo x >> f.txt" }, "ok", false);
		assert.equal(m.hasUnverifiedEdits(), true);
		m.reset();
		m.recordToolSensors("bash", { command: "rg foo src/" }, "matches", false);
		assert.equal(m.hasUnverifiedEdits(), false);
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
		m.recordToolSensors("bash", { command: "git status" }, "clean", false);
		assert.equal(m.hasUnverifiedEdits(), true, "read-only command must not clear");
	});

	it("edit -> !unverified -> failed test keeps it -> passing test clears it", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
		assert.equal(m.hasUnverifiedEdits(), true);
		m.recordToolSensors("bash", { command: "npm test" }, "1 failing", true);
		assert.equal(m.hasUnverifiedEdits(), true, "failed verification must NOT clear");
		m.recordToolSensors("bash", { command: "npm test" }, "all pass", false);
		assert.equal(m.hasUnverifiedEdits(), false);
	});

	it("verification wins over mutation classification (npm run build clears, never sets)", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "npm run build" }, "built", false);
		assert.equal(m.hasUnverifiedEdits(), false);
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
		m.recordToolSensors("bash", { command: "cd /repo && npm run check 2>&1 | tail -6" }, "pass", false);
		assert.equal(m.hasUnverifiedEdits(), false);
	});

	it("mutating non-verification shell (npm install, git commit) sets the flag", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "npm install left-pad" }, "added", false);
		assert.equal(m.hasUnverifiedEdits(), true);
		m.reset();
		m.recordToolSensors("bash", { command: "git commit -m x" }, "ok", false);
		assert.equal(m.hasUnverifiedEdits(), true);
	});

	it("sticky across user prompts; reset on session start/switch", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
		m.recordUserPrompt();
		assert.equal(m.hasUnverifiedEdits(), true, "must survive new user prompts");
		m.reset();
		assert.equal(m.hasUnverifiedEdits(), false);
	});

	it("nested codemode flow: nested edit sets, nested passing verification bash clears, parent codemode result does not re-set", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("edit", { path: "a.ts" }, "ok", false); // nested tool_result
		assert.equal(m.hasUnverifiedEdits(), true);
		m.recordToolSensors("bash", { command: "npm run check" }, "pass", false); // nested verification
		assert.equal(m.hasUnverifiedEdits(), false);
		m.recordToolSensors("codemode", { code: "await tools.edit(...); await tools.bash({command:'npm run check'})" }, "done", false);
		assert.equal(m.hasUnverifiedEdits(), false, "parent codemode result must not re-set after nested verification cleared");
	});
});

describe("!err×N sensor (repeat-error breaker)", () => {
	it("2 identical errors -> streak 2; third -> 3", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "x" }, ERR, true);
		assert.equal(m.getConsecutiveSameError(), 1);
		m.recordToolSensors("bash", { command: "x" }, ERR, true);
		assert.equal(m.getConsecutiveSameError(), 2);
		m.recordToolSensors("bash", { command: "x" }, ERR, true);
		assert.equal(m.getConsecutiveSameError(), 3);
	});

	it("different error restarts the streak at 1 (flag disappears)", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordToolSensors("bash", {}, ERR, true);
		assert.equal(m.getConsecutiveSameError(), 2);
		m.recordToolSensors("bash", {}, "Error: different", true);
		assert.equal(m.getConsecutiveSameError(), 1);
	});

	it("any successful tool result resets to 0", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordToolSensors("read", { path: "a.ts" }, "contents", false);
		assert.equal(m.getConsecutiveSameError(), 0);
	});

	it("new user prompt resets to 0", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordUserPrompt();
		assert.equal(m.getConsecutiveSameError(), 0);
	});

	it("normalization ignores volatile [m] lines when hashing errors", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", {}, ERR + "\n[m] t1 ctx 5k", true);
		m.recordToolSensors("bash", {}, ERR + "\n[m] t9 ctx 40k", true);
		assert.equal(m.getConsecutiveSameError(), 2);
	});

	it("reset() clears the streak", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", {}, ERR, true);
		m.recordToolSensors("bash", {}, ERR, true);
		m.reset();
		assert.equal(m.getConsecutiveSameError(), 0);
	});
});

describe("[m] meter sensor suffixes", () => {
	it("healthy turn emits neither flag and stays byte-identical with/without sensor opts", () => {
		const meta = createInitialMeta(100_000, 0);
		const base = formatMeterWithFill(meta, { idSpan: [0, 42] });
		const withSensors = formatMeterWithFill(meta, { idSpan: [0, 42], unverifiedEdits: false, consecutiveSameError: 0 });
		assert.equal(withSensors, base);
		assert.ok(!base.includes("!unverified"));
		assert.ok(!base.includes("!err"));
	});

	it("streak of 1 stays silent; >= 2 appends !err×N", () => {
		const meta = createInitialMeta(100_000, 0);
		assert.ok(!formatMeterWithFill(meta, { consecutiveSameError: 1 }).includes("!err"));
		assert.ok(formatMeterWithFill(meta, { consecutiveSameError: 2 }).endsWith(" !err×2"));
		assert.ok(formatMeterWithFill(meta, { consecutiveSameError: 5 }).endsWith(" !err×5"));
	});

	it("unverified appends !unverified; both flags keep order !unverified !err×N", () => {
		const meta = createInitialMeta(100_000, 0);
		assert.ok(formatMeterWithFill(meta, { unverifiedEdits: true }).endsWith(" !unverified"));
		assert.ok(formatMeterWithFill(meta, { unverifiedEdits: true, consecutiveSameError: 2 }).endsWith(" !unverified !err×2"));
	});

	it("over-budget nudge keeps flags on the first [m] line, not the continuation", () => {
		const meta = createInitialMeta(100_000, 0);
		meta.contextEstimate = 20_000; // over the 15k soft budget
		const line = formatMeterWithFill(meta, { nudge: true, unverifiedEdits: true, consecutiveSameError: 2 });
		const parts = line.split("\n");
		const first = parts[0] ?? "";
		const second = parts[1] ?? "";
		assert.ok(first.endsWith(" !unverified !err×2"));
		assert.ok(second.startsWith("[m]"));
		assert.ok(!second.includes("!unverified"));
	});
});

describe("isVerificationCommand classifier", () => {
	it("recognizes the verification command family", () => {
		for (const cmd of [
			"npm run check", "npm test", "pnpm run lint", "yarn build", "tsc --noEmit",
			"vitest run", "jest", "pytest -q", "cargo test", "cargo check", "cargo build",
			"go test ./...", "go build", "bun test", "pi-bolt compile", "make test",
			"npx vitest", "cd /x && npm run check 2>&1 | tail -6",
		]) assert.equal(isVerificationCommand(cmd), true, cmd);
	});

	it("does not treat reads/mutations as verification", () => {
		for (const cmd of ["npm install", "git commit -m x", "rg vitest", "echo 'npm test'", "cat jest.config.js", "ls", "git status"]) {
			assert.equal(isVerificationCommand(cmd), false, cmd);
		}
	});
});
