/**
 * v6.22 multi-machine push-race resilience:
 * A non-fast-forward push rejection (another machine pushed between our fetch
 * and push) must self-heal with ONE bounded fetch+rebase+push retry in both
 * syncMemoryNow and the detached background sync script. Other push errors
 * (auth/network) must NOT retry. Deterministic simulation via a PATH-shadowing
 * git wrapper that rejects the first push with real rejection stderr.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureMemoryGitIgnore, readMemorySyncStamp, syncMemoryNow, triggerBackgroundMemorySync } from "../../extensions/memory-sync.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

function makeFixture(root: string) {
	const origin = join(root, "origin.git");
	const homeA = join(root, "a");
	const homeB = join(root, "b");
	const g = (cwd: string, ...args: string[]) =>
		execFileSync(REAL_GIT, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	mkdirSync(origin, { recursive: true });
	g(origin, "init", "-q", "--bare", "-b", "main");
	mkdirSync(join(homeA, "memories", "proj-1"), { recursive: true });
	g(homeA, "init", "-q", "-b", "main");
	g(homeA, "config", "user.email", "t@t");
	g(homeA, "config", "user.name", "t");
	writeFileSync(join(homeA, "memories", "proj-1", "a.md"), "---\nid: a\n---\n# a\n");
	g(homeA, "add", "-A");
	g(homeA, "commit", "-qm", "seed");
	g(homeA, "remote", "add", "origin", origin);
	g(homeA, "push", "-q", "-u", "origin", "main");
	g(root, "clone", "-q", origin, homeB);
	g(homeB, "config", "user.email", "t@t");
	g(homeB, "config", "user.name", "t");
	return { origin, homeA, homeB, g };
}

/** PATH-shadowing git: logs every push attempt, rejects the FIRST push with the given stderr. */
function installGitWrapper(root: string, stderrLines: string[]) {
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const attempts = join(root, "push-attempts");
	const marker = join(root, "rejected-once");
	const script = [
		"#!/bin/sh",
		'for a in "$@"; do',
		'  if [ "$a" = "push" ]; then',
		'    echo push >> "' + attempts + '"',
		'    if [ ! -f "' + marker + '" ]; then',
		'      : > "' + marker + '"',
		"      printf '%s\\n' " + stderrLines.map((l) => "'" + l.replace(/'/g, "'\\''") + "'").join(" ") + " >&2",
		"      exit 1",
		"    fi",
		"  fi",
		"done",
		'exec "' + REAL_GIT + '" "$@"',
		"",
	].join("\n");
	writeFileSync(join(binDir, "git"), script);
	chmodSync(join(binDir, "git"), 0o755);
	return { binDir, attempts, marker };
}

const countAttempts = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0);

describe("v6.22 non-fast-forward push race: one bounded retry, no retry on other errors", () => {
	it("syncMemoryNow recovers from a first-push non-fast-forward rejection with exactly one retry", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-race-fg-"));
		const oldPath = process.env.PATH;
		try {
			const { origin, homeB, g } = makeFixture(root);
			writeFileSync(join(homeB, "memories", "proj-1", "race.md"), "---\nid: race\n---\n# local write\n");
			const w = installGitWrapper(root, [
				"To github.com:fake/pi-memory-private.git",
				" ! [rejected]        HEAD -> main (non-fast-forward)",
				"error: failed to push some refs to 'github.com:fake/pi-memory-private.git'",
			]);
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed, "retry push must succeed");
			assert.ok(res.pulled, "retry rebase counts as pulled");
			assert.equal(countAttempts(w.attempts), 2, "exactly one bounded retry");
			assert.ok(g(origin, "ls-tree", "-r", "--name-only", "main").includes("memories/proj-1/race.md"));
			const stamp = readMemorySyncStamp(homeB);
			assert.ok(stamp?.ok);
			assert.ok(!existsSync(join(homeB, ".sync.err")), "success clears .sync.err");
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push script self-heals a non-fast-forward rejection (stamp ok, pushed)", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-race-bg-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { origin, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB); // production stores always have .gitignore; bg script adds it by pathspec
			writeFileSync(join(homeB, "memories", "proj-1", "bgrace.md"), "---\nid: bgrace\n---\n# bg write\n");
			const w = installGitWrapper(root, [
				"To github.com:fake/pi-memory-private.git",
				" ! [rejected]        HEAD -> main (non-fast-forward)",
				"error: failed to push some refs to 'origin'",
			]);
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB), "background sync must spawn");
			const deadline = Date.now() + 8000;
			let stamp = readMemorySyncStamp(homeB);
			while (Date.now() < deadline && !(stamp && stamp.pushed)) {
				spawnSync("sleep", ["0.05"]);
				stamp = readMemorySyncStamp(homeB);
			}
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp must be written");
			assert.ok(stamp!.ok, "stamp ok after retry; err=" + (stamp!.error ?? ""));
			assert.ok(stamp!.pushed);
			assert.equal(countAttempts(w.attempts), 2, "exactly one bounded retry");
			assert.ok(g(origin, "ls-tree", "-r", "--name-only", "main").includes("memories/proj-1/bgrace.md"));
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("non-retryable push errors (auth) fail immediately without a retry", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-race-auth-"));
		const oldPath = process.env.PATH;
		try {
			const { homeB } = makeFixture(root);
			writeFileSync(join(homeB, "memories", "proj-1", "auth.md"), "---\nid: auth\n---\n# x\n");
			const w = installGitWrapper(root, [
				"git@github.com: Permission denied (publickey).",
				"fatal: Could not read from remote repository.",
			]);
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(!res.ok);
			assert.ok(!res.pushed);
			assert.match(res.message, /push failed/);
			assert.equal(countAttempts(w.attempts), 1, "no retry for auth errors");
			const stamp = readMemorySyncStamp(homeB);
			assert.ok(stamp && !stamp.ok);
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
