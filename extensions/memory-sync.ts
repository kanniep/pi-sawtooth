/**
 * Multi-machine git sync for pi-sawtooth native memory store (v6.0).
 *
 * Project folders are keyed by git root-commit SHA8 (<name>-<sha8>), independent
 * of local checkout path across Linux, macOS, Windows, and remote SSH devboxes.
 * Memory files are O_EXCL write-once (YYYYMMDD-HHMMSS-<4hex>.md); concurrent
 * offline writes across N machines merge by pure file-set union with 0 conflicts.
 * Machine-local state/ is excluded via .gitignore.
 */

import { execFileSync, spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStoreHome } from "./memory-store.ts";

const GITIGNORE_LINES = [
	"# Machine-local ephemeral caches & sync metadata",
	"/state/",
	"/.sync.lock/",
	"/.sync.log",
	"/.sync.stamp",
	"/.sync.err",
	"*.tmp",
];

const PULL_COOLDOWN_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 45 * 1000;

export interface MemorySyncStamp {
	ts: number;
	ok: boolean;
	mode?: "pull" | "push" | "manual";
	committed?: number;
	pulled?: boolean;
	pushed?: boolean;
	error?: string | null;
}

export interface MemorySyncStatus {
	home: string;
	storeExists: boolean;
	gitInitialized: boolean;
	remote: string | null;
	branch: string | null;
	dirtyCount: number;
	ahead: number;
	behind: number;
	lastSyncAt: number | null;
	lastSyncOk?: boolean | null;
	lastError?: string | null;
}

export interface MemorySyncResult {
	ok: boolean;
	home: string;
	committed: number;
	pulled: boolean;
	pushed: boolean;
	remote: string | null;
	message: string;
}

function nonInteractiveEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=5",
	};
}

function runGit(cwd: string, args: string[], timeout = 15_000): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
			encoding: "utf8",
			env: nonInteractiveEnv(),
			stdio: ["ignore", "pipe", "pipe"],
			timeout,
		}).trim();
		return { ok: true, stdout, stderr: "" };
	} catch (err) {
		const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
		return {
			ok: false,
			stdout: String(e.stdout ?? "").trim(),
			stderr: String(e.stderr ?? e.message ?? "").trim(),
		};
	}
}

export function ensureMemoryGitIgnore(home = memoryStoreHome()): void {
	mkdirSync(join(home, "memories"), { recursive: true });
	const p = join(home, ".gitignore");
	const existing = existsSync(p) ? readFileSync(p, "utf8") : "";
	const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
	const missing = GITIGNORE_LINES.filter((l) => !l.startsWith("#") && !present.has(l));
	if (!existsSync(p) || missing.length > 0) {
		const next =
			existing.trim().length > 0
				? existing.trimEnd() + "\n" + missing.join("\n") + "\n"
				: GITIGNORE_LINES.join("\n") + "\n";
		writeFileSync(p, next, "utf8");
	}
}

function ensureLocalGitIdentity(home: string): void {
	if (!runGit(home, ["config", "--get", "user.email"]).stdout) {
		runGit(home, ["config", "user.email", "sawtooth-memory@" + (hostname() || "localhost")]);
	}
	if (!runGit(home, ["config", "--get", "user.name"]).stdout) {
		runGit(home, ["config", "user.name", "pi-sawtooth (" + (hostname() || "local") + ")"]);
	}
}

function acquireSyncLock(home: string): (() => void) | null {
	const lockDir = join(home, ".sync.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			mkdirSync(lockDir);
			return () => {
				try { rmdirSync(lockDir); } catch { /* best effort */ }
			};
		} catch {
			try {
				const st = statSync(lockDir);
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					rmSync(lockDir, { recursive: true, force: true });
					continue;
				}
			} catch {
				continue;
			}
			return null;
		}
	}
	return null;
}

function writeSyncStamp(home: string, summary: Record<string, unknown>): void {
	try {
		writeFileSync(join(home, ".sync.stamp"), JSON.stringify({ ts: Date.now(), ...summary }) + "\n", "utf8");
		if (summary.ok === true) rmSync(join(home, ".sync.err"), { force: true });
	} catch {
		/* non-fatal */
	}
}

