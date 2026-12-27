/**
 * v6.0 Native Zero-Dependency Memory Engine Verification Suite:
 *  - Fail-closed 12-rule secret scanner + <private>...</private> redaction
 *  - Bi-temporal supersedes: lineage + contradiction radar
 *  - Human-first /memory save, show (L2 read_ref mem:<id>), archive, restore
 *  - Zero-LLM deterministic auditAndPruneMemories (dry-run & --apply + reversible restore)
 *  - IDF-weighted BM25 + state/usage.json utility boost + 100% STALE suppression
 *  - buildRecallBlock & migrateLegacyStoreDir
 *  - Standalone CLI scripts/sawtooth-memory.ts end-to-end
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import sawtoothExtension from "../extensions/index.ts";
import {
	archiveMemoryById,
	auditAndPruneMemories,
	buildRecallBlock,
	findMemoryById,
	formatMemoryDetail,
	loadMemoryUsage,
	loadProjectAndGlobalMemories,
	migrateLegacyStoreDir,
	recordMemoryUsage,
	redactSecrets,
	resolveProjectSlug,
	restoreMemoryById,
	saveHumanMemory,
	saveMemory,
	scanForSecrets,
	searchMemories,
	stripPrivateTags,
	verifyMemory,
} from "../extensions/memory-store.ts";
import { computeFileProvenance } from "../extensions/repo-identity.ts";
import { sanitizeForIndex } from "../extensions/project-record.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function makeWorkspace(): { root: string; repo: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "saw-v6-"));
	const repo = join(root, "repo");
	const home = join(root, "memory");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@t");
	git(repo, "config", "user.name", "t");
	writeFileSync(join(repo, "cache.ts"), "export function cacheKey(k: string) { return k; }\n");
	writeFileSync(join(repo, "auth.ts"), "export function checkAuth(u: string) { return Boolean(u); }\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	return { root, repo, home };
}

describe("v6.0 secret scanner & <private> tag firewall", () => {
	it("detects credentials fail-closed without echoing raw secret values", () => {
		// Construct synthetic test tokens dynamically so static scanners don't trip on source literals.
		const cases: Array<[string, string]> = [
			["aws_access_key", "AKIA" + "IOSFODNN7EXAMPLE"],
			["github_token", "ghp_" + "A".repeat(36)],
			["openai_key", "sk-" + "proj-" + "aB3dE6fG9hJ2kL5mN8pQ1rS4tU7vW0xY"],
			["anthropic_key", "sk-ant-" + "api03-" + "X".repeat(32)],
			["slack_token", "xoxb-" + "12345678901-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx"],
			["private_key_pem", "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nabc"],
			["database_url_creds", "postgres://admin:superSecretPass123@db.internal:5432/prod"],
			["bearer_token", "Authorization: Bearer " + "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig"],
		];
		for (const [expectedRule, payload] of cases) {
			const res = scanForSecrets(payload);
			assert.equal(res.clean, false, `expected ${expectedRule} to be blocked`);
			assert.ok(res.rules.includes(expectedRule), `expected ${expectedRule} in [${res.rules.join(", ")}]`);
			const redacted = redactSecrets(payload);
			assert.ok(redacted.text.includes("[REDACTED:"), `expected redaction for ${expectedRule}`);
		}
		assert.equal(scanForSecrets("choice: use O_EXCL atomic writes\nwhy: zero lock contention").clean, true);
	});

	it("blocks secret saves fail-closed and strips <private>...</private> in memory store & session shards", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const fakePat = "ghp_" + "Z".repeat(36);
			const blocked = saveMemory(
				{
					id: "",
					type: "fact",
					title: "CI token note",
					tags: ["ci"],
					created: Date.now(),
					createdRaw: new Date().toISOString(),
					body: `Use token ${fakePat} for deploy\n`,
				},
				slug.slug,
				{ home },
			);
			assert.equal(blocked.outcome, "blocked_secret");
			assert.ok(blocked.secretRules?.includes("github_token"));
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home).length, 0);

			// <private> blocks stripped cleanly BEFORE persistence & secret scanning
			const clean = stripPrivateTags(`Keep cache TTL 60s <private>secret=${fakePat}</private> in prod.`);
			assert.equal(clean.redactedCount, 1);
			assert.equal(clean.text.includes(fakePat), false);
			assert.ok(clean.text.includes("Keep cache TTL 60s"));

			const saved = saveHumanMemory({
				text: `Cache policy <private>token=${fakePat}</private> stays deterministic`,
				cwd: repo,
				home,
			});
			assert.equal(saved.outcome, "saved");
			const mems = loadProjectAndGlobalMemories(slug.slug, home);
			assert.equal(mems.length, 1);
			assert.equal(mems[0]!.body.includes(fakePat), false);

			// Also stripped inside ProjectRecordStore sanitizeForIndex
			const indexed = sanitizeForIndex("Line 1\n<private>do not index secret</private>\nLine 2", "fold_summary");
			assert.equal(indexed.includes("do not index"), false);
			assert.ok(indexed.includes("Line 1") && indexed.includes("Line 2"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.0 bi-temporal supersedes lineage, contradiction radar & archive/restore", () => {
	it("records supersedes: lineage on same-slot & file-contradiction updates and supports archive/restore", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts#cacheKey");
			const prov = pInfo.symbol ? `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}` : pInfo.prov;

			const r1 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: cache backend redis",
					tags: ["sawtooth"],
					created: Date.now() - 2000,
					createdRaw: new Date(Date.now() - 2000).toISOString(),
					prov: [prov],
					body: "choice: use redis for cache\nwhy: distributed\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(r1.outcome, "saved");

			// Different title, same file+symbol provenance anchor -> contradiction radar archives r1 and sets supersedes!
			const r2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: cache backend in-memory LRU",
					tags: ["sawtooth"],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					prov: [prov],
					body: "choice: use in-memory LRU\nwhy: zero external daemon\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(r2.outcome, "saved");
			assert.ok(r2.archived.includes(r1.id), `expected r1 archived, got ${JSON.stringify(r2)}`);

			const active = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(active.length, 1);
			assert.equal(active[0]!.id, r2.id);
			assert.equal(active[0]!.supersedes, r1.id);

			// Archive & restore r2 by short prefix
			const prefix = r2.id.slice(-8);
			const arch = archiveMemoryById(prefix, slug.slug, home);
			assert.equal(arch.ok, true, arch.message);
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 0);

			// Including archive still finds both
			const withArch = loadProjectAndGlobalMemories(slug.slug, home, true);
			assert.equal(withArch.length, 2);
			assert.ok(findMemoryById(withArch, r2.id).mem?.archived);

			const rest = restoreMemoryById(prefix, slug.slug, home);
			assert.equal(rest.ok, true, rest.message);
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.0 IDF-BM25 + usage utility boost, zero-LLM prune, recall block & legacy store migration", () => {
	it("boosts frequently recalled facts via state/usage.json and prunes stale facts reversibly", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const provCache = computeFileProvenance(repo, "cache.ts#cacheKey").prov;
			const provAuth = computeFileProvenance(repo, "auth.ts#checkAuth").prov;

			const cold = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Cache key formatting rule alpha",
					tags: ["sawtooth"],
					created: Date.now() - 500,
					createdRaw: new Date(Date.now() - 500).toISOString(),
					prov: [provCache],
					body: "Always normalize cache key prefixes cleanly.\n",
				},
				slug.slug,
				{ home },
			);
			const hot = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Cache key formatting rule beta",
					tags: ["sawtooth"],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					prov: [provCache],
					body: "Always normalize cache key prefixes cleanly.\n",
				},
				slug.slug,
				{ home },
			);
			const toGoStale = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Auth helper invariant",
					tags: ["sawtooth"],
					created: Date.now() - 2000,
					createdRaw: new Date(Date.now() - 2000).toISOString(),
					prov: [provAuth],
					body: "checkAuth must validate non-empty string.\n",
				},
				slug.slug,
				{ home },
			);

			// Record usage hits for hot -> must rank above cold on identical query
			for (let i = 0; i < 6; i++) recordMemoryUsage([hot.id], home);
			assert.equal(loadMemoryUsage(home)[hot.id]?.hits, 6);

			const mems = loadProjectAndGlobalMemories(slug.slug, home);
			const hits = searchMemories(mems, repo, "normalize cache key prefixes", 5, { home });
			assert.equal(hits.length, 2);
			assert.equal(hits[0]!.mem.id, hot.id, "frequently recalled fact must rank first");

			// Mutate auth.ts so checkAuth vanishes -> STALE -> prune detects & archives it
			writeFileSync(join(repo, "auth.ts"), "export function replacedFn() { return true; }\n");
			assert.equal(verifyMemory(mems.find((m) => m.id === toGoStale.id)!, repo), "STALE");

			const dry = auditAndPruneMemories(slug.slug, repo, { apply: false, home });
			assert.equal(dry.staleFacts, 1);
			assert.equal(dry.archivedIds.length, 0);

			const applied = auditAndPruneMemories(slug.slug, repo, { apply: true, home });
			assert.deepEqual(applied.archivedIds, [toGoStale.id]);
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 2);

			// Recall block excludes stale and respects budget
			const block = buildRecallBlock(loadProjectAndGlobalMemories(slug.slug, home), repo, { budgetChars: 1000 });
			assert.ok(block.includes("Cache key formatting rule"));
			assert.equal(block.includes("Auth helper invariant"), false);

			// migrateLegacyStoreDir moves legacy store cleanly and is idempotent when already moved
			const newHome = join(root, "migrated-memory");
			const mig1 = migrateLegacyStoreDir(home, newHome);
			assert.equal(mig1.ok, true);
			assert.equal(mig1.moved, true);
			assert.equal(loadProjectAndGlobalMemories(slug.slug, newHome, false).length, 2);
			const mig2 = migrateLegacyStoreDir(home, newHome);
			assert.equal(mig2.ok, true);
			assert.equal(mig2.moved, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.0 L2 read_ref(mem:<id>), /memory commands & standalone CLI", () => {
	it("supports read_ref({id:'mem:<prefix>'}), /memory save/show/archive/restore/prune, and blocks secrets", async () => {
		const { root, repo, home } = makeWorkspace();
		const prevMem = process.env.PI_SAWTOOTH_MEMORY_DIR;
		const prevAgent = process.env.PI_CODING_AGENT_DIR;
		const prevBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		process.env.PI_SAWTOOTH_MEMORY_DIR = home;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";
		try {
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const commands = new Map<string, any>();
			const toolsMap = new Map<string, any>();
			const notifications: Array<{ message: string; level: string }> = [];
			const pi = {
				on(ev: string, fn: (...args: any[]) => any) {
					const list = handlers.get(ev) ?? [];
					list.push(fn);
					handlers.set(ev, list);
					return () => {};
				},
				registerCommand(name: string, opts: any) { commands.set(name, opts); },
				registerTool(def: any) { toolsMap.set(def.name, def); },
				appendEntry() {},
			};
			const ctx = {
				cwd: repo,
				mode: "tui",
				hasUI: true,
				model: { id: "m", provider: "p", api: "anthropic-messages", contextWindow: 200_000 },
				sessionManager: {
					getSessionId: () => "sess-v6",
					getBranch: () => [],
					buildSessionProjection: () => ({ messages: [] }),
				},
				ui: { notify(message: string, level = "info") { notifications.push({ message, level }); } },
			};
			sawtoothExtension(pi as any);
			for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start", reason: "startup" }, ctx);

			// 1) /memory save with file anchor
			await commands.get("memory")!.handler("save --file cache.ts#cacheKey --tags perf Keep cache keys lowercase", ctx);
			const savedNote = notifications.find((n) => n.message.includes("Memory saved:"));
			assert.ok(savedNote, JSON.stringify(notifications));
			const memId = savedNote!.message.match(/Memory saved: (\S+)/)![1]!;

			// 2) L2 drill-down via read_ref({id: "mem:<prefix>"})
			const readRef = toolsMap.get("read_ref")!;
			const detailRes = await readRef.execute("r1", { id: `mem:${memId.slice(-8)}` }, undefined, undefined, ctx);
			assert.equal(detailRes.details.found, true);
			assert.equal(detailRes.details.id, memId);
			assert.ok(detailRes.content[0].text.includes("Keep cache keys lowercase"));
			assert.ok(detailRes.content[0].text.includes("VERIFIED-CURRENT"));

			// 3) Secret blocked via compact_context({ledger:[...]})
			const compactTool = toolsMap.get("compact_context")!;
			const fakeKey = "AKIA" + "IOSFODNN7EXAMPLE";
			const secRes = await compactTool.execute(
				"c1",
				{ ledger: [{ kind: "DECISION", choice: `key=${fakeKey}`, why: "test", files: ["cache.ts"] }] },
				undefined,
				undefined,
				ctx,
			);
			assert.equal(secRes.isError, true);
			assert.match(secRes.content[0].text, /SECRET_DETECTED/);

			// 4) /memory archive & restore
			await commands.get("memory")!.handler(`archive ${memId.slice(-8)}`, ctx);
			assert.ok(notifications.some((n) => n.message.includes("Archived")));
			await commands.get("memory")!.handler(`restore ${memId.slice(-8)}`, ctx);
			assert.ok(notifications.some((n) => n.message.includes("Restored")));

			// 5) Standalone CLI end-to-end
			const cli = resolve("scripts/sawtooth-memory.ts");
			const runCli = (args: string[]) =>
				spawnSync(process.execPath, [cli, ...args, "--cwd", repo], {
					encoding: "utf8",
					env: { ...process.env, PI_SAWTOOTH_MEMORY_DIR: home },
				});

			const st = runCli(["status", "--json"]);
			assert.equal(st.status, 0, st.stderr);
			const parsedSt = JSON.parse(st.stdout);
			assert.equal(parsedSt.counts.total, 1);
			assert.equal(parsedSt.counts.verified, 1);

			const searchCli = runCli(["search", "lowercase", "--json"]);
			assert.equal(searchCli.status, 0, searchCli.stderr);
			assert.equal(JSON.parse(searchCli.stdout).length, 1);

			const hookCli = runCli(["hook", "session-start", "--budget", "2000"]);
			assert.equal(hookCli.status, 0, hookCli.stderr);
			assert.ok(JSON.parse(hookCli.stdout).additionalContext.includes("Keep cache keys lowercase"));

			const secretCli = runCli(["save", `aws=${fakeKey}`]);
			assert.equal(secretCli.status, 1);
			assert.match(secretCli.stderr, /secret scanner matched/i);
		} finally {
			if (prevMem === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
			else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMem;
			if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgent;
			if (prevBg === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevBg;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
