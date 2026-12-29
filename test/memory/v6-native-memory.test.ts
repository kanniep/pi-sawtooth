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
import sawtoothExtension from "../../extensions/index.ts";
import {
	archiveMemoryById,
	auditAndPruneMemories,
	buildRecallBlock,
	computeMemoryStoreStamp,
	computeUtilityFactor,
	detectMovedAnchorPath,
	detectSearchConflicts,
	diagnoseMemoryStore,
	dismissMemoryCandidate,
	extractFoldCandidates,
	findMemoryById,
	findStaleMemoriesForPaths,
	formatMemoryDetail,
	formatMemoryStatusBadge,
	ledgerEntryToFact,
	loadMemoryCandidates,
	loadMemoryUsage,
	loadProjectAndGlobalMemories,
	memoryBaseStoreHome,
	memoryFaultIn,
	migrateLegacyStoreDir,
	promoteMemoryCandidate,
	recordMemoryImpression,
	recordMemoryUsage,
	redactSecrets,
	refreshMemoryProvenance,
	resolveProjectSlug,
	restoreMemoryById,
	saveHumanMemory,
	saveMemory,
	saveMilestoneMemory,
	scanForSecrets,
	searchMemories,
	stageMemoryCandidates,
	stemAscii,
	stripPrivateTags,
	struggleRecall,
	verifyMemory,
} from "../../extensions/memory-store.ts";
import { syncMemoryNow } from "../../extensions/memory-sync.ts";
import { validateAndNormalizeLedgerEntries } from "../../extensions/project-ledger.ts";
import { computeFileProvenance, inferAnchorSymbol } from "../../extensions/repo-identity.ts";
import { sanitizeForIndex } from "../../extensions/project-record.ts";
import { redactSecretsSameLength } from "../../extensions/secret-scan.ts";
import { scrubAgentArtifacts } from "../../extensions/secret-scrub.ts";
import { validateToolPairing, type ActiveEntry } from "../../extensions/transcript.ts";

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

			const catCli = runCli([
				"save",
				"--category", "user",
				"--slot", "eval-policy",
				"--scope", "prod",
				"--tags", "rules,cli",
				"Keep live spend at zero",
			]);
			assert.equal(catCli.status, 0, catCli.stderr);
			const listCli = runCli(["list", "--json"]);
			assert.equal(listCli.status, 0, listCli.stderr);
			const listed = JSON.parse(listCli.stdout);
			const catMem = listed.find((m: any) => m.slot === "eval-policy");
			assert.ok(catMem, "CLI --slot must be parsed as a value flag, not boolean true");
			assert.equal(catMem.category, "user");
			assert.equal(catMem.scope, "prod");
			assert.equal(catMem.title.startsWith("user "), false);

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

