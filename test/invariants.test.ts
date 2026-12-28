import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import piSawtoothExtension, {
	computeSafeCutoffIndex,
	planSurgicalCuration,
} from "../extensions/index.ts";
import { IMAGE_TOKENS_EST, measureTextAndImages, TranscriptManager } from "../extensions/transcript.ts";
import { estimateMessageTokens, type PagingMessageLike, VirtualPagingEngine } from "../extensions/v4-paging.ts";

function makeAssistantCall(id: string, name: string, args: Record<string, unknown>, ts: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		timestamp: ts,
		stopReason: "toolUse",
	} as unknown as AssistantMessage;
}

function makeToolRes(id: string, name: string, content: ToolResultMessage["content"], ts: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content,
		isError: false,
		timestamp: ts,
	} as unknown as ToolResultMessage;
}

function createHarness(cwd: string, sessionId: string, model: Record<string, unknown>, nativeMode = false) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const toolsMap = new Map<string, any>();
	const entries: Array<Record<string, any>> = [];
	const meters: string[] = [];
	const branchMessages: AgentMessage[] = [];
	let entrySeq = 0;

	const pi = {
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand() {},
		registerTool(def: any) {
			toolsMap.set(def.name, def);
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ type: "custom", id: "c_" + ++entrySeq, customType, data });
		},
		sendMessage(msg: { content?: unknown }) {
			meters.push(String(msg.content ?? ""));
		},
	};

	const ctx: any = {
		cwd,
		mode: "tui",
		hasUI: false,
		model,
		sessionManager: nativeMode
			? {
					getSessionId: () => sessionId,
					getBranch: () => entries,
					getLeafId: () => (entries.length ? entries[entries.length - 1]!.id : null),
					buildSessionProjection: () => ({ messages: branchMessages }),
					projectContextEntry: (entry: any) => (entry.type === "message" ? entry.message : null),
				}
			: {
					getSessionId: () => sessionId,
					getBranch: () => entries,
					buildSessionProjection: () => ({ messages: branchMessages }),
				},
	};

	piSawtoothExtension(pi as any);

	return {
		ctx,
		entries,
		branchMessages,
		meters,
		tools: toolsMap,
		appendMessage(msg: AgentMessage) {
			branchMessages.push(msg);
			entries.push({ type: "message", id: "m_" + ++entrySeq, message: msg });
		},
		async emit(event: string, payload: any): Promise<any> {
			let last: any;
			for (const fn of handlers.get(event) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		},
	};
}

