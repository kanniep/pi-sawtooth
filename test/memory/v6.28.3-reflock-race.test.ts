/**
 * v6.28.3 GitHub concurrent ref-lock push race (observed live on pizza during
 * a multi-host fleet /reload): "! [remote rejected] HEAD -> main (cannot lock
 * ref 'refs/heads/main': is at ... but expected ...)". Retryable alongside
 * non-fast-forward; up to 2 bounded fetch+commit+rebase --autostash+push
 * retries (1s settle before retry #2). Auth/permission errors fail fast.
 * Deterministic simulation via a PATH-shadowing git wrapper rejecting the
 * first N pushes with real rejection stderr.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureMemoryGitIgnore, readMemorySyncStamp, syncMemoryNow, triggerBackgroundMemorySync } from "../../extensions/memory-sync.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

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
	writeFileSync(join(homeA, "memories", "proj-1", "a.md"), "# a\n");
	g(homeA, "add", "-A");
	g(homeA, "commit", "-qm", "seed");
	g(homeA, "remote", "add", "origin", origin);
	g(homeA, "push", "-q", "-u", "origin", "main");
	g(root, "clone", "-q", origin, homeB);
	g(homeB, "config", "user.email", "t@t");
	g(homeB, "config", "user.name", "t");
	return { origin, homeA, homeB, g };
}

/** homeA diverges for real so the retry rebase has work to do. */
const divergeCmd = (homeA: string) =>
	"printf '# remote2\n' > " + shq(join(homeA, "memories", "proj-1", "remote2.md")) +
	"; " + shq(REAL_GIT) + " -C " + shq(homeA) + " add -A; " + shq(REAL_GIT) + " -C " + shq(homeA) + " commit -qm remote2; " +
	shq(REAL_GIT) + " -C " + shq(homeA) + " pull --rebase -q origin main; " + shq(REAL_GIT) + " -C " + shq(homeA) + " push -q origin main";

function installRejectWrapper(root: string, rejectCount: number, stderrLines: string[], firstPushCmd?: string) {
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const attempts = join(root, "push-attempts");
	const lines = [
		"#!/bin/sh",
		'for a in "$@"; do',
		'  if [ "$a" = push ]; then',
		"    echo push >> " + shq(attempts),
		"    N=$(wc -l < " + shq(attempts) + ' | tr -d " ")',
		'    if [ "$N" -le ' + rejectCount + " ]; then",
		'      if [ "$N" = 1 ]; then sh -c ' + shq(firstPushCmd ?? "true") + "; fi",
		"      printf '%s\n' " + stderrLines.map((l) => shq(l)).join(" ") + " >&2",
		"      exit 1",
		"    fi",
		"    break",
		"  fi",
		"done",
		"exec " + shq(REAL_GIT) + ' "$@"',
		"",
	];
	writeFileSync(join(binDir, "git"), lines.join("\n"));
	chmodSync(join(binDir, "git"), 0o755);
	return { binDir, attempts };
}

const countAttempts = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0);
const REF_LOCK = [
	"To github.com:kanniep/pi-memory-private.git",
	" ! [remote rejected] HEAD -> main (cannot lock ref 'refs/heads/main': is at c552cb6 but expected 9054c2d)",
	"error: failed to push some refs to 'github.com:kanniep/pi-memory-private.git'",
];

function waitStamp(homeB: string) {
	const deadline = Date.now() + 10000;
	let stamp = readMemorySyncStamp(homeB);
	while (Date.now() < deadline && !(stamp && (stamp.pushed || !stamp.ok))) {
		spawnSync("sleep", ["0.05"]);
		stamp = readMemorySyncStamp(homeB);
	}
	return stamp;
}

function prep(root: string) {
	const f = makeFixture(root);
	ensureMemoryGitIgnore(f.homeB);
	f.g(f.homeB, "add", "-A");
	f.g(f.homeB, "commit", "-qm", "gitignore");
	f.g(f.homeB, "push", "-q", "origin", "main");
	writeFileSync(join(f.homeB, "memories", "proj-1", "local.md"), "# local\n");
	return f;
}

describe("v6.28.3 GitHub ref-lock push race: bounded retries, auth fails fast", () => {
	it("syncMemoryNow recovers from a cannot-lock-ref rejection with one retry", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-reflock-fg-"));
		const oldPath = process.env.PATH;
		try {
			const { homeA, homeB, g } = prep(root);
			const w = installRejectWrapper(root, 1, REF_LOCK, divergeCmd(homeA));
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed && res.pulled);
			assert.equal(countAttempts(w.attempts), 2);
			const tree = g(homeB, "ls-tree", "-r", "--name-only", "origin/main");
			assert.ok(tree.includes("memories/proj-1/local.md"));
			assert.ok(tree.includes("memories/proj-1/remote2.md"));
			assert.ok(readMemorySyncStamp(homeB)?.ok);
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push recovers from a cannot-lock-ref rejection (stamp ok, pushed)", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-reflock-bg-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { homeA, homeB, g } = prep(root);
			const w = installRejectWrapper(root, 1, REF_LOCK, divergeCmd(homeA));
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB));
			const stamp = waitStamp(homeB);
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp written");
			assert.ok(stamp!.ok, "err=" + (stamp!.error ?? ""));
			assert.ok(stamp!.pushed);
			assert.equal(countAttempts(w.attempts), 2);
			assert.ok(g(homeB, "ls-tree", "-r", "--name-only", "origin/main").includes("memories/proj-1/local.md"));
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("syncMemoryNow survives TWO ref-lock rejections (retry cap 2, succeeds on 3rd push)", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-reflock-fg2-"));
		const oldPath = process.env.PATH;
		try {
			const { homeA, homeB } = prep(root);
			const w = installRejectWrapper(root, 2, REF_LOCK, divergeCmd(homeA));
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed);
			assert.equal(countAttempts(w.attempts), 3, "initial + 2 bounded retries");
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push survives TWO ref-lock rejections (1s settle, succeeds on 3rd push)", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-reflock-bg2-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { homeA, homeB } = prep(root);
			const w = installRejectWrapper(root, 2, REF_LOCK, divergeCmd(homeA));
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB));
			const stamp = waitStamp(homeB);
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp written");
			assert.ok(stamp!.ok, "err=" + (stamp!.error ?? ""));
			assert.ok(stamp!.pushed);
			assert.equal(countAttempts(w.attempts), 3, "initial + 2 bounded retries");
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("auth/permission rejections still fail fast with no retry", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-reflock-auth-"));
		const oldPath = process.env.PATH;
		try {
			const { homeB } = prep(root);
			const w = installRejectWrapper(root, 99, [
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
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stale-info and failed-to-lock variants are retryable too", () => {
		for (const variant of [
			[" ! [remote rejected] HEAD -> main (stale info)"],
			["error: failed to lock ref 'refs/heads/main'"],
		]) {
			const root = mkdtempSync(join(tmpdir(), "saw-reflock-var-"));
			const oldPath = process.env.PATH;
			try {
				const { homeB, g } = prep(root);
				const w = installRejectWrapper(root, 1, variant);
				process.env.PATH = w.binDir + ":" + oldPath;
				const res = syncMemoryNow(homeB);
				process.env.PATH = oldPath;
				assert.ok(res.ok, variant[0] + ": " + res.message);
				assert.ok(res.pushed);
				assert.equal(countAttempts(w.attempts), 2);
				assert.ok(g(homeB, "ls-tree", "-r", "--name-only", "origin/main").includes("memories/proj-1/local.md"));
			} finally {
				process.env.PATH = oldPath;
				rmSync(root, { recursive: true, force: true });
			}
		}
	});
});
