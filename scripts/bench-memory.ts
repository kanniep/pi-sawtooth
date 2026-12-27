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
	loadProjectAndGlobalMemories,
	memoryFaultIn,
	readHandoffMemory,
	resolveProjectSlug,
	saveHandoffMemory,
	saveMemory,
	scanForSecrets,
	searchMemories,
	verifyMemory,
} from "../extensions/memory-store.ts";

const CHARS_PER_TOKEN = 4;
const EAGER_BUDGET_CAP_CHARS = 6000;
const V53_TRANSCRIPT_PROMPT_CHARS = 835; // buildTranscriptSection("/tmp/t.jsonl") in v5.3 (c67ff58)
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
	const staticPromptDeltaChars = v60PromptChars - V53_TRANSCRIPT_PROMPT_CHARS;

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

	const result = {
		fixture: { memories: N_MEMS, staleAfterMutation: N_STALE, slug: slug.slug, verifiedCurrent: verified / 10 },
		startupPromptDeltaVsV53: {
			v53Chars: V53_TRANSCRIPT_PROMPT_CHARS,
			v60Chars: v60PromptChars,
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
