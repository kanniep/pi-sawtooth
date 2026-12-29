/**
 * v6.21 Suggestion-only stale-memory maintenance (frugal, no cage):
 *  - Static prompt line authorizes optional memoryAction remediation (cache-stable prefix).
 *  - formatMeterWithFill decorates already-emitted over-budget lines with a stale hint (0 new injection events).
 *  - compact_context({memoryAction:{verify|archive}}) mirrors /memory verify|archive (zero-LLM, rename-aware).
 *  - Fold-result piggyback suggests verify only when stale anchors remain after the action.
 *  - memoryAction alone never counts as curating (cannot bypass the budget gate).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import sawtoothExtension, {
	buildTranscriptSection,
	formatMeterWithFill,
	isCompactingToolCall,
} from "../../extensions/index.ts";
import { createInitialMeta } from "../../extensions/meter.ts";
import {
	loadProjectAndGlobalMemories,
	resolveProjectSlug,
	verifyMemory,
} from "../../extensions/memory-store.ts";

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: "pipe" });
}

function makeWorkspace(): { root: string; repo: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "saw-v621-"));
	const repo = join(root, "repo");
	const home = join(root, "memory");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@t");
	git(repo, "config", "user.name", "t");
	writeFileSync(join(repo, "cache.ts"), "export function cacheKey(k: string) { return k; }\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	return { root, repo, home };
}

function makeAssistantCall(callId: string, command: string, ts: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command } }],
		api: "anthropic-messages",
		provider: "provider-a",
		model: "test-model",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: ts,
	};
}

function makeToolRes(callId: string, text: string, ts: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: ts,
	};
}

function createHarness(cwd: string, sessionId: string) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const notifications: Array<{ message: string; level: string }> = [];
	const pi = {
		on(ev: string, fn: (...args: any[]) => any) {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
			return () => {};
		},
		registerCommand(name: string, opts: any) { commands.set(name, opts); },
		registerTool(def: any) { tools.set(def.name, def); },
		appendEntry() {},
	};
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		model: { id: "m", provider: "p", api: "anthropic-messages", contextWindow: 200_000 },
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [],
			buildSessionProjection: () => ({ messages: [] }),
		},
		ui: { notify(message: string, level = "info") { notifications.push({ message, level }); } },
	};
	sawtoothExtension(pi as any);
	return {
		tools,
		commands,
		notifications,
		ctx,
		async emit(event: string, payload: any) {
			let result: any;
			for (const fn of handlers.get(event) ?? []) {
				const r = await fn(payload, ctx);
				if (r !== undefined) result = r;
			}
			return result;
		},
	};
}

describe("v6.21 suggestion-only stale-memory maintenance", () => {
	it("prompt section authorizes optional memoryAction without blocking language", () => {
		const section = buildTranscriptSection("/fixed/transcript.jsonl");
		assert.ok(section.includes("memoryAction"));
		assert.ok(section.includes("unchecked memory"));
		assert.ok(section.includes("optional suggestions"));
		assert.ok(section.includes("never blocking, skip if mid-task"));
		// Byte-stable: identical across calls (cache-prefix stability).
		assert.equal(section, buildTranscriptSection("/fixed/transcript.jsonl"));
	});

	it("meter decorates over-budget lines with a stale hint only when nudging", () => {
		const meta = createInitialMeta(200_000);
		meta.turn = 4;
		meta.contextEstimate = 40_000; // over the 30k soft budget
		const soft = formatMeterWithFill(meta, { nudge: true, turnsOverSoftBudget: 1, staleMemoryCount: 3 });
		assert.ok(soft.includes("optional: 3 stale mem via memoryAction"), soft);
		const gate = formatMeterWithFill(meta, { nudge: true, turnsOverSoftBudget: 3, staleMemoryCount: 2 });
		assert.ok(gate.includes("CURATE GATE"), gate);
		assert.ok(gate.includes("optional: 2 stale mem via memoryAction"), gate);
		// No new injection events: hint absent when not nudging or when nothing is stale.
		const quiet = formatMeterWithFill(meta, { nudge: false, staleMemoryCount: 3 });
		assert.ok(!quiet.includes("stale mem"), quiet);
		const zero = formatMeterWithFill(meta, { nudge: true, turnsOverSoftBudget: 1, staleMemoryCount: 0 });
		assert.ok(!zero.includes("stale mem"), zero);
		const below = createInitialMeta(200_000);
		below.contextEstimate = 10_000;
		const belowLine = formatMeterWithFill(below, { nudge: true, staleMemoryCount: 5 });
		assert.ok(!belowLine.includes("stale mem"), belowLine);
	});

	it("memoryAction alone is not curating (cannot bypass the budget gate)", () => {
		assert.equal(isCompactingToolCall("compact_context", { memoryAction: { verify: "all" } }), false);
		assert.equal(
			isCompactingToolCall("compact_context", { replaces: [0, 5], summary: "ok", memoryAction: { verify: "all" } }),
			true,
		);
		assert.equal(
			isCompactingToolCall("codemode", { code: 'await tools.compact_context({ memoryAction: { verify: "all" } }); return 1;' }),
			false,
		);
	});

	it("compact_context memoryAction verifies drifted anchors, archives, and piggybacks a fold suggestion", async () => {
		const { root, repo, home } = makeWorkspace();
		const prevMem = process.env.PI_SAWTOOTH_MEMORY_DIR;
		const prevAgent = process.env.PI_CODING_AGENT_DIR;
		const prevBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		process.env.PI_SAWTOOTH_MEMORY_DIR = home;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";
		try {
			const h = createHarness(repo, "sess-v621");
			await h.emit("session_start", { type: "session_start", reason: "startup" });
			const compactTool = h.tools.get("compact_context")!;
			const slug = resolveProjectSlug(repo, home)!.slug;

			// Anchor a fact, then drift the file while keeping the symbol (~sym refreshable).
			await h.commands.get("memory")!.handler("save --file cache.ts#cacheKey Keep cache keys lowercase", h.ctx);
			const savedNote = h.notifications.find((n) => n.message.includes("Memory saved:"));
			assert.ok(savedNote, JSON.stringify(h.notifications));
			const memId = savedNote!.message.match(/Memory saved: (\S+)/)![1]!;
			writeFileSync(join(repo, "cache.ts"), "export function cacheKey(k: string) { return k.trim(); }\n");
			const drifted = loadProjectAndGlobalMemories(slug, home, false).find((m) => m.id === memId)!;
			assert.equal(verifyMemory(drifted, repo), "MODIFIED-SYMBOL-PRESENT");

			// 1) Standalone maintenance mode: verify:"all" refreshes the drifted hash (zero-LLM).
			const vRes = await compactTool.execute("m1", { memoryAction: { verify: "all" } }, undefined, undefined, h.ctx);
			assert.notEqual(vRes.isError, true);
			assert.equal(vRes.details.memoryAction, true);
			assert.ok(vRes.content[0].text.includes(memId), vRes.content[0].text);
			assert.ok(vRes.content[0].text.includes("refreshed"), vRes.content[0].text);
			const refreshed = loadProjectAndGlobalMemories(slug, home, false).find((m) => m.id === memId)!;
			assert.equal(verifyMemory(refreshed, repo), "VERIFIED-CURRENT");

			// 2) Clean store: verify:"all" is a no-op message, not an error.
			const cleanRes = await compactTool.execute("m2", { memoryAction: { verify: "all" } }, undefined, undefined, h.ctx);
			assert.ok(cleanRes.content[0].text.includes("no drifted/stale anchors"), cleanRes.content[0].text);

			// 3) Unknown id is reported, never thrown.
			const missRes = await compactTool.execute("m3", { memoryAction: { verify: "zzzz-no-match" } }, undefined, undefined, h.ctx);
			assert.ok(missRes.content[0].text.includes("no memory matches"), missRes.content[0].text);

			// 4) True STALE (symbol gone): verify refuses blind re-hash; a fold piggybacks the suggestion.
			writeFileSync(join(repo, "cache.ts"), "export function renamedKey(k: string) { return k; }\n");
			const msgs: AgentMessage[] = [
				{ role: "user", content: "Start", timestamp: 1000 },
				makeAssistantCall("c1", "cargo test", 1100),
				makeToolRes("c1", "L".repeat(6_000), 1200),
				{ role: "user", content: "Recent work", timestamp: 1500 },
			];
			await h.emit("context", { type: "context", messages: msgs });
			const foldRes = await compactTool.execute(
				"m4",
				{ replaces: [0, 2], summary: "folded exploration", memoryAction: { verify: "all" } },
				undefined,
				undefined,
				h.ctx,
			);
			assert.notEqual(foldRes.isError, true, JSON.stringify(foldRes.content));
			const foldText = foldRes.content[0].text;
			assert.ok(foldText.includes("STALE anchor"), foldText); // refuses blind re-verify
			assert.ok(foldText.includes("[m] suggest: 1 stale memory anchor(s)"), foldText);
			assert.ok(foldText.includes('memoryAction:{verify:"all"}'), foldText);

			// 5) Archive via memoryAction (reversible soft-delete), suggestion disappears.
			const aRes = await compactTool.execute("m5", { memoryAction: { archive: memId.slice(-8) } }, undefined, undefined, h.ctx);
			assert.ok(aRes.content[0].text.toLowerCase().includes("archiv"), aRes.content[0].text);
			assert.equal(loadProjectAndGlobalMemories(slug, home, false).some((m) => m.id === memId), false);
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