export function readMemorySyncStamp(home = memoryStoreHome()): MemorySyncStamp | null {
	const stampPath = join(home, ".sync.stamp");
	if (!existsSync(stampPath)) return null;
	try {
		const raw = readFileSync(stampPath, "utf8").trim();
		if (!raw) return null;
		let errText: string | null = null;
		const errPath = join(home, ".sync.err");
		if (existsSync(errPath)) {
			try {
				const e = readFileSync(errPath, "utf8").replace(/[\r\n\t]+/g, " ").trim();
				if (e) errText = e.slice(0, 240);
			} catch { /* ignore */ }
		}
		if (raw.startsWith("{")) {
			const parsed = JSON.parse(raw) as Partial<MemorySyncStamp>;
			const ok = parsed.ok !== false;
			return {
				ts: typeof parsed.ts === "number" ? parsed.ts : statSync(stampPath).mtimeMs,
				ok,
				mode: parsed.mode,
				committed: typeof parsed.committed === "number" ? parsed.committed : undefined,
				pulled: Boolean(parsed.pulled),
				pushed: Boolean(parsed.pushed),
				error: ok ? null : (typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : errText),
			};
		}
		const epochSec = Number.parseInt(raw, 10);
		const ts = Number.isFinite(epochSec) && epochSec > 0 ? epochSec * 1000 : statSync(stampPath).mtimeMs;
		return { ts, ok: !errText, error: errText };
	} catch {
		return null;
	}
}

