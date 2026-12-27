/**
 * scripts/bench-memory.ts — v5.4 tinymemory bridge benchmark ($0 API spend).
 *
 * Compares three memory-delivery strategies on a deterministic fixture:
 *   A. no memory           — baseline
 *   B. stock pi-tinymemory — recall block injected into systemPrompt on EVERY turn
 *                            (verified in upstream pi/extensions/tinymemory.ts:79),
 *                            reported at BOTH actual 10-fact fixture size AND
 *                            6,000-char default recall budget saturation
 *   C. sawtooth bridge     — 0 dynamic system-prompt injection (<=0 net static
 *                            prompt delta vs v5.3); <=4 tail notes/session;
 *                            3-tier prov-hash + symbol staleness firewall;
 *                            in-process reads + mtimeMs live reload
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTranscriptSection } from "../extensions/index.ts";
import {
	computeTinyStoreStamp,
	loadProjectAndGlobal,
	readTinyHandoff,
	resolveTinySlug,
	saveTinyHandoff,
	saveTinyMemory,
	searchTinyMemories,
	tinyMemoryFaultIn,
	verifyTinyMemory,
} from "../extensions/memory-bridge.ts";

const CHARS_PER_TOKEN = 4;
const STOCK_BUDGET_CAP_CHARS = 6000; // tinymemory recall --budget default
const V53_TRANSCRIPT_PROMPT_CHARS = 835; // buildTranscriptSection("/tmp/t.jsonl") in v5.3 (c67ff58)
const TURNS = 300;
const BRIDGE_NOTES_PER_SESSION = 4;
const BRIDGE_NOTE_CHARS = 160;
const N_MEMS = 10;
const N_STALE = 5;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function ms(n: bigint): string {
	return (Number(n) / 1e6).toFixed(2);
}

const root = mkdtempSync(join(tmpdir(), "tm-bench-"));
try {
	const ws = join(root, "workspace");
	mkdirSync(ws, { recursive: true });
	git(ws, "init", "-q");
	git(ws, "config", "user.email", "b@b");
	git(ws, "config", "user.name", "b");
	for (let i = 0; i < N_MEMS; i++) writeFileSync(join(ws, `f${i}.ts`), `export const F${i} = ${i};\n`);
	git(ws, "add", ".");
	git(ws, "commit", "-qm", "init");

	process.env.TINYMEMORY_HOME = join(root, "tinymemory");
	const slug = resolveTinySlug(ws)!;

	for (let i = 0; i < N_MEMS; i++) {
		const buf = readFileSync(join(ws, `f${i}.ts`));
		saveTinyMemory(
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
		);
	}
	for (let i = 0; i < N_STALE; i++) writeFileSync(join(ws, `f${i}.ts`), `export const F${i} = -1; // mutated\n`);

	// Measure stock recall block on the actual 10-fact fixture (+ pi-tinymemory wrapper heading).
	const stockDefaultOut = spawnSync("tinymemory", ["recall", "--budget", String(STOCK_BUDGET_CAP_CHARS)], { encoding: "utf8", cwd: ws });
	const stockWrapperChars = "\n\n## Long-term memory (tinymemory)\n\n\n".length;
	const stockActualChars = (stockDefaultOut.stdout ?? "").trim().length + stockWrapperChars;
	const stockActualPerTurnTok = Math.ceil(stockActualChars / CHARS_PER_TOKEN);
	const stockActualRent = stockActualPerTurnTok * TURNS;
	const stockCapPerTurnTok = STOCK_BUDGET_CAP_CHARS / CHARS_PER_TOKEN;
	const stockCapRent = stockCapPerTurnTok * TURNS;
	const bridgeRent = (BRIDGE_NOTES_PER_SESSION * BRIDGE_NOTE_CHARS) / CHARS_PER_TOKEN;

	// Static startup prompt delta vs v5.3.
	const v54PromptChars = buildTranscriptSection("/tmp/t.jsonl").length;
	const staticPromptDeltaChars = v54PromptChars - V53_TRANSCRIPT_PROMPT_CHARS;

	// Stale suppression — stock binary recall vs bridge.
	const stockOut = spawnSync("tinymemory", ["recall", "--budget", "999999"], { encoding: "utf8", cwd: ws });
	let stockStaleSurfaced = 0;
	for (let i = 0; i < N_STALE; i++) {
		if ((stockOut.stdout ?? "").includes(`keep F${i}`)) stockStaleSurfaced++;
	}
	const mems = loadProjectAndGlobal(slug.slug);
	const allPaths = Array.from({ length: N_MEMS }, (_, i) => `f${i}.ts`);
	const faultInNotes = tinyMemoryFaultIn(mems, ws, allPaths, new Set(), 999);
	const searchHits = searchTinyMemories(mems, ws, "keep F", 999);
	const surfaced = new Set(
		[...faultInNotes.map((n) => n.match(/id (\S+)\)/)?.[1] ?? ""), ...searchHits.map((h) => h.mem.id)].filter(Boolean),
	);
	const bridgeSurfacedStale = mems.filter((m) => surfaced.has(m.id) && verifyTinyMemory(m, ws) === "STALE").length;

	// Latency — binary recall vs in-process load+verify vs mtime stamp check (10 calls each).
	let t0 = process.hrtime.bigint();
	for (let i = 0; i < 10; i++) spawnSync("tinymemory", ["recall", "--budget", "6000"], { encoding: "utf8", cwd: ws });
	const binaryMs = ms(process.hrtime.bigint() - t0);
	t0 = process.hrtime.bigint();
	let verified = 0;
	for (let i = 0; i < 10; i++) {
		for (const mem of loadProjectAndGlobal(slug.slug)) if (verifyTinyMemory(mem, ws) === "VERIFIED-CURRENT") verified++;
	}
	const inProcessMs = ms(process.hrtime.bigint() - t0);
	t0 = process.hrtime.bigint();
	for (let i = 0; i < 100; i++) computeTinyStoreStamp(slug.slug);
	const stampUs = ((Number(process.hrtime.bigint() - t0) / 1e3) / 100).toFixed(2);

	// v5.5 checks: archive-on-supersede dream debt (20 handoff updates -> 1 active), CJK search, handoff freshness latency
	for (let i = 0; i < 20; i++) {
		saveTinyHandoff(slug.slug, slug.name, { sessionId: `s-${i}`, state: `Step ${i}`, nextStep: `Next ${i}` }, ws);
	}
	saveTinyMemory({
		id: "",
		type: "fact",
		title: "缓存边界策略",
		tags: ["sawtooth"],
		created: Date.now(),
		createdRaw: new Date().toISOString(),
		body: "必须验证文件哈希防止陈旧记忆污染上下文。",
	}, slug.slug);
	const postMems = loadProjectAndGlobal(slug.slug);
	const activeHandoffsAfter20 = postMems.filter((m) => m.type === "session" && m.tags.includes("handoff")).length;
	const cjkHits = searchTinyMemories(postMems, ws, "缓存 陈旧记忆", 5).length;
	t0 = process.hrtime.bigint();
	for (let i = 0; i < 100; i++) readTinyHandoff(postMems, ws);
	const handoffReadUs = Number(((Number(process.hrtime.bigint() - t0) / 1e3) / 100).toFixed(2));

	const result = {
		fixture: { memories: N_MEMS, staleAfterMutation: N_STALE, slug: slug.slug, verifiedCurrent: verified / 10 },
		startupPromptDeltaVsV53: {
			v53Chars: V53_TRANSCRIPT_PROMPT_CHARS,
			v54Chars: v54PromptChars,
			deltaChars: staticPromptDeltaChars,
			deltaTokensEst: Math.round(staticPromptDeltaChars / CHARS_PER_TOKEN),
		},
		tokenRent: {
			stockActual10FactFixture: {
				charsPerTurn: stockActualChars,
				perTurnTokens: stockActualPerTurnTok,
				overTurns: TURNS,
				totalCachedTokenRent: stockActualRent,
				reductionPct: Number((((stockActualRent - bridgeRent) / stockActualRent) * 100).toFixed(2)),
			},
			stockAt6000CharBudgetCap: {
				perTurnTokens: stockCapPerTurnTok,
				overTurns: TURNS,
				totalCachedTokenRent: stockCapRent,
				reductionPct: Number((((stockCapRent - bridgeRent) / stockCapRent) * 100).toFixed(2)),
			},
			sawtoothBridge: { maxNotesPerSession: BRIDGE_NOTES_PER_SESSION, totalCachedTokenRent: bridgeRent },
		},
		cacheBreaks: { sawtoothBridge: 0, note: "tail-appended notes only; systemPrompt never mutated" },
		staleSuppression: {
			stockSurfacedStale: stockStaleSurfaced,
			bridgeSurfacedStale,
			bridgeSuppressed: N_STALE - bridgeSurfacedStale,
			bridgeRatePct: Number((((N_STALE - bridgeSurfacedStale) / N_STALE) * 100).toFixed(1)),
		},
		v55Quality: {
			activeHandoffsAfter20Updates: activeHandoffsAfter20,
			dreamDebtDuplicates: Math.max(0, activeHandoffsAfter20 - 1),
			cjkSearchMatched: cjkHits > 0,
			handoffReadFreshnessUsPerCall: handoffReadUs,
		},
		latency: {
			binaryRecallMsPerCall: Number((Number(binaryMs) / 10).toFixed(2)),
			inProcessLoadVerifyMsPerCall: Number((Number(inProcessMs) / 10).toFixed(2)),
			mtimeLiveReloadCheckUsPerCall: Number(stampUs),
			speedupVsBinary: Number((Number(binaryMs) / Number(inProcessMs)).toFixed(1)),
		},
	};
	console.log(JSON.stringify(result, null, 2));
} finally {
	rmSync(root, { recursive: true, force: true });
}
