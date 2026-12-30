/**
 * v6.28.2 multi-agent host race (observed live on pizza):
 * While a sync is mid-network (fetch/push), another live agent on the SAME
 * host archives (deletes) or edits tracked memory files, leaving unstaged
 * changes. The old rebase aborted with "cannot rebase: You have unstaged
 * changes". Fix: commit newly-arrived .gitignore/memories changes before
 * every rebase + --autostash, and gate the bg pushStep on OK=true so a failed
 * initial rebase never proceeds to push. Deterministic simulation via a
 * PATH-shadowing git wrapper that performs the concurrent mutation during
 * the Nth fetch (and can reject the first push / fail the first rebase).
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
	writeFileSync(join(homeA, "memories", "proj-1", "keep.md"), "---\nid: keep\n---\n# keep\n");
	g(homeA, "add", "-A");
	g(homeA, "commit", "-qm", "seed");
	g(homeA, "remote", "add", "origin", origin);
	g(homeA, "push", "-q", "-u", "origin", "main");
	g(root, "clone", "-q", origin, homeB);
	g(homeB, "config", "user.email", "t@t");
	g(homeB, "config", "user.name", "t");
	return { origin, homeA, homeB, g };
}

const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/** Concurrent agent: archive a tracked file, edit another, touch .gitignore — all unstaged. */
const mutateCmd = (homeB: string) =>
	"rm -f " + shq(join(homeB, "memories", "proj-1", "a.md")) +
	"; printf 'concurrent edit\n' >> " + shq(join(homeB, "memories", "proj-1", "keep.md")) +
	"; printf '# concurrent\n' >> " + shq(join(homeB, ".gitignore"));

interface RaceOpts {
	fetchFireOn?: number; // which fetch triggers the concurrent mutation (default 1)
	mutate?: string;
	rejectFirstPush?: boolean;
	firstPushCmd?: string; // runs before the first push is rejected (e.g. homeA diverges)
	failFirstRebase?: boolean;
}

function installRaceWrapper(root: string, o: RaceOpts) {
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const attempts = join(root, "push-attempts");
	const fetchLog = join(root, "fetch-log");
	const pushMarker = join(root, "push-rejected-once");
	const rbMarker = join(root, "rebase-failed-once");
	const fireOn = String(o.fetchFireOn ?? 1);
	const lines = [
		"#!/bin/sh",
		'CMD=""',
		'for a in "$@"; do',
		'  case "$a" in fetch|push|rebase) CMD="$a"; break;; esac',
		"done",
		'if [ "$CMD" = fetch ]; then',
		'  echo f >> ' + shq(fetchLog),
		'  N=$(wc -l < ' + shq(fetchLog) + ' | tr -d " ")',
		'  if [ "$N" = ' + fireOn + " ]; then sh -c " + shq(o.mutate ?? "true") + "; fi",
		"fi",
		'if [ "$CMD" = push ]; then',
		'  echo push >> ' + shq(attempts),
	];
	if (o.rejectFirstPush) {
		lines.push(
			'  if [ ! -f ' + shq(pushMarker) + " ]; then",
			"    : > " + shq(pushMarker),
			"    sh -c " + shq(o.firstPushCmd ?? "true"),
			"    printf '%s\n' ' ! [rejected]        HEAD -> main (non-fast-forward)' 'error: failed to push some refs' >&2",
			"    exit 1",
			"  fi",
		);
	}
	lines.push("fi");
	if (o.failFirstRebase) {
		lines.push(
			'if [ "$CMD" = rebase ]; then',
			'  case " $* " in *" -X "*)',
			"    if [ ! -f " + shq(rbMarker) + " ]; then",
			"      : > " + shq(rbMarker),
			"      echo 'error: simulated rebase failure' >&2",
			"      exit 1",
			"    fi;;",
			"  esac",
			"fi",
		);
	}
	lines.push('exec ' + shq(REAL_GIT) + ' "$@"', "");
	writeFileSync(join(binDir, "git"), lines.join("\n"));
	chmodSync(join(binDir, "git"), 0o755);
	return { binDir, attempts };
}

