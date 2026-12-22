/**
 * End-to-end extension lifecycle tests against a lightweight mocked Pi ExtensionAPI.
 */

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import freehandExtension from "../extensions/index.ts";

interface MockHarness {
	handlers: Map<string, Array<(...args: any[]) => any>>;
	commands: Map<string, any>;
	shortcuts: Map<string, any>;
	flags: Map<string, any>;
	flagValues: Map<string, unknown>;
	activeTools: string[];
	entries: Array<{ type: string; customType?: string; data?: unknown }>;
	notifications: Array<{ message: string; level: string }>;
	statuses: Map<string, string | undefined>;
	footerFactory: unknown;
	pi: any;
	ctx: any;
	emit(event: string, payload: any): Promise<any>;
}

function createMockHarness(cwd: string, sessionId: string): MockHarness {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const shortcuts = new Map<string, any>();
	const flags = new Map<string, any>();
	const flagValues = new Map<string, unknown>();
	const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const statuses = new Map<string, string | undefined>();
	let footerFactory: unknown;
	let activeTools = ["read", "bash", "edit", "write"];
	const allTools = ["read", "bash", "edit", "write", "grep", "find", "ls"].map((name) => ({ name }));

	const pi = {
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerFlag(name: string, opts: any) {
			flags.set(name, opts);
		},
		getFlag(name: string) {
			return flagValues.has(name) ? flagValues.get(name) : flags.get(name)?.default;
		},
		registerCommand(name: string, opts: any) {
			commands.set(name, opts);
		},
		registerShortcut(key: string, opts: any) {
			shortcuts.set(key, opts);
		},
		registerEntryRenderer() {},
		getActiveTools() {
			return [...activeTools];
		},
		getAllTools() {
			return allTools;
		},
		setActiveTools(names: string[]) {
			activeTools = [...names];
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ type: "custom", customType, data });
		},
	};

	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => false,
		model: {
			id: "test-model",
			provider: "provider-a",
			api: "anthropic-messages",
			contextWindow: 200_000,
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionName: () => undefined,
			getBranch: () => entries,
			buildSessionProjection: () => ({ messages: [] as AgentMessage[] }),
		},
		getContextUsage: () => ({ tokens: 0, contextWindow: 200_000, percent: 0 }),
		ui: {
			theme: {
				fg: (_color: string, text: string) => text,
				bold: (text: string) => text,
				bg: (_color: string, text: string) => text,
			},
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
			setStatus(key: string, val: string | undefined) {
				statuses.set(key, val);
			},
			setFooter(factory: unknown) {
				footerFactory = factory;
			},
		},
	};

	const harness: MockHarness = {
		handlers,
		commands,
		shortcuts,
		flags,
		flagValues,
		get activeTools() {
			return activeTools;
		},
		set activeTools(v: string[]) {
			activeTools = v;
		},
		entries,
		notifications,
		statuses,
		get footerFactory() {
			return footerFactory;
		},
		pi,
		ctx,
		async emit(event: string, payload: any) {
			const list = handlers.get(event) ?? [];
			let result: any;
			for (const fn of list) {
				const r = await fn(payload, ctx);
				if (r !== undefined) result = r;
			}
			return result;
		},
	};

	freehandExtension(pi as any);
	return harness;
}

