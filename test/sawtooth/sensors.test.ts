/**
 * Zero-bloat single-agent sensors (v6.28):
 * 1. !unverified — successful edits sticky until a passing verification command.
 * 2. !err×N — consecutive identical normalized tool-error streak (>= 2 to surface).
 * Healthy turns must stay byte-identical (0 extra tokens, 0 prefix-cache mutation).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LivelockProgressMonitor, isFileMutatingShellCommand, isVerificationCommand } from "../../extensions/livelock.ts";
import { isShellErrorOutput } from "../../extensions/paging-provenance.ts";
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

	it("file-mutating non-verification shell (rm, git apply) sets the flag", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "rm -rf dist" }, "removed", false);
		assert.equal(m.hasUnverifiedEdits(), true);
		m.reset();
		m.recordToolSensors("bash", { command: "git apply fix.patch" }, "ok", false);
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

// ---- v6.28.1 audit fixes ----

describe("v6.28.1: codemode outer wrapper must not wipe/restart nested error streak", () => {
	it("nested failing bash x2, outer codemode catches (success) -> streak 2", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "false" }, ERR, true, { parentToolCallId: "c1" });
		m.recordToolSensors("codemode", {}, "Script completed", false, { toolCallId: "c1" });
		assert.equal(m.getConsecutiveSameError(), 1, "outer success must not wipe nested streak");
		m.recordToolSensors("bash", { command: "false" }, ERR, true, { parentToolCallId: "c2" });
		m.recordToolSensors("codemode", {}, "Script completed", false, { toolCallId: "c2" });
		assert.equal(m.getConsecutiveSameError(), 2);
	});

	it("nested failing bash x2, outer codemode throws wrapper -> streak 2", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "false" }, ERR, true, { parentToolCallId: "c1" });
		m.recordToolSensors("codemode", {}, "Script failed\nWall time: 1.0s", true, { toolCallId: "c1" });
		assert.equal(m.getConsecutiveSameError(), 1, "wrapper hash must not restart streak");
		m.recordToolSensors("bash", { command: "false" }, ERR, true, { parentToolCallId: "c2" });
		m.recordToolSensors("codemode", {}, "Script failed\nWall time: 2.0s", true, { toolCallId: "c2" });
		assert.equal(m.getConsecutiveSameError(), 2);
	});

	it("pure codemode script error x2 (no nested calls) -> streak 2", () => {
		const m = new LivelockProgressMonitor();
		const scriptErr = "ReferenceError: foo is not defined";
		m.recordToolSensors("codemode", {}, scriptErr, true, { toolCallId: "c1" });
		assert.equal(m.getConsecutiveSameError(), 1);
		m.recordToolSensors("codemode", {}, scriptErr, true, { toolCallId: "c2" });
		assert.equal(m.getConsecutiveSameError(), 2);
	});

	it("nested success + outer throw does not start a streak", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "true" }, "ok", false, { parentToolCallId: "c1" });
		m.recordToolSensors("codemode", {}, "Script failed", true, { toolCallId: "c1" });
		assert.equal(m.getConsecutiveSameError(), 0);
	});

	it("reset clears pending codemode parent tracking", () => {
		const m = new LivelockProgressMonitor();
		m.recordToolSensors("bash", { command: "false" }, ERR, true, { parentToolCallId: "c1" });
		m.reset();
		m.recordToolSensors("codemode", {}, ERR, true, { toolCallId: "c1" });
		assert.equal(m.getConsecutiveSameError(), 1, "after reset the outer result counts normally");
	});
});

describe("v6.28.1: !unverified positive file-mutation matcher", () => {
	it("unrecognized CLI/read commands do NOT trip !unverified", () => {
		for (const cmd of ["hc ls", "gh pr view 12", "curl https://example.com", "herdr-app ls", "ketch search foo", "npm install left-pad", "git commit -m x", "mkdir -p dist"]) {
			const m = new LivelockProgressMonitor();
			m.recordToolSensors("bash", { command: cmd }, "ok", false);
			assert.equal(m.hasUnverifiedEdits(), false, cmd);
		}
	});

	it("explicit file mutations DO trip !unverified", () => {
		for (const cmd of ["sed -i 's/a/b/' f.ts", "echo x > a.txt", "echo x >> a.txt", "rm foo.ts", "mv a b", "cp a b", "patch -p1 < fix.patch", "truncate -s 0 f", "dd if=/dev/zero of=f", "git apply p.diff", "git checkout -- f", "git reset --hard", "git stash pop", "cat x | tee out.txt", "perl -i -pe 's/a/b/' f"]) {
			const m = new LivelockProgressMonitor();
			m.recordToolSensors("bash", { command: cmd }, "ok", false);
			assert.equal(m.hasUnverifiedEdits(), true, cmd);
		}
	});

	it("quoted arguments and stderr redirects do not false-positive", () => {
		for (const cmd of ["git log --grep 'rm foo'", "echo err >&2", "npm test 2>&1 | tail -5"]) {
			const m = new LivelockProgressMonitor();
			m.recordToolSensors("bash", { command: cmd }, "ok", false);
			assert.equal(m.hasUnverifiedEdits(), false, cmd);
		}
	});
});

describe("v6.28.1: verification regex gaps", () => {
	it("node --test / env prefixes / timeout / extra runners clear !unverified", () => {
		for (const cmd of ["node --test test/foo.test.ts", "node test/foo.test.ts --test", "CI=1 npm test", "NODE_ENV=test vitest", "timeout 30 pytest", "time npm run check", "tsx --test", "deno test", "swift test", "dotnet test", "rspec", "phpunit", "mvn test", "gradle test", "terraform validate", "terraform plan", "zig build", "cd /repo && CI=1 node --test"]) {
			const m = new LivelockProgressMonitor();
			m.recordToolSensors("edit", { path: "a.ts" }, "ok", false);
			assert.equal(m.hasUnverifiedEdits(), true);
			m.recordToolSensors("bash", { command: cmd }, "pass", false);
			assert.equal(m.hasUnverifiedEdits(), false, cmd);
			assert.equal(isVerificationCommand(cmd), true, cmd);
		}
	});
});

describe("v6.28.1: codemode bash JSON exit_code detection", () => {
	it("exit_code > 0 is a shell error; 0 is not", () => {
		assert.equal(isShellErrorOutput("bash", '{"output":"fail","exit_code":1}'), true);
		assert.equal(isShellErrorOutput("bash", '{"output":"ok","exit_code":0}'), false);
		assert.equal(isShellErrorOutput("bash", '{"exit_code": 2}'), true);
		assert.equal(isShellErrorOutput("bash", "exit code: 3"), true);
		assert.equal(isShellErrorOutput("read", '{"exit_code":1}'), false, "non-shell tools unaffected");
	});
});

describe("v6.28.2 quoted literals are not redirects (!unverified dogfood fix)", () => {
	it("read-only commands with > inside quotes do not trip", () => {
		for (const cmd of [
			'env | grep PI | sed "s/=.*/=<set>/"',
			'echo "a -> b"',
			'git log --format="%h -> %s"',
			'rg "x > y" src/',
			"echo 'a -> b'",
			'echo "say \\"hi\\" ok"',
			'printf "%s\\n" "a > b"',
		]) {
			assert.equal(isFileMutatingShellCommand(cmd), false, cmd);
		}
	});
	it("real redirects outside quotes still detected", () => {
		for (const cmd of [
			'echo "hi" > out.txt',
			"echo 'a -> b' >> log.txt",
			'echo "a\\"b" > f.txt',
			"cat x | tee out.txt",
		]) {
			assert.equal(isFileMutatingShellCommand(cmd), true, cmd);
		}
	});
	it("fd duplication still ignored", () => {
		assert.equal(isFileMutatingShellCommand("ls >&2"), false);
		assert.equal(isFileMutatingShellCommand("cmd 2>&1"), false);
	});
});


