#!/usr/bin/env node
/**
 * iter5 REAL-DATA safety test (offline, $0). Drives the SHIPPING VirtualPagingEngine over the
 * real 94-turn hindcast fixture and verifies what the cost replay cannot:
 *   (1) LOSSLESS round-trip: every paged-out ref file is a byte-exact redacted copy of the
 *       original tool output (no prose, no corruption), recoverable via read_ref.
 *   (2) wire == 0 (prefix-cache monotonicity) on the real gate.
 *   (3) recall churn: how many later tool calls re-reference an already-folded artifact key
 *       (the read_ref demand the resident-token replay does not bill) at hotWin4 vs hotWin8.
 * Usage: node scripts/realtest-hotwindow.ts [--json]
 */
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	VirtualPagingEngine, estimateMessageTokens, extractTextAndMedia,
	DEFAULT_PAGING_CONFIG, type PagingConfig, type PagingMessageLike,
} from "../extensions/v4-paging.ts";
import { redactSecrets } from "../extensions/secret-scan.ts";
import { extractFoldableCallArg } from "../extensions/paging-provenance.ts";
import { loadRealHindcastTurns, REAL_HINDCAST_FIXTURE, type ReplayTurn } from "./replay-traces.ts";

const QWEN = { contextWindow: 1_000_000, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 1.6 };
const CLAUDE = { contextWindow: 200_000, cacheReadRatio: 0.10, cacheWriteMultiplier: 1.25, headSnapshotCache: false, inputPricePerM: 3.0 };

function artifactKey(toolName: string, args: Record<string, unknown>): string {
	const a = args ?? {};
	if (typeof a.path === "string") return toolName + ":" + a.path;
	if (typeof a.command === "string") return "bash:" + a.command.trim().slice(0, 160);
	if (typeof a.pattern === "string") return "grep:" + a.pattern + (typeof a.path === "string" ? "@" + a.path : "");
	return toolName + ":" + JSON.stringify(a).slice(0, 160);
}
const safeText = (content: unknown) => redactSecrets(extractTextAndMedia(content).text).text;

interface Report {
	id: string; flushes: number; foldedItems: number; wireIssues: number; peakCtxK: number;
	costQwen: number; costClaude: number;
	refsOnDisk: number; losslessPass: number; losslessFail: number; orphanRefs: number;
	recallDemand: number; recallKeys: string[];
}

