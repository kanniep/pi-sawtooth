/**
 * scripts/bench-memory.ts — v5.4 tinymemory bridge benchmark ($0 API spend).
 *
 * Compares three memory-delivery strategies on a deterministic fixture:
 *   A. no memory          — baseline
 *   B. stock pi-tinymemory — recall block (default 6000-char budget) injected into
 *                            the system prompt on EVERY turn (its own source), no
 *                            repo-anchored staleness verification
 *   C. sawtooth bridge    — 0 system-prompt injection; ≤4 tail notes/session;
 *                            prov-hash staleness firewall; in-process reads
 *
 * Metrics: (1) injected-token rent over a 300-turn session, (2) prefix-cache
 * breaks, (3) stale-memory suppression rate on git-mutated fixtures,
 * (4) recall latency. Sim physics: 4 chars/token (same as scripts/sim.ts).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadProjectAndGlobal, resolveTinySlug, saveTinyMemory, searchTinyMemories, tinyMemoryFaultIn, verifyTinyMemory } from "../extensions/memory-bridge.ts";

const CHARS_PER_TOKEN = 4;
const STOCK_BUDGET_CHARS = 6000; // tinymemory recall --budget default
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

	// Seed the store: N_MEMS prov-anchored facts, then mutate N_STALE of them.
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

	// (1) Injected-token rent over TURNS.
	const stockPerTurn = STOCK_BUDGET_CHARS / CHARS_PER_TOKEN;
	const stockRent = stockPerTurn * TURNS;
	const bridgeRent = (BRIDGE_NOTES_PER_SESSION * BRIDGE_NOTE_CHARS) / CHARS_PER_TOKEN;
	const rentReduction = ((stockRent - bridgeRent) / stockRent) * 100;

	// (3) Stale suppression — stock binary recall vs bridge (staleness firewall).
	const stockOut = spawnSync("tinymemory", ["recall", "--budget", "999999"], { encoding: "utf8", cwd: ws });
	let stockStaleSurfaced = 0;
	for (let i = 0; i < N_STALE; i++) {
		if ((stockOut.stdout ?? "").includes(`keep F${i}`)) stockStaleSurfaced++;
	}
	// Bridge: count stale memories that would actually surface (fault-in + search
	// both filter to VERIFIED-CURRENT, so this is computed, not assumed).
	const mems = loadProjectAndGlobal(slug.slug);
	const allPaths = Array.from({ length: N_MEMS }, (_, i) => `f${i}.ts`);
	const faultInNotes = tinyMemoryFaultIn(mems, ws, allPaths, new Set(), 999);
	const searchHits = searchTinyMemories(mems, ws, "keep F", 999);
	const surfaced = new Set(
		[...faultInNotes.map((n) => n.match(/id (\S+)\)/)?.[1] ?? ""), ...searchHits.map((h) => h.mem.id)].filter(Boolean),
	);
	const bridgeSurfacedStale = mems.filter((m) => surfaced.has(m.id) && verifyTinyMemory(m, ws) === "STALE").length;

	// (4) Latency — binary recall vs in-process load+verify (10 calls each).
	let t0 = process.hrtime.bigint();
	for (let i = 0; i < 10; i++) spawnSync("tinymemory", ["recall", "--budget", "6000"], { encoding: "utf8", cwd: ws });
	const binaryMs = ms(process.hrtime.bigint() - t0);
	t0 = process.hrtime.bigint();
	let verified = 0;
	for (let i = 0; i < 10; i++) {
		for (const mem of loadProjectAndGlobal(slug.slug)) if (verifyTinyMemory(mem, ws) === "VERIFIED-CURRENT") verified++;
	}
	const inProcessMs = ms(process.hrtime.bigint() - t0);

	const result = {
		fixture: { memories: N_MEMS, staleAfterMutation: N_STALE, slug: slug.slug },
		tokenRent: {
			stockPiTinymemory: { perTurn: stockPerTurn, overTurns: TURNS, totalCachedTokenRent: stockRent },
			sawtoothBridge: { perSession: bridgeRent, totalCachedTokenRent: bridgeRent },
			reductionPct: Number(rentReduction.toFixed(2)),
		},
		cacheBreaks: { sawtoothBridge: 0, note: "tail-appended notes only; systemPrompt never mutated (sim invariant)" },
		staleSuppression: {
			stockSurfacedStale: stockStaleSurfaced,
			bridgeSurfacedStale,
			bridgeSuppressed: N_STALE - bridgeSurfacedStale,
			bridgeRatePct: Number((((N_STALE - bridgeSurfacedStale) / N_STALE) * 100).toFixed(1)),
		},
		latency: { binaryRecallMsPerCall: Number(binaryMs) / 10, inProcessMsPerCall: Number(inProcessMs) / 10, speedup: (Number(binaryMs) / Number(inProcessMs)).toFixed(1) },
	};
	console.log(JSON.stringify(result, null, 2));
} finally {
	rmSync(root, { recursive: true, force: true });
}