describe("v6.1 detail richness, anti-crowding fault-in, word-boundary BM25, orthogonal decisions & scale hygiene", () => {
	it("preserves orthogonal decisions on same file#symbol while superseding true subject contradictions", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const p = computeFileProvenance(repo, "auth.ts#checkAuth");
			const prov = `${p.path}#${p.symbol}@${p.sha256_12}:${p.size}`;

			// Two orthogonal decisions on auth.ts#checkAuth -> BOTH must survive
			const d1 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: constant-time HMAC signature compare",
					tags: ["sawtooth", "security"],
					created: Date.now() - 3000,
					createdRaw: new Date(Date.now() - 3000).toISOString(),
					prov: [prov],
					body: "choice: constant-time HMAC compare\nwhy: prevents timing oracle\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			const d2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: reject expired JWT with HTTP 401",
					tags: ["sawtooth", "security"],
					created: Date.now() - 2000,
					createdRaw: new Date(Date.now() - 2000).toISOString(),
					prov: [prov],
					body: "choice: reject expired JWT with 401\nwhy: clients refresh on 401\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(d1.outcome, "saved");
			assert.equal(d2.outcome, "saved");
			assert.equal(d2.archived.length, 0, "orthogonal decisions on same symbol must NOT supersede each other");
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 2);

			// Contradictory update on JWT expiry -> supersedes d2, keeps d1
			const d3 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: reject expired JWT with HTTP 403",
					tags: ["sawtooth", "security"],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					prov: [prov],
					body: "choice: reject expired JWT with 403\nwhy: gateway policy\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.ok(d3.archived.includes(d2.id), "contradictory update must supersede d2");
			const active = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(active.length, 2);
			assert.ok(active.some((m) => m.id === d1.id));
			assert.ok(active.some((m) => m.id === d3.id && m.supersedes === d2.id));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces rationale + L2 read_ref hint on rich memories and ranks MUST/high-utility above trivial notes", async () => {
		const { root, repo, home } = makeWorkspace();
		const { memoryFaultIn, ledgerEntryToFact, factToLedgerEntry } = await import("../../extensions/memory-store.ts");
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const p = computeFileProvenance(repo, "cache.ts#cacheKey");

			const mustFact = ledgerEntryToFact(
				{
					kind: "MUST",
					id: "m_111111",
					src: "#1",
					ts: "2026-12-20",
					quote: "Never mutate keys after hashing",
					files: ["cache.ts#cacheKey"],
					prov: [p.prov],
					details: "Run: npm test -- cache\nGotcha: lowercase happens before SHA-256.",
					tags: ["hashing", "invariant"],
				},
				{ project: slug.name },
			);
			mustFact.created = Date.now() - 10_000;
			mustFact.createdRaw = new Date(mustFact.created).toISOString();
			const savedMust = saveMemory(mustFact, slug.slug, { home });
			assert.equal(savedMust.outcome, "saved");

			const decFact = ledgerEntryToFact(
				{
					kind: "DECISION",
					id: "d_222222",
					src: "#2",
					ts: "2026-12-21",
					choice: "Prefix keys with tenant id",
					why: "Prevents cross-tenant cache collision under shared Redis",
					files: ["cache.ts#cacheKey"],
					prov: [p.prov],
					details: "Format: tenant:<id>:v2:<key>\nVerify: redis-cli --scan --pattern 'tenant:*'",
					tags: ["redis"],
				},
				{ project: slug.name },
			);
			decFact.created = Date.now() - 8_000;
			decFact.createdRaw = new Date(decFact.created).toISOString();
			const savedDec = saveMemory(decFact, slug.slug, { home });
			for (let i = 0; i < 4; i++) recordMemoryUsage([savedDec.id], home);

			saveMemory(
				{
					id: "",
					type: "fact",
					title: "Minor style thought on cache.ts",
					tags: ["sawtooth", "manual"],
					created: Date.now() - 100,
					createdRaw: new Date(Date.now() - 100).toISOString(),
					body: "Maybe tweak comment wording in cache.ts someday.\n",
				},
				slug.slug,
				{ home },
			);

			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const roundTrip = factToLedgerEntry(mems.find((m) => m.id === savedDec.id)!);
			assert.ok(roundTrip?.details?.includes("redis-cli"));

			const notes = memoryFaultIn(mems, repo, ["cache.ts"], new Set(), 2, { home });
			assert.equal(notes.length, 2);
			assert.ok(notes[0]!.includes("MUST:"), notes[0]);
			assert.ok(notes[1]!.includes("Prevents cross-tenant cache collision"), `expected why: in L1 fault-in, got: ${notes[1]}`);
			assert.ok(notes[1]!.includes(`read_ref("mem:${savedDec.id}")`), `expected L2 hint in: ${notes[1]}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("avoids substring noise in BM25 ('go' != 'algorithm') while matching camelCase tokens & auditing old unverified notes", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			saveMemory(
				{
					id: "",
					type: "fact",
					title: "Catalog sorting algorithm",
					tags: ["sawtooth"],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					body: "Uses a fast catalog algorithm for verifyToken sorting.\n",
				},
				slug.slug,
				{ home },
			);
			const oldUnverified = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Ancient forgotten scratchpad note",
					tags: ["sawtooth", "manual"],
					created: Date.now() - 120 * 86_400_000,
					createdRaw: new Date(Date.now() - 120 * 86_400_000).toISOString(),
					body: "Old unanchored go runtime note.\n",
				},
				slug.slug,
				{ home },
			);

			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const goHits = searchMemories(mems, repo, "go", 5, { home });
			assert.equal(goHits.length, 1);
			assert.equal(goHits[0]!.mem.id, oldUnverified.id);

			assert.equal(searchMemories(mems, repo, "log", 5, { home }).length, 0);

			const camelHits = searchMemories(mems, repo, "verify", 5, { home });
			assert.equal(camelHits.length, 1);
			assert.ok(camelHits[0]!.mem.title.includes("Catalog"));

			const dryDefault = auditAndPruneMemories(slug.slug, repo, { apply: true, home });
			assert.equal(dryDefault.staleUnverifiedFacts, 1);
			assert.equal(dryDefault.archivedIds.length, 0);

			const optIn = auditAndPruneMemories(slug.slug, repo, { apply: true, unverifiedDays: 90, home });
			assert.deepEqual(optIn.archivedIds, [oldUnverified.id]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.1 precision & anti-crowding (AMIE utility, MMR diversity, BM25F+stemming, slot/scope & conflict cue)", () => {
	it("separates passive L1 impressions from explicit opens (AMIE) and suppresses crowded unopened notes with a 0.55x floor", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts#cacheKey");
			const prov = `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}`;
			const now = Date.now();

			const crowded = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: keep cache keys normalized",
					tags: ["sawtooth"],
					created: now,
					createdRaw: new Date(now).toISOString(),
					prov: [prov],
					body: "choice: normalize cache keys\nwhy: consistent lookups\n",
				},
				slug.slug,
				{ home },
			);
			const novel = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: bound TTL jitter on hot shards",
					tags: ["sawtooth"],
					created: now - 1000,
					createdRaw: new Date(now - 1000).toISOString(),
					prov: [prov],
					body: "choice: add 10% jitter\nwhy: prevents thundering herd expiry\n",
				},
				slug.slug,
				{ home },
			);

			// Passive fault-in increments shown, NEVER opened/hits
			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const first = memoryFaultIn(mems, repo, ["cache.ts"], new Set(), 1, { home, trackUsage: true });
			assert.equal(first.length, 1);
			assert.ok(first[0]!.includes(crowded.id), first[0]);
			const u1 = loadMemoryUsage(home)[crowded.id]!;
			assert.equal(u1.shown, 1);
			assert.equal(u1.hits, 0);

			// Simulate 5 more ignored impressions -> AMIE utility drops below 1.0 (floored >= 0.55), novel wins!
			for (let i = 0; i < 5; i++) recordMemoryImpression([crowded.id], home);
			const factorSuppressed = computeUtilityFactor(loadMemoryUsage(home)[crowded.id]);
			assert.ok(factorSuppressed < 0.85 && factorSuppressed >= 0.55, `got ${factorSuppressed}`);

			const second = memoryFaultIn(mems, repo, ["cache.ts"], new Set(), 1, { home, trackUsage: false });
			assert.equal(second.length, 1);
			assert.ok(second[0]!.includes(novel.id), `expected novel fact to beat crowded unopened fact, got: ${second[0]}`);

			// Opening the fact once restores + boosts utility immediately
			recordMemoryUsage([crowded.id], home);
			const factorOpened = computeUtilityFactor(loadMemoryUsage(home)[crowded.id]);
			assert.ok(factorOpened > 1.2, `expected opened boost > 1.2, got ${factorOpened}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("applies Token-Jaccard MMR diversity in memoryFaultIn and searchMemories to avoid near-duplicate crowding", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts");
			const now = Date.now();

			const dup1 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: serialize cache prefix keys lowercase",
					tags: ["sawtooth"],
					created: now,
					createdRaw: new Date(now).toISOString(),
					prov: [pInfo.prov],
					body: "choice: serialize cache prefix keys lowercase\nwhy: avoid duplicate key casing misses\n",
				},
				slug.slug,
				{ home },
			);
			const dup2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: keep cache prefix keys strictly lowercase",
					tags: ["sawtooth"],
					created: now - 100,
					createdRaw: new Date(now - 100).toISOString(),
					prov: [pInfo.prov],
					body: "choice: keep cache prefix keys strictly lowercase\nwhy: avoid duplicate key casing misses\n",
				},
				slug.slug,
				{ home },
			);
			const distinct = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: enforce memory ceiling eviction watermark",
					tags: ["sawtooth"],
					created: now - 5000,
					createdRaw: new Date(now - 5000).toISOString(),
					prov: [pInfo.prov],
					body: "choice: evict at 80% heap watermark\nwhy: prevents OOM kills under burst traffic\n",
				},
				slug.slug,
				{ home },
			);

			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const notes = memoryFaultIn(mems, repo, ["cache.ts"], new Set(), 2, { home });
			assert.equal(notes.length, 2);
			assert.ok(notes[0]!.includes(dup1.id), notes[0]);
			assert.ok(notes[1]!.includes(distinct.id), `expected MMR to select distinct fact instead of near-duplicate ${dup2.id}, got: ${notes[1]}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("supports BM25F field saturation, ASCII suffix stemming, and snake_case + camelCase identifier splitting", () => {
		assert.equal(stemAscii("retries"), stemAscii("retry"));
		assert.equal(stemAscii("caching"), stemAscii("cache"));
		assert.equal(stemAscii("cached"), stemAscii("cache"));
		assert.equal(stemAscii("tokens"), stemAscii("token"));
		assert.equal(stemAscii("go"), "go");
		assert.equal(stemAscii("redis"), "redis");

		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const target = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Retry backoff and rateLimit policy",
					tags: ["sawtooth", "caching", "retry"],
					created: Date.now(),
					createdRaw: new Date().toISOString(),
					body: "Configure rate_limit_budget with exponential retry backoff for cache misses.\n",
				},
				slug.slug,
				{ home },
			);
			const stuffed = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Unrelated verbose dump",
					tags: ["sawtooth"],
					created: Date.now() - 100,
					createdRaw: new Date(Date.now() - 100).toISOString(),
					body: Array(25).fill("cache").join(" ") + " algorithm catalog noise.\n",
				},
				slug.slug,
				{ home },
			);

			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			// Morphological inflection ("retries" -> "retry") + snake_case ("rate_limit" -> "rateLimit")
			const h1 = searchMemories(mems, repo, "retries rate_limit", 5, { home });
			assert.equal(h1.length, 1);
			assert.equal(h1[0]!.mem.id, target.id);

			// BM25F saturation: crisp tagged+titled doc beats body-stuffed doc on "cached"
			const h2 = searchMemories(mems, repo, "cached", 5, { home });
			assert.equal(h2.length, 2);
			assert.equal(h2[0]!.mem.id, target.id, `expected BM25F tagged+titled match to beat body-stuffed ${stuffed.id}`);

			// Zero false substring matches
			assert.equal(searchMemories(mems, repo, "go", 5, { home }).length, 0);
			assert.equal(searchMemories(mems, repo, "log", 5, { home }).length, 0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces deterministic slot supersession, conditional scope isolation, and multi-fact conflict-check cues", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts#cacheKey");
			const prov = `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}`;

			// 1) Completely rephrased titles sharing slot="cache-backend" -> deterministic supersession
			const v1 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: adopt Redis cluster",
					tags: ["sawtooth"],
					slot: "cache-backend",
					created: Date.now() - 2000,
					createdRaw: new Date(Date.now() - 2000).toISOString(),
					body: "choice: Redis cluster\nwhy: legacy default\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			const v2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: migrate storage to Valkey",
					tags: ["sawtooth"],
					slot: "cache-backend",
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					body: "choice: Valkey\nwhy: Apache-2.0 license\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.ok(v2.archived.includes(v1.id), `expected slot supersession of ${v1.id}`);

			// 2) Same slot + DIFFERENT scopes ("prod" vs "test") -> both survive + scope badge shown at L1
			const prodTimeout = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: cache timeout 30s",
					tags: ["sawtooth"],
					slot: "cache-timeout",
					scope: "prod",
					prov: [prov],
					created: Date.now() - 500,
					createdRaw: new Date(Date.now() - 500).toISOString(),
					body: "choice: 30s timeout\nwhy: hide brief network blips\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			const testTimeout = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: cache timeout 200ms",
					tags: ["sawtooth"],
					slot: "cache-timeout",
					scope: "test",
					prov: [prov],
					created: Date.now() - 400,
					createdRaw: new Date(Date.now() - 400).toISOString(),
					body: "choice: 200ms timeout\nwhy: fast CI feedback\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(testTimeout.archived.length, 0, "distinct scopes must never supersede each other");

			const active = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(active.length, 3);
			assert.ok(active.some((m) => m.id === v2.id && m.supersedes === v1.id));
			assert.ok(active.some((m) => m.id === prodTimeout.id && m.scope === "prod"));
			assert.ok(active.some((m) => m.id === testTimeout.id && m.scope === "test"));

			// L1 fault-in surfaces scope badges
			const l1 = memoryFaultIn(active, repo, ["cache.ts"], new Set(), 2, { home, diversityPenalty: 0 });
			assert.ok(l1.some((n) => n.includes("[mem scope:prod]")), l1.join("\n"));
			assert.ok(l1.some((n) => n.includes("[mem scope:test]")), l1.join("\n"));

			// Multi-fact conflict cue on searchMemories sharing cache.ts#cacheKey
			const hits = searchMemories(active, repo, "cache timeout", 5, { home, diversityPenalty: 0 });
			const conflicts = detectSearchConflicts(hits);
			assert.equal(conflicts.length, 1);
			assert.equal(conflicts[0]!.anchor, "cache.ts#cacheKey");
			assert.equal(conflicts[0]!.ids.length, 2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.2 memory lifecycle: 4 categories, MemHouse stale-on-touch/rename, GovMem staging, REM milestones & struggle recall", () => {
	it("protects unanchored durable categories (user/feedback/reference) from unverified-days decay while still aging untagged notes", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const oldTs = Date.now() - 120 * 86_400_000;
			const userRule = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Standing rule: $0 live API spend",
					category: "user",
					tags: ["sawtooth"],
					created: oldTs,
					createdRaw: new Date(oldTs).toISOString(),
					body: "quote: Never spend live API dollars on benchmarks\n",
				},
				slug.slug,
				{ home },
			);
			const fbRule = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Feedback: keep branding native to pi-sawtooth",
					category: "feedback",
					tags: ["sawtooth"],
					created: oldTs - 100,
					createdRaw: new Date(oldTs - 100).toISOString(),
					body: "choice: Use native memory naming everywhere\nwhy: User requested zero external branding\n",
				},
				slug.slug,
				{ home },
			);
			const refRule = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Reference: private memory sync repo",
					category: "reference",
					tags: ["sawtooth"],
					created: oldTs - 200,
					createdRaw: new Date(oldTs - 200).toISOString(),
					body: "kanniep/pi-memory-private stores synced memories.\n",
				},
				slug.slug,
				{ home },
			);
			const plainScratch = saveMemory(
				{
					id: "",
					type: "fact",
					title: "Old uncategorized scratch note",
					tags: ["sawtooth"],
					created: oldTs - 300,
					createdRaw: new Date(oldTs - 300).toISOString(),
					body: "Temporary scratch observation.\n",
				},
				slug.slug,
				{ home },
			);

			const rep = auditAndPruneMemories(slug.slug, repo, { apply: true, unverifiedDays: 90, home });
			assert.deepEqual(rep.archivedIds, [plainScratch.id]);
			const remaining = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(remaining.length, 3);
			assert.ok(remaining.some((m) => m.id === userRule.id && m.category === "user"));
			assert.ok(remaining.some((m) => m.id === fbRule.id && m.category === "feedback"));
			assert.ok(remaining.some((m) => m.id === refRule.id && m.category === "reference"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces MemHouse unchecked cues on stale file touch and tracks git renames (git mv)", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts#cacheKey");
			const prov = `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}`;
			const saved = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: keep cacheKey pure",
					category: "project",
					tags: ["sawtooth"],
					prov: [prov],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					body: "choice: cacheKey has zero side effects\nwhy: deterministic lookup\n",
				},
				slug.slug,
				{ home },
			);

			// git mv cache.ts -> cache-v2.ts so the old path disappears -> STALE + git rename detected
			git(repo, "mv", "cache.ts", "cache-v2.ts");
			git(repo, "commit", "-qm", "rename cache.ts to cache-v2.ts");
			assert.equal(detectMovedAnchorPath(repo, "cache.ts"), "cache-v2.ts");

			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(verifyMemory(mems[0]!, repo), "STALE");

			const nudged = new Set<string>();
			const hits = findStaleMemoriesForPaths(mems, repo, ["cache.ts"], nudged, 2);
			assert.equal(hits.length, 1);
			assert.equal(hits[0]!.id, saved.id);
			assert.equal(hits[0]!.movedTo, "cache-v2.ts");
			assert.ok(hits[0]!.note.includes("moved -> cache-v2.ts"), hits[0]!.note);
			// Second touch in same session is deduplicated
			assert.equal(findStaleMemoriesForPaths(mems, repo, ["cache.ts"], nudged, 2).length, 0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stages GovMem fold candidates in state/candidates.json without polluting memories/ until explicitly promoted or dismissed", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const foldText = [
				"1) FILES & SYMBOLS",
				"- cache.ts",
				"2) DECISIONS & WHY",
				"- Use deterministic sha256 cache keys because MD5 collides across fixtures.",
				"- Rejected global mutex lock because O_EXCL atomic rename avoids contention.",
				"3) VERIFIED vs OPEN",
				"- VERIFIED: tests pass",
			].join("\n");
			const extracted = extractFoldCandidates(foldText, ["cache.ts"], repo, []);
			assert.ok(extracted.length >= 2, JSON.stringify(extracted));

			const added = stageMemoryCandidates(slug.slug, extracted, home);
			assert.equal(added.length, extracted.length);
			// Active memories/ MUST remain untouched (zero blind auto-promotion)
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 0);
			assert.equal(loadMemoryCandidates(slug.slug, home).length, added.length);

			// Promote first candidate -> becomes durable memory & removed from candidates
			const pr = promoteMemoryCandidate(slug.slug, added[0]!.id, repo, home);
			assert.equal(pr.ok, true, pr.message);
			assert.equal(loadProjectAndGlobalMemories(slug.slug, home, false).length, 1);
			assert.equal(loadMemoryCandidates(slug.slug, home).length, added.length - 1);

			// Dismiss second candidate
			const dr = dismissMemoryCandidate(slug.slug, added[1]!.id, home);
			assert.equal(dr.ok, true, dr.message);
			assert.equal(loadMemoryCandidates(slug.slug, home).length, added.length - 2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("persists REM milestone records separate from rolling handoffs and recalls DEAD_END hints on struggle", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "auth.ts#checkAuth");
			const prov = `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}`;
			saveMemory(
				{
					id: "",
					type: "fact",
					title: "DEAD_END: synchronous bcrypt inside checkAuth",
					category: "project",
					tags: ["sawtooth"],
					prov: [prov],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					body: "tried: synchronous bcrypt in checkAuth\nfailed_because: ETIMEDOUT event loop stall under concurrent auth load\n",
				},
				slug.slug,
				{ home },
			);

			const m1 = saveMilestoneMemory(
				slug.slug,
				slug.name,
				{
					sessionId: "sess-a",
					title: "Shipped auth async hashing",
					summary: "Migrated checkAuth to async scrypt; zero timeout regressions.",
					files: ["auth.ts"],
					branch: "main",
				},
				repo,
				home,
			);
			const m2 = saveMilestoneMemory(
				slug.slug,
				slug.name,
				{
					sessionId: "sess-b",
					title: "Shipped cache prefix normalization",
					summary: "Normalized cacheKey prefixes cleanly.",
					files: ["cache.ts"],
					branch: "main",
				},
				repo,
				home,
			);
			assert.equal(m1.outcome, "saved");
			assert.equal(m2.outcome, "saved");
			// Both distinct milestones coexist (unlike rolling handoff slot)
			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(mems.filter((m) => m.tags.includes("milestone")).length, 2);

			// Struggle gate surfaces matching DEAD_END for repeated ETIMEDOUT error on auth.ts
			const shown = new Set<string>();
			const hints = struggleRecall(mems, repo, ["auth.ts"], "Error: ETIMEDOUT inside checkAuth bcrypt loop", shown, 2, { home });
			assert.ok(hints.length >= 1, JSON.stringify(hints));
			assert.ok(hints[0]!.includes("[mem struggle]"), hints[0]);
			assert.ok(hints[0]!.includes("DEAD_END"), hints[0]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("v6.3 verify: refreshes ~sym anchors, follows git mv, refuses broken STALE without --file/--force", async () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const saved = saveHumanMemory({
				title: "DECISION: keep cacheKey pure",
				text: "cacheKey must stay side-effect free.",
				files: ["cache.ts#cacheKey"],
				category: "project",
				slot: "verify-me",
				cwd: repo,
				home,
			});
			assert.equal(saved.outcome, "saved");
			const load = () => loadProjectAndGlobalMemories(slug.slug, home, false).find((m) => m.slot === "verify-me")!;
			assert.equal(verifyMemory(load(), repo), "VERIFIED-CURRENT");

			// Modify file with symbol intact -> ~sym, verify refreshes to VERIFIED-CURRENT
			writeFileSync(join(repo, "cache.ts"), "export function cacheKey(k: string) { return k.trim(); }\n// touched\n");
			assert.equal(verifyMemory(load(), repo), "MODIFIED-SYMBOL-PRESENT");
			const r1 = refreshMemoryProvenance(load(), repo, { home });
			assert.equal(r1.action, "refreshed", r1.message);
			assert.equal(verifyMemory(load(), repo), "VERIFIED-CURRENT");

			// git mv rename with symbol intact -> verify follows the move
			git(repo, "mv", "cache.ts", "cache2.ts");
			git(repo, "commit", "-qm", "rename cache");
			assert.equal(verifyMemory(load(), repo), "STALE");
			const r2 = refreshMemoryProvenance(load(), repo, { home });
			assert.equal(r2.action, "moved", r2.message);
			const moved = load();
			assert.equal(verifyMemory(moved, repo), "VERIFIED-CURRENT");
			assert.ok(moved.prov?.[0]?.startsWith("cache2.ts#cacheKey@"), JSON.stringify(moved.prov));
			assert.ok(moved.body.includes("files: cache2.ts#cacheKey"), moved.body);

			// Broken anchor (symbol removed) -> STALE refused; explicit --file override re-anchors
			writeFileSync(join(repo, "cache2.ts"), "export function renamedKey(k: string) { return k; }\n");
			assert.equal(verifyMemory(load(), repo), "STALE");
			const r3 = refreshMemoryProvenance(load(), repo, { home });
			assert.equal(r3.ok, false);
			assert.equal(r3.action, "skipped");
			const r4 = refreshMemoryProvenance(load(), repo, { home, overrideFiles: ["cache2.ts#renamedKey"] });
			assert.equal(r4.ok, true, r4.message);
			assert.equal(verifyMemory(load(), repo), "VERIFIED-CURRENT");

			// doctor flags unreadable file + reports counts
			writeFileSync(join(home, "memories", slug.slug, "20990101-000000-ffff.md"), "not yaml at all\n");
			const rep = diagnoseMemoryStore(repo, home);
			assert.ok(rep.counts.unreadable >= 1 || rep.issues.some((i) => i.kind === "unreadable_file"), JSON.stringify(rep.issues));
			assert.equal(rep.ok, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("v6.3 CLI doctor & hook user-prompt: relevant recall only, silent on noise; handoff marks prior-fold state", async () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const cli = resolve("scripts/sawtooth-memory.ts");
			const runCli = (args: string[], input?: string) =>
				spawnSync(process.execPath, [cli, ...args, "--cwd", repo], {
					encoding: "utf8",
					input,
					env: { ...process.env, PI_SAWTOOTH_MEMORY_DIR: home },
				});
			saveHumanMemory({
				title: "DECISION: HMAC constant-time",
				text: "verifyToken must use constant-time HMAC comparison in auth.ts.",
				files: ["auth.ts#checkAuth"],
				category: "project",
				slot: "hook-auth",
				cwd: repo,
				home,
			});
			const rel = runCli(["hook", "user-prompt"], JSON.stringify({ prompt: "fix verifyToken HMAC checkAuth timing" }));
			assert.equal(rel.status, 0, rel.stderr);
			const relCtx = JSON.parse(rel.stdout).additionalContext as string;
			assert.ok(relCtx.includes("HMAC"), relCtx);
			const noise = runCli(["hook", "user-prompt", "what is the weather tomorrow"]);
			assert.equal(noise.status, 0, noise.stderr);
			assert.equal(JSON.parse(noise.stdout).additionalContext, "");

			const doc = runCli(["doctor", "--json"]);
			const rep = JSON.parse(doc.stdout);
			assert.equal(rep.counts.total, 1);
			assert.ok(Array.isArray(rep.issues));

			// handoff packet: post-fold activity present -> prior-fold heading
			const { compileHandoffPacket } = await import("../../extensions/project-ledger.ts");
			const withFold = compileHandoffPacket({
				sessionId: "s1",
				state: "OPEN: wire v6.2",
				stateIsPriorFold: true,
				recentActivity: ["[assistant #9] Shipped v6.2"],
			});
			assert.ok(withFold.includes("## Prior Fold Summary (predates post-fold activity above)"), withFold);
			const withoutFold = compileHandoffPacket({ sessionId: "s1", state: "OPEN: wire v6.2" });
			assert.ok(withoutFold.includes("## State (VERIFIED vs OPEN + next)"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves choice/why/tried/quote in factToLedgerEntry for manual DECISION/DEAD_END and user/feedback notes", async () => {
		const { factToLedgerEntry } = await import("../../extensions/memory-store.ts");
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			saveHumanMemory({
				title: "DECISION: use WeakMap caches",
				text: "Avoids per-query re-tokenization at 5k scale.",
				files: ["cache.ts#cacheKey"],
				category: "project",
				slot: "s1",
				cwd: repo,
				home,
			});
			saveHumanMemory({
				title: "DECISION: keep zero external binaries",
				text: "Eliminates subprocess latency.",
				files: ["auth.ts#checkAuth"],
				category: "project",
				slot: "s2",
				cwd: repo,
				home,
			});
			saveHumanMemory({
				title: "Standing rule: $0 live API spend",
				text: "Always benchmark offline first.",
				category: "user",
				slot: "s3",
				cwd: repo,
				home,
			});
			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const entries = mems.map((m) => factToLedgerEntry(m)).filter(Boolean);
			assert.equal(entries.length, 3);
			const d1 = entries.find((e) => e!.choice?.includes("WeakMap"));
			const d2 = entries.find((e) => e!.choice?.includes("zero external binaries"));
			const m1 = entries.find((e) => e!.kind === "MUST");
			assert.ok(d1?.why?.includes("re-tokenization"));
			assert.ok(d2?.why?.includes("subprocess"));
			assert.notEqual(d1!.id, d2!.id);
			assert.ok(m1?.quote?.includes("benchmark offline first"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.4 usage GC & struggle-cue precision gate", () => {
	it("drops AMIE usage keys on archive, slot supersede and prune --apply", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			const a = saveHumanMemory({ title: "DECISION: alpha", text: "alpha rule", category: "project", slot: "gc-a", cwd: repo, home });
			assert.equal(a.outcome, "saved");
			recordMemoryUsage([a.id!], home);
			recordMemoryImpression([a.id!], home);
			assert.ok(loadMemoryUsage(home)[a.id!]);
			const arch = archiveMemoryById(a.id!, slug.slug, home);
			assert.ok(arch.ok);
			assert.equal(loadMemoryUsage(home)[a.id!], undefined);

			const b1 = saveHumanMemory({ title: "DECISION: beta v1", text: "beta one", category: "project", slot: "gc-b", cwd: repo, home });
			assert.equal(b1.outcome, "saved");
			recordMemoryUsage([b1.id!], home);
			const b2 = saveHumanMemory({ title: "DECISION: beta v2", text: "beta two", category: "project", slot: "gc-b", cwd: repo, home });
			assert.equal(b2.outcome, "saved");
			recordMemoryUsage([b2.id!], home);
			assert.equal(loadMemoryUsage(home)[b1.id!], undefined);
			assert.ok(loadMemoryUsage(home)[b2.id!]);

			const c = saveHumanMemory({ title: "DECISION: gamma", text: "gamma rule", files: ["cache.ts#cacheKey"], category: "project", slot: "gc-c", cwd: repo, home });
			assert.equal(c.outcome, "saved");
			recordMemoryUsage([c.id!], home);
			writeFileSync(join(repo, "cache.ts"), "export const unrelated = 1;\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "remove symbol");
			const rep = auditAndPruneMemories(slug.slug, repo, { apply: true, home });
			assert.ok(rep.archivedIds.includes(c.id!));
			assert.equal(loadMemoryUsage(home)[c.id!], undefined);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("struggle gate suppresses weak incidental matches but keeps DEAD_END lessons", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			saveHumanMemory({ title: "Reference: memory sync repo", text: "The memory sync remote keeps lock notes for agents.", category: "reference", slot: "weak-ref", cwd: repo, home });
			saveHumanMemory({ title: "DEAD_END: mutex lock ordering", text: "Taking the mutex before the queue lock deadlocks under concurrency.", category: "project", slot: "dead-lock", cwd: repo, home });
			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			const notes = struggleRecall(mems, repo, ["queue.ts"], "mutex lock ordering deadlock", new Set(), 2, { home });
			assert.ok(notes.some((n) => n.includes("DEAD_END")));
			assert.ok(!notes.some((n) => n.includes("Reference:")));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.4 rewrite-safe multi-machine sync", () => {
	it("adopts a rewritten remote base, preserves local-only files, never resurrects remote-deleted paths", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-rewrite-"));
		try {
			const origin = join(root, "origin.git");
			const homeA = join(root, "a");
			const homeB = join(root, "b");
			const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			mkdirSync(origin, { recursive: true });
			g(origin, "init", "-q", "--bare", "-b", "main");
			mkdirSync(join(homeA, "memories", "proj-1"), { recursive: true });
			mkdirSync(join(homeA, "memories", "repo-junk"), { recursive: true });
			g(homeA, "init", "-q", "-b", "main");
			g(homeA, "config", "user.email", "t@t");
			g(homeA, "config", "user.name", "t");
			writeFileSync(join(homeA, "memories", "proj-1", "a.md"), "---\nid: a\n---\n# a\n");
			writeFileSync(join(homeA, "memories", "repo-junk", "j.md"), "---\nid: j\n---\n# junk\n");
			g(homeA, "add", "-A");
			g(homeA, "commit", "-qm", "seed");
			g(homeA, "remote", "add", "origin", origin);
			g(homeA, "push", "-q", "-u", "origin", "main");
			g(root, "clone", "-q", origin, homeB);
			g(homeB, "config", "user.email", "t@t");
			g(homeB, "config", "user.name", "t");
			writeFileSync(join(homeB, "memories", "proj-1", "b.md"), "---\nid: b\n---\n# local-only\n");
			// simulate a remote history rewrite: orphan clean history, force-push
			g(homeA, "checkout", "-q", "--orphan", "clean");
			g(homeA, "rm", "-rq", "--cached", ".");
			g(homeA, "add", "memories/proj-1/a.md");
			g(homeA, "commit", "-qm", "clean rewrite");
			g(homeA, "push", "-qf", "origin", "clean:main");
			assert.ok(existsSync(join(homeB, "memories", "repo-junk", "j.md")));
			const res = syncMemoryNow(homeB);
			assert.ok(res.ok, res.message);
			assert.ok(res.pushed);
			assert.ok(existsSync(join(homeB, "memories", "proj-1", "a.md")));
			assert.ok(existsSync(join(homeB, "memories", "proj-1", "b.md")));
			assert.ok(!existsSync(join(homeB, "memories", "repo-junk", "j.md")));
			const originObjs = g(origin, "rev-list", "--objects", "--all");
			assert.ok(!originObjs.includes("repo-junk"));
			assert.ok(g(origin, "ls-tree", "-r", "--name-only", "main").includes("memories/proj-1/b.md"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.6 aborted-tool pairing + recall-artifact secret redaction", () => {
	const mkEntry = (id: number, message: unknown): ActiveEntry =>
		({ id, record: { id, role: (message as { role: string }).role, content: [] }, message }) as unknown as ActiveEntry;
	const assistantCall = (id: number, callId: string): ActiveEntry =>
		mkEntry(id, { role: "assistant", content: [{ type: "toolCall", id: callId, name: "codemode", arguments: {} }] });
	const toolResult = (id: number, callId: string): ActiveEntry =>
		mkEntry(id, { role: "toolResult", toolCallId: callId, toolName: "codemode", content: [{ type: "text", text: "ok" }] });
	const userMsg = (id: number, text: string): ActiveEntry =>
		mkEntry(id, { role: "user", content: [{ type: "text", text }] });

	it("tolerates user-interrupted (aborted) tool calls but still flags split/orphaned pairs", () => {
		// Interrupted call: assistant toolCall followed by a user message, no result anywhere.
		const aborted = [assistantCall(1, "call_abort"), userMsg(2, "resume"), assistantCall(3, "call_ok"), toolResult(4, "call_ok")];
		assert.equal(validateToolPairing(aborted), null);
		// Split pair: the result exists later in the transcript -> must still be rejected.
		const split = [assistantCall(1, "call_split"), userMsg(2, "interleaved"), toolResult(3, "call_split")];
		assert.match(validateToolPairing(split) ?? "", /unpaired toolCall call_split/);
		// Orphaned result with no call.
		assert.match(validateToolPairing([toolResult(1, "call_ghost")]) ?? "", /orphaned toolResult call_ghost/);
		// A call left at the tail without a result is a split pair and must still be rejected.
		assert.match(validateToolPairing([assistantCall(1, "call_tail")]) ?? "", /unpaired toolCall call_tail/);
	});

	it("redacts inline password assignments without touching type annotations", () => {
		const secret = "pass: Synth" + "98765";
		const r = redactSecrets("user: alice, " + secret + ", ok");
		assert.ok(!r.text.includes("Synth98765"));
		assert.ok(r.text.includes("[REDACTED:password_assign]"));
		assert.ok(r.redactedRules.includes("password_assign"));
		assert.equal(redactSecrets("interface X { password: string; pwd = config.pwd }").redactedRules.includes("password_assign"), false);
		// same-length mode preserves byte offsets (safe for live session JSONL)
		const raw = JSON.stringify({ line: secret });
		const same = redactSecretsSameLength(raw);
		assert.equal(same.text.length, raw.length);
		assert.ok(!same.text.includes("Synth98765"));
		assert.equal(JSON.parse(same.text).line.includes("*"), true);
		// shard firewall redacts before indexing
		const indexed = sanitizeForIndex("cmd " + secret, "failed_command");
		assert.ok(!indexed.includes("Synth98765"));
	});

	it("scrubs existing recall artifacts and session JSONLs (dry-run then apply)", () => {
		const root = mkdtempSync(join(tmpdir(), "saw-scrub-"));
		try {
			const refFile = join(root, "pi-sawtooth", "sessions", "s1", "refs", "obs_001.txt");
			const ckptFile = join(root, "pi-sawtooth", "sessions", "s1", "v4-paging.json");
			const sessFile = join(root, "sessions", "proj", "sess.jsonl");
			const stateFile = join(root, "pi-sawtooth", "sessions", "s1", ".state", "last_good.json");
			mkdirSync(join(root, "pi-sawtooth", "sessions", "s1", "refs"), { recursive: true });
			mkdirSync(join(root, "pi-sawtooth", "sessions", "s1", ".state"), { recursive: true });
			mkdirSync(join(root, "sessions", "proj"), { recursive: true });
			const secret = "pass: Synth" + "98765";
			writeFileSync(refFile, "output\n" + secret + "\n", "utf8");
			writeFileSync(ckptFile, JSON.stringify({ refs: { r: { preview: secret } } }), "utf8");
			writeFileSync(sessFile, JSON.stringify({ role: "user", text: secret }) + "\n", "utf8");
			writeFileSync(stateFile, JSON.stringify({ items: [{ text: secret }] }), "utf8");
			const dry = scrubAgentArtifacts(root, { apply: false, sessions: true });
			assert.equal(dry.filesWithSecrets, 4);
			assert.equal(dry.filesScrubbed, 0);
			assert.ok(existsSync(refFile) && readFileSync(refFile, "utf8").includes("Synth98765"));
			const applied = scrubAgentArtifacts(root, { apply: true, sessions: true });
			assert.equal(applied.filesScrubbed, 4);
			assert.ok(!readFileSync(stateFile, "utf8").includes("Synth98765"));
			assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).items[0].text.includes("[REDACTED:"), true);
			assert.ok(!readFileSync(refFile, "utf8").includes("Synth98765"));
			assert.ok(!readFileSync(ckptFile, "utf8").includes("Synth98765"));
			assert.ok(!readFileSync(sessFile, "utf8").includes("Synth98765"));
			assert.equal(scrubAgentArtifacts(root, { apply: false, sessions: true }).filesWithSecrets, 0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.8 auto-symbol anchoring, same-session dedup, session !stale exclusion & ledger ergonomics", () => {
	it("auto-infers #symbol on bare file anchors so unrelated file edits stay MODIFIED-SYMBOL-PRESENT instead of STALE", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			writeFileSync(
				join(repo, "db.ts"),
				"export function getReviewQueue(limit: number) { return limit; }\nexport function unrelatedHelper() { return 1; }\n",
			);
			assert.equal(inferAnchorSymbol(repo, "db.ts", "Push active-download filter into getReviewQueue SQL"), "getReviewQueue");

			const entries = validateAndNormalizeLedgerEntries(repo, [
				{
					kind: "DECISION",
					choice: "Push active-download filter into getReviewQueue SQL",
					why: "Avoid pagination mismatches",
					files: ["db.ts"],
				},
			]);
			assert.equal(entries[0]!.files?.[0], "db.ts#getReviewQueue");
			const fact = ledgerEntryToFact(entries[0]!, { project: slug.name, session: "sess-a" });
			assert.ok(fact.prov?.[0]?.startsWith("db.ts#getReviewQueue@"), JSON.stringify(fact.prov));
			saveMemory(fact, slug.slug, { home, archiveSuperseded: true });

			// Unrelated edit to db.ts (distinct byte length avoids same-ms stat-cache hit) keeps memory MODIFIED-SYMBOL-PRESENT
			writeFileSync(
				join(repo, "db.ts"),
				"export function getReviewQueue(limit: number) { return limit; }\nexport function unrelatedHelper() { return 222; }\n",
			);
			const loaded = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(verifyMemory(loaded[0]!, repo), "MODIFIED-SYMBOL-PRESENT");

			// saveHumanMemory also auto-infers #symbol when bare path passed
			const human = saveHumanMemory({
				title: "Note on getReviewQueue",
				text: "Always filter active downloads inside getReviewQueue()",
				files: ["db.ts"],
				cwd: repo,
				home,
			});
			assert.equal(human.outcome, "saved");
			const found = findMemoryById(loadProjectAndGlobalMemories(slug.slug, home, false), human.id).mem!;
			assert.ok(found.prov?.[0]?.startsWith("db.ts#getReviewQueue@"), JSON.stringify(found.prov));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("auto-supersedes same-session near-duplicate file decisions while preserving unrelated decisions in the same file", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			writeFileSync(join(repo, "stream.ts"), "export function findVideoFilesForCode(c: string) { return c; }\n");
			writeFileSync(join(repo, "stream.test.ts"), "export const t = 1;\n");
			writeFileSync(join(repo, "reader.tsx"), "export function Reader() { return null; }\n");
			const pStream = computeFileProvenance(repo, "stream.ts").prov;
			const pStreamTest = computeFileProvenance(repo, "stream.test.ts").prov;
			const pReader = computeFileProvenance(repo, "reader.tsx").prov;
			const t0 = Date.now();

			saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: Bound reader chapter query retry to 5 and wire alternative search button",
					tags: ["sawtooth", "decision"],
					session: "sess-1",
					created: t0,
					createdRaw: new Date(t0).toISOString(),
					prov: [pReader],
					body: "choice: retry 5\nwhy: avoid infinite retry\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			const r2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: Bound reader chapter retries to 5 and expose alternative sources modal",
					tags: ["sawtooth", "decision"],
					session: "sess-1",
					created: t0 + 1000,
					createdRaw: new Date(t0 + 1000).toISOString(),
					prov: [pReader],
					body: "choice: retries 5 + modal\nwhy: avoid infinite retry\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(r2.archived.length, 1);

			saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: Reject empty/whitespace code in findVideoFilesForCode",
					tags: ["sawtooth", "decision"],
					session: "sess-1",
					created: t0 + 2000,
					createdRaw: new Date(t0 + 2000).toISOString(),
					prov: [pStream],
					body: "choice: reject empty code\nwhy: avoid empty substring match\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			const s2 = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: Reject short/blank codes in stream file resolution",
					tags: ["sawtooth", "decision"],
					session: "sess-1",
					created: t0 + 3000,
					createdRaw: new Date(t0 + 3000).toISOString(),
					prov: [pStream, pStreamTest],
					body: "choice: reject short/blank codes\nwhy: avoid arbitrary video streaming\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(s2.archived.length, 1);

			// Unrelated decision in the same file MUST NOT be superseded
			const unrelated = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: Enforce Range header byte-offset bounds on HTTP responses",
					tags: ["sawtooth", "decision"],
					session: "sess-1",
					created: t0 + 4000,
					createdRaw: new Date(t0 + 4000).toISOString(),
					prov: [pStream],
					body: "choice: clamp byte ranges\nwhy: prevent 416 errors\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true },
			);
			assert.equal(unrelated.archived.length, 0);

			const active = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(active.length, 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("excludes historical session snapshots from doctor stale warnings, distinguishes RULE/SESSION badges, and raises ledger file cap to 8", () => {
		const { root, repo, home } = makeWorkspace();
		try {
			const slug = resolveProjectSlug(repo, home)!;
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			const provA = computeFileProvenance(repo, "a.ts").prov;
			saveMemory(
				{
					id: "",
					type: "session",
					title: "migrated-session-deadbeef",
					tags: ["sawtooth", "migrated", "milestone"],
					created: Date.now(),
					createdRaw: new Date().toISOString(),
					prov: [provA],
					body: "Historical snapshot\n",
				},
				slug.slug,
				{ home },
			);
			writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
			const rep = diagnoseMemoryStore(repo, home);
			assert.equal(rep.counts.sessions, 1);
			assert.equal(rep.counts.stale, 0);
			assert.equal(rep.issues.some((i) => i.kind === "stale_anchor"), false);

			assert.equal(
				formatMemoryStatusBadge({ id: "1", type: "fact", title: "x", tags: ["sawtooth", "feedback"], category: "feedback", created: 0, createdRaw: "", body: "" }, "UNVERIFIED"),
				"RULE",
			);
			assert.equal(
				formatMemoryStatusBadge({ id: "2", type: "session", title: "handoff", tags: ["sawtooth", "handoff"], created: 0, createdRaw: "", body: "" }, "UNVERIFIED"),
				"SESSION",
			);
			assert.equal(
				formatMemoryStatusBadge({ id: "3", type: "fact", title: "x", tags: ["sawtooth", "project"], category: "project", created: 0, createdRaw: "", body: "" }, "UNVERIFIED"),
				"UNVERIFIED",
			);

			for (let i = 1; i <= 6; i++) writeFileSync(join(repo, "f" + i + ".ts"), "export const x" + i + " = " + i + ";\n");
			const six = validateAndNormalizeLedgerEntries(repo, [
				{ kind: "DECISION", choice: "Use strict typing", why: "catch bugs", files: ["f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts"] },
			]);
			assert.equal(six[0]!.files?.length, 6);
			assert.throws(
				() => validateAndNormalizeLedgerEntries(repo, [{ kind: "MUST", choice: "wrong field" }]),
				/verbatim quote.*not choice/i,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("v6.9 linked git worktree identity & read-only layered PI_SAWTOOTH_BASE_MEMORY_DIR", () => {
	it("derives canonical repo name from commonGitDir in linked git worktrees instead of worktree basename", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sawtooth-wt-name-"));
		const repo = join(root, "kctl-rs");
		const wt = join(root, "kctl-rs", ".orbit", "worktrees", "storage-tui");
		const home = join(root, "mem");
		try {
			mkdirSync(repo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
			writeFileSync(join(repo, "lib.rs"), "pub fn init() {}\n");
			execFileSync("git", ["add", "."], { cwd: repo });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
			mkdirSync(join(repo, ".orbit", "worktrees"), { recursive: true });
			execFileSync("git", ["worktree", "add", "-q", "-b", "orbit/storage-tui", wt], { cwd: repo });

			const mainSlug = resolveProjectSlug(repo, home);
			const wtSlug = resolveProjectSlug(wt, home);
			assert.ok(mainSlug && wtSlug);
			assert.equal(mainSlug.name, "kctl-rs");
			assert.equal(wtSlug.name, "kctl-rs");
			assert.equal(wtSlug.slug, mainSlug.slug);
			assert.ok(wtSlug.slug.startsWith("kctl-rs-"), `expected kctl-rs-*, got ${wtSlug.slug}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reads durable facts live through PI_SAWTOOTH_BASE_MEMORY_DIR while keeping base store strictly read-only", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sawtooth-layered-"));
		const repo = join(root, "herdr-orbit");
		const baseHome = join(root, "canonical-mem");
		const overlayHome = join(root, "overlay-mem");
		const isolatedHome = join(root, "isolated-mem");
		const prevMemDir = process.env.PI_SAWTOOTH_MEMORY_DIR;
		const prevBaseDir = process.env.PI_SAWTOOTH_BASE_MEMORY_DIR;
		try {
			mkdirSync(repo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
			writeFileSync(join(repo, "app.ts"), "export function auth() { return 1; }\n");
			execFileSync("git", ["add", "."], { cwd: repo });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

			const rootSha8 = execFileSync("git", ["rev-list", "--max-parents=0", "--all"], { cwd: repo, encoding: "utf8" })
				.trim()
				.slice(0, 8);
			// Simulate a legacy renamed canonical slug (e.g. herdr-director-<sha8>)
			const legacySlug = "herdr-director-" + rootSha8;

			const baseFact = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: use HS256 auth",
					project: "herdr-orbit",
					tags: ["sawtooth", "decision"],
					slot: "auth-algo",
					created: Date.now() - 10_000,
					createdRaw: new Date(Date.now() - 10_000).toISOString(),
					source: "pi-sawtooth",
					prov: ["app.ts#auth@deadbeef0000:10"],
					body: "Old auth decision.\nfiles: app.ts#auth\n",
				},
				legacySlug,
				{ home: baseHome },
			);
			assert.equal(baseFact.outcome, "saved");

			const baseGlobal = saveMemory(
				{
					id: "",
					type: "fact",
					title: "MUST: prefer offline tests",
					project: "global",
					tags: ["sawtooth", "feedback"],
					category: "feedback",
					created: Date.now() - 9_000,
					createdRaw: new Date(Date.now() - 9_000).toISOString(),
					source: "pi-sawtooth",
					body: "Always keep unit tests offline.\n",
				},
				"_global",
				{ home: baseHome },
			);
			assert.equal(baseGlobal.outcome, "saved");

			const baseSession = saveMemory(
				{
					id: "",
					type: "session",
					title: "handoff",
					project: "herdr-orbit",
					tags: ["sawtooth", "handoff"],
					created: Date.now() - 8_000,
					createdRaw: new Date(Date.now() - 8_000).toISOString(),
					source: "pi-sawtooth",
					body: "Lead handoff baton that must NOT leak into Dev overlay.\n",
				},
				legacySlug,
				{ home: baseHome },
			);
			assert.equal(baseSession.outcome, "saved");

			// Activate overlay + read-only base store via env
			process.env.PI_SAWTOOTH_MEMORY_DIR = overlayHome;
			process.env.PI_SAWTOOTH_BASE_MEMORY_DIR = baseHome;

			assert.equal(memoryBaseStoreHome(), resolve(baseHome));
			// Explicit isolated home must NOT inherit env base store
			assert.equal(memoryBaseStoreHome(isolatedHome), undefined);
			assert.equal(loadProjectAndGlobalMemories(legacySlug, isolatedHome).length, 0);

			// Empty overlay resolves legacy canonical slug from base store
			const resolved = resolveProjectSlug(repo);
			assert.ok(resolved);
			assert.equal(resolved.slug, legacySlug);

			// Reads project + global durable facts from base, excluding base session handoff
			const loaded1 = loadProjectAndGlobalMemories(resolved.slug);
			const ids1 = new Set(loaded1.map((m) => m.id));
			assert.equal(ids1.has(baseFact.id), true);
			assert.equal(ids1.has(baseGlobal.id), true);
			assert.equal(ids1.has(baseSession.id), false);

			// Stamp reacts immediately to live writes in baseHome even before overlay/memories exists
			const stampBefore = computeMemoryStoreStamp(resolved.slug);
			const liveBaseFact = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: live update from Lead",
					project: "herdr-orbit",
					tags: ["sawtooth", "decision"],
					created: Date.now() - 5_000,
					createdRaw: new Date(Date.now() - 5_000).toISOString(),
					source: "pi-sawtooth",
					body: "Added mid-session.\n",
				},
				legacySlug,
				{ home: baseHome },
			);
			assert.equal(liveBaseFact.outcome, "saved");
			const stampAfter = computeMemoryStoreStamp(resolved.slug);
			assert.notEqual(stampAfter, stampBefore);
			assert.equal(loadProjectAndGlobalMemories(resolved.slug).some((m) => m.id === liveBaseFact.id), true);

			// Overlay write on same slot supersedes base fact in-memory WITHOUT archiving/mutating base file
			const overlayOverride = saveHumanMemory({
				cwd: repo,
				title: "DECISION: use EdDSA auth",
				text: "Upgraded to EdDSA in worktree.",
				slot: "auth-algo",
			});
			assert.equal(overlayOverride.outcome, "saved");
			assert.ok(overlayOverride.path?.startsWith(resolve(overlayHome)));
			assert.equal(overlayOverride.superseded.includes(baseFact.id), true);
			assert.equal(overlayOverride.archived.includes(baseFact.id), false);
			assert.equal(existsSync(baseFact.path!), true, "base store file must remain untouched on disk");

			const loaded2 = loadProjectAndGlobalMemories(resolved.slug);
			assert.equal(loaded2.some((m) => m.id === overlayOverride.id), true);
			assert.equal(loaded2.some((m) => m.id === baseFact.id), false, "superseded base fact hidden in overlay view");

			// Archive & refreshProvenance refuse to mutate read-only base store files
			const archRes = archiveMemoryById(liveBaseFact.id, resolved.slug);
			assert.equal(archRes.ok, false);
			assert.match(archRes.message, /read-only base store/i);
			assert.equal(existsSync(liveBaseFact.path!), true);

			const baseFactEntry = loadProjectAndGlobalMemories(resolved.slug, baseHome).find((m) => m.id === baseFact.id)!;
			const refRes = refreshMemoryProvenance(baseFactEntry, repo, { force: true });
			assert.equal(refRes.ok, false);
			assert.match(refRes.message, /read-only base store/i);

			// Doctor reports baseHome and suppresses sync_off warning on layered overlay
			const rep = diagnoseMemoryStore(repo);
			assert.equal(rep.baseHome, resolve(baseHome));
			assert.equal(rep.issues.some((i) => i.kind === "sync_off"), false);
		} finally {
			if (prevMemDir === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
			else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMemDir;
			if (prevBaseDir === undefined) delete process.env.PI_SAWTOOTH_BASE_MEMORY_DIR;
			else process.env.PI_SAWTOOTH_BASE_MEMORY_DIR = prevBaseDir;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
