#!/usr/bin/env node
/**
 * Shipped-code counterfactual replay across local Pi session logs ($0 API spend).
 * Compares a baseline git ref's `extensions/v4-paging.ts` (default: `c9990bf`, v5.0)
 * against the current working-tree `extensions/v4-paging.ts` across 5 provider cache
 * regimes, split chronologically into Dev (oldest) and Sealed Holdout (newest N).
 *
 * Usage:
 *   node scripts/replay-v51-holdout.ts [--base c9990bf] [--sessions-dir ~/.pi/agent/sessions] [--max-sessions 60] [--holdout 30] [--max-turns 120] [--full] [--json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { VirtualPagingEngine as HeadEngine, getMessageFingerprint } from "../extensions/v4-paging.ts";

interface Regime {
	name: string;
	win: number;
	c: number;
	w: number;
	headSnap: boolean;
}

const REGIMES: Regime[] = [
	{ name: "Claude (LCP 0.10/1.25, 200k)", win: 200_000, c: 0.10, w: 1.25, headSnap: false },
	{ name: "OpenAI (LCP 0.10/1.00, 200k)", win: 200_000, c: 0.10, w: 1.00, headSnap: false },
	{ name: "Qwen (LCP 0.10/1.00, 1M)", win: 1_000_000, c: 0.10, w: 1.00, headSnap: false },
	{ name: "Gemini (HeadSnap 0.05/1.00, 1M)", win: 1_000_000, c: 0.05, w: 1.00, headSnap: true },
	{ name: "DeepSeek (LCP 0.02/1.00, 128k)", win: 128_000, c: 0.02, w: 1.00, headSnap: false },
];

function argVal(flag: string, fallback: string): string {
	const i = process.argv.indexOf(flag);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const isFull = process.argv.includes("--full");
const baseRef = argVal("--base", "c9990bf");
const sessionsDir = resolve(argVal("--sessions-dir", join(homedir(), ".pi/agent/sessions")));
const maxSessions = Math.max(0, Number.parseInt(argVal("--max-sessions", isFull ? "0" : "60"), 10) || 0);
const holdoutCount = Math.max(1, Number.parseInt(argVal("--holdout", isFull ? "100" : "30"), 10) || (isFull ? 100 : 30));
const maxTurns = Math.max(15, Number.parseInt(argVal("--max-turns", isFull ? "250" : "120"), 10) || (isFull ? 250 : 120));
const minBytes = Math.max(0, Number.parseInt(argVal("--min-bytes", "40000"), 10) || 40_000);
const splitMode = argVal("--split", "all").toLowerCase();
const billingMode = argVal("--mode", "std").toLowerCase();
const asJson = process.argv.includes("--json");

if (!existsSync(sessionsDir)) {
	console.error(`Sessions directory not found: ${sessionsDir}`);
	process.exit(1);
}

const ramTmp = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const baseTmpDir = mkdtempSync(join(ramTmp, "sawtooth-base-"));
let baseFile = join(baseTmpDir, "extensions", "v4-paging.ts");
try {
	execFileSync("sh", ["-c", `git archive "${baseRef}" extensions | tar -x -C "${baseTmpDir}"`], { stdio: "ignore" });
	if (!existsSync(baseFile)) throw new Error("missing archived v4-paging.ts");
} catch {
	baseFile = join(baseTmpDir, "base-v4-paging.ts");
	writeFileSync(baseFile, execFileSync("git", ["show", `${baseRef}:extensions/v4-paging.ts`], { encoding: "utf8" }));
}
const baseSourceText = readFileSync(baseFile, "utf8");
const baseSupportsNestedCalls = /parentToolCallId/.test(baseSourceText);
const { VirtualPagingEngine: BaseEngine } = (await import(pathToFileURL(baseFile).href)) as {
	VirtualPagingEngine: typeof HeadEngine;
};

interface ParsedToolResult {
	toolCallId: string;
	toolName: string;
	input?: Record<string, unknown>;
	content: unknown;
	isError: boolean;
	nestedCalls: Array<{ name: string; input?: Record<string, unknown>; isError: boolean }>;
}

interface ParsedTurn {
	messages: any[];
	toolResults: ParsedToolResult[];
}

interface ParsedSession {
	path: string;
	turns: ParsedTurn[];
	cwd?: string;
}

const files: Array<{ path: string; mtimeMs: number }> = [];
function walk(dir: string): void {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) walk(p);
		else if (ent.name.endsWith(".jsonl")) {
			const st = statSync(p);
			if (st.size >= minBytes) files.push({ path: p, mtimeMs: st.mtimeMs });
		}
	}
}
walk(sessionsDir);
files.sort((a, b) => a.mtimeMs - b.mtimeMs);

function parseSession(filePath: string): ParsedSession | null {
	const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
	let cwd: string | undefined;
	const toolInputById = new Map<string, { name: string; input?: Record<string, unknown> }>();
	const msgs: any[] = [];
	const turns: ParsedTurn[] = [];
	let pendingTRs: ParsedToolResult[] = [];
	for (const line of lines) {
		let rec: any;
		try {
			rec = JSON.parse(line);
		} catch {
			continue;
		}
		if (rec.type === "session" && typeof rec.cwd === "string") cwd = rec.cwd;
		if (rec.type !== "message" || !rec.message) continue;
		const m = rec.message;
		if (m.role === "assistant") {
			if (msgs.length > 0 && pendingTRs.length > 0) {
				turns.push({ messages: msgs.slice(), toolResults: pendingTRs });
				pendingTRs = [];
			} else if (msgs.length > 0 && turns.length === 0) {
				turns.push({ messages: msgs.slice(), toolResults: [] });
			}
			if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b?.type === "toolCall" && typeof b.id === "string") {
						toolInputById.set(b.id, { name: String(b.name || ""), input: b.arguments });
					}
				}
			}
			msgs.push(m);
		} else if (m.role === "toolResult") {
			const tcId = String(m.toolCallId || "");
			const meta = toolInputById.get(tcId);
			const nestedCalls: ParsedToolResult["nestedCalls"] = [];
			if (Array.isArray(m.details?.calls)) {
				for (const c of m.details.calls) {
					let cArgs: Record<string, unknown> | undefined;
					const raw = c.args ?? c.arguments;
					if (typeof raw === "string") {
						try {
							cArgs = JSON.parse(raw);
						} catch {}
					} else if (raw && typeof raw === "object") {
						cArgs = raw;
					}
					if (typeof c.name === "string") {
						nestedCalls.push({ name: c.name, input: cArgs, isError: Boolean(c.isError || c.error) });
					}
				}
			}
			pendingTRs.push({
				toolCallId: tcId,
				toolName: String(m.toolName || meta?.name || "tool"),
				input: meta?.input,
				content: m.content,
				isError: Boolean(m.isError),
				nestedCalls,
			});
			msgs.push(m);
		} else if (m.role === "user") {
			msgs.push(m);
		}
		if (turns.length >= maxTurns) break;
	}
	if (turns.length < maxTurns && msgs.length > 0) turns.push({ messages: msgs.slice(), toolResults: pendingTRs });
	if (turns.length < 15) return null;
	return { path: filePath, turns: turns.slice(0, maxTurns), cwd };
}

const scanFiles = maxSessions > 0 ? files.slice(-(maxSessions * 2)) : files;
const parsed: ParsedSession[] = [];
for (const f of scanFiles) {
	const p = parseSession(f.path);
	if (p) parsed.push(p);
}
const selected = maxSessions > 0 && parsed.length > maxSessions ? parsed.slice(-maxSessions) : parsed;

const holdout = selected.slice(-Math.min(holdoutCount, selected.length));
const dev = selected.slice(0, Math.max(0, selected.length - holdout.length));

const tokCache = new WeakMap<object, number>();
const fpCache = new WeakMap<object, string>();
const prodTokCache = new WeakMap<object, number>();
const prodFpCache = new WeakMap<object, string>();
const estTok = (m: any): number => {
	let v = tokCache.get(m);
	if (v === undefined) {
		const s = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
		v = Math.ceil(s.length / 3.8) + 12;
		tokCache.set(m, v);
	}
	return v;
};
const fastFp = (m: any): string => {
	let v = fpCache.get(m);
	if (v === undefined) {
		v = getMessageFingerprint(m);
		fpCache.set(m, v);
	}
	return v;
};
const stripGoogleThinking = (m: any): any => {
	if (m?.role !== "assistant" || !Array.isArray(m.content)) return m;
	const hasThinking = m.content.some((b: any) => b && typeof b === "object" && b.type === "thinking");
	if (!hasThinking) return m;
	const filtered = m.content.filter((b: any) => !b || typeof b !== "object" || b.type !== "thinking");
	return { ...m, content: filtered.length > 0 ? filtered : m.content };
};
const estProdTok = (m: any): number => {
	let v = prodTokCache.get(m);
	if (v === undefined) {
		v = estTok(stripGoogleThinking(m));
		prodTokCache.set(m, v);
	}
	return v;
};
const fastProdFp = (m: any): string => {
	let v = prodFpCache.get(m);
	if (v === undefined) {
		v = getMessageFingerprint(stripGoogleThinking(m));
		prodFpCache.set(m, v);
	}
	return v;
};

function replayOne(EngineCtor: typeof HeadEngine, sess: ParsedSession, regime: Regime, isHead: boolean) {
	const dir = mkdtempSync(join(ramTmp, "saw-rep-"));
	try {
		const useNested = isHead || baseSupportsNestedCalls;
		const engine = new EngineCtor(dir, useNested ? { cwd: sess.cwd } : {});
		let prevFps: string[] = [];
		let prevProdFps: string[] = [];
		let eq = 0;
		let prodEq = 0;
		let peak = 0;
		let area = 0;
		for (let t = 0; t < sess.turns.length; t++) {
			const turn = sess.turns[t]!;
			for (const tr of turn.toolResults) {
				if (useNested && tr.nestedCalls.length) {
					for (let ci = 0; ci < tr.nestedCalls.length; ci++) {
						const c = tr.nestedCalls[ci]!;
						engine.recordAndWrapToolResult({
							toolCallId: tr.toolCallId + "_c" + ci,
							parentToolCallId: tr.toolCallId,
							toolName: c.name,
							input: c.input,
							content: [{ type: "text", text: "" }],
							isError: c.isError,
							...(useNested ? { deferCheckpoint: true } : {}),
						});
					}
				}
				engine.recordAndWrapToolResult({
					toolCallId: tr.toolCallId,
					toolName: tr.toolName,
					input: tr.input,
					content: tr.content,
					isError: tr.isError,
					...(useNested ? { deferCheckpoint: true } : {}),
				});
			}
			const proj = engine.projectMessages(turn.messages, {
				contextWindow: regime.win,
				cachePriceRatio: regime.c,
				cacheWriteMultiplier: regime.w,
				headSnapshotCache: regime.headSnap,
				...(billingMode === "prod" && regime.headSnap ? { thinkingBilledInPrompt: false } : {}),
				turn: t + 1,
				deferRentCheckpoint: true,
			});
			const curFps = proj.messages.map(fastFp);
			const curToks = proj.messages.map(estTok);
			let lcpIdx = 0;
			const minLen = Math.min(prevFps.length, curFps.length);
			while (lcpIdx < minLen && prevFps[lcpIdx] === curFps[lcpIdx]) lcpIdx++;
			let cached = 0;
			if (regime.headSnap) {
				if (lcpIdx === prevFps.length) for (let i = 0; i < lcpIdx; i++) cached += curToks[i]!;
			} else {
				for (let i = 0; i < lcpIdx; i++) cached += curToks[i]!;
			}
			const total = curToks.reduce((a, b) => a + b, 0);
			if (total > peak) peak = total;
			area += total;
			eq += cached * regime.c + Math.max(0, total - cached) * regime.w;
			prevFps = curFps;

			// Google production wire accounting: thinking blocks stripped before wire serialization on headSnap
			if (regime.headSnap) {
				const pFps = proj.messages.map(fastProdFp);
				const pToks = proj.messages.map(estProdTok);
				let pLcp = 0;
				const pMin = Math.min(prevProdFps.length, pFps.length);
				while (pLcp < pMin && prevProdFps[pLcp] === pFps[pLcp]) pLcp++;
				let pCached = 0;
				if (pLcp === prevProdFps.length) for (let i = 0; i < pLcp; i++) pCached += pToks[i]!;
				const pTotal = pToks.reduce((a, b) => a + b, 0);
				prodEq += pCached * regime.c + Math.max(0, pTotal - pCached) * regime.w;
				prevProdFps = pFps;
			} else {
				prodEq = eq;
			}
		}
		const st = engine.getStats();
		return { eq: billingMode === "prod" ? prodEq : eq, stdEq: eq, prodEq, faults: st.faultCount, pinned: st.pinnedCount, peak, area };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function signTestP(w: number, l: number): number {
	const n = w + l;
	if (n === 0) return 1;
	const k = Math.min(w, l);
	let prob = 0;
	let comb = 1;
	for (let i = 0; i <= k; i++) {
		if (i > 0) comb = (comb * (n - i + 1)) / i;
		prob += comb;
	}
	return Math.min(1, 2 * prob * Math.pow(0.5, n));
}

function evalSplit(label: string, subset: ParsedSession[]) {
	const rows = REGIMES.map((regime) => {
		let bEq = 0, cEq = 0, bProdEq = 0, cProdEq = 0, bFaults = 0, cFaults = 0, bPin = 0, cPin = 0, bArea = 0, cArea = 0, bPeak = 0, cPeak = 0;
		let wSig = 0, lSig = 0;
		for (const s of subset) {
			const b = replayOne(BaseEngine, s, regime, false);
			const c = replayOne(HeadEngine, s, regime, true);
			bEq += b.eq; cEq += c.eq;
			bProdEq += b.prodEq; cProdEq += c.prodEq;
			bFaults += b.faults; cFaults += c.faults;
			bPin += b.pinned; cPin += c.pinned;
			bArea += b.area; cArea += c.area;
			bPeak += b.peak; cPeak += c.peak;
			if (c.eq < b.eq * 0.999) wSig++;
			else if (c.eq > b.eq * 1.001) lSig++;
		}
		return {
			regime: regime.name,
			deltaPct: bEq > 0 ? Number((((cEq / bEq) - 1) * 100).toFixed(2)) : 0,
			prodDeltaPct: bProdEq > 0 ? Number((((cProdEq / bProdEq) - 1) * 100).toFixed(2)) : 0,
			areaDeltaPct: bArea > 0 ? Number((((cArea / bArea) - 1) * 100).toFixed(2)) : 0,
			peakDeltaPct: bPeak > 0 ? Number((((cPeak / bPeak) - 1) * 100).toFixed(2)) : 0,
			wins: wSig,
			losses: lSig,
			pTwoSided: Number(signTestP(wSig, lSig).toExponential(2)),
			baseFaults: bFaults,
			headFaults: cFaults,
			faultDeltaPct: bFaults > 0 ? Number((((cFaults / bFaults) - 1) * 100).toFixed(1)) : 0,
			basePins: bPin,
			headPins: cPin,
		};
	});
	return { label, n: subset.length, rows };
}

try {
	const report = {
		baseRef,
		sessionsDir,
		totalQualifying: selected.length,
		maxTurns,
		mode: billingMode,
		dev: splitMode !== "holdout" && dev.length > 0 ? evalSplit("Dev (oldest)", dev) : null,
		holdout: splitMode !== "dev" ? evalSplit(`Sealed Holdout (newest ${holdout.length})`, holdout) : null,
	};
	if (asJson) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`Shipped-code replay: HEAD vs ${baseRef} (${selected.length} qualifying sessions, cap ${maxTurns}t, $0 API spend)`);
		for (const split of [report.dev, report.holdout]) {
			if (!split) continue;
			console.log(`\n=== ${split.label} (n=${split.n}) ===`);
			console.log(`Regime | BilledEq Δ (${billingMode}) | ProdEq Δ | Area Δ | Peak Δ | W/L (>0.1%) | p(2s) | Faults | Pins`);
			for (const r of split.rows) {
				console.log(
					`${r.regime} | ${r.deltaPct >= 0 ? "+" : ""}${r.deltaPct}% | ${r.prodDeltaPct >= 0 ? "+" : ""}${r.prodDeltaPct}% | ${r.areaDeltaPct >= 0 ? "+" : ""}${r.areaDeltaPct}% | ${r.peakDeltaPct >= 0 ? "+" : ""}${r.peakDeltaPct}% | ${r.wins}W/${r.losses}L | ${r.pTwoSided} | ${r.baseFaults}->${r.headFaults} (${r.faultDeltaPct}%) | ${r.basePins}->${r.headPins}`,
				);
			}
		}
	}
} finally {
	rmSync(baseTmpDir, { recursive: true, force: true });
}
