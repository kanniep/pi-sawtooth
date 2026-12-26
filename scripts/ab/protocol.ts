/**
 * A/B protocol core: shared types, strict-LF JSONL framing, pure event aggregation,
 * seeded RNG, and arm definitions. Offline-testable (no pi spawn, no API spend).
 *
 * Ground truth = actual provider billing captured from pi --mode json events:
 * assistant message_end.message.usage (authoritative) + compaction_end.result.usage.
 */

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

/** Frozen price-table snapshot date for telemetry provenance (v5.2 prereg). */
export const PRICE_TABLE_VERSION = "2026-12-26";

export type ArmName = "baseline-none" | "masking-only" | "summary-only" | "sawtooth-shipped" | "sawtooth";

export interface ArmDef {
	name: ArmName;
	/** Extension file loaded via -e, relative to repo root. null = no extension (native pi). */
	extensionRelPath: string | null;
	description: string;
}

export const ARMS: Record<ArmName, ArmDef> = {
	"baseline-none": { name: "baseline-none", extensionRelPath: null, description: "Native pi default compaction only; no working-memory extension." },
	"masking-only": { name: "masking-only", extensionRelPath: "scripts/ab/arms/masking-only.ts", description: "Tier-0 structural observation masking via context hook; never folds prose." },
	"summary-only": { name: "summary-only", extensionRelPath: "scripts/ab/arms/summary-only.ts", description: "Threshold prose compaction via ctx.compact(); no masking." },
	"sawtooth-shipped": { name: "sawtooth-shipped", extensionRelPath: "extensions/index.ts", description: "Shipped main baseline pi-sawtooth extension (override path via --shipped-ext or PI_AB_SHIPPED_EXT)." },
	sawtooth: { name: "sawtooth", extensionRelPath: "extensions/index.ts", description: "Candidate pi-sawtooth working memory extension under test." },
};

export const ARM_ORDER: ArmName[] = ["baseline-none", "masking-only", "summary-only", "sawtooth-shipped", "sawtooth"];

export interface CallRec { idx: number; ts: number; usage: Usage }
export interface CompactionRec {
	reason: string; tokensBefore: number; estimatedTokensAfter: number;
	usage: Usage | null; aborted: boolean; willRetry: boolean;
}

export interface RunResult {
	taskId: string; seed: number; arm: ArmName; blockId: string; orderIdx: number;
	sessionId: string | null; sessionFile: string | null;
	startedAt: number; endedAt: number; wallMs: number;
	model: string; thinking: string;
	turns: number; toolCalls: number; toolErrors: number;
	calls: CallRec[];
	totalCostUsd: number; totalInput: number; totalOutput: number; totalCacheRead: number; totalCacheWrite: number;
	cacheHitPct: number; peakCtxTokens: number;
	compactions: CompactionRec[]; compactionCount: number; summarizerCostUsd: number;
	retries: number; aborted: boolean;
	success: boolean; successDetail: string;
	rawEventsFile: string | null;
	milestonesPassed?: number; milestonesTotal?: number;
	standingRulesPassed?: number; standingRulesTotal?: number;
	compactCalls?: number; recallCalls?: number; reReadCalls?: number;
	tokenTurnArea?: number;
	cacheHitPostFoldPct?: number | null;
	timedOut?: boolean;
	gitSha?: string;
	/** v5.2 telemetry subset (offline-computable from the event stream). */
	thinkingTokens?: number;
	auxCallCount?: number;
	auxCostUsd?: number;
	failedReason?: string | null;
	priceTableVersion?: string;
	taskHash?: string;
}

export interface AggregateMeta {
	taskId: string; seed: number; arm: ArmName; blockId: string; orderIdx: number;
	model: string; thinking: string; startedAt: number; endedAt?: number; rawEventsFile: string | null;
	success: boolean; successDetail: string;
	timedOut?: boolean; taskDir?: string; gitSha?: string;
	milestonesPassed?: number; milestonesTotal?: number;
	standingRulesPassed?: number; standingRulesTotal?: number;
	taskHash?: string;
}

/** mulberry32 seeded PRNG (deterministic across arms/blocks). */
export function createRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0; a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Fisher-Yates shuffle with seeded rng (randomize arm order within a block). */
export function shuffled<T>(arr: readonly T[], rng: () => number): T[] {
	const a = arr.slice();
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		const tmp = a[i]!; a[i] = a[j]!; a[j] = tmp;
	}
	return a;
}

/**
 * Strict JSONL framing: split ONLY on LF (0x0A), strip an optional preceding CR.
 * Unicode line/paragraph separators (U+2028/U+2029) inside JSON strings are NOT
 * record boundaries (node readline would wrongly split them). Byte-oriented.
 */
