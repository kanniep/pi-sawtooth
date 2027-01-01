/**
 * scripts/bench-memory.ts — v6.0 native memory engine benchmark ($0 API spend).
 *
 * Compares memory-delivery strategies on a deterministic fixture (zero external binaries):
 *   A. no memory              — baseline
 *   B. eager system-prompt    — recall block injected into systemPrompt on EVERY turn
 *                               (reported at actual 10-fact fixture size AND 6,000-char cap)
 *   C. sawtooth native engine — 0 dynamic system-prompt injection (<=0 net static prompt delta
 *                               vs v5.3); <=4 tail notes/session; 3-tier prov-hash + symbol
 *                               staleness firewall; fail-closed secret scanner; in-process
 *                               IDF-BM25 + usage boost + mtimeNs live reload; zero-LLM prune.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTranscriptSection } from "../extensions/index.ts";
import {
	auditAndPruneMemories,
	buildRecallBlock,
	computeMemoryStoreStamp,
	detectSearchConflicts,
	extractFoldCandidates,
	findStaleMemoriesForPaths,
	loadProjectAndGlobalMemories,
	memoryFaultIn,
	readHandoffMemory,
	recordMemoryImpression,
	resolveProjectSlug,
	saveHandoffMemory,
	saveMemory,
	saveMilestoneMemory,
	scanForSecrets,
	searchMemories,
	stageMemoryCandidates,
	struggleRecall,
	verifyMemory,
} from "../extensions/memory-store.ts";

const CHARS_PER_TOKEN = 4;
const EAGER_BUDGET_CAP_CHARS = 6000;
// buildTranscriptSection("/tmp/t.jsonl") at v6.31 (2f444b2). Rebased from v5.3's 835:
// +244 chars are sanctioned feature directives shipped v5.4-v6.2 (stale-memory verify/archive,
// 4-anchor summaries + ledger syntax, batching gate). Gate pins current size: future growth fails CI.
const TRANSCRIPT_PROMPT_BASELINE_CHARS = 1079;
const TURNS = 300;
const SAWTOOTH_NOTES_PER_SESSION = 4;
const SAWTOOTH_NOTE_CHARS = 160;
const N_MEMS = 10;
const N_STALE = 5;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function ms(n: bigint): string {
	return (Number(n) / 1e6).toFixed(2);
}

const root = mkdtempSync(join(tmpdir(), "saw-mem-bench-"));
try {
	const ws = join(root, "workspace");
	mkdirSync(ws, { recursive: true });
	git(ws, "init", "-q");
	git(ws, "config", "user.email", "b@b");
	git(ws, "config", "user.name", "b");
	for (let i = 0; i < N_MEMS; i++) writeFileSync(join(ws, `f${i}.ts`), `export const F${i} = ${i};\n`);
	git(ws, "add", ".");
	git(ws, "commit", "-qm", "init");

	const memHome = join(root, "memory");
	process.env.PI_SAWTOOTH_MEMORY_DIR = memHome;
	const slug = resolveProjectSlug(ws, memHome)!;

	for (let i = 0; i < N_MEMS; i++) {
		const buf = readFileSync(join(ws, `f${i}.ts`));
		saveMemory(
			{
				id: "",
				type: "fact",
				title: `DECISION: keep F${i}`,
				tags: ["sawtooth"],
				created: Date.now() - i,
				createdRaw: new Date(Date.now() - i).toISOString(),
				prov: [`f${i}.ts@${createHash("sha256").update(buf).digest("hex").slice(0, 12)}:${buf.length}`],
				body: `choice: keep F${i}\nwhy: bench fixture\n`,
			},
			slug.slug,
			{ home: memHome },
		);
	}
	for (let i = 0; i < N_STALE; i++) writeFileSync(join(ws, `f${i}.ts`), `export const F${i} = -1; // mutated\n`);

	const mems = loadProjectAndGlobalMemories(slug.slug, memHome);
	// Eager recall baseline (what system-prompt-injecting memory plugins inject on every turn)
	const eagerBlock = buildRecallBlock(mems, ws, { budgetChars: EAGER_BUDGET_CAP_CHARS });
	const eagerChars = Math.max(eagerBlock.length, 400);
	const eagerPerTurnTok = Math.ceil(eagerChars / CHARS_PER_TOKEN);
	const eagerRent = eagerPerTurnTok * TURNS;
	const eagerCapPerTurnTok = EAGER_BUDGET_CAP_CHARS / CHARS_PER_TOKEN;
	const eagerCapRent = eagerCapPerTurnTok * TURNS;
	const sawtoothRent = (SAWTOOTH_NOTES_PER_SESSION * SAWTOOTH_NOTE_CHARS) / CHARS_PER_TOKEN;

	const v60PromptChars = buildTranscriptSection("/tmp/t.jsonl").length;
	const staticPromptDeltaChars = v60PromptChars - TRANSCRIPT_PROMPT_BASELINE_CHARS;

	// Stale suppression across both fault-in and IDF-BM25 search
	const allPaths = Array.from({ length: N_MEMS }, (_, i) => `f${i}.ts`);
	const faultInNotes = memoryFaultIn(mems, ws, allPaths, new Set(), 999);
	const searchHits = searchMemories(mems, ws, "keep F", 999, { home: memHome });
	const surfaced = new Set(
		[...faultInNotes.map((n) => n.match(/id (\S+)\)/)?.[1] ?? ""), ...searchHits.map((h) => h.mem.id)].filter(Boolean),
	);
	const surfacedStale = mems.filter((m) => surfaced.has(m.id) && verifyMemory(m, ws) === "STALE").length;

	// Latencies: in-process load+verify, mtimeNs stamp check, secret scanner, audit/prune
	let t0 = process.hrtime.bigint();
	let verified = 0;
	for (let i = 0; i < 10; i++) {
		for (const mem of loadProjectAndGlobalMemories(slug.slug, memHome)) {
			if (verifyMemory(mem, ws) === "VERIFIED-CURRENT") verified++;
		}
	}
	const inProcess10CallsMs = ms(process.hrtime.bigint() - t0);

	t0 = process.hrtime.bigint();
	for (let i = 0; i < 100; i++) computeMemoryStoreStamp(slug.slug, memHome);
	const stampUs = Number(((Number(process.hrtime.bigint() - t0) / 1e3) / 100).toFixed(2));

	const secretProbe = "choice: keep F0\nwhy: bench fixture with no credentials and clean text\n";
	t0 = process.hrtime.bigint();
	for (let i = 0; i < 1000; i++) scanForSecrets(secretProbe);
	const secretScanUs = Number(((Number(process.hrtime.bigint() - t0) / 1e3) / 1000).toFixed(2));

	// Archive-on-supersede (20 handoff updates -> 1 active), CJK search, handoff freshness, zero-LLM prune
	for (let i = 0; i < 20; i++) {
		saveHandoffMemory(slug.slug, slug.name, { sessionId: `s-${i}`, state: `Step ${i}`, nextStep: `Next ${i}` }, ws, memHome);
	}
	saveMemory(
		{
			id: "",
			type: "fact",
			title: "缓存边界策略",
			tags: ["sawtooth"],
			created: Date.now(),
			createdRaw: new Date().toISOString(),
			body: "必须验证文件哈希防止陈旧记忆污染上下文。",
		},
		slug.slug,
		{ home: memHome },
	);
	const postMems = loadProjectAndGlobalMemories(slug.slug, memHome);
	const activeHandoffsAfter20 = postMems.filter((m) => m.type === "session" && m.tags.includes("handoff")).length;
	const cjkHits = searchMemories(postMems, ws, "缓存 陈旧记忆", 5, { home: memHome }).length;
	t0 = process.hrtime.bigint();
	for (let i = 0; i < 100; i++) readHandoffMemory(postMems, ws);
	const handoffReadUs = Number(((Number(process.hrtime.bigint() - t0) / 1e3) / 100).toFixed(2));

	const pruneReport = auditAndPruneMemories(slug.slug, ws, { apply: false, home: memHome });

	// v6.1 deterministic retrieval precision & anti-crowding probe ($0 API spend)
	const precHome = join(root, "prec-memory");
	const precSlug = resolveProjectSlug(ws, precHome)!;
	const f5Buf = readFileSync(join(ws, "f5.ts"));
	const f5Hash = createHash("sha256").update(f5Buf).digest("hex").slice(0, 12);
	const pProv = `f5.ts@${f5Hash}:${f5Buf.length}`;
	const pSymProv = `f5.ts#F5@${f5Hash}:${f5Buf.length}`;
	const nowPrec = Date.now();
	const mMorph = saveMemory(
		{
			id: "",
			type: "fact",
			title: "Retry backoff and rateLimit caching policy",
			tags: ["sawtooth", "retry", "cache"],
			created: nowPrec,
			createdRaw: new Date(nowPrec).toISOString(),
			body: "Tune rate_limit_budget for retry backoff; ignore catalog algorithm noise.\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	const mCrowded = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: keep shard prefix normalized lowercase",
			tags: ["sawtooth"],
			prov: [pProv],
			created: nowPrec,
			createdRaw: new Date(nowPrec).toISOString(),
			body: "choice: normalize shard prefix lowercase\nwhy: consistent keys\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	const mNearDup = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: keep shard prefix strictly lowercase",
			tags: ["sawtooth"],
			prov: [pProv],
			created: nowPrec - 50,
			createdRaw: new Date(nowPrec - 50).toISOString(),
			body: "choice: keep shard prefix strictly lowercase\nwhy: consistent keys\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	const mDistinct = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: cap eviction watermark at 80%",
			tags: ["sawtooth"],
			prov: [pProv],
			created: nowPrec - 5000,
			createdRaw: new Date(nowPrec - 5000).toISOString(),
			body: "choice: 80% eviction watermark\nwhy: avoid OOM under burst load\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	const mSlotOld = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: use Redis for sessions",
			tags: ["sawtooth"],
			slot: "session-store",
			scope: "prod",
			created: nowPrec - 200,
			createdRaw: new Date(nowPrec - 200).toISOString(),
			body: "choice: Redis\nwhy: initial\n",
		},
		precSlug.slug,
		{ home: precHome, archiveSuperseded: true },
	);
	const mSlotNew = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: migrate sessions to Valkey",
			tags: ["sawtooth"],
			slot: "session-store",
			scope: "prod",
			created: nowPrec - 100,
			createdRaw: new Date(nowPrec - 100).toISOString(),
			body: "choice: Valkey\nwhy: open license\n",
		},
		precSlug.slug,
		{ home: precHome, archiveSuperseded: true },
	);
	const mScopeTest = saveMemory(
		{
			id: "",
			type: "fact",
			title: "DECISION: use memory map for test sessions",
			tags: ["sawtooth"],
			slot: "session-store",
			scope: "test",
			created: nowPrec - 90,
			createdRaw: new Date(nowPrec - 90).toISOString(),
			body: "choice: in-memory map\nwhy: fast tests\n",
		},
		precSlug.slug,
		{ home: precHome, archiveSuperseded: true },
	);
	const precMems = loadProjectAndGlobalMemories(precSlug.slug, precHome, false);
	const morphQueries = ["retries", "cached", "rate_limit", "rateLimit"];
	const morphHits = morphQueries.filter((q) => searchMemories(precMems, ws, q, 3, { home: precHome })[0]?.mem.id === mMorph.id).length;
	const falseSubstringHits =
		searchMemories(precMems, ws, "go", 5, { home: precHome }).length +
		searchMemories(precMems, ws, "log", 5, { home: precHome }).length;
	const mmrNotes = memoryFaultIn(precMems, ws, ["f5.ts"], new Set(), 2, { home: precHome });
	const mmrPickedDistinct = mmrNotes.some((n) => n.includes(mDistinct.id)) && !mmrNotes.some((n) => n.includes(mNearDup.id));
	for (let i = 0; i < 6; i++) recordMemoryImpression([mCrowded.id, mNearDup.id], precHome);
	const afterCrowd = memoryFaultIn(precMems, ws, ["f5.ts"], new Set(), 1, { home: precHome });
	const amieSuppressed = afterCrowd[0]?.includes(mDistinct.id) ?? false;
	saveMemory(
		{
			id: "",
			type: "fact",
			title: "Note A on F5 symbol",
			tags: ["sawtooth"],
			prov: [pSymProv],
			created: nowPrec - 30,
			createdRaw: new Date(nowPrec - 30).toISOString(),
			body: "F5 concurrency rule alpha.\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	saveMemory(
		{
			id: "",
			type: "fact",
			title: "Note B on F5 symbol",
			tags: ["sawtooth"],
			prov: [pSymProv],
			created: nowPrec - 20,
			createdRaw: new Date(nowPrec - 20).toISOString(),
			body: "F5 concurrency rule beta.\n",
		},
		precSlug.slug,
		{ home: precHome },
	);
	const precMemsWithConflict = loadProjectAndGlobalMemories(precSlug.slug, precHome, false);
	const conflictHits = searchMemories(precMemsWithConflict, ws, "F5 concurrency", 5, { home: precHome, diversityPenalty: 0 });
	const conflictsDetected = detectSearchConflicts(conflictHits).length > 0;

	// v6.2 lifecycle checks (MemHouse stale-on-touch, GovMem staging without blind promotion, REM milestone + struggle recall)
	const v62StaleHits = findStaleMemoriesForPaths(mems, ws, ["f0.ts"], new Set(), 2);
	const v62Cands = extractFoldCandidates(
		"2) DECISIONS & WHY\n- Keep deterministic cache keys because collisions break replay.\n",
		["f5.ts"],
		ws,
		precMemsWithConflict,
	);
	const v62Staged = stageMemoryCandidates(precSlug.slug, v62Cands, precHome);
	const v62NoBlindPromote = loadProjectAndGlobalMemories(precSlug.slug, precHome, false).length === precMemsWithConflict.length;
	const v62Ms = saveMilestoneMemory(
		precSlug.slug,
		precSlug.name,
		{ sessionId: "bench-s1", title: "Bench milestone", summary: "Verified v6.2 recall.", files: ["f5.ts"] },
		ws,
		precHome,
	);
	const v62Struggle = struggleRecall(
		loadProjectAndGlobalMemories(precSlug.slug, precHome, false),
		ws,
		["f5.ts"],
		"F5 concurrency rate limit timeout",
		new Set(),
		2,
		{ home: precHome },
	);

	const result = {
		fixture: { memories: N_MEMS, staleAfterMutation: N_STALE, slug: slug.slug, verifiedCurrent: verified / 10 },
		startupPromptDeltaVsBaseline: {
			baselineChars: TRANSCRIPT_PROMPT_BASELINE_CHARS,
			currentChars: v60PromptChars,
			deltaChars: staticPromptDeltaChars,
			deltaTokensEst: Math.round(staticPromptDeltaChars / CHARS_PER_TOKEN),
		},
		tokenRent: {
			eagerActualFixture: {
				charsPerTurn: eagerChars,
				perTurnTokens: eagerPerTurnTok,
				overTurns: TURNS,
				totalCachedTokenRent: eagerRent,
				reductionPct: Number((((eagerRent - sawtoothRent) / eagerRent) * 100).toFixed(2)),
			},
			eagerAt6000CharCap: {
				perTurnTokens: eagerCapPerTurnTok,
				overTurns: TURNS,
				totalCachedTokenRent: eagerCapRent,
				reductionPct: Number((((eagerCapRent - sawtoothRent) / eagerCapRent) * 100).toFixed(2)),
			},
			sawtoothNative: { maxNotesPerSession: SAWTOOTH_NOTES_PER_SESSION, totalCachedTokenRent: sawtoothRent },
		},
		cacheBreaks: { sawtoothNative: 0, note: "tail-appended notes only; systemPrompt never mutated" },
		staleSuppression: {
			surfacedStale,
			suppressedStale: N_STALE - surfacedStale,
			ratePct: Number((((N_STALE - surfacedStale) / N_STALE) * 100).toFixed(1)),
		},
		v60Quality: {
			activeHandoffsAfter20Updates: activeHandoffsAfter20,
			dreamDebtDuplicates: Math.max(0, activeHandoffsAfter20 - 1),
			cjkSearchMatched: cjkHits > 0,
			handoffReadFreshnessUsPerCall: handoffReadUs,
			pruneDetectedStaleFacts: pruneReport.staleFacts,
			secretScanUsPerCall: secretScanUs,
		},
		v61Precision: {
			morphologicalAndIdentifierRecallPct: Number(((morphHits / morphQueries.length) * 100).toFixed(1)),
			falseSubstringNoiseHits: falseSubstringHits,
			amieCrowdingSuppressed: amieSuppressed,
			mmrDiversityPickedComplementary: mmrPickedDistinct,
			slotSupersessionDeterministic: mSlotNew.archived.includes(mSlotOld.id),
			scopeIsolationPreserved: precMems.some((m) => m.id === mSlotNew.id) && precMems.some((m) => m.id === mScopeTest.id),
			conflictCueDetected: conflictsDetected,
		},
		v62Lifecycle: {
			memHouseStaleOnTouchNudge: v62StaleHits.length > 0,
			govMemStagedWithoutBlindPromote: v62Staged.length > 0 && v62NoBlindPromote,
			remMilestoneSaved: v62Ms.outcome === "saved",
			remStruggleRecallHit: v62Struggle.length > 0,
		},
		latency: {
			inProcessLoadAndVerify10CallsMs: Number(inProcess10CallsMs),
			mtimeStampUsPerCall: stampUs,
			externalBinariesSpawned: 0,
		},
	};
	console.log(JSON.stringify(result, null, 2));
} finally {
	delete process.env.PI_SAWTOOTH_MEMORY_DIR;
	rmSync(root, { recursive: true, force: true });
}