describe("cross-cutting pi-sawtooth invariants (real Pi-Bolt wire shapes)", () => {
	it("never estimates base64 image blocks as 100k+ token outliers across planner, cutoff, transcript, and paging", () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-inv-img-"));
		try {
			const mgr = new TranscriptManager({ sessionDir: root, cwd: root });
			const fakePngBase64 = "A".repeat(480_000); // ~360KB PNG => 480k base64 chars (~120k if naively /4)
			const imgToolRes = makeToolRes(
				"cm_img",
				"codemode",
				[
					{ type: "text", text: "Script completed\nScreenshot loaded." },
					{ type: "image", data: fakePngBase64, mimeType: "image/png" } as any,
				],
				1200,
			);
			const msgs: AgentMessage[] = [
				{ role: "user", content: "Audit screenshot", timestamp: 1000 },
				makeAssistantCall("cm_1", "codemode", { code: "return await tools.read({ path: 'a.ts' });" }, 1050),
				makeToolRes("cm_1", "codemode", [{ type: "text", text: "X".repeat(24_000) }], 1060),
				makeAssistantCall("cm_2", "codemode", { code: "return await tools.read({ path: 'b.ts' });" }, 1100),
				makeToolRes("cm_2", "codemode", [{ type: "text", text: "Y".repeat(24_000) }], 1110),
				makeAssistantCall("cm_img", "codemode", { code: "image(await tools.read({ path: 'shot.png' }));" }, 1190),
				imgToolRes,
				{ role: "user", content: "What does the chart show?", timestamp: 1300 },
			];
			mgr.appendMessages(msgs);
			const entries = mgr.getActiveEntries();

			// 1. transcript.ts measureTextAndImages strips base64 and counts 1 image.
			const measured = measureTextAndImages([imgToolRes]);
			assert.equal(measured.images, 1);
			assert.ok(measured.chars < 2_000, "base64 must not inflate text chars: " + measured.chars);

			// 2. v4-paging estimateMessageTokens caps image contribution.
			const pagingTok = estimateMessageTokens(imgToolRes as unknown as PagingMessageLike);
			assert.ok(pagingTok <= 3_000, "paging token estimate for 480KB base64 image must be <=3k, got " + pagingTok);

			// 3. planSurgicalCuration must NOT report the screenshot entry as a >3k outlier (~119k regression).
			const plan = planSurgicalCuration(entries, 10_000, { penaltyFactor: 19, headSnapshotCache: false });
			const imgEntry = entries.find(
				(e) => e.record.role === "toolResult" && (e.message as ToolResultMessage).toolCallId === "cm_img",
			)!;
			const flaggedImg = plan.outputs.find((o) => o.id === imgEntry.id);
			assert.equal(flaggedImg, undefined, "screenshot must not be flagged as a bulky >2k text outlier: " + JSON.stringify(flaggedImg));

			// 4. computeSafeCutoffIndex must still expose the bulky prefix rather than letting 480KB base64 swallow totalChars.
			const cut = computeSafeCutoffIndex(entries);
			assert.ok(cut >= 0 && IMAGE_TOKENS_EST === 1_500);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never emits OVER 15% or blocks tool_call below the 15% floor across LCP & HeadSnap providers", async () => {
		const models = [
			{ provider: "deepseek", id: "deepseek-v4.1-flash-1214", api: "openai-completions", contextWindow: 1_048_576, cost: { input: 0.3, output: 0.9, cacheRead: 0.03, cacheWrite: 0.3 } },
			{ provider: "alibaba-maas", id: "qwen4-max", api: "openai-completions", contextWindow: 1_000_000, cost: { input: 1.2, output: 4.8, cacheRead: 0.06, cacheWrite: 1.2 } },
			{ provider: "google", id: "gemini-4-neon", api: "google-generative-ai", contextWindow: 1_048_576, cost: { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 } },
			{ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", contextWindow: 200_000, cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 } },
		];

		for (const model of models) {
			const root = mkdtempSync(join(tmpdir(), "sawtooth-inv-floor-"));
			try {
				const h = createHarness(root, "floor-" + model.id, model);
				await h.emit("session_start", { type: "session_start", reason: "startup" });
				const msgs: AgentMessage[] = [
					{ role: "user", content: "Task", timestamp: 1000 },
					makeAssistantCall("c0", "codemode", { code: "return 1;" }, 1050),
					makeToolRes("c0", "codemode", [{ type: "text", text: "Z".repeat(12_000) }], 1060),
				];
				await h.emit("context", { type: "context", messages: msgs });

				const subFloorCtx = model.contextWindow >= 400_000 ? 55_000 : Math.floor(model.contextWindow * 0.13); // strictly below EOQ soft budget
				for (let t = 1; t <= 25; t++) {
					const a: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "step " + t }],
						timestamp: 2000 + t * 100,
						stopReason: "toolUse",
						usage: { input: 2_000, cacheRead: subFloorCtx - 2_000, output: 120 },
					} as unknown as AssistantMessage;
					await h.emit("turn_end", {
						type: "turn_end",
						message: a,
						toolResults: [makeToolRes("c_" + t, "codemode", [{ type: "text", text: "ok" }], 2050 + t * 100)],
					});
					const gate = await h.emit("tool_call", {
						type: "tool_call",
						toolName: "codemode",
						toolCallId: "tc_" + t,
						input: { code: "return await tools.ls({});" },
					});
					assert.equal((gate as { block?: boolean } | undefined)?.block, undefined, model.id + " blocked below 15% on turn " + t);
				}
				assert.ok(
					h.meters.every((m) => !m.includes("OVER 15%") && !m.includes("curate in")),
					model.id + " emitted over-budget nudge below 15%",
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("resets prior-model rent on model_select AND enforces non-vacuous 1-turn grace on NativeSessionBridge downsize", async () => {
		const root = mkdtempSync(join(tmpdir(), "sawtooth-inv-switch-"));
		try {
			const gemini = {
				provider: "google",
				id: "gemini-4-neon",
				api: "google-generative-ai",
				contextWindow: 1_048_576,
				cost: { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
			};
			const claude200k = {
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				api: "anthropic-messages",
				contextWindow: 200_000,
				cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
			};
			const h = createHarness(root, "switch-native", gemini, true);
			await h.emit("session_start", { type: "session_start", reason: "startup" });
			h.appendMessage({ role: "user", content: "Long session", timestamp: 1000 });

			// Run 30 warm turns on Gemini at 120k (~11.4% of 1.05M, well above 200k's 40k hard gate).
			for (let t = 1; t <= 30; t++) {
				const a: AssistantMessage = {
					role: "assistant",
					content: [{ type: "toolCall", id: "g_" + t, name: "codemode", arguments: { code: "return " + t + ";" } }],
					timestamp: 2000 + t * 100,
					stopReason: "toolUse",
					usage: { input: 2_000, cacheRead: 118_000, output: 100 },
				} as unknown as AssistantMessage;
				const tr = makeToolRes("g_" + t, "codemode", [{ type: "text", text: "ok-" + t }], 2050 + t * 100);
				h.appendMessage(a);
				h.appendMessage(tr);
				await h.emit("turn_end", { type: "turn_end", message: a, toolResults: [tr] });
			}

			// First switch Gemini (HeadSnap) -> Qwen (1M LCP) at 165k (>15% floor, <EOQ budget) to verify
			// 30 turns of Gemini rent do NOT leak onto turn 1 of Qwen as a false ski-rental trigger.
			const qwen1m = {
				provider: "alibaba-maas",
				id: "qwen4-max",
				api: "openai-completions",
				contextWindow: 1_000_000,
				cost: { input: 1.2, output: 4.8, cacheRead: 0.06, cacheWrite: 1.2 },
			};
			h.ctx.model = qwen1m;
			await h.emit("model_select", { type: "model_select", model: qwen1m, previousModel: gemini, source: "set" });
			const aQwen: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "q_1", name: "codemode", arguments: { code: "return 'q1';" } }],
				timestamp: 8000,
				stopReason: "toolUse",
				usage: { input: 165_000, cacheRead: 0, output: 100 },
			} as unknown as AssistantMessage;
			const trQwen = makeToolRes("q_1", "codemode", [{ type: "text", text: "ok" }], 8050);
			h.appendMessage(aQwen);
			h.appendMessage(trQwen);
			await h.emit("turn_end", { type: "turn_end", message: aQwen, toolResults: [trQwen] });
			const lastQwenMeter = h.meters[h.meters.length - 1] ?? "";
			assert.ok(!lastQwenMeter.includes("ski-rental"), "stale Gemini rent must not trigger ski-rental on Qwen turn 1: " + lastQwenMeter);

			// Precondition check (prevents vacuous pass!): 165k is strictly above 200k's 20% hard gate (40k).
			const lastUsage = (h.branchMessages[h.branchMessages.length - 2] as AssistantMessage).usage!;
			const preSwitchCtx = lastUsage.input + (lastUsage.cacheRead ?? 0);
			assert.ok(preSwitchCtx > 40_000, "precondition failed: ctx must exceed 200k hard gate before switch");

			// Switch 1.05M -> 200k.
			h.ctx.model = claude200k;
			await h.emit("model_select", { type: "model_select", model: claude200k, previousModel: gemini, source: "set" });

			// Turn N+1: assistant message appended BEFORE tool_call (exact Pi 1.10 NativeSessionBridge lifecycle).
			// Post-switch usage is set ABOVE the maximum EOQ hard ceiling (clamped to 0.85*win = 170k)
			// so overCeiling is deterministic regardless of accumulated growth/landing EMA state.
			const aNext: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "c_next", name: "codemode", arguments: { code: "return 'grace';" } }],
				timestamp: 9000,
				stopReason: "toolUse",
				usage: { input: 185_000, cacheRead: 0, output: 100 },
			} as unknown as AssistantMessage;
			h.appendMessage(aNext);
			const gateGrace = await h.emit("tool_call", {
				type: "tool_call",
				toolName: "codemode",
				toolCallId: "c_next",
				input: { code: "return 'grace';" },
			});
			assert.equal((gateGrace as { block?: boolean } | undefined)?.block, undefined, "turn N+1 must get 1-turn grace on NativeSessionBridge");
			const trNext = makeToolRes("c_next", "codemode", [{ type: "text", text: "ok" }], 9050);
			h.appendMessage(trNext);
			await h.emit("turn_end", { type: "turn_end", message: aNext, toolResults: [trNext] });

			// Turn N+2: without compaction, CURATE GATE MUST now block.
			const aAfter: AssistantMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "c_after", name: "codemode", arguments: { code: "return 'no-compact';" } }],
				timestamp: 9500,
				stopReason: "toolUse",
				usage: { input: 185_000, cacheRead: 0, output: 100 },
			} as unknown as AssistantMessage;
			h.appendMessage(aAfter);
			const gateAfter = await h.emit("tool_call", {
				type: "tool_call",
				toolName: "codemode",
				toolCallId: "c_after",
				input: { code: "return 'no-compact';" },
			});
			assert.equal((gateAfter as { block?: boolean } | undefined)?.block, true, "turn N+2 without compaction must block after grace expires");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("replays real codemode-heavy fixture with mid-trace folds maintaining 0 false faults and 0 stale paidRent keys", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-inv-replay-"));
		try {
			const fixturePath = join(process.cwd(), "test/fixtures/hindcast-real-v3.jsonl");
			const lines = readFileSync(fixturePath, "utf8").trim().split("\n");
			const eng = new VirtualPagingEngine(dir, { hotWindowTurns: 3, minHotWindowTurns: 2 });
			const toolInputs = new Map<string, { name: string; input?: Record<string, unknown> }>();
			const liveMsgs: PagingMessageLike[] = [];
			const seenCodemodeScripts = new Set<string>();
			let turn = 0;

			for (const line of lines) {
				const e = JSON.parse(line);
				if (e.type !== "message" || !e.message) continue;
				const m = e.message;
				if (m.role === "assistant" && Array.isArray(m.content)) {
					turn += 1;
					for (const b of m.content) {
						if (b.type === "toolCall" && b.id) {
							toolInputs.set(b.id, { name: b.name, input: b.arguments });
						}
					}
					liveMsgs.push({ role: "assistant", content: m.content });
				} else if (m.role === "toolResult" && m.toolCallId) {
					const meta = toolInputs.get(m.toolCallId);
					const toolName = meta?.name ?? m.toolName ?? "codemode";
					const code = typeof meta?.input?.code === "string" ? meta.input.code.trim() : undefined;
					const isExactRepeat = code ? seenCodemodeScripts.has(code) : false;
					if (code) seenCodemodeScripts.add(code);

					const rec = eng.recordAndWrapToolResult({
						toolCallId: m.toolCallId,
						toolName,
						input: meta?.input,
						content: m.content,
						isError: Boolean(m.isError),
					});
					if (toolName === "codemode") {
						assert.notEqual(rec.refRecord?.artifactKey, "tool:codemode", "codemode must never collapse to tool:codemode");
						if (!isExactRepeat) {
							assert.equal(rec.detectedFault, false, "distinct codemode script must never trigger a false fault");
						}
					}
					liveMsgs.push({ role: "toolResult", toolCallId: m.toolCallId, toolName, content: m.content });
					eng.projectMessages(liveMsgs, {
						contextWindow: 200_000,
						cachePriceRatio: 0.1,
						cacheWriteMultiplier: 1.25,
						headSnapshotCache: false,
						turn,
						deferRentCheckpoint: true,
					});

					// Simulate an LLM sawtooth fold every 25 turns removing the older prefix.
					if (turn > 0 && turn % 25 === 0 && liveMsgs.length > 14) {
						liveMsgs.splice(0, liveMsgs.length - 8, { role: "user", content: "[Folded milestone summary]" });
						eng.projectMessages(liveMsgs, {
							contextWindow: 200_000,
							cachePriceRatio: 0.1,
							cacheWriteMultiplier: 1.25,
							headSnapshotCache: false,
							turn,
							deferRentCheckpoint: true,
						});
						eng.flushCheckpointIfDirty();
						const cp = JSON.parse(readFileSync(join(dir, "v4-paging.json"), "utf8"));
						const activeIds = new Set(liveMsgs.filter((x) => x.role === "toolResult" && x.toolCallId).map((x) => x.toolCallId));
						for (const tcId of Object.keys(cp.paidRent ?? {})) {
							assert.ok(activeIds.has(tcId), "stale paidRent key leaked after fold: " + tcId);
						}
					}
				} else if (m.role === "user") {
					liveMsgs.push({ role: "user", content: m.content });
				}
			}
			assert.ok(seenCodemodeScripts.size >= 5, "fixture must exercise multiple distinct codemode scripts");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