export function createJsonlSplitter(): { push(chunk: Buffer | string): string[]; flush(): string[] } {
	let buf = Buffer.alloc(0);
	const drain = (final: boolean): string[] => {
		const out: string[] = [];
		let start = 0;
		for (;;) {
			const nl = buf.indexOf(0x0a, start);
			if (nl < 0) break;
			let end = nl;
			if (end > start && buf[end - 1] === 0x0d) end--;
			const line = buf.subarray(start, end).toString("utf8");
			if (line.length > 0) out.push(line);
			start = nl + 1;
		}
		buf = buf.subarray(start);
		if (final && buf.length > 0) {
			const line = buf.toString("utf8").replace(/\r$/, "");
			if (line.length > 0) out.push(line);
			buf = Buffer.alloc(0);
		}
		return out;
	};
	return {
		push(chunk) { buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")]); return drain(false); },
		flush() { return drain(true); },
	};
}

const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function num(v: unknown): number { return typeof v === "number" && Number.isFinite(v) ? v : 0; }

function readUsage(u: any): Usage {
	if (!u || typeof u !== "object") return { ...ZERO_USAGE, cost: { ...ZERO_USAGE.cost } };
	const c = u.cost ?? {};
	return {
		input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
		totalTokens: num(u.totalTokens),
		cost: { input: num(c.input), output: num(c.output), cacheRead: num(c.cacheRead), cacheWrite: num(c.cacheWrite), total: num(c.total) },
	};
}

/** Prompt-side context tokens for a call (excludes generated output). */
export function promptTokens(u: Usage): number { return u.input + u.cacheRead + u.cacheWrite; }

/**
 * Pure aggregation of pi JSON session events into a RunResult.
 * Main-call cost = sum(assistant message_end usage.cost.total).
 * Summarizer cost = sum(compaction_end.result.usage.cost.total) (direct calls, not turns).
 */
export function aggregateEvents(events: readonly any[], meta: AggregateMeta): RunResult {
	const calls: CallRec[] = [];
	const compactions: CompactionRec[] = [];
	let sessionId: string | null = null;
	let sessionFile: string | null = null;
	let turns = 0, toolCalls = 0, toolErrors = 0, retries = 0, aborted = false;
	let thinkingTokens = 0;
	let compactCalls = 0, recallCalls = 0, reReadCalls = 0;
	const seenReads = new Set<string>();
	const pendingCompactById = new Map<string, "recall" | "compact">();
	const pendingCompactQueue: Array<"recall" | "compact"> = [];
	const pendingReadById = new Map<string, string>();
	const pendingReadQueue: string[] = [];
	const taskPrefix = meta.taskDir ? meta.taskDir.replace(/\/+$/, "") + "/" : null;
	const normReadKey = (p: string, offset: unknown): string => {
		let rel = p;
		if (taskPrefix && rel.startsWith(taskPrefix)) rel = rel.slice(taskPrefix.length);
		rel = rel.replace(/^\.\//, "").replace(/^\/+/, "");
		const off = Number.isFinite(Number(offset)) ? Number(offset) : 1;
		return rel + "#" + String(off);
	};
	let endedAt = Math.max(meta.startedAt, meta.endedAt ?? meta.startedAt);
	let pendingReason = "threshold";
	let nextCallIsPostFold = false;
	let postFoldCr = 0, postFoldDenom = 0, postFoldCalls = 0;

	for (const ev of events) {
		if (!ev || typeof ev !== "object") continue;
		const t = ev.type;
		if (typeof ev.timestamp === "number") endedAt = Math.max(endedAt, ev.timestamp);
		switch (t) {
			case "session":
				sessionId = typeof ev.id === "string" ? ev.id : null;
				sessionFile = typeof ev.file === "string" ? ev.file : null;
				break;
			case "message_end": {
				const m = ev.message;
				if (m && m.role === "assistant" && m.usage) {
					const u = readUsage(m.usage);
					const ts = num(m.timestamp) || endedAt;
					calls.push({ idx: calls.length, ts, usage: u });
					endedAt = Math.max(endedAt, ts);
					if (Array.isArray(m.content)) {
						for (const block of m.content) {
							if (block && block.type === "thinking") {
								const txt = typeof block.thinking === "string" ? block.thinking : (typeof block.text === "string" ? block.text : "");
								thinkingTokens += Math.ceil(txt.length / 3.8);
							}
						}
					}
					if (nextCallIsPostFold) {
						postFoldCr += u.cacheRead;
						postFoldDenom += promptTokens(u);
						postFoldCalls++;
						nextCallIsPostFold = false;
					}
				}
				break;
			}
			case "turn_end": turns++; break;
			case "tool_execution_start": {
				if (ev.toolName === "compact_context") {
					const kind = Array.isArray(ev.args?.recall) ? "recall" : "compact";
					if (typeof ev.toolCallId === "string" && ev.toolCallId.length > 0) {
						pendingCompactById.set(ev.toolCallId, kind);
					} else {
						pendingCompactQueue.push(kind);
					}
				} else if (ev.toolName === "read" && typeof (ev.args?.path ?? ev.args?.file_path) === "string") {
					const readPath = String(ev.args?.path ?? ev.args?.file_path);
					const norm = normReadKey(readPath, ev.args?.offset);
					if (typeof ev.toolCallId === "string" && ev.toolCallId.length > 0) {
						pendingReadById.set(ev.toolCallId, norm);
					} else {
						pendingReadQueue.push(norm);
					}
				}
				break;
			}
			case "tool_execution_end": {
				toolCalls++;
				if (ev.isError) toolErrors++;
				let kind: "recall" | "compact" | undefined;
				if (typeof ev.toolCallId === "string" && pendingCompactById.has(ev.toolCallId)) {
					kind = pendingCompactById.get(ev.toolCallId);
					pendingCompactById.delete(ev.toolCallId);
				} else if (ev.toolName === "compact_context") {
					kind = pendingCompactQueue.shift() ?? "compact";
				}
				if (kind && !ev.isError) {
					if (kind === "recall") recallCalls++;
					else { compactCalls++; nextCallIsPostFold = true; }
				}
				let readKey: string | undefined;
				if (typeof ev.toolCallId === "string" && pendingReadById.has(ev.toolCallId)) {
					readKey = pendingReadById.get(ev.toolCallId);
					pendingReadById.delete(ev.toolCallId);
				} else if (ev.toolName === "read") {
					readKey = pendingReadQueue.shift();
				}
				if (readKey && !ev.isError) {
					if (seenReads.has(readKey)) reReadCalls++;
					else seenReads.add(readKey);
				}
				break;
			}
			case "compaction_start": pendingReason = typeof ev.reason === "string" ? ev.reason : "threshold"; break;
			case "compaction_end": {
				const r = ev.result;
				compactions.push({
					reason: typeof ev.reason === "string" ? ev.reason : pendingReason,
					tokensBefore: num(r?.tokensBefore),
					estimatedTokensAfter: num(r?.estimatedTokensAfter),
					usage: r?.usage ? readUsage(r.usage) : null,
					aborted: ev.aborted === true,
					willRetry: ev.willRetry === true,
				});
				if (ev.aborted !== true) nextCallIsPostFold = true;
				break;
			}
			case "auto_retry_start": retries++; break;
			case "agent_settled": aborted = ev.aborted === true; break;
			default: break;
		}
	}

	let totalInput = 0, totalOutput = 0, totalCacheRead = 0, totalCacheWrite = 0, mainCost = 0, peak = 0, tokenTurnArea = 0;
	for (const c of calls) {
		const pt = promptTokens(c.usage);
		totalInput += c.usage.input; totalOutput += c.usage.output;
		totalCacheRead += c.usage.cacheRead; totalCacheWrite += c.usage.cacheWrite;
		mainCost += c.usage.cost.total; peak = Math.max(peak, pt); tokenTurnArea += pt;
	}
	let summarizerCostUsd = 0, compactionCount = 0;
	for (const c of compactions) { if (!c.aborted) compactionCount++; if (c.usage) summarizerCostUsd += c.usage.cost.total; }
	const auxCallCount = compactions.filter((c) => c.usage !== null).length;
	const failedReason = meta.timedOut ? "timeout" : aborted ? "aborted" : !meta.success ? "check_failed" : null;
	const denom = totalCacheRead + totalInput + totalCacheWrite;
	const cacheHitPct = denom > 0 ? Math.round((totalCacheRead / denom) * 1000) / 10 : 0;

	return {
		taskId: meta.taskId, seed: meta.seed, arm: meta.arm, blockId: meta.blockId, orderIdx: meta.orderIdx,
		sessionId, sessionFile, startedAt: meta.startedAt, endedAt, wallMs: Math.max(0, endedAt - meta.startedAt),
		model: meta.model, thinking: meta.thinking,
		turns, toolCalls, toolErrors, calls,
		totalCostUsd: Math.round((mainCost + summarizerCostUsd) * 1e6) / 1e6,
		totalInput, totalOutput, totalCacheRead, totalCacheWrite,
		cacheHitPct, peakCtxTokens: peak,
		compactions, compactionCount, summarizerCostUsd: Math.round(summarizerCostUsd * 1e6) / 1e6,
		retries, aborted, success: meta.success, successDetail: meta.successDetail, rawEventsFile: meta.rawEventsFile,
		milestonesPassed: meta.milestonesPassed, milestonesTotal: meta.milestonesTotal,
		standingRulesPassed: meta.standingRulesPassed, standingRulesTotal: meta.standingRulesTotal,
		compactCalls, recallCalls, reReadCalls,
		tokenTurnArea,
		cacheHitPostFoldPct: postFoldCalls > 0 && postFoldDenom > 0 ? Math.round((postFoldCr / postFoldDenom) * 1000) / 10 : null,
		...(meta.timedOut !== undefined ? { timedOut: meta.timedOut } : {}),
		...(meta.gitSha ? { gitSha: meta.gitSha } : {}),
		thinkingTokens,
		auxCallCount,
		auxCostUsd: Math.round(summarizerCostUsd * 1e6) / 1e6,
		failedReason,
		priceTableVersion: PRICE_TABLE_VERSION,
		...(meta.taskHash ? { taskHash: meta.taskHash } : {}),
	};
}