function run(turns: readonly ReplayTurn[], id: string, config: PagingConfig | null): Report {
	const dir = mkdtempSync(join(tmpdir(), "realtest-hotwin-"));
	try {
		const eng = config ? new VirtualPagingEngine(dir, config) : null;
		// original expected safe text + artifact key per toolCallId
		const expected = new Map<string, string>();
		const keyOf = new Map<string, string>();
		const stepOf = new Map<string, number>();
		const toolNameOf = new Map<string, string>();
		let idx = 0;
		for (const t of turns) for (const m of t.messages) {
			if (m.role === "toolResult" && m.toolCallId) {
				expected.set(m.toolCallId, safeText(m.content));
				toolNameOf.set(m.toolCallId, m.toolName ?? "tool");
				keyOf.set(m.toolCallId, artifactKey(m.toolName ?? "tool", t.toolInputs[m.toolCallId] ?? {}));
				stepOf.set(m.toolCallId, idx++);
			}
		}
		// Folded CALL ARGS (codemode code / bash command / write content / edit edits) are also
		// paged out verbatim; include their redacted source text in the lossless expected set.
		const callArgSafe = new Set<string>();
		for (const t of turns) for (const [tcId, args] of Object.entries(t.toolInputs)) {
			const info = extractFoldableCallArg({ type: "toolCall", id: tcId, name: toolNameOf.get(tcId) ?? "tool", arguments: args });
			if (info) callArgSafe.add(redactSecrets(info.rawText).text);
		}
		const foldedTc = new Set<string>();          // toolCallIds that got paged out
		const foldedKeyStep = new Map<string, number>(); // artifactKey -> step where folded
		let recallDemand = 0; const recallKeys = new Set<string>();

		const sigCache = new WeakMap<PagingMessageLike, { sig: string; tokens: number }>();
		const getSig = (m: PagingMessageLike) => {
			let e = sigCache.get(m);
			if (!e) { e = { sig: JSON.stringify({ role: m.role, toolCallId: m.toolCallId, content: m.content }), tokens: estimateMessageTokens(m, 3.8) }; sigCache.set(m, e); }
			return e;
		};
		const costFor = (regime: typeof QWEN) => {
			let prevSigs: string[] = []; const history: PagingMessageLike[] = [];
			let flushes = 0, foldedItems = 0, wireIssues = 0, peakCtx = 0, equiv = 0;
			const cdir = mkdtempSync(join(tmpdir(), "realtest-cost-"));
			const e2 = config ? new VirtualPagingEngine(cdir, config) : null;
			try {
				for (const turn of turns) {
					for (const msg of turn.messages) {
						if (e2 && msg.role === "toolResult" && msg.toolCallId)
							e2.recordAndWrapToolResult({ toolCallId: msg.toolCallId, toolName: msg.toolName ?? "tool", input: turn.toolInputs[msg.toolCallId], content: msg.content, isError: msg.isError });
						history.push(msg);
					}
					let projected: readonly PagingMessageLike[] = history; let mutated = false;
					if (e2) {
						const res = e2.projectMessages(history, { contextWindow: regime.contextWindow, cachePriceRatio: regime.cacheReadRatio, cacheWriteMultiplier: regime.cacheWriteMultiplier, headSnapshotCache: regime.headSnapshotCache });
						if (res.didFlush) { flushes++; foldedItems += res.foldedInBatch; mutated = true; }
						projected = res.messages ?? history;
					}
					let totalTok = 0; const curSigs: string[] = []; const curToks: number[] = [];
					for (const m of projected) { const s = getSig(m); curSigs.push(s.sig); curToks.push(s.tokens); totalTok += s.tokens; }
					let mc = 0; const lim = Math.min(prevSigs.length, curSigs.length);
					while (mc < lim && prevSigs[mc] === curSigs[mc]) mc++;
					const broken = prevSigs.length > 0 && mc < prevSigs.length;
					if (broken && !mutated) wireIssues++;
					let lcpTok = 0; if (!(regime.headSnapshotCache && broken)) for (let i = 0; i < mc; i++) lcpTok += curToks[i]!;
					prevSigs = curSigs; if (totalTok > peakCtx) peakCtx = totalTok;
					const cacheRead = Math.min(totalTok, lcpTok); const uncached = Math.max(0, totalTok - cacheRead);
					const isExplicit = regime.cacheWriteMultiplier > 1.0;
					const cacheWrite = isExplicit ? uncached : 0; const input = isExplicit ? 0 : uncached;
					equiv += input + regime.cacheWriteMultiplier * cacheWrite + regime.cacheReadRatio * cacheRead;
				}
			} finally { rmSync(cdir, { recursive: true, force: true }); }
			return { cost: Math.round((equiv / 1e6) * regime.inputPricePerM * 1000) / 1000, flushes, foldedItems, wireIssues, peakCtxK: Math.round(peakCtx / 100) / 10 };
		};

		// main lossless/recall run on Qwen geometry
		const history: PagingMessageLike[] = [];
		let flushes = 0, foldedItems = 0, wireIssues = 0, peakCtx = 0;
		let prevSigs: string[] = [];
		for (const turn of turns) {
			for (const msg of turn.messages) {
				if (eng && msg.role === "toolResult" && msg.toolCallId) {
					eng.recordAndWrapToolResult({ toolCallId: msg.toolCallId, toolName: msg.toolName ?? "tool", input: turn.toolInputs[msg.toolCallId], content: msg.content, isError: msg.isError });
					// recall demand: this call re-references a key folded >10 steps earlier
					const k = keyOf.get(msg.toolCallId)!; const fs = foldedKeyStep.get(k); const st = stepOf.get(msg.toolCallId)!;
					if (fs !== undefined && st - fs > 10) { recallDemand++; recallKeys.add(k); }
				}
				history.push(msg);
			}
			let projected: readonly PagingMessageLike[] = history; let mutated = false;
			if (eng) {
				const res = eng.projectMessages(history, { contextWindow: QWEN.contextWindow, cachePriceRatio: QWEN.cacheReadRatio, cacheWriteMultiplier: QWEN.cacheWriteMultiplier, headSnapshotCache: QWEN.headSnapshotCache });
				if (res.didFlush) { flushes++; foldedItems += res.foldedInBatch; mutated = true; }
				projected = res.messages ?? history;
				// detect newly folded handles -> map refId/toolCallId, mark key folded
				for (const m of projected) {
					if (m.role !== "toolResult" || !m.toolCallId || foldedTc.has(m.toolCallId)) continue;
					const txt = extractTextAndMedia(m.content).text;
					const mm = txt.match(/\[Paged out #([^\s|]+)[\s|]/);
					if (mm && txt.includes("read_ref")) {
						foldedTc.add(m.toolCallId);
						const k = keyOf.get(m.toolCallId); if (k !== undefined && !foldedKeyStep.has(k)) foldedKeyStep.set(k, stepOf.get(m.toolCallId)!);
					}
				}
			}
			let totalTok = 0; const curSigs: string[] = []; const curToks: number[] = [];
			for (const m of projected) { const s = getSig(m); curSigs.push(s.sig); curToks.push(s.tokens); totalTok += s.tokens; }
			let mc = 0; const lim = Math.min(prevSigs.length, curSigs.length);
			while (mc < lim && prevSigs[mc] === curSigs[mc]) mc++;
			const broken = prevSigs.length > 0 && mc < prevSigs.length;
			if (broken && !mutated) wireIssues++;
			let lcpTok = 0; if (!(QWEN.headSnapshotCache && broken)) for (let i = 0; i < mc; i++) lcpTok += curToks[i]!;
			prevSigs = curSigs; if (totalTok > peakCtx) peakCtx = totalTok;
		}

		// LOSSLESS round-trip: read every ref file on disk, compare to expected redacted original.
		const expectedSet = new Set<string>([...expected.values(), ...callArgSafe]);
		let refsOnDisk = 0, losslessPass = 0, losslessFail = 0, orphanRefs = 0;
		if (eng) {
			const files = readdirSync(eng.refsDir).filter((f) => f.endsWith(".txt"));
			for (const f of files) {
				refsOnDisk++;
				const body = readFileSync(join(eng.refsDir, f), "utf8");
				if (expectedSet.has(body)) losslessPass++; else { losslessFail++; if (!expectedSet.has(body)) orphanRefs++; }
			}
		}
		const cq = costFor(QWEN); const cc = costFor(CLAUDE);
		return { id, flushes: cq.flushes, foldedItems: cq.foldedItems, wireIssues: cq.wireIssues + wireIssues + cc.wireIssues, peakCtxK: cq.peakCtxK,
			costQwen: cq.cost, costClaude: cc.cost, refsOnDisk, losslessPass, losslessFail, orphanRefs,
			recallDemand, recallKeys: [...recallKeys].slice(0, 8) };
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

function main() {
	const turns = loadRealHindcastTurns(REAL_HINDCAST_FIXTURE);
	const configs: Array<[string, PagingConfig | null]> = [
		["stock-none", null],
		["v4.2-fixed_horizon", { ...DEFAULT_PAGING_CONFIG, schedulingPolicy: "fixed_horizon" }],
		["v4.3-lazy-hotWin8(old)", { ...DEFAULT_PAGING_CONFIG, hotWindowTurns: 8 }],
		["v4.3-lazy-hotWin4(NEW)", { ...DEFAULT_PAGING_CONFIG }],
		["v4.3-lazy-hotWin2", { ...DEFAULT_PAGING_CONFIG, hotWindowTurns: 2 }],
	];
	const reports = configs.map(([id, cfg]) => run(turns, id, cfg));
 const json = process.argv.includes("--json");
	if (json) { console.log(JSON.stringify({ fixture: REAL_HINDCAST_FIXTURE, turns: turns.length, reports }, null, 2)); }
	else {
		console.log(`REAL-DATA test — ${turns.length} turns, shipping VirtualPagingEngine (offline $0)\n`);
		console.log("config                    flush  wire  refs  lossless  orphan  recall  $Qwen  $Claude  peakK");
		for (const r of reports) {
			console.log(
				r.id.padEnd(25) + String(r.flushes).padStart(5) + String(r.wireIssues).padStart(6) +
				String(r.refsOnDisk).padStart(6) + `${r.losslessPass}/${r.losslessPass + r.losslessFail}`.padStart(10) +
				String(r.orphanRefs).padStart(8) + String(r.recallDemand).padStart(8) +
				String(r.costQwen).padStart(7) + String(r.costClaude).padStart(9) + String(r.peakCtxK).padStart(7));
		}
	}
	const bad = reports.filter((r) => r.wireIssues > 0 || r.losslessFail > 0 || r.orphanRefs > 0);
	if (bad.length) { console.error("\nFAIL: " + bad.map((b) => `${b.id}(wire=${b.wireIssues},losslessFail=${b.losslessFail},orphan=${b.orphanRefs})`).join("; ")); process.exit(1); }
	console.log("\nPASS: wire==0 and every paged-out ref is a byte-exact lossless copy of the real tool output.");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
