/**
 * scripts/bench-lifecycle.ts — v5.5 end-to-end extension lifecycle profiler ($0 API spend).
 *
 * Includes V8 TurboFan warmup + live checksum sink, multi-horizon (50 / 200 / 500 turns)
 * HDR distributions (p50/p95/p99/max) across all hot lifecycle hooks, cold/warm session_start,
 * read_ref({query}), /handoff, mid-turn disk I/O counters, and heap delta telemetry.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import sawtoothExtension from "../extensions/index.ts";
import { clearRepoIdentityCaches } from "../extensions/repo-identity.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function stats(arr: number[]) {
	if (arr.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0 };
	const sorted = [...arr].sort((a, b) => a - b);
	const pick = (p: number) => Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!.toFixed(3));
	return { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1) };
}

function nowMs(): number {
	return Number(process.hrtime.bigint()) / 1e6;
}

function createHarness(cwd: string, sessionDir: string) {
	const sm = SessionManager.create(cwd, sessionDir);
	const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const pi: any = {
		on: (ev: string, fn: any) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerTool: (t: any) => tools.set(t.name, t),
		registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		registerMessageRenderer: () => {},
	};
	sawtoothExtension(pi);
	const ctx: any = {
		cwd,
		hasUI: false,
		sessionManager: sm,
		model: { id: "bench-model", provider: "bench", contextWindow: 1_000_000, reasoning: true },
		modelRegistry: { getAvailable: () => [] },
		ui: { notify: () => {}, setFooter: () => {} },
	};
	return {
		sm,
		ctx,
		tools,
		commands,
		emit: async (ev: string, payload: any) => {
			let res: any;
			for (const fn of handlers.get(ev) ?? []) {
				const out = await fn(payload, ctx);
				if (out !== undefined) res = out;
			}
			return res;
		},
	};
}

async function runHorizon(repo: string, sessDir: string, turns: number, bigPayload: string) {
	const h = createHarness(repo, sessDir);
	await h.emit("session_start", { type: "session_start", reason: "startup" });
	h.sm.appendMessage({ role: "user", content: `Run ${turns}-turn workload`, timestamp: 1000 } satisfies UserMessage);

	const toolCallMs: number[] = [];
	const toolResultMs: number[] = [];
	const turnEndMs: number[] = [];
	const perTurnMs: number[] = [];
	let checksum = 0;
	const heapBefore = process.memoryUsage().heapUsed;

	for (let i = 0; i < turns; i++) {
		const tcId = `tc_${turns}_${i}`;
		const file = `mod${i % 20}.ts`;
		const isBig = i % 2 === 1;
		const body = isBig ? bigPayload : `ok ${i}`;

		let s = nowMs();
		const tcRes = await h.emit("tool_call", { type: "tool_call", toolCallId: tcId, toolName: "read", input: { path: file } });
		const dtTc = nowMs() - s;
		toolCallMs.push(dtTc);
		if (tcRes) checksum += 1;

		const aMsg: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: tcId, name: "read", arguments: { path: file } }],
			api: "openai-responses",
			provider: "bench",
			model: "bench-model",
			usage: { input: 5000, output: 100, cacheRead: 4500, cacheWrite: 0, totalTokens: 5100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 2000 + i * 10,
		};
		const aId = h.sm.appendMessage(aMsg);

		s = nowMs();
		const trRes = await h.emit("tool_result", {
			type: "tool_result",
			toolCallId: tcId,
			toolName: "read",
			input: { path: file },
			content: [{ type: "text", text: body }],
			isError: false,
		});
		const dtTr = nowMs() - s;
		toolResultMs.push(dtTr);
		if (trRes) checksum += 2;

		const trMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: tcId,
			toolName: "read",
			content: [{ type: "text", text: body }],
			isError: false,
			timestamp: 2005 + i * 10,
		};
		const trId = h.sm.appendMessage(trMsg);

		s = nowMs();
		await h.emit("turn_end", {
			type: "turn_end",
			turnIndex: i + 1,
			message: aMsg,
			messageEntryId: aId,
			toolResults: [trMsg],
			toolResultEntryIds: [trId],
			entries: [],
		});
		const dtTe = nowMs() - s;
		turnEndMs.push(dtTe);
		perTurnMs.push(dtTc + dtTr + dtTe);
	}

	const heapDeltaMb = Number(((process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)).toFixed(2));
	const sessRoot = join(process.env.PI_CODING_AGENT_DIR!, "pi-sawtooth", "sessions", h.sm.getSessionId()!);
	const refsBeforeFlush = existsSync(join(sessRoot, "refs")) ? readdirSync(join(sessRoot, "refs")).length : 0;
	const checkpointBeforeFlush = existsSync(join(sessRoot, "v4-paging.json"));
	await h.emit("agent_end", { type: "agent_end" });
	const refsAfterFlush = existsSync(join(sessRoot, "refs")) ? readdirSync(join(sessRoot, "refs")).length : 0;
	const checkpointAfterFlush = existsSync(join(sessRoot, "v4-paging.json"));

	return {
		h,
		summary: {
			turns,
			perTurnMs: stats(perTurnMs),
			toolCallMs: stats(toolCallMs),
			toolResultMs: stats(toolResultMs),
			turnEndMs: stats(turnEndMs),
			heapDeltaMb,
			checksum,
			diskIo: {
				foldableToolResults: Math.floor(turns / 2),
				refFilesWrittenMidTurn: refsBeforeFlush,
				checkpointWrittenMidTurn: checkpointBeforeFlush,
				refFilesWrittenAfterFlush: refsAfterFlush,
				checkpointWrittenAfterFlush: checkpointAfterFlush,
			},
		},
	};
}

const root = mkdtempSync(join(tmpdir(), "saw-lifecycle-"));
const prevAgent = process.env.PI_CODING_AGENT_DIR;
const prevMemDir = process.env.PI_SAWTOOTH_MEMORY_DIR;
const prevBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PI_SAWTOOTH_MEMORY_DIR = join(root, "memory");
process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";

try {
	const repo = join(root, "repo");
	const sessDir = join(root, "sessions");
	mkdirSync(repo, { recursive: true });
	mkdirSync(sessDir, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "b@b");
	git(repo, "config", "user.name", "b");
	for (let i = 0; i < 20; i++) {
		writeFileSync(join(repo, `mod${i}.ts`), `export function helper${i}(x: number) { return x + ${i}; }\n`);
	}
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");

	// 1. Cold session_start (no persisted repo-roots cache yet)
	clearRepoIdentityCaches();
	const hCold = createHarness(repo, sessDir);
	let t0 = nowMs();
	await hCold.emit("session_start", { type: "session_start", reason: "startup" });
	const coldStartMs = Number((nowMs() - t0).toFixed(2));

	// Seed 10 durable memories via compact_context
	const compactTool = hCold.tools.get("compact_context")!;
	const ledgerInputs = Array.from({ length: 10 }, (_, i) => ({
		kind: "DECISION",
		files: [`mod${i}.ts#helper${i}`],
		choice: `Keep helper${i} pure and deterministic`,
		why: `Benchmark fixture invariant ${i}`,
	}));
	await compactTool.execute("tc_seed", { ledger: ledgerInputs }, undefined, undefined, hCold.ctx);

	// 2. V8 TurboFan warmup (discarded)
	const bigPayload = Array.from({ length: 50 }, (_, j) => `trace line ${j}: helper output payload`).join("\n");
	await runHorizon(repo, sessDir, 20, bigPayload);

	// 3. Warm session_start (in-process + persisted cache, 5 samples)
	const warmStarts: number[] = [];
	for (let i = 0; i < 5; i++) {
		const hw = createHarness(repo, sessDir);
		t0 = nowMs();
		await hw.emit("session_start", { type: "session_start", reason: "startup" });
		warmStarts.push(nowMs() - t0);
	}

	// 4. Multi-horizon runs (50 / 200 / 500 turns)
	const h50 = await runHorizon(repo, sessDir, 50, bigPayload);
	const h200 = await runHorizon(repo, sessDir, 200, bigPayload);
	const h500 = await runHorizon(repo, sessDir, 500, bigPayload);

	// 5. 50 read_ref({query}) searches on the 200-turn session
	const readRefTool = h200.h.tools.get("read_ref")!;
	const queryMs: number[] = [];
	for (let i = 0; i < 50; i++) {
		const s = nowMs();
		await readRefTool.execute(`q_${i}`, { query: `helper${i % 10} deterministic` }, undefined, undefined, h200.h.ctx);
		queryMs.push(nowMs() - s);
	}

	// 6. /handoff compilation latency
	t0 = nowMs();
	await h200.h.commands.get("handoff")!.handler("Continue benchmark audit", h200.h.ctx);
	const handoffMs = Number((nowMs() - t0).toFixed(2));

	console.log(JSON.stringify({
		sessionStartMs: { cold: coldStartMs, warm: stats(warmStarts) },
		horizons: {
			t50: h50.summary,
			t200: h200.summary,
			t500: h500.summary,
		},
		readRefQueryMs: stats(queryMs),
		handoffMs,
	}, null, 2));
} finally {
	if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgent;
	if (prevMemDir === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
	else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMemDir;
	if (prevBg === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
	else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevBg;
	rmSync(root, { recursive: true, force: true });
}
