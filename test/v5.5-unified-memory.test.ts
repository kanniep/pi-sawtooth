/**
 * v5.5 Unified Memory, Workspace Identity, Lazy Paging & Migration Verification Suite
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	clearRepoIdentityCaches,
	computeFileProvenance,
	lfNormalizeBuffer,
	readGitHeadFast,
	resolveWorkspaceIdentity,
	verifyProvenanceSpecs,
} from "../extensions/repo-identity.ts";
import {
	computeTinyStoreStamp,
	detectStockTinyMemoryExtension,
	factToLedgerEntry,
	loadProjectAndGlobal,
	migrateLegacyProjectContinuity,
	migrateSessionToTinyMemory,
	readTinyHandoff,
	resolveTinySlug,
	saveTinyHandoff,
	saveTinyMemory,
	searchTinyMemories,
	tinyMemoryFaultIn,
	verifyTinyMemory,
	type TinyMemory,
} from "../extensions/memory-bridge.ts";
import { appendLedgerEntries, writeHandoffPacket } from "../extensions/project-ledger.ts";
import { ProjectRecordStore, resolveProjectStorageDir } from "../extensions/project-record.ts";
import { VirtualPagingEngine } from "../extensions/v4-paging.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

describe("v5.5 repo-identity: single-spawn workspace & zero-spawn HEAD", () => {
	it("resolves normal repo, linked worktree, and detached HEAD with persisted repo-roots cache", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-v55-id-"));
		const repo = join(root, "repo");
		const wt = join(root, "wt");
		const tmHome = join(root, "tm-home");
		mkdirSync(repo, { recursive: true });
		try {
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "user.email", "t@t");
			git(repo, "config", "user.name", "t");
			writeFileSync(join(repo, "src.ts"), "export const ALPHA = 1;\r\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
			const head1 = git(repo, "rev-parse", "--short", "HEAD");
			const rootSha = git(repo, "rev-list", "--max-parents=0", "--all").split(/\r?\n/)[0]!;

			clearRepoIdentityCaches();
			const ws1 = resolveWorkspaceIdentity(repo, tmHome);
			assert.equal(ws1.isGit, true);
			assert.equal(ws1.rootSha8s[0], rootSha.slice(0, 8));
			assert.equal(existsSync(join(tmHome, "state", "repo-roots.json")), true, "persists state/repo-roots.json cache");

			// Zero-spawn fast HEAD read
			const fast1 = readGitHeadFast(repo);
			assert.deepEqual(fast1, { branch: "main", head: head1 });

			// Linked worktree shares identical commonGitDir & storage dir & fast HEAD read
			git(repo, "worktree", "add", "-q", "-b", "feat-x", wt);
			clearRepoIdentityCaches();
			const wsWt = resolveWorkspaceIdentity(wt, tmHome);
			assert.equal(wsWt.commonGitDir, ws1.commonGitDir);
			assert.equal(resolveProjectStorageDir(wt), resolveProjectStorageDir(repo));
			assert.equal(wsWt.rootSha8s[0], ws1.rootSha8s[0]);
			const fastWt = readGitHeadFast(wt);
			assert.deepEqual(fastWt, { branch: "feat-x", head: head1 });

			// Detached HEAD
			git(wt, "checkout", "-q", "--detach", "HEAD");
			const fastDetached = readGitHeadFast(wt);
			assert.equal(fastDetached?.branch, "HEAD");
			assert.equal(fastDetached?.head, head1);

			// CRLF normalization + bigint stat-cached provenance (both path#symbol@sha:bytes and extraSymbols)
			const prov = computeFileProvenance(repo, "src.ts#ALPHA");
			const symSpec = `${prov.path}#${prov.symbol}@${prov.sha256_12}:${prov.size}`;
			assert.equal(lfNormalizeBuffer(Buffer.from("a\r\nb\r\n")).toString("utf8"), "a\nb\n");
			assert.equal(verifyProvenanceSpecs([symSpec], repo).status, "VERIFIED-CURRENT");
			writeFileSync(join(repo, "src.ts"), "export const ALPHA = 2;\n");
			assert.equal(verifyProvenanceSpecs([symSpec], repo).status, "MODIFIED-SYMBOL-PRESENT");
			writeFileSync(join(repo, "src.ts"), "export const BETA = 2;\n");
			assert.equal(verifyProvenanceSpecs([symSpec], repo).status, "STALE");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v5.5 unified tinymemory: handoff, archive-on-supersede, CJK search & STALE suppression", () => {
	it("saves/supersedes handoffs as type:session with 0 dream debt and live CURRENT->MOVED freshness", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-v55-ho-"));
		const repo = join(root, "repo");
		const tmHome = join(root, "tm");
		mkdirSync(repo, { recursive: true });
		try {
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "user.email", "t@t");
			git(repo, "config", "user.name", "t");
			writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "c1");
			const h1 = git(repo, "rev-parse", "--short", "HEAD");

			const slug = resolveTinySlug(repo, tmHome)!;
			saveTinyHandoff(slug.slug, slug.name, {
				sessionId: "sess-1",
				state: "First checkpoint",
				repo: { cwd: repo, branch: "main", head: h1, dirtyCount: 0 },
				nextStep: "Step 1",
			}, repo, tmHome);
			saveTinyHandoff(slug.slug, slug.name, {
				sessionId: "sess-2",
				state: "Second checkpoint",
				repo: { cwd: repo, branch: "main", head: h1, dirtyCount: 0 },
				nextStep: "Step 2",
			}, repo, tmHome);

			// Archive-on-supersede -> only 1 active handoff file, old moved to archived/
			const mems = loadProjectAndGlobal(slug.slug, tmHome);
			const activeHandoffs = mems.filter((m) => m.type === "session" && m.tags.includes("handoff"));
			assert.equal(activeHandoffs.length, 1);
			assert.equal(activeHandoffs[0]!.session, "sess-2");
			const archDir = join(tmHome, "memories", slug.slug, "archive");
			assert.equal(existsSync(archDir), true);
			assert.ok(readdirSync(archDir).length >= 1);

			const ho1 = readTinyHandoff(mems, repo);
			assert.equal(ho1.found, true);
			assert.equal(ho1.previousSessionId, "sess-2");
			assert.equal(ho1.repoFreshness, "CURRENT");
			assert.ok(ho1.text.includes("Second checkpoint"));

			// Advance git HEAD -> MOVED
			writeFileSync(join(repo, "a.ts"), "export const x = 2;\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "c2");
			const h2 = git(repo, "rev-parse", "--short", "HEAD");
			const ho2 = readTinyHandoff(mems, repo);
			assert.equal(ho2.repoFreshness, "MOVED");
			assert.equal(ho2.currentGitHead, h2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("suppresses 100% STALE memories in search, matches CJK queries, and prioritizes path-matched fault-in", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-v55-search-"));
		const repo = join(root, "repo");
		const tmHome = join(root, "tm");
		mkdirSync(repo, { recursive: true });
		try {
			writeFileSync(join(repo, "auth.ts"), "export function verifyToken() { return true; }\n");
			writeFileSync(join(repo, "cache.ts"), "export function purgeCache() { return true; }\n");
			const provAuth = computeFileProvenance(repo, "auth.ts#verifyToken");
			const provCache = computeFileProvenance(repo, "cache.ts#purgeCache");
			const slug = resolveTinySlug(repo, tmHome)!;

			saveTinyMemory({
				id: "",
				type: "fact",
				title: "Auth token verification invariant",
				tags: ["sawtooth"],
				created: Date.now(),
				createdRaw: new Date().toISOString(),
				prov: [provAuth.prov],
				body: "Always validate JWT signature in auth.ts before dispatch.",
			}, slug.slug, { home: tmHome });

			saveTinyMemory({
				id: "",
				type: "fact",
				title: "缓存失效策略 cache purge policy",
				tags: ["sawtooth"],
				created: Date.now() - 10,
				createdRaw: new Date(Date.now() - 10).toISOString(),
				prov: [provCache.prov],
				body: "缓存清理必须在写入前执行，避免脏读。",
			}, slug.slug, { home: tmHome });

			// Mutate auth.ts to break verifyToken -> STALE
			writeFileSync(join(repo, "auth.ts"), "export function otherFn() { return false; }\n");
			const mems = loadProjectAndGlobal(slug.slug, tmHome);
			const staleMem = mems.find((m) => m.title.includes("Auth token"))!;
			assert.equal(verifyTinyMemory(staleMem, repo), "STALE");

			// 100% STALE suppression in search
			const staleSearch = searchTinyMemories(mems, repo, "verifyToken JWT signature", 10);
			assert.equal(staleSearch.length, 0, "STALE memories must be 100% suppressed from search");

			// CJK query matches Chinese memory
			const cjkSearch = searchTinyMemories(mems, repo, "缓存 脏读", 5);
			assert.equal(cjkSearch.length, 1);
			assert.ok(cjkSearch[0]!.mem.title.includes("缓存失效策略"));

			// Fault-in suppresses STALE and returns verified path match
			const shown = new Set<string>();
			const faultStale = tinyMemoryFaultIn(mems, repo, ["auth.ts"], shown, 2);
			assert.equal(faultStale.length, 0);
			const faultValid = tinyMemoryFaultIn(mems, repo, ["cache.ts"], shown, 2);
			assert.equal(faultValid.length, 1);
			assert.ok(faultValid[0]!.includes("缓存失效策略"));

			// Warm stamp cache stability
			const s1 = computeTinyStoreStamp(slug.slug, tmHome);
			const s2 = computeTinyStoreStamp(slug.slug, tmHome);
			assert.equal(s1, s2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v5.5 migration & conflict detection & lazy paging", () => {
	it("auto-migrates legacy LEDGER.md + HANDOFF.md idempotently and migrates a session shard", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-v55-mig-"));
		const repo = join(root, "repo");
		const agentDir = join(root, "agent");
		const tmHome = join(root, "tm");
		mkdirSync(repo, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		try {
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "user.email", "t@t");
			git(repo, "config", "user.name", "t");
			writeFileSync(join(repo, "core.ts"), "export const CORE = 1;\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");

			// Seed legacy project dir under isolated agentDir
			const prevAgentEnv = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			const projectDir = resolveProjectStorageDir(repo);
			const store = new ProjectRecordStore(projectDir, "sess-legacy");
			appendLedgerEntries(repo, projectDir, [
				{ kind: "DECISION", files: ["core.ts#CORE"], choice: "Keep CORE constant", why: "ABI stability" },
			]);
			writeHandoffPacket(projectDir, {
				sessionId: "sess-legacy",
				state: "Legacy session state",
				nextStep: "Migrate to v5.5",
			});
			store.upsertDoc({
				docId: "fold:1",
				sessionId: "sess-legacy",
				entryId: 1,
				kind: "fold_summary",
				timestamp: Date.now(),
				files: ["core.ts"],
				snippet: "1) FILES & SYMBOLS\n- core.ts\n2) DECISIONS\n- Verified CORE ABI invariant and fixed cache boundary.\n3) VERIFIED\n- All tests pass.",
			});
			store.flushIfDirty();

			const slug = resolveTinySlug(repo, tmHome)!;
			// Test legacy auto-migration
			const m1 = migrateLegacyProjectContinuity(projectDir, slug, repo, tmHome);
			assert.equal(m1.ledgerMigrated, 1);
			assert.equal(m1.handoffMigrated, true);
			assert.equal(existsSync(join(projectDir, "LEDGER.migrated.md")), true);
			assert.equal(existsSync(join(projectDir, "HANDOFF.migrated.md")), true);
			// Second run is a 0-work no-op
			const m2 = migrateLegacyProjectContinuity(projectDir, slug, repo, tmHome);
			assert.equal(m2.ledgerMigrated, 0);
			assert.equal(m2.handoffMigrated, false);

			// Test session migration (including fold milestones from shard)
			const sm = migrateSessionToTinyMemory({
				sessionId: "sess-legacy",
				agentDir,
				cwd: repo,
				home: tmHome,
			});
			assert.equal(sm.ok, true);
			assert.ok(sm.milestonesSaved >= 1);

			// Verify migrated memories are readable
			const mems = loadProjectAndGlobal(slug.slug, tmHome);
			assert.ok(mems.some((m) => factToLedgerEntry(m)?.choice?.includes("Keep CORE constant")));
			assert.equal(readTinyHandoff(mems, repo).found, true);

			// Conflict detection for stock tinymemory.ts extension
			assert.equal(detectStockTinyMemoryExtension(agentDir), null);
			const extDir = join(agentDir, "extensions");
			mkdirSync(extDir, { recursive: true });
			writeFileSync(join(extDir, "tinymemory.ts"), "// stock extension\n");
			assert.equal(detectStockTinyMemoryExtension(agentDir), join(extDir, "tinymemory.ts"));
			if (prevAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentEnv;
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("VirtualPagingEngine defers checkpoints and avoids disk writes for small non-foldable refs", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-v55-page-"));
		try {
			const pe = new VirtualPagingEngine(root);
			const small = pe.recordAndWrapToolResult({
				toolCallId: "tc-small",
				toolName: "read",
				input: { path: "a.ts" },
				content: [{ type: "text", text: "short output" }],
				deferCheckpoint: true,
			});
			assert.equal(small.refRecord?.foldable, false);

			// Large foldable output also defers write until flushCheckpointIfDirty
			const bigText = Array.from({ length: 120 }, (_, i) => `line ${i + 1}: substantial foldable payload data for virtual paging verification`).join("\n");
			const big = pe.recordAndWrapToolResult({
				toolCallId: "tc-big",
				toolName: "read",
				input: { path: "big.ts" },
				content: [{ type: "text", text: bigText }],
				deferCheckpoint: true,
			});
			assert.equal(big.refRecord?.foldable, true);
			// Zero checkpoint or ref files written mid-turn!
			assert.equal(existsSync(join(root, "v4-paging.json")), false);
			assert.equal(existsSync(join(root, "refs", "obs_001.txt")), false);
			assert.equal(existsSync(join(root, "refs", "obs_002.txt")), false);

			// Yet pageInAndPin works immediately from memory for non-foldable ref without ever writing obs_001.txt!
			const rrSmall = pe.pageInAndPin("obs_001");
			assert.equal(rrSmall.found, true);
			assert.ok(rrSmall.text.includes("short output"));
			assert.equal(existsSync(join(root, "refs", "obs_001.txt")), false);

			pe.flushCheckpointIfDirty();
			assert.equal(existsSync(join(root, "v4-paging.json")), true);
			assert.equal(existsSync(join(root, "refs", "obs_002.txt")), true);

			// Reloaded engine can read the persisted foldable ref
			const pe2 = new VirtualPagingEngine(root);
			const rrBig = pe2.pageInAndPin("obs_002", 1, 2);
			assert.equal(rrBig.found, true);
			assert.ok(rrBig.text.includes("line 1: substantial foldable payload data"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