export function getMemorySyncStatus(home = memoryStoreHome()): MemorySyncStatus {
	const storeExists = existsSync(home);
	const gitInitialized = storeExists && existsSync(join(home, ".git"));
	if (!gitInitialized) {
		return { home, storeExists, gitInitialized: false, remote: null, branch: null, dirtyCount: 0, ahead: 0, behind: 0, lastSyncAt: null };
	}
	const remoteRes = runGit(home, ["remote", "get-url", "origin"]);
	const remote = remoteRes.ok && remoteRes.stdout ? remoteRes.stdout : null;
	const branchRes = runGit(home, ["symbolic-ref", "--short", "HEAD"]);
	const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : null;
	const dirtyRes = runGit(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
	const dirtyCount = dirtyRes.ok && dirtyRes.stdout ? dirtyRes.stdout.split("\n").filter(Boolean).length : 0;
	let ahead = 0;
	let behind = 0;
	const ab = runGit(home, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
	if (ab.ok && ab.stdout) {
		const [a, b] = ab.stdout.split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
		ahead = a ?? 0;
		behind = b ?? 0;
	}
	let lastSyncAt: number | null = null;
	for (const p of [join(home, ".sync.stamp"), join(home, ".git", "FETCH_HEAD")]) {
		try {
			const m = statSync(p).mtimeMs;
			if (lastSyncAt === null || m > lastSyncAt) lastSyncAt = m;
		} catch { /* ignore */ }
	}
	const stamp = readMemorySyncStamp(home);
	return { home, storeExists, gitInitialized, remote, branch, dirtyCount, ahead, behind, lastSyncAt, lastSyncOk: stamp ? stamp.ok : null, lastError: stamp?.error ?? null };
}

export function initMemoryGitSync(remoteUrl?: string, home = memoryStoreHome()): MemorySyncResult {
	mkdirSync(join(home, "memories"), { recursive: true });
	const trimmedRemote = remoteUrl?.trim() || undefined;
	if (!existsSync(join(home, ".git"))) {
		if (trimmedRemote) {
			const tmp = mkdtempSync(join(tmpdir(), "saw-mem-clone-"));
			try {
				const cloneRes = runGit(tmp, ["clone", "--quiet", trimmedRemote, "repo"], 20_000);
				const clonedRepo = join(tmp, "repo");
				if (cloneRes.ok && existsSync(join(clonedRepo, ".git"))) {
					cpSync(join(clonedRepo, ".git"), join(home, ".git"), { recursive: true });
					if (existsSync(join(clonedRepo, "memories"))) {
						cpSync(join(clonedRepo, "memories"), join(home, "memories"), { recursive: true, force: false, errorOnExist: false });
					}
				}
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		}
		if (!existsSync(join(home, ".git"))) {
			const initMain = runGit(home, ["init", "-q", "-b", "main"]);
			if (!initMain.ok) {
				runGit(home, ["init", "-q"]);
				runGit(home, ["symbolic-ref", "HEAD", "refs/heads/main"]);
			}
		}
	}
	ensureLocalGitIdentity(home);
	ensureMemoryGitIgnore(home);
	if (trimmedRemote) {
		const cur = runGit(home, ["remote", "get-url", "origin"]);
		if (cur.ok && cur.stdout) {
			if (cur.stdout !== trimmedRemote) runGit(home, ["remote", "set-url", "origin", trimmedRemote]);
		} else {
			runGit(home, ["remote", "add", "origin", trimmedRemote]);
		}
	}
	return syncMemoryNow(home);
}

/**
 * v6.4 rewrite-safe reconciliation: when local and remote share no merge-base
 * (remote history was rewritten / force-pushed), adopt remote as the new base:
 *  - paths in LOCAL history but absent from remote HEAD: respect the deletion (no resurrection);
 *  - paths present in remote HEAD but missing locally: restore from remote;
 *  - truly local-only paths (in neither history) and local edits: preserved (ours semantics).
 * Recommit preserved local content on top so the next push fast-forwards. Zero manual steps.
 */
function adoptRewrittenRemote(home: string, remoteBranch: string, preserve: ReadonlySet<string>): { ok: boolean; recomitted: number } {
	const everRes = runGit(home, ["log", "--pretty=", "--name-only", "HEAD"]);
	const headRes = runGit(home, ["ls-tree", "-r", "--name-only", "origin/" + remoteBranch]);
	if (!everRes.ok || !headRes.ok) return { ok: false, recomitted: 0 };
	const localEver = new Set(everRes.stdout.split("\n").filter(Boolean));
	const remoteHead = new Set(headRes.stdout.split("\n").filter(Boolean));
	if (!runGit(home, ["reset", "--mixed", "origin/" + remoteBranch]).ok) return { ok: false, recomitted: 0 };
	const st = runGit(home, ["status", "--porcelain", "--", "memories", ".gitignore"]);
	for (const line of (st.stdout || "").split("\n").filter(Boolean)) {
		const code = line.slice(0, 2);
		const p = line.slice(3).replace(/^"|"$/g, "");
		if (code.includes("D") && remoteHead.has(p)) {
			runGit(home, ["checkout", "--", p]);
		} else if (code === "??") {
			// tracked in local history but gone from remote HEAD => remote deleted/purged it.
			const deletedOnRemote = p.endsWith("/")
				? Array.from(localEver).some((x) => x.startsWith(p) && !preserve.has(x))
				: localEver.has(p) && !preserve.has(p);
			if (deletedOnRemote) rmSync(join(home, p), { recursive: true, force: true });
		}
	}
	runGit(home, ["add", "-A", "memories"]);
	const st2 = runGit(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
	const lines = st2.ok && st2.stdout ? st2.stdout.split("\n").filter(Boolean) : [];
	if (lines.length === 0) return { ok: true, recomitted: 0 };
	const host = (hostname() || "local").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 32) || "local";
	const cm = runGit(home, ["commit", "-q", "-m", "mem-sync(" + host + "): reconcile after remote history rewrite (" + lines.length + " local file(s))"]);
	return { ok: cm.ok, recomitted: cm.ok ? lines.length : 0 };
}

/**
 * v6.28.3: push-race rejections worth retrying — non-fast-forward (another
 * machine pushed between fetch and push) AND GitHub's concurrent ref-lock
 * rejection ("cannot lock ref ... is at ... but expected ...", "stale info",
 * "failed to lock") seen when a whole fleet reloads at once. Auth/network/hook
 * errors are NOT retryable. Shared by the fg regex and the bg grep -Ei.
 */
export const PUSH_RACE_PATTERN = "non-fast-forward|fetch first|cannot lock ref|stale info|failed to lock";
const PUSH_RACE_RE = new RegExp(PUSH_RACE_PATTERN, "i");
const PUSH_RETRIES = 2;

/**
 * v6.28.2: on multi-agent hosts another live agent may archive/edit tracked
 * memory files while our fetch/push is in flight. Commit newly-arrived
 * .gitignore/memories changes before rebasing so rebase never aborts with
 * "cannot rebase: You have unstaged changes"; --autostash covers anything
 * still in flight at rebase time.
 */
function commitConcurrentHostChanges(home: string): void {
	runGit(home, ["add", ".gitignore"]);
	if (existsSync(join(home, "memories"))) runGit(home, ["add", "-A", "memories"]);
	const st = runGit(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
	if (st.ok && st.stdout) runGit(home, ["commit", "-q", "-m", "mem-sync: concurrent host change(s)"]);
}

export function syncMemoryNow(home = memoryStoreHome()): MemorySyncResult {
	if (!existsSync(home) || !existsSync(join(home, ".git"))) {
		return { ok: false, home, committed: 0, pulled: false, pushed: false, remote: null, message: "memory git sync not initialized at " + home + " (run /memory init <git-remote-url>)" };
	}
	const release = acquireSyncLock(home);
	if (!release) {
		return { ok: true, home, committed: 0, pulled: false, pushed: false, remote: null, message: "sync already in progress in another session" };
	}
	try {
		ensureLocalGitIdentity(home);
		ensureMemoryGitIgnore(home);
		runGit(home, ["add", ".gitignore"]);
		if (existsSync(join(home, "memories"))) runGit(home, ["add", "-A", "memories"]);
		const status = runGit(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
		const changedLines = status.ok && status.stdout ? status.stdout.split("\n").filter(Boolean) : [];
		let committed = 0;
		if (changedLines.length > 0) {
			const host = (hostname() || "local").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 32) || "local";
			const cm = runGit(home, ["commit", "-q", "-m", "mem-sync(" + host + "): " + changedLines.length + " change(s)"]);
			if (cm.ok) committed = changedLines.length;
		}
		if (!runGit(home, ["rev-parse", "--verify", "HEAD"]).ok) {
			runGit(home, ["commit", "-q", "--allow-empty", "-m", "mem-sync: init"]);
		}
		const remoteRes = runGit(home, ["remote", "get-url", "origin"]);
		const remote = remoteRes.ok && remoteRes.stdout ? remoteRes.stdout : null;
		if (!remote) {
			writeSyncStamp(home, { ok: true, mode: "manual", committed, pulled: false, pushed: false });
			return { ok: true, home, committed, pulled: false, pushed: false, remote: null, message: "committed " + committed + " local change(s) (no origin remote configured)" };
		}
		const fetchRes = runGit(home, ["fetch", "--quiet", "origin"], 20_000);
		if (!fetchRes.ok) {
			writeSyncStamp(home, { ok: false, mode: "manual", committed, error: fetchRes.stderr });
			return { ok: false, home, committed, pulled: false, pushed: false, remote, message: "committed " + committed + " locally; fetch failed: " + fetchRes.stderr.slice(0, 160) };
		}
		const branch = runGit(home, ["symbolic-ref", "--short", "HEAD"]).stdout || "main";
		let remoteBranch: string | null = null;
		for (const cand of [branch, "main", "master"]) {
			if (runGit(home, ["rev-parse", "--verify", "refs/remotes/origin/" + cand]).ok) {
				remoteBranch = cand;
				break;
			}
		}
		let pulled = false;
		if (remoteBranch) {
			const mb = runGit(home, ["merge-base", "HEAD", "origin/" + remoteBranch]);
			if (!mb.ok || !mb.stdout) {
				// v6.4: remote history rewritten (no common ancestor) — adopt remote base,
				// preserve local-only content, never resurrect remote-deleted paths.
				const ad = adoptRewrittenRemote(home, remoteBranch, new Set(changedLines.map((l) => l.slice(3).replace(/^"|"$/g, ""))));
				if (!ad.ok) {
					writeSyncStamp(home, { ok: false, mode: "manual", committed, error: "rewrite reconciliation failed" });
					return { ok: false, home, committed, pulled: false, pushed: false, remote, message: "remote history rewritten; reconciliation failed (local content preserved)" };
				}
				committed += ad.recomitted;
				pulled = true;
			} else {
				const behindRes = runGit(home, ["rev-list", "--count", "HEAD..origin/" + remoteBranch]);
				const behindCount = Number.parseInt(behindRes.stdout, 10) || 0;
				if (behindCount > 0) {
					commitConcurrentHostChanges(home);
					const rb = runGit(home, ["rebase", "--autostash", "-X", "ours", "origin/" + remoteBranch]);
					if (!rb.ok) {
						runGit(home, ["rebase", "--abort"]);
						const mg = runGit(home, ["merge", "--no-edit", "--allow-unrelated-histories", "-X", "ours", "origin/" + remoteBranch]);
						if (!mg.ok) {
							runGit(home, ["merge", "--abort"]);
							writeSyncStamp(home, { ok: false, mode: "manual", committed, error: mg.stderr });
							return { ok: false, home, committed, pulled: false, pushed: false, remote, message: "sync merge aborted cleanly: " + mg.stderr.slice(0, 160) };
						}
						ensureMemoryGitIgnore(home);
						const giDirty = runGit(home, ["status", "--porcelain", "--", ".gitignore"]);
						if (giDirty.stdout) {
							runGit(home, ["add", ".gitignore"]);
							runGit(home, ["commit", "-q", "-m", "mem-sync: normalize .gitignore"]);
						}
					}
					pulled = true;
				}
			}
		}
		const targetRef = remoteBranch ?? branch;
		let pushRes = runGit(home, ["push", "--quiet", "-u", "origin", "HEAD:" + targetRef], 20_000);
		// v6.22/v6.28.3: another machine pushed, or a simultaneous fleet reload
		// holds GitHub's ref lock. Up to PUSH_RETRIES bounded fetch + concurrent-
		// commit + rebase --autostash + push retries; 1s settle before retry #2.
		for (let attempt = 1; !pushRes.ok && remoteBranch && attempt <= PUSH_RETRIES && PUSH_RACE_RE.test(pushRes.stderr); attempt++) {
			if (attempt === 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
			if (!runGit(home, ["fetch", "--quiet", "origin"], 20_000).ok) break;
			commitConcurrentHostChanges(home);
			const rb = runGit(home, ["rebase", "--autostash", "-X", "ours", "origin/" + remoteBranch]);
			if (!rb.ok) {
				runGit(home, ["rebase", "--abort"]);
				break;
			}
			pulled = true;
			pushRes = runGit(home, ["push", "--quiet", "-u", "origin", "HEAD:" + targetRef], 20_000);
		}
		if (!pushRes.ok) {
			writeSyncStamp(home, { ok: false, mode: "manual", committed, pulled, error: pushRes.stderr });
			return { ok: false, home, committed, pulled, pushed: false, remote, message: "push failed: " + pushRes.stderr.slice(0, 160) };
		}
		writeSyncStamp(home, { ok: true, mode: "manual", committed, pulled, pushed: true });
		return { ok: true, home, committed, pulled, pushed: true, remote, message: "synced (" + committed + " committed" + (pulled ? ", pulled remote updates" : "") + ", pushed to origin/" + targetRef + ")" };
	} finally {
		release();
	}
}

export function triggerBackgroundMemorySync(mode: "pull" | "push", home = memoryStoreHome()): boolean {
	if (process.env.PI_SAWTOOTH_DISABLE_BG_SYNC === "1") return false;
	if (!existsSync(join(home, ".git"))) return false;
	try {
		const cfg = readFileSync(join(home, ".git", "config"), "utf8");
		if (!cfg.includes('[remote "origin"]')) return false;
	} catch {
		return false;
	}
	if (mode === "pull") {
		try {
			const age = Date.now() - statSync(join(home, ".sync.stamp")).mtimeMs;
			if (age >= 0 && age < PULL_COOLDOWN_MS) return false;
		} catch { /* no stamp yet -> proceed */ }
	}
	if (existsSync(join(home, ".sync.lock"))) {
		try {
			if (Date.now() - statSync(join(home, ".sync.lock")).mtimeMs < LOCK_STALE_MS) return false;
		} catch { /* vanished */ }
	}
	const host = (hostname() || "local").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 32) || "local";
	// v6.22: one bounded fetch+rebase+push retry on non-fast-forward (multi-machine
	// race between fetch and push); other push errors (auth, network) fail as before.
	const pushStep =
		mode === "push"
			? [
					// v6.28.2: a failed initial rebase must not proceed to push.
					'if [ "$OK" = "true" ]; then',
					'if git push --quiet -u origin "HEAD:$BR" >/dev/null 2>.sync.err; then',
					"  PUSHED=true",
					"else",
					// v6.28.3: up to 2 bounded retries on push-race rejections (non-ff AND
					// GitHub concurrent ref-lock); 1s settle before retry #2 so simultaneous
					// fleet reloads converge. Auth/network/hook errors fail fast.
					"  TRY=0",
					"  while [ \"$TRY\" -lt 2 ] && grep -Eiq '" + PUSH_RACE_PATTERN + "' .sync.err 2>/dev/null; do",
					"    TRY=$((TRY+1))",
					'    if [ "$TRY" = 2 ]; then sleep 1; fi',
					'    if git fetch --quiet origin 2>>.sync.err \\',
					'      && { commit_dirty; git -c commit.gpgsign=false rebase --autostash -X ours "origin/$BR" >/dev/null 2>>.sync.err; }; then',
					"      PULLED=true",
					'      if git push --quiet -u origin "HEAD:$BR" >/dev/null 2>.sync.err; then PUSHED=true; break; fi',
					"    else",
					"      git rebase --abort >/dev/null 2>&1 || true",
					"      break",
					"    fi",
					"  done",
					'  if [ "$PUSHED" != "true" ]; then OK=false; fi',
					"fi",
					"fi",
				].join("\n")
			: "";
	const script = [
		'mkdir ".sync.lock" 2>/dev/null || exit 0',
		"trap 'rmdir \".sync.lock\" 2>/dev/null || true' EXIT",
		// v6.28.2: commit concurrent host changes before any rebase (mirrors commitConcurrentHostChanges).
		'commit_dirty() { git -c commit.gpgsign=false add .gitignore memories 2>/dev/null || true; CHG2=$(git status --porcelain -- .gitignore memories 2>/dev/null | wc -l | tr -d " "); if [ "${CHG2:-0}" -gt 0 ]; then git -c commit.gpgsign=false commit -q -m "mem-sync(' + host + '): concurrent" 2>>.sync.err || true; fi; }',
		'OK=true; COMMITTED=0; PULLED=false; PUSHED=false; rm -f .sync.err',
		'git -c commit.gpgsign=false add .gitignore memories 2>/dev/null || true',
		'CHG=$(git status --porcelain -- .gitignore memories 2>/dev/null | wc -l | tr -d " ")',
		'if [ "${CHG:-0}" -gt 0 ]; then',
		'  if git -c commit.gpgsign=false commit -q -m "mem-sync(' + host + '): auto" 2>.sync.err; then COMMITTED="$CHG"; else OK=false; fi',
		"fi",
		'if ! git fetch --quiet origin 2>.sync.err; then',
		'  OK=false',
		'  printf \'{"ts":%s,"ok":false,"mode":"' + mode + '","committed":%s,"pulled":false,"pushed":false}\\n\' "$(date +%s)000" "$COMMITTED" > .sync.stamp',
		"  exit 0",
		"fi",
		'BR=$(git symbolic-ref --short HEAD 2>/dev/null || echo main)',
		'if git rev-parse --verify "refs/remotes/origin/$BR" >/dev/null 2>&1; then',
		'  BEHIND=$(git rev-list --count "HEAD..origin/$BR" 2>/dev/null || echo 0)',
		'  if [ "${BEHIND:-0}" -gt 0 ]; then',
		'    commit_dirty',
		'    if git -c commit.gpgsign=false rebase --autostash -X ours "origin/$BR" >/dev/null 2>.sync.err; then PULLED=true; else git rebase --abort >/dev/null 2>&1 || true; OK=false; fi',
		"  fi",
		"fi",
		pushStep,
		'if [ "$OK" = "true" ]; then rm -f .sync.err; fi',
		'printf \'{"ts":%s,"ok":%s,"mode":"' + mode + '","committed":%s,"pulled":%s,"pushed":%s}\\n\' "$(date +%s)000" "$OK" "$COMMITTED" "$PULLED" "$PUSHED" > .sync.stamp',
	]
		.filter(Boolean)
		.join("\n");

	try {
		const child = spawn("sh", ["-c", script], { cwd: home, detached: true, stdio: "ignore", env: nonInteractiveEnv() });
		child.unref();
		return true;
	} catch {
		return false;
	}
}