const countAttempts = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0);
const remoteTree = (g: (cwd: string, ...a: string[]) => string, homeB: string) => g(homeB, "ls-tree", "-r", "--name-only", "origin/main");

/** homeA may be behind homeB's gitignore push — rebase before pushing. */
function pushA(g: (cwd: string, ...a: string[]) => string, homeA: string, msg: string) {
	g(homeA, "add", "-A");
	g(homeA, "commit", "-qm", msg);
	g(homeA, "pull", "--rebase", "-q", "origin", "main");
	g(homeA, "push", "-q", "origin", "main");
}

function assertNoLoss(g: (cwd: string, ...a: string[]) => string, homeB: string, localFile: string, remoteFile: string) {
	const tree = remoteTree(g, homeB);
	assert.ok(tree.includes("memories/proj-1/" + localFile), "local content pushed");
	assert.ok(tree.includes("memories/proj-1/" + remoteFile), "remote content preserved");
	assert.ok(tree.includes("memories/proj-1/keep.md"), "concurrently edited file preserved");
	assert.ok(!tree.includes("memories/proj-1/a.md"), "concurrent archive (deletion) honored");
	assert.match(g(homeB, "show", "origin/main:memories/proj-1/keep.md"), /concurrent edit/, "concurrent edit not lost");
	assert.equal(g(homeB, "stash", "list"), "", "nothing stranded in autostash");
	assert.equal(g(homeB, "status", "--porcelain"), "", "worktree clean after sync");
}

function waitStamp(homeB: string, pred: (s: ReturnType<typeof readMemorySyncStamp>) => boolean) {
	const deadline = Date.now() + 8000;
	let stamp = readMemorySyncStamp(homeB);
	while (Date.now() < deadline && !(stamp && pred(stamp))) {
		spawnSync("sleep", ["0.05"]);
		stamp = readMemorySyncStamp(homeB);
	}
	return stamp;
}

