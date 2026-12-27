/**
 * v5.0 Verification Suite (PLAN.md §4.1):
 * - Phase 1: Content-verified WeakMap token/fingerprint cache + mutation invalidation,
 *   3-tier NativeSessionBridge.syncFromSession (O(1) / O(delta) / O(N)) exact equivalence,
 *   turn-deduped & dirty-gated rent checkpointing, and forceEmergencySweep (>=92% overflow guard).
 * - Phase 2: Worktree-safe ProjectRecordStore per-session shards, parallel multi-session safety,
 *   code-aware Okapi BM25 ranking, VibeMemBench form-degradation firewall (<=10L / <=600c),
 *   and read-only cross-session #obs_NNN & JSONL span drill-down.
 * - Phase 3 & 4: Repo-verified LEDGER.md (verbatim MUST guard arXiv:2608.24569v2, MemTrace
 *   VERIFIED-CURRENT / MODIFIED-SYMBOL-PRESENT / STALE provenance, 50-entry archive cap),
 *   byte-identical startup prefix across sessions, /handoff baton, and 3 U-curve reset signals.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import {
	factToLedgerEntry,
	loadProjectAndGlobalMemories,
	readHandoffMemory,
	resolveProjectSlug,
} from "../extensions/memory-store.ts";
import sawtoothExtension, {
	appendLedgerEntries,
	buildTranscriptSection,
	collectRepoSnapshot,
	compileHandoffPacket,
	evaluateSessionResetSignal,
	getMessageFingerprint,
	NativeSessionBridge,
	parseLedger,
	ProjectRecordStore,
	readHandoffPacket,
	sanitizeForIndex,
	sanitizeHandoffState,
	searchLedger,
	tokenizeCodeQuery,
	verifyLedgerEntry,
	VirtualPagingEngine,
	writeHandoffPacket,
} from "../extensions/index.ts";
import { compactCodemodeSection } from "../extensions/prompt-hygiene.ts";
import { estimateMessageTokens } from "../extensions/v4-paging.ts";

function applyBoundaryDrafts(sm: SessionManager, drafts: SessionBoundaryDraft[]): void {
	for (const draft of drafts) {
		switch (draft.type) {
			case "custom":
				sm.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				sm.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
				break;
			case "context_edit":
				sm.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction":
				sm.appendCompaction(draft.summary, draft.firstKeptEntryId, 10_000, draft.details, true, draft.usage);
				break;
		}
	}
}

function makeUser(text: string, ts = 1000): UserMessage {
	return { role: "user", content: text, timestamp: ts };
}

function makeAssistantCall(callId: string, cmd: string, ts = 1100, inputTok = 10_000): AssistantMessage {
	return {
		role: "assistant",
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-4-carbon",
		content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: cmd } }],
		stopReason: "toolUse",
		usage: {
			input: 2_000,
			output: 100,
			cacheRead: Math.max(0, inputTok - 2_000),
			cacheWrite: 0,
			totalTokens: inputTok + 100,
			cost: { input: 0.008, output: 0.002, cacheRead: 0.002, cacheWrite: 0, total: 0.012 },
		},
		timestamp: ts,
	};
}

function makeAssistantReply(text: string, ts = 1500, inputTok = 12_000): AssistantMessage {
	return {
		role: "assistant",
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-4-carbon",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: {
			input: 1_500,
			output: 90,
			cacheRead: Math.max(0, inputTok - 1_500),
			cacheWrite: 0,
			totalTokens: inputTok + 90,
			cost: { input: 0.006, output: 0.001, cacheRead: 0.002, cacheWrite: 0, total: 0.009 },
		},
		timestamp: ts,
	};
}

function makeToolRes(callId: string, text: string, ts = 1200, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError,
		timestamp: ts,
	};
}

function createSessionHarness(cwd: string, sessionFileDir: string, contextWindow = 200_000) {
	const sm = SessionManager.create(cwd, sessionFileDir);
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const toolsMap = new Map<string, any>();
	const notifications: Array<{ message: string; level: string }> = [];

	const pi = {
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, opts: any) {
			commands.set(name, opts);
		},
		registerTool(def: any) {
			toolsMap.set(def.name, def);
		},
		appendEntry(customType: string, data?: unknown) {
			sm.appendCustomEntry(customType, data);
		},
	};

	const ctx = {
		cwd,
		hasUI: true,
		model: {
			id: "gemini-4-carbon",
			provider: "google",
			api: "google-generative-ai",
			contextWindow,
			cost: { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
		},
		sessionManager: sm,
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
			setFooter() {},
		},
	};

	sawtoothExtension(pi as any);

	async function emit(event: string, payload: any): Promise<any> {
		let last: any;
		for (const fn of handlers.get(event) ?? []) {
			const r = await fn(payload, ctx);
			if (r !== undefined) last = r;
		}
		return last;
	}

	return { sm, commands, toolsMap, notifications, ctx, emit };
}

describe("Phase 1: Per-Turn Fast Path invariants", () => {
	it("caches message token estimates & fingerprints in WeakMap and invalidates on content mutation", () => {
		const msg: any = {
			role: "toolResult",
			toolCallId: "tc_weak",
			content: [{ type: "text", text: "alpha ".repeat(200) }],
		};
		const tok1 = estimateMessageTokens(msg, 3.8);
		const tok2 = estimateMessageTokens(msg, 3.8);
		const fp1 = getMessageFingerprint(msg);
		assert.equal(tok1, tok2);
		assert.equal(fp1, getMessageFingerprint(msg));

		// Mutate content reference on the same object -> WeakMap contentRef check must invalidate
		msg.content = [{ type: "text", text: "alpha ".repeat(600) }];
		const tokAfter = estimateMessageTokens(msg, 3.8);
		const fpAfter = getMessageFingerprint(msg);
		assert.ok(tokAfter > tok1 * 2, `expected mutated token count > 2x (${tok1} -> ${tokAfter})`);
		assert.notEqual(fpAfter, fp1);
	});

	it("keeps 3-tier NativeSessionBridge.syncFromSession (O(1) / O(delta) / O(N)) 100% equivalent to fresh rebuild", () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-sync3-"));
		try {
			const sm = SessionManager.inMemory(root);
			const bridge = new NativeSessionBridge({
				sessionManager: sm,
				sessionDir: join(root, "sdir"),
				cwd: root,
				contextWindow: 200_000,
			});

			let branchAnchorId = "";
			for (let t = 0; t < 8; t++) {
				sm.appendMessage(makeUser(`Turn ${t} question`, 1000 + t * 100));
				const aCall = makeAssistantCall(`tc_${t}`, `rg turn_${t}`, 1020 + t * 100, 8_000 + t * 1_000);
				sm.appendMessage(aCall);
				const trId = sm.appendMessage(makeToolRes(`tc_${t}`, `output line `.repeat(80), 1040 + t * 100));
				if (t === 3) branchAnchorId = trId;
				// Tier 2 O(delta) sync
				bridge.syncFromSession(sm);
				// Tier 1 O(1) unchanged-leaf sync
				bridge.syncFromSession(sm);
			}

			const fresh = new NativeSessionBridge({
				sessionManager: sm,
				sessionDir: join(root, "sdir-fresh"),
				cwd: root,
				contextWindow: 200_000,
			});

			assert.equal(bridge.meta.turn, fresh.meta.turn);
			assert.equal(bridge.meta.inputTokens, fresh.meta.inputTokens);
			assert.equal(bridge.meta.cacheReadTokens, fresh.meta.cacheReadTokens);
			assert.deepEqual(
				bridge.getActiveEntries().map((e) => ({ id: e.id, role: e.record.role })),
				fresh.getActiveEntries().map((e) => ({ id: e.id, role: e.record.role })),
			);

			// Tier 3 O(N) /tree branch jump back to turn 3
			sm.branch(branchAnchorId);
			sm.appendMessage(makeUser("Branched timeline question", 9000));
			bridge.syncFromSession(sm);
			const freshBranched = new NativeSessionBridge({
				sessionManager: sm,
				sessionDir: join(root, "sdir-branched"),
				cwd: root,
				contextWindow: 200_000,
			});
			assert.equal(bridge.meta.turn, freshBranched.meta.turn);
			assert.deepEqual(
				bridge.getActiveEntries().map((e) => ({ id: e.id, role: e.record.role })),
				freshBranched.getActiveEntries().map((e) => ({ id: e.id, role: e.record.role })),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("dedupes LazySweep rent accrual per turn, defers disk checkpoint until flushCheckpointIfDirty, and runs forceEmergencySweep", () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-rent-"));
		try {
			const pe = new VirtualPagingEngine(root);
			const bulky = "line of output 0123456789abcdef\n".repeat(120);
			pe.recordAndWrapToolResult({
				toolCallId: "tc_cold",
				toolName: "read",
				input: { path: "src/big.ts" },
				content: [{ type: "text", text: bulky }],
			});

			const msgs: any[] = [
				makeUser("Read big.ts"),
				makeAssistantCall("tc_cold", "read src/big.ts"),
				{ role: "toolResult", toolCallId: "tc_cold", toolName: "read", content: [{ type: "text", text: bulky }] },
			];
			// Add 10 hot turns (> default hotWindowTurns=8) with ~35k suffix mass so LazySweep holds & accrues rent
			for (let i = 0; i < 10; i++) {
				msgs.push(makeUser(`followup ${i}`));
				msgs.push(makeAssistantReply(i === 9 ? "hot_context ".repeat(12_000) : `answer ${i}`));
			}

			const cpPath = join(root, "v4-paging.json");
			assert.equal(existsSync(cpPath), true);

			// Two projectMessages calls on the SAME turn=5 with deferRentCheckpoint=true
			const rt = {
				contextWindow: 1_000_000,
				cachePriceRatio: 0.1,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: true,
				turn: 5,
				deferRentCheckpoint: true,
			};
			const r1 = pe.projectMessages(msgs, rt);
			const r2 = pe.projectMessages(msgs, rt);
			assert.equal(r1.didFlush, false);
			assert.equal(r2.didFlush, false);
			// No synchronous disk write on deferred rent-only turn: disk checkpoint still lacks paidRent
			const cpBeforeFlush = JSON.parse(readFileSync(cpPath, "utf8"));
			assert.equal(cpBeforeFlush.paidRent?.tc_cold, undefined);

			assert.equal(pe.flushCheckpointIfDirty(), true);
			assert.equal(pe.flushCheckpointIfDirty(), false);
			const cp = JSON.parse(readFileSync(cpPath, "utf8"));
			const singleTurnExpectedRent = 0.1 * r1.gateDecision.coldTokensB;
			assert.ok(
				Math.abs((cp.paidRent?.tc_cold ?? 0) - singleTurnExpectedRent) < 1,
				`expected 1x turn rent ~${singleTurnExpectedRent}, got ${cp.paidRent?.tc_cold}`,
			);

			// Emergency overflow sweep ignores rent gate and sweeps immediately
			const emerg = pe.forceEmergencySweep(msgs, rt);
			assert.equal(emerg.foldedInBatch, 1);
			assert.ok(emerg.reclaimedTokens > 500);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Phase 2-4: Two-Tier Cross-Session Continuity, Provenance & Hygiene", () => {
	it("enforces VibeMemBench firewall, parallel shard safety, and code-identifier BM25 ranking", () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-bm25-"));
		try {
			const noisy = [
				"\u001b[31mError in evaluateLazySweepGate\u001b[0m",
				"YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU2Nzg5YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=",
				"{\"huge_json_dump\": \"" + "x".repeat(300) + "\"}",
				...Array.from({ length: 25 }, (_, i) => `detail line ${i} in extensions/v4-paging.ts`),
			].join("\n");
			const cleaned = sanitizeForIndex(noisy, "fold_summary");
			assert.ok(!cleaned.includes("\u001b["), "must strip ANSI");
			assert.ok(!cleaned.includes("huge_json_dump"), "must drop >200c JSON dump lines");
			assert.ok(cleaned.split("\n").length <= 10, "must cap <=10 lines");
			assert.ok(cleaned.length <= 600, "must cap <=600 chars");

			const qToks = tokenizeCodeQuery("evaluateLazySweepGate must NOT stale");
			assert.ok(qToks.includes("evaluatelazysweepgate"));
			assert.ok(qToks.includes("lazy") && qToks.includes("sweep"));
			assert.ok(qToks.includes("must") && qToks.includes("not") && qToks.includes("stale"));

			// Two concurrent writers in the same project dir + third reader session
			const writerA = new ProjectRecordStore(root, "sess-alpha");
			const writerB = new ProjectRecordStore(root, "sess-beta");
			writerA.upsertDoc({
				docId: "sess-alpha:fold:1",
				sessionId: "sess-alpha",
				entryId: 4,
				kind: "fold_summary",
				timestamp: Date.now() - 1_000,
				files: ["extensions/v4-paging.ts#evaluateLazySweepGate"],
				snippet: "Fixed evaluateLazySweepGate maxPaybackTurns=20 cap in extensions/v4-paging.ts.",
			});
			writerB.upsertDoc({
				docId: "sess-beta#2",
				sessionId: "sess-beta",
				entryId: 2,
				kind: "user_prompt",
				timestamp: Date.now() - 1_000,
				files: ["README.md"],
				snippet: "Update README documentation overview and badges.",
			});
			writerA.saveShard();
			writerB.saveShard();

			const readerC = new ProjectRecordStore(root, "sess-gamma");
			const hits = readerC.search("evaluateLazySweepGate maxPaybackTurns");
			assert.ok(hits.length >= 1);
			assert.equal(hits[0]!.doc.sessionId, "sess-alpha");
			assert.equal(readerC.search("README badges")[0]?.doc.sessionId, "sess-beta");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces verbatim MUST guard, MemTrace SHA-256/#symbol staleness, byte-identical startup prefix, cross-session read_ref, and /handoff", async () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-e2e-"));
		const repoDir = join(root, "repo");
		const projectDir = join(root, "project-store");
		const agentDir = join(root, "agent-dir");
		const sessFilesDir = join(root, "sess-files");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		mkdirSync(sessFilesDir, { recursive: true });

		const targetFile = join(repoDir, "src", "gate.ts");
		writeFileSync(
			targetFile,
			"export function computeGateThreshold(x: number): number {\n  return x * 2;\n}\n",
			"utf8",
		);

		const prevAgent = process.env.PI_CODING_AGENT_DIR;
		const prevProj = process.env.PI_SAWTOOTH_PROJECT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_SAWTOOTH_PROJECT_DIR = projectDir;

		try {
			// ---- Session 1: populate transcript, paged tool output, LEDGER, and /handoff ---- //
			const s1 = createSessionHarness(repoDir, sessFilesDir);
			const s1Id = s1.sm.getSessionId();
			await s1.emit("session_start", { type: "session_start", reason: "startup" });

			const s1PromptOpts: any = { contextFiles: [], sections: { codemode: "### `read_ref`\ndocs\n\n### `compact_context`\ndocs" } };
			await s1.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "start",
				systemPrompt: "sys",
				systemPromptOptions: s1PromptOpts,
			});
			const s1Codemode = s1PromptOpts.sections.codemode;
			const s1TranscriptTemplate = buildTranscriptSection("/fixed/session.jsonl");

			// Append user constraint message (#0) + bulky tool output (#1/#2)
			const userConstraint = "Investigate src/gate.ts. NEVER run live paid benchmarks without --allow-live-spend.";
			s1.sm.appendMessage(makeUser(userConstraint, 1000));
			const aCall = makeAssistantCall("tc_s1_1", "cat src/gate.ts", 1100);
			const aCallId = s1.sm.appendMessage(aCall);
			const bulkyOut = Array.from({ length: 60 }, (_, i) => `gate trace line ${i + 1}: computeGateThreshold ok`).join("\n");
			await s1.emit("tool_result", {
				type: "tool_result",
				toolCallId: "tc_s1_1",
				toolName: "read",
				input: { path: "src/gate.ts" },
				content: [{ type: "text", text: bulkyOut }],
				isError: false,
			});
			const trId = s1.sm.appendMessage(makeToolRes("tc_s1_1", bulkyOut, 1200));
			const turnDrafts = await s1.emit("turn_end", {
				type: "turn_end",
				turnIndex: 1,
				message: aCall,
				messageEntryId: aCallId,
				toolResults: [makeToolRes("tc_s1_1", bulkyOut, 1200)],
				toolResultEntryIds: [trId],
				entries: [],
			});
			if (turnDrafts?.entries) applyBoundaryDrafts(s1.sm, turnDrafts.entries);

			const compactTool1 = s1.toolsMap.get("compact_context")!;

			// Paraphrased MUST must be rejected!
			const badMust = await compactTool1.execute(
				"tc_bad_must",
				{
					ledger: [
						{
							kind: "MUST",
							sourceId: 0,
							quote: "Do not execute benchmarks that spend money unless flag is passed.",
						},
					],
				},
				undefined,
				undefined,
				s1.ctx,
			);
			assert.equal(badMust.isError, true, "paraphrased MUST quote must be rejected");

			// Exact verbatim MUST + repo-anchored DECISION & DEAD_END succeed!
			const goodLedger = await compactTool1.execute(
				"tc_good_ledger",
				{
					ledger: [
						{
							kind: "MUST",
							sourceId: 0,
							quote: "NEVER run live paid benchmarks without --allow-live-spend.",
						},
						{
							kind: "DECISION",
							files: ["src/gate.ts#computeGateThreshold"],
							choice: "Keep computeGateThreshold linear in x",
							why: "Preserves deterministic O(1) gate evaluation",
						},
						{
							kind: "DEAD_END",
							files: ["src/gate.ts#computeGateThreshold"],
							tried: "Exponential backoff threshold inside computeGateThreshold",
							failedBecause: "Delayed LazySweep flushes past 20-turn horizon",
							revisitOnlyIf: "Provider cache TTL exceeds 60 minutes",
						},
					],
				},
				undefined,
				undefined,
				s1.ctx,
			);
			assert.ok(!goodLedger.isError, goodLedger.content?.[0]?.text);

			// Run /handoff in Session 1 (writes unified type: session handoff in native memory store)
			await s1.commands.get("handoff")!.handler("Audit src/gate.ts callers next", s1.ctx);
			const s1Slug = resolveProjectSlug(repoDir)!;
			assert.equal(readHandoffMemory(loadProjectAndGlobalMemories(s1Slug.slug), repoDir).found, true);
			await s1.emit("session_shutdown", { type: "session_shutdown" });

			// ---- Session 2: verify 0 startup bloat + cross-session read_ref + staleness ---- //
			const s2 = createSessionHarness(repoDir, sessFilesDir);
			await s2.emit("session_start", { type: "session_start", reason: "startup" });
			assert.ok(
				s2.notifications.some((n) => n.message.includes('read_ref({id:"handoff"})')),
				"Session 2 should receive 1-line handoff baton notification on startup",
			);

			const s2PromptOpts: any = { contextFiles: [], sections: { codemode: "### `read_ref`\ndocs\n\n### `compact_context`\ndocs" } };
			await s2.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "continue",
				systemPrompt: "sys",
				systemPromptOptions: s2PromptOpts,
			});
			// Startup prompt sections remain 100% byte-identical despite populated LEDGER, shards & HANDOFF
			assert.equal(s2PromptOpts.sections.codemode, s1Codemode);
			assert.equal(
				buildTranscriptSection("/fixed/session.jsonl"),
				s1TranscriptTemplate,
			);
			assert.equal(compactCodemodeSection(s1Codemode), s1Codemode);

			const readRef2 = s2.toolsMap.get("read_ref")!;

			// 1) Read /handoff baton on demand
			const handoffRes = await readRef2.execute("tc_h", { id: "handoff" }, undefined, undefined, s2.ctx);
			assert.ok(handoffRes.content[0].text.includes("NEVER run live paid benchmarks"));
			assert.ok(handoffRes.content[0].text.includes("Audit src/gate.ts callers next"));

			// 2) Search across LEDGER + Session 1 shards
			const searchRes = await readRef2.execute(
				"tc_q",
				{ query: "computeGateThreshold LazySweep" },
				undefined,
				undefined,
				s2.ctx,
			);
			assert.ok(searchRes.content[0].text.includes("[LEDGER:DECISION] [VERIFIED-CURRENT]"));
			assert.ok(searchRes.content[0].text.includes("[LEDGER:DEAD_END] [VERIFIED-CURRENT]"));

			// 3) Drill down into Session 1's #obs_001 tool output from Session 2 (read-only)
			const priorObs = await readRef2.execute(
				"tc_prior_obs",
				{ sessionId: s1Id, id: "#obs_001", startLine: 1, endLine: 5 },
				undefined,
				undefined,
				s2.ctx,
			);
			assert.equal(priorObs.details.found, true);
			assert.ok(priorObs.content[0].text.includes("gate trace line 1: computeGateThreshold ok"));

			// 4) MemTrace staleness transitions: modify file keeping symbol -> MODIFIED-SYMBOL-PRESENT; remove symbol -> STALE
			writeFileSync(
				targetFile,
				"// added comment\nexport function computeGateThreshold(x: number): number {\n  return x * 3;\n}\n",
				"utf8",
			);
			const ledgerMid = await readRef2.execute("tc_l1", { id: "ledger" }, undefined, undefined, s2.ctx);
			assert.ok(ledgerMid.content[0].text.includes("[MODIFIED-SYMBOL-PRESENT]"), ledgerMid.content[0].text);

			writeFileSync(targetFile, "export function renamedHelper(): number { return 1; }\n", "utf8");
			const ledgerStale = await readRef2.execute("tc_l2", { id: "ledger" }, undefined, undefined, s2.ctx);
			assert.ok(ledgerStale.content[0].text.includes("[STALE]"), ledgerStale.content[0].text);

			// Verify STALE down-weighting vs VERIFIED-CURRENT in searchLedger
			appendLedgerEntries(repoDir, projectDir, [
				{
					kind: "DECISION",
					files: ["src/gate.ts#renamedHelper"],
					choice: "Use renamedHelper for threshold check",
					why: "Replaces old threshold helper",
				},
			]);
			const ranked = searchLedger(repoDir, projectDir, "threshold", 5);
			assert.equal(ranked[0]?.status, "VERIFIED-CURRENT");
			const tinyEntries = loadProjectAndGlobalMemories(s1Slug.slug)
				.map((m) => factToLedgerEntry(m))
				.filter((e): e is NonNullable<typeof e> => e !== null);
			assert.equal(verifyLedgerEntry(tinyEntries.find((e) => e.choice?.includes("computeGateThreshold"))!, repoDir).status, "STALE");
		} finally {
			if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgent;
			if (prevProj === undefined) delete process.env.PI_SAWTOOTH_PROJECT_DIR;
			else process.env.PI_SAWTOOTH_PROJECT_DIR = prevProj;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("evaluates all 3 U-curve session reset signals with 15-turn cooldown", () => {
		const s1 = evaluateSessionResetSignal({
			turn: 20,
			transcriptEdits: 3,
			fillRatio: 0.13,
		});
		assert.equal(s1.signal, true);
		assert.equal(s1.reason, "multi_fold_depth");

		// Cooldown suppresses within 15 turns
		const cooled = evaluateSessionResetSignal({
			turn: 30,
			transcriptEdits: 4,
			fillRatio: 0.14,
			lastSignalTurn: 20,
		});
		assert.equal(cooled.signal, false);

		const s2 = evaluateSessionResetSignal({
			turn: 12,
			transcriptEdits: 0,
			fillRatio: 0.05,
			recentCommands: [
				{ command: "npm run test -- filter", failed: true, turn: 10 },
				{ command: "npm run test -- bail", failed: true, turn: 11 },
				{ command: "npm run test", failed: true, turn: 12 },
			],
		});
		assert.equal(s2.signal, true);
		assert.equal(s2.reason, "idea_basin");

		const s3 = evaluateSessionResetSignal({
			turn: 40,
			transcriptEdits: 1,
			fillRatio: 0.08,
			foldedPrefixFiles: ["extensions/v4-paging.ts", "scripts/metrics.ts"],
			recentFiles: ["docs/guide.md", "ui/footer.ts", "ui/theme.ts"],
		});
		assert.equal(s3.signal, true);
		assert.equal(s3.reason, "topic_shift");
	});

	it("compiles provenance-stamped /handoff packets <=40 lines without mid-word clipping or losing MUST/Next", () => {
		const longState = Array.from(
			{ length: 25 },
			(_, i) =>
				`${i + 1}) SHIPPED milestone ${i + 1}: verified extensions/v4-paging.ts and extensions/project-ledger.ts with full deterministic test coverage across all provider regimes`,
		).join("\n");
		const sanitized = sanitizeHandoffState(longState, 10, 120);
		for (const ln of sanitized.split("\n")) {
			assert.ok(ln.length <= 120, `line exceeded 120 chars: ${ln}`);
			assert.ok(!/\bdocs$|\bd$/.test(ln), `unexpected mid-word clip: ${ln}`);
		}

		const compiled = compileHandoffPacket({
			sessionId: "sess-long",
			createdAt: "2026-12-25T10:15:00Z",
			repo: {
				cwd: "/tmp/example-repo",
				branch: "main",
				head: "17c97d9",
				headSubject: "fix(planner,gate): image-aware entryTextPreview and invariant suite",
				recentCommits: [
					"17c97d9 fix(planner,gate): image-aware entryTextPreview",
					"a90e114 fix(paging,gate): hash codemode artifact keys",
				],
				dirtyCount: 1,
				dirtyFiles: ["M extensions/project-ledger.ts"],
			},
			musts: [
				{
					kind: "MUST",
					id: "m_1",
					src: "sess-long#0",
					ts: "2026-12-25",
					quote: "NEVER run live paid benchmarks without --allow-live-spend.",
				},
			],
			recentActivity: [
				"[user #42] Fix /handoff freshness and git provenance",
				"[assistant #43] Added git HEAD + post-fold activity without 600-char clipping",
			],
			state: longState,
			nextStep: "Run npm test and review git diff",
		});

		const lines = compiled.trimEnd().split("\n");
		assert.ok(lines.length <= 40, `handoff exceeded 40 lines: ${lines.length}`);
		assert.ok(compiled.includes("git_branch: main"));
		assert.ok(compiled.includes("git_head: 17c97d9"));
		assert.ok(compiled.includes("git_status: 1 dirty (M extensions/project-ledger.ts)"));
		assert.ok(compiled.includes("## Recent Commits"));
		assert.ok(compiled.includes("## Recent Activity (post-fold)"));
		assert.ok(compiled.includes("## MUST (verbatim)"));
		assert.ok(compiled.includes("NEVER run live paid benchmarks without --allow-live-spend."));
		assert.ok(compiled.includes("## Next\nRun npm test and review git diff"));
	});

	it("captures live git provenance, post-fold activity, and detects CURRENT vs MOVED git HEAD on read_ref", async () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-handoff-git-"));
		const repoDir = join(root, "repo");
		const projectDir = join(root, "project");
		const sessFilesDir = join(root, "sessions");
		mkdirSync(repoDir, { recursive: true });

		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repoDir, ...args], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();

		const prevProj = process.env.PI_SAWTOOTH_PROJECT_DIR;
		process.env.PI_SAWTOOTH_PROJECT_DIR = projectDir;
		try {
			git("init", "-b", "main");
			git("config", "user.email", "test@example.com");
			git("config", "user.name", "Test User");
			writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
			git("add", "app.ts");
			git("commit", "-m", "feat: initial commit");
			const head1 = git("rev-parse", "--short", "HEAD");

			const snap = collectRepoSnapshot(repoDir);
			assert.equal(snap.branch, "main");
			assert.equal(snap.head, head1);
			assert.equal(snap.dirtyCount, 0);
			assert.ok(snap.recentCommits?.some((c) => c.includes("feat: initial commit")));

			const s1 = createSessionHarness(repoDir, sessFilesDir);
			await s1.emit("session_start", { type: "session_start", reason: "startup" });
			// Older condensed fold summary followed by newer post-fold turns
			s1.sm.appendMessage(
				makeUser(
					"[Condensed #0..20]\nOlder fold summary before commit 2 (recall via compact_context)",
					1000,
				),
			);
			s1.sm.appendMessage(makeUser("Implement post-fold feature B", 2000));
			s1.sm.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Shipped feature B and verified all tests pass." }],
				api: "openai-responses",
				provider: "test",
				model: "test-model",
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2100,
			});

			await s1.commands.get("handoff")!.handler("Audit edge cases next", s1.ctx);
			const repoSlug = resolveProjectSlug(repoDir)!;
			const readBefore = readHandoffMemory(loadProjectAndGlobalMemories(repoSlug.slug), repoDir);
			assert.equal(readBefore.found, true);
			assert.equal(readBefore.gitHead, head1);
			assert.equal(readBefore.repoFreshness, "CURRENT");
			assert.ok(readBefore.text.includes("Implement post-fold feature B"));
			assert.ok(readBefore.text.includes("Shipped feature B and verified all tests pass."));
			assert.ok(readBefore.text.includes("Audit edge cases next"));

			// Session 2 reads handoff while HEAD is unchanged -> git=CURRENT
			const s2 = createSessionHarness(repoDir, sessFilesDir);
			await s2.emit("session_start", { type: "session_start", reason: "startup" });
			const rr2 = s2.toolsMap.get("read_ref")!;
			const resCurrent = await rr2.execute("tc_h1", { id: "handoff" }, undefined, undefined, s2.ctx);
			assert.ok(resCurrent.content[0].text.includes(`git=CURRENT (${head1})`), resCurrent.content[0].text);

			// Advance git HEAD -> read_ref reports git=MOVED
			writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");
			git("add", "app.ts");
			git("commit", "-m", "feat: post-handoff commit");
			const head2 = git("rev-parse", "--short", "HEAD");
			const readAfter = readHandoffMemory(loadProjectAndGlobalMemories(repoSlug.slug), repoDir);
			assert.equal(readAfter.repoFreshness, "MOVED");
			assert.equal(readAfter.currentGitHead, head2);
			const resMoved = await rr2.execute("tc_h2", { id: "handoff" }, undefined, undefined, s2.ctx);
			assert.ok(
				resMoved.content[0].text.includes(`git=MOVED (handoff=${head1} now=${head2})`),
				resMoved.content[0].text,
			);

			// Also verify direct writeHandoffPacket round-trip without git repo stays clean
			const nonGitDir = join(root, "plain");
			mkdirSync(nonGitDir, { recursive: true });
			writeHandoffPacket(nonGitDir, { sessionId: "s-plain", state: "Plain state" });
			const plainRead = readHandoffPacket(nonGitDir, nonGitDir);
			assert.equal(plainRead.found, true);
			assert.equal(plainRead.repoFreshness, undefined);
		} finally {
			if (prevProj === undefined) delete process.env.PI_SAWTOOTH_PROJECT_DIR;
			else process.env.PI_SAWTOOTH_PROJECT_DIR = prevProj;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