describe("pi-freehand extension lifecycle", () => {
	it("activates single bash tool, injects general-purpose prompt, applies mid-turn patch, and attaches compact [m] meter to toolResult", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-freehand-ext-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent-dir");

		try {
			const h = createMockHarness(root, "lifecycle-session-1");
			await h.emit("session_start", { type: "session_start", reason: "startup" });

			assert.deepEqual(h.activeTools, ["bash"]);
			assert.equal(typeof h.footerFactory, "function");
			assert.equal(h.statuses.get("freehand"), undefined);

			const startRes = await h.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "Fix tests",
				systemPrompt: "default pi prompt",
				systemPromptOptions: { contextFiles: [] },
			});
			assert.ok(typeof startRes?.systemPrompt === "string");
			assert.equal(/coding agent/i.test(startRes.systemPrompt), false);
			assert.ok(startRes.systemPrompt.includes("Tool: bash."));
			assert.ok(startRes.systemPrompt.includes("transcript.jsonl"));

			const match = /line\): ([^\s]+transcript\.jsonl)/.exec(startRes.systemPrompt);
			assert.ok(match);
			const transcriptPath = match[1]!;
			assert.equal(existsSync(transcriptPath), true);

			const u1: UserMessage = { role: "user", content: "Fix tests", timestamp: 1000 };
			const ctx1 = await h.emit("context", { type: "context", messages: [u1] });
			assert.equal(ctx1.messages.length, 1);

			const bashEvent = {
				type: "tool_call",
				toolName: "bash",
				toolCallId: "c1",
				input: { command: "npm test" } as { command: string; timeout?: number },
			};
			await h.emit("tool_call", bashEvent);
			assert.equal(bashEvent.input.timeout, 120);

			// Model appends a range-replacement edit during bash.
			appendFileSync(
				transcriptPath,
				`${JSON.stringify({ replaces: [0, 0], role: "user", content: "Fix failing unit tests" })}\n`,
				"utf8",
			);

			const a1: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }],
				api: "anthropic-messages",
				provider: "provider-a",
				model: "test-model",
				usage: {
					input: 200,
					cacheRead: 10_000,
					cacheWrite: 1_500,
					output: 120,
					totalTokens: 11_820,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.002, cacheWrite: 0.007, total: 0.012 },
				},
				stopReason: "toolUse",
				timestamp: 2000,
			};
			const t1: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				content: [{ type: "text", text: "FAIL" }],
				isError: false,
				timestamp: 3000,
			};
			await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: a1, toolResults: [t1] });

			// Turn 2 context: 3 messages (edited U1 + A1 + T1 with inline edit note & compact [m] meter — no extra user turn!).
			const ctx2 = await h.emit("context", { type: "context", messages: [u1, a1, t1] });
			assert.equal(ctx2.messages.length, 3);
			assert.equal((ctx2.messages[0] as UserMessage).content, "Fix failing unit tests");
			const toolText = ((ctx2.messages[2] as ToolResultMessage).content[0] as { text: string }).text;
			assert.ok(toolText.startsWith("FAIL\n"));
			assert.ok(toolText.includes("[m] edit [0..0]"));
			assert.ok(toolText.includes("r10k w1.5k u200"));

			// Suppresses automatic threshold & overflow compaction by default, while allowing manual /compact.
			assert.deepEqual(await h.emit("session_before_compact", { reason: "threshold" }), { cancel: true });
			assert.deepEqual(await h.emit("session_before_compact", { reason: "overflow" }), { cancel: true });
			assert.equal(await h.emit("session_before_compact", { reason: "manual" }), undefined);

			// Toggling Freehand OFF restores Pi's original tool set and default footer.
			const cmd = h.commands.get("freehand");
			await cmd.handler("off", h.ctx);
			assert.deepEqual(h.activeTools, ["read", "bash", "edit", "write"]);
			assert.equal(h.footerFactory, undefined);
			assert.equal(h.statuses.get("freehand"), undefined);
			assert.equal(await h.emit("before_agent_start", { systemPromptOptions: {} }), undefined);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps sending curated context after screenshot cleanup, even if its snapshot goes missing", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-freehand-images-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent-dir");
		t.after(() => {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		});
		const h = createMockHarness(root, "image-session");
		await h.emit("session_start", { type: "session_start", reason: "startup" });
		const session = join(process.env.PI_CODING_AGENT_DIR, "freehand", "sessions", "image-session");
		const transcript = join(session, "transcript.jsonl");
		const original = { role: "user", content: "pruned history", timestamp: 1000 };
		const context = () => h.emit("context", { type: "context", messages: [original] });
		await context();
		const screenshot = join(root, "preview.gif");
		const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
		writeFileSync(screenshot, gif);
		appendFileSync(transcript, '{"replaces":[0,0],"content":"summary"}\n');
		appendFileSync(transcript, '{"role":"user","content":[{"type":"image","path":"preview.gif"}]}\n');
		const before = await context();
		assert.equal(before.messages[0].content[1].type, "image");
		rmSync(screenshot);
		assert.deepEqual((await context()).messages[0].content, before.messages[0].content);

		rmSync(join(session, ".state", "images"), { recursive: true });
		writeFileSync(screenshot, gif); // Reusing the path must not rebind an old attachment.
		const after = await context();
		assert.match(after.messages[0].content, /^summary\n\n\[Freehand: image unavailable: preview\.gif\]/);
		assert.ok(!JSON.stringify(after.messages).includes("pruned history"));
		assert.equal((await context()).messages[0].content, after.messages[0].content);
		assert.equal(h.notifications.filter((n) => n.level === "warning").length, 1);
		assert.deepEqual(await h.emit("session_before_compact", { reason: "threshold" }), { cancel: true });
	});

	it("respects --no-freehand CLI flag and reverts transcript on API error after pending edit", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-freehand-ext2-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent-dir");

		try {
			const hOff = createMockHarness(root, "flag-off-session");
			hOff.flagValues.set("no-freehand", true);
			await hOff.emit("session_start", { type: "session_start", reason: "startup" });
			assert.deepEqual(hOff.activeTools, ["read", "bash", "edit", "write"]);

			const h = createMockHarness(root, "revert-session");
			await h.emit("session_start", { type: "session_start", reason: "startup" });
			const u1: UserMessage = { role: "user", content: "Original prompt", timestamp: 1000 };
			await h.emit("context", { type: "context", messages: [u1] });

			const startRes = await h.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				systemPromptOptions: {},
			});
			const transcriptPath = /line\): ([^\s]+transcript\.jsonl)/.exec(startRes.systemPrompt)![1]!;

			const aOk: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: "anthropic-messages",
				provider: "provider-a",
				model: "test-model",
				usage: {
					input: 50,
					cacheRead: 0,
					cacheWrite: 0,
					output: 10,
					totalTokens: 60,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2000,
			};
			await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: aOk, toolResults: [] });

			appendFileSync(
				transcriptPath,
				`${JSON.stringify({ replaces: [0, 0], role: "user", content: "Edited prompt" })}\n`,
				"utf8",
			);
			const ctxAfterEdit = await h.emit("context", { type: "context", messages: [u1, aOk] });
			assert.equal((ctxAfterEdit.messages[0] as UserMessage).content, "Edited prompt");

			const aErr: AssistantMessage = {
				...aOk,
				stopReason: "error",
				errorMessage: "HTTP 400 invalid content block",
				timestamp: 4000,
			};
			await h.emit("turn_end", { type: "turn_end", turnIndex: 1, message: aErr, toolResults: [] });

			const ctxReverted = await h.emit("context", { type: "context", messages: [u1, aOk, aErr] });
			assert.equal((ctxReverted.messages[0] as UserMessage).content, "Original prompt");
			assert.ok(h.entries.some((e) => e.customType === "freehand-revert"));
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