describe("v6.28.2 concurrent host mutation during sync: autostash + pre-commit, zero data loss", () => {
	it("syncMemoryNow: unstaged deletion+edit arriving during fetch (BEHIND>0 rebase) recovers", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-host-fg-behind-"));
		const oldPath = process.env.PATH;
		try {
			const { homeA, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB);
			g(homeB, "add", "-A"); g(homeB, "commit", "-qm", "gitignore"); g(homeB, "push", "-q", "origin", "main");
			writeFileSync(join(homeA, "memories", "proj-1", "remote-new.md"), "# remote\n");
			pushA(g, homeA, "remote work");
			writeFileSync(join(homeB, "memories", "proj-1", "local.md"), "# local\n");
			const w = installRaceWrapper(root, { fetchFireOn: 1, mutate: mutateCmd(homeB) });
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed);
			assertNoLoss(g, homeB, "local.md", "remote-new.md");
			assert.ok(readMemorySyncStamp(homeB)?.ok);
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("syncMemoryNow: mutation during retry fetch (non-fast-forward path) recovers with one retry", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-host-fg-retry-"));
		const oldPath = process.env.PATH;
		try {
			const { homeA, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB);
			g(homeB, "add", "-A"); g(homeB, "commit", "-qm", "gitignore"); g(homeB, "push", "-q", "origin", "main");
			writeFileSync(join(homeB, "memories", "proj-1", "local2.md"), "# local2\n");
			const diverge = "printf '# remote2\n' > " + shq(join(homeA, "memories", "proj-1", "remote2.md")) +
				"; " + shq(REAL_GIT) + " -C " + shq(homeA) + " add -A; " + shq(REAL_GIT) + " -C " + shq(homeA) + " commit -qm remote2; " + shq(REAL_GIT) + " -C " + shq(homeA) + " pull --rebase -q origin main; " + shq(REAL_GIT) + " -C " + shq(homeA) + " push -q origin main";
			const w = installRaceWrapper(root, { fetchFireOn: 2, mutate: mutateCmd(homeB), rejectFirstPush: true, firstPushCmd: diverge });
			process.env.PATH = w.binDir + ":" + oldPath;
			const res = syncMemoryNow(homeB);
			process.env.PATH = oldPath;
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed && res.pulled);
			assert.equal(countAttempts(w.attempts), 2, "exactly one bounded retry");
			assertNoLoss(g, homeB, "local2.md", "remote2.md");
		} finally {
			process.env.PATH = oldPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push: mutation during fetch (BEHIND>0) recovers, stamp ok", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-host-bg-behind-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { homeA, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB);
			g(homeB, "add", "-A"); g(homeB, "commit", "-qm", "gitignore"); g(homeB, "push", "-q", "origin", "main");
			writeFileSync(join(homeA, "memories", "proj-1", "remote-new.md"), "# remote\n");
			pushA(g, homeA, "remote work");
			writeFileSync(join(homeB, "memories", "proj-1", "local.md"), "# local\n");
			const w = installRaceWrapper(root, { fetchFireOn: 1, mutate: mutateCmd(homeB) });
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB));
			const stamp = waitStamp(homeB, (s) => !!s!.pushed || !s!.ok);
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp written");
			assert.ok(stamp!.ok, "stamp ok; err=" + (stamp!.error ?? ""));
			assert.ok(stamp!.pushed);
			assertNoLoss(g, homeB, "local.md", "remote-new.md");
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push: mutation during retry fetch (non-fast-forward) recovers, stamp ok", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-host-bg-retry-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { homeA, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB);
			g(homeB, "add", "-A"); g(homeB, "commit", "-qm", "gitignore"); g(homeB, "push", "-q", "origin", "main");
			writeFileSync(join(homeB, "memories", "proj-1", "local2.md"), "# local2\n");
			const diverge = "printf '# remote2\n' > " + shq(join(homeA, "memories", "proj-1", "remote2.md")) +
				"; " + shq(REAL_GIT) + " -C " + shq(homeA) + " add -A; " + shq(REAL_GIT) + " -C " + shq(homeA) + " commit -qm remote2; " + shq(REAL_GIT) + " -C " + shq(homeA) + " pull --rebase -q origin main; " + shq(REAL_GIT) + " -C " + shq(homeA) + " push -q origin main";
			const w = installRaceWrapper(root, { fetchFireOn: 2, mutate: mutateCmd(homeB), rejectFirstPush: true, firstPushCmd: diverge });
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB));
			const stamp = waitStamp(homeB, (s) => !!s!.pushed || !s!.ok);
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp written");
			assert.ok(stamp!.ok, "stamp ok; err=" + (stamp!.error ?? ""));
			assert.ok(stamp!.pushed);
			assert.equal(countAttempts(w.attempts), 2, "exactly one bounded retry");
			assertNoLoss(g, homeB, "local2.md", "remote2.md");
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("background push: failed initial rebase is gated — no push attempt, .sync.err preserved", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-host-bg-gate-"));
		const oldPath = process.env.PATH;
		const oldDisable = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		try {
			delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			const { homeA, homeB, g } = makeFixture(root);
			ensureMemoryGitIgnore(homeB);
			g(homeB, "add", "-A"); g(homeB, "commit", "-qm", "gitignore"); g(homeB, "push", "-q", "origin", "main");
			writeFileSync(join(homeA, "memories", "proj-1", "remote-new.md"), "# remote\n");
			pushA(g, homeA, "remote work");
			writeFileSync(join(homeB, "memories", "proj-1", "local.md"), "# local\n");
			const w = installRaceWrapper(root, { failFirstRebase: true });
			process.env.PATH = w.binDir + ":" + oldPath;
			assert.ok(triggerBackgroundMemorySync("push", homeB));
			const stamp = waitStamp(homeB, (s) => !s!.ok || !!s!.pushed);
			process.env.PATH = oldPath;
			assert.ok(stamp, "stamp written");
			assert.ok(!stamp!.ok, "failed rebase must surface as not-ok");
			assert.ok(!stamp!.pushed);
			assert.equal(countAttempts(w.attempts), 0, "push gated on OK=true");
			const err = readFileSync(join(homeB, ".sync.err"), "utf8");
			assert.match(err, /simulated rebase failure/, ".sync.err not clobbered by a push");
		} finally {
			process.env.PATH = oldPath;
			if (oldDisable === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = oldDisable;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
