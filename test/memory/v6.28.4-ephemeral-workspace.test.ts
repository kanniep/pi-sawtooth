/**
 * v6.28.4 ephemeral/temp workspace memory pollution — root-cause fix.
 * 33 dummy memories/project-* dirs (107 files) from /tmp benchmark/smoke runs
 * polluted the persistent store. resolveProjectSlug now returns null for
 * ephemeral cwds targeting a persistent home (temp test homes stay allowed;
 * PI_SAWTOOTH_ALLOW_TMP_MEMORY=1 opts back in). All write/session/handoff/
 * migration/doctor callers must degrade to zero-write no-ops on null slug.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	diagnoseMemoryStore,
	isEphemeralWorkspace,
	loadProjectAndGlobalMemories,
	migrateLegacyProjectContinuity,
	resolveProjectSlug,
	saveHumanMemory,
} from "../../extensions/memory-store.ts";

/** Non-existent, NON-ephemeral absolute path: stands in for a real persistent
 * store (~/.pi/agent/memory). The null-slug guard must return BEFORE any fs
 * access, so these tests never create or touch it. */
const PERSISTENT_HOME = "/sawtooth-v6284-nonexistent-persistent-home";

function tmpRoot(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function gitRepo(dir: string): void {
	mkdirSync(dir, { recursive: true });
	const g = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"] });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@t");
	g("config", "user.name", "t");
	writeFileSync(join(dir, "f.ts"), "export const F = 1;\n");
	g("add", "-A");
	g("commit", "-qm", "seed");
}

describe("v6.28.4 isEphemeralWorkspace: temp roots, segment boundaries, symlinks", () => {
	it("detects /tmp, /private/tmp, /var/folders, /dev/shm and os.tmpdir() children", () => {
		for (const p of [
			"/tmp/foo/project",
			"/private/tmp/bar",
			"/var/folders/xx/yy/T/proj",
			"/dev/shm/proj",
			join(tmpdir(), "child", "proj"),
			"/tmp",
			"/tmp/",
			"/tmp/foo/",
			"/private/tmp",
			"/var/folders",
			"/dev/shm",
		]) {
			assert.equal(isEphemeralWorkspace(p), true, p);
		}
	});

	it("never matches prefix lookalikes or real persistent paths", () => {
		for (const p of [
			"/tmpfoo",
			"/tmpfoo/bar",
			"/tmporary/project",
			"/var/foldersX/yy/T/proj",
			"/dev/shmfoo/proj",
			"/private/tmpfoo",
			"/home/user/project",
			homedir(),
			join(homedir(), ".pi", "agent", "memory"),
			"",
		]) {
			assert.equal(isEphemeralWorkspace(p), false, p);
		}
	});

	it("normalizes symlinks and non-existent path tails via realpath", () => {
		const root = tmpRoot("saw-eph-link-");
		try {
			const real = join(root, "real", "sub");
			mkdirSync(real, { recursive: true });
			const link = join(root, "link");
			symlinkSync(join(root, "real"), link);
			assert.equal(isEphemeralWorkspace(join(link, "sub")), true);
			assert.equal(isEphemeralWorkspace(join(link, "not-created-yet")), true);
			// Deep non-existent tail under a temp root: ancestor walk + re-append.
			assert.equal(isEphemeralWorkspace("/tmp/saw-no-such-dir-xyz/a/b/c"), true);
			assert.equal(isEphemeralWorkspace("/tmpfoo/saw-no-such-dir-xyz/a"), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.28.4 resolveProjectSlug: suppress persistent-store pollution, keep temp homes", () => {
	it("returns null for tmp cwd (non-git AND git) with a persistent home, zero fs writes", () => {
		const root = tmpRoot("saw-eph-slug-");
		try {
			const plain = join(root, "plain");
			mkdirSync(plain, { recursive: true });
			assert.equal(resolveProjectSlug(plain, PERSISTENT_HOME), null);
			const repo = join(root, "repo");
			gitRepo(repo);
			assert.equal(resolveProjectSlug(repo, PERSISTENT_HOME), null);
			assert.equal(resolveProjectSlug("/tmp", PERSISTENT_HOME), null);
			assert.equal(existsSync(PERSISTENT_HOME), false, "guard must not touch the persistent home");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("still resolves for temp test homes (unit-test compatibility)", () => {
		const root = tmpRoot("saw-eph-home-");
		try {
			const home = join(root, "memory");
			const plain = join(root, "project");
			mkdirSync(plain, { recursive: true });
			const s1 = resolveProjectSlug(plain, home);
			assert.ok(s1, "temp home must keep resolving");
			assert.match(s1!.slug, /^project-[0-9a-f]{8}$/);
			const repo = join(root, "repo");
			gitRepo(repo);
			const s2 = resolveProjectSlug(repo, home);
			assert.ok(s2);
			assert.match(s2!.how, /git root-commit/);
			// Non-ephemeral cwd is never over-blocked.
			assert.ok(resolveProjectSlug(process.cwd(), home));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("PI_SAWTOOTH_ALLOW_TMP_MEMORY=1 opts back in", () => {
		const root = tmpRoot("saw-eph-override-");
		const prev = process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY;
		try {
			const plain = join(root, "plain");
			mkdirSync(plain, { recursive: true });
			process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY = "1";
			assert.ok(resolveProjectSlug(plain, PERSISTENT_HOME));
			delete process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY;
			assert.equal(resolveProjectSlug(plain, PERSISTENT_HOME), null);
			assert.equal(existsSync(PERSISTENT_HOME), false);
		} finally {
			if (prev === undefined) delete process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY;
			else process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY = prev;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.28.4 null-slug callers: graceful zero-write no-ops", () => {
	it("saveHumanMemory returns an error result and creates nothing", () => {
		const root = tmpRoot("saw-eph-write-");
		try {
			const res = saveHumanMemory({ text: "bench note", cwd: root, home: PERSISTENT_HOME });
			assert.equal(res.outcome, "error");
			assert.equal(res.slug, "");
			assert.match(res.error ?? "", /slug/i);
			assert.equal(existsSync(PERSISTENT_HOME), false);
			// Positive control: temp home still writes normally.
			const home = join(root, "memory");
			const ok = saveHumanMemory({ text: "bench note", cwd: root, home });
			assert.equal(ok.outcome, "saved");
			assert.ok(ok.slug);
			assert.ok(existsSync(join(home, "memories", ok.slug)));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("migrateLegacyProjectContinuity migrates nothing and renames nothing", () => {
		const root = tmpRoot("saw-eph-mig-");
		try {
			const projectDir = join(root, ".pi");
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(projectDir, "LEDGER.md"), "# Sawtooth Ledger\n\n### [DECISION] id=d1 | src=s1 | ts=2026-12-30\nfiles: a.ts\nchoice: keep x\nwhy: test\n");
			writeFileSync(join(projectDir, "HANDOFF.md"), "# Handoff\nstate: x\n");
			const res = migrateLegacyProjectContinuity(root, projectDir, PERSISTENT_HOME);
			assert.deepEqual(res, { ledgerMigrated: 0, handoffMigrated: false, skippedDuplicates: 0 });
			assert.ok(existsSync(join(projectDir, "LEDGER.md")), "legacy files untouched");
			assert.equal(existsSync(PERSISTENT_HOME), false);
			// Positive control: same fixture migrates into a temp home.
			const home = join(root, "memory");
			const ok = migrateLegacyProjectContinuity(root, projectDir, home);
			assert.ok(ok.ledgerMigrated >= 1, "fixture must be migratable when allowed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("diagnoseMemoryStore reports an empty store without throwing or writing", () => {
		const root = tmpRoot("saw-eph-doc-");
		try {
			const rep = diagnoseMemoryStore(root, PERSISTENT_HOME);
			assert.equal(rep.counts.total, 0);
			assert.equal(existsSync(PERSISTENT_HOME), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("loadProjectAndGlobalMemories is read-only for a missing slug dir", () => {
		const mems = loadProjectAndGlobalMemories("project-deadbeef", PERSISTENT_HOME);
		assert.deepEqual(mems, []);
		assert.equal(existsSync(PERSISTENT_HOME), false);
	});
});
