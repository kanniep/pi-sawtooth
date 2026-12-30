/**
 * Unit tests for append-only JSONL transcript management, range replacement,
 * sidecar signature preservation, pairing validation, image loading, turn trailers, and revert.
 */

import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { coalesceConsecutiveUserMessages, sha256, TranscriptManager } from "../../extensions/transcript.ts";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

function makeTempDir(prefix = "pi-sawtooth-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeUser(text: string, ts = 1_000): UserMessage {
	return { role: "user", content: text, timestamp: ts };
}

function makeAssistantToolCall(callId: string, command: string, ts = 2_000): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "plan step", thinkingSignature: "opaque_sig_abc123" },
			{ type: "text", text: "Running command.", textSignature: "txt_sig_1" },
			{
				type: "toolCall",
				id: callId,
				name: "bash",
				arguments: { command },
				thoughtSignature: "thought_sig_xyz",
			},
		],
		api: "anthropic-messages",
		provider: "provider-a",
		model: "test-model",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 800,
			cacheWrite: 100,
			totalTokens: 1050,
			cost: { input: 0.001, output: 0.001, cacheRead: 0.0002, cacheWrite: 0.0005, total: 0.0027 },
		},
		stopReason: "toolUse",
		timestamp: ts,
	};
}

function makeToolResult(callId: string, output: string, ts = 3_000): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: ts,
	};
}

describe("TranscriptManager (append-only JSONL + range replacement)", () => {
	it("appends compact JSONL without signatures/usage/isError:false and restores them in memory", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s1"), cwd: root });
			mgr.appendMessages([
				makeUser("Fix the bug", 1000),
				makeAssistantToolCall("call_1", "npm test", 2000),
				makeToolResult("call_1", "1 failing test", 3000),
			]);
			mgr.markAccepted();
			mgr.saveState();

			const rawDisk = readFileSync(mgr.transcriptPath, "utf8");
			const lines = rawDisk.trim().split("\n");
			assert.equal(lines.length, 3);
			assert.equal(rawDisk.includes("opaque_sig_abc123"), false);
			assert.equal(rawDisk.includes("thought_sig_xyz"), false);
			assert.equal(rawDisk.includes("cacheRead"), false);
			assert.equal(rawDisk.includes('"isError":false'), false);
			// Single-text toolResult unwraps cleanly to a compact string on disk.
			assert.equal((JSON.parse(lines[2]!) as { content: unknown }).content, "1 failing test");

			const active = mgr.getActiveMessages();
			assert.equal(active.length, 3);
			const restoredAssistant = active[1] as AssistantMessage;
			const thinkingBlock = restoredAssistant.content[0];
			assert.equal(thinkingBlock?.type, "thinking");
			if (thinkingBlock?.type === "thinking") assert.equal(thinkingBlock.thinkingSignature, "opaque_sig_abc123");
			const toolBlock = restoredAssistant.content[2];
			assert.equal(toolBlock?.type, "toolCall");
			if (toolBlock?.type === "toolCall") assert.equal(toolBlock.thoughtSignature, "thought_sig_xyz");
			// Rehydrated toolResult restores array content cleanly.
			assert.deepEqual((active[2] as ToolResultMessage).content, [{ type: "text", text: "1 failing test" }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("applies append-only range replacement without rewriting earlier prefix and supports chained drops", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s2"), cwd: root });
			mgr.appendMessages([
				makeUser("Initial task", 1000),
				makeAssistantToolCall("call_1", "cat noisy.log", 2000),
				makeToolResult("call_1", "A".repeat(20_000), 3000),
				makeAssistantToolCall("call_2", "npm test", 4000),
				makeToolResult("call_2", "all tests passed", 5000),
			]);
			mgr.meta.lastContextTokens = 10_000;
			mgr.markAccepted();

			const prefixBefore = readFileSync(mgr.transcriptPath);
			const prefixHashBefore = sha256(prefixBefore);

			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ replaces: [1, 2], role: "user", content: "Inspected noisy.log: found timeout bug." })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits();
			assert.equal(res.changed, true);
			assert.ok(res.applied);
			assert.equal(res.applied.mode, "append");
			assert.equal(res.applied.itemsBefore, 5);
			assert.equal(res.applied.itemsAfter, 4);
			assert.deepEqual(res.applied.ranges, [[1, 2]]);
			assert.ok(res.applied.tokensAfterEst !== null && res.applied.tokensAfterEst < 10_000);

			// Prefix bytes [0..prefixBefore.length) must NEVER be rewritten.
			const diskAfter = readFileSync(mgr.transcriptPath);
			assert.equal(sha256(diskAfter.subarray(0, prefixBefore.length)), prefixHashBefore);

			const entries = mgr.getActiveEntries();
			assert.deepEqual(
				entries.map((e) => e.record.role),
				["user", "user", "assistant", "toolResult"],
			);
			assert.equal((entries[1]!.message as UserMessage).content, "Inspected noisy.log: found timeout bug.");

			// Read the stamped patch ID from transcript.jsonl and drop it in a chained replacement.
			const lastDiskLine = diskAfter.toString("utf8").trim().split("\n").at(-1)!;
			const patchId = (JSON.parse(lastDiskLine) as { id: number }).id;
			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [patchId, patchId] })}\n`, "utf8");
			const dropRes = mgr.detectAndApplyEdits();
			assert.equal(dropRes.changed, true);
			assert.equal(mgr.getActiveEntries().length, 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("supports single-entry toolResult shorthand preserving toolCallId and toolName automatically", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s3"), cwd: root });
			mgr.appendMessages([
				makeUser("Run build", 1000),
				makeAssistantToolCall("call_build", "npm run build", 2000),
				makeToolResult("call_build", "VERBOSE LOG\n".repeat(500), 3000),
			]);
			mgr.markAccepted();

			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ replaces: [2, 2], content: "Build succeeded (0 warnings)." })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits();
			assert.equal(res.changed, true);
			const active = mgr.getActiveMessages();
			assert.equal(active.length, 3);
			const tr = active[2] as ToolResultMessage;
			assert.equal(tr.role, "toolResult");
			assert.equal(tr.toolCallId, "call_build");
			assert.equal(tr.toolName, "bash");
			assert.deepEqual(tr.content, [{ type: "text", text: "Build succeeded (0 warnings)." }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects patches breaking tool pairing and truncates only the invalid appended tail", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s4"), cwd: root });
			mgr.appendMessages([
				makeUser("Check repo", 1000),
				makeAssistantToolCall("call_99", "git status", 2000),
				makeToolResult("call_99", "clean", 3000),
			]);
			mgr.markAccepted();
			const originalDisk = readFileSync(mgr.transcriptPath, "utf8");

			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [2, 2] })}\n`, "utf8");

			const res = mgr.detectAndApplyEdits();
			assert.equal(res.changed, false);
			assert.ok(res.errorNote?.includes("unpaired toolCall call_99"));
			assert.equal(readFileSync(mgr.transcriptPath, "utf8"), originalDisk);
			assert.equal(mgr.getActiveMessages().length, 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("loads images via local path shorthand and reports addedImages", () => {
		const root = makeTempDir();
		try {
			writeFileSync(join(root, "chart.png"), TINY_PNG);

			const mgr = new TranscriptManager({ sessionDir: join(root, "s5"), cwd: root });
			mgr.appendMessages([makeUser("Inspect chart.png", 1000)]);
			mgr.markAccepted();

			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ role: "user", content: [{ type: "image", path: "chart.png" }] })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits();
			assert.equal(res.changed, true);
			assert.equal(res.applied?.addedImages, 1);

			const msgs = mgr.getActiveMessages();
			assert.equal(msgs.length, 1); // Coalesced consecutive user messages
			const content = (msgs[0] as UserMessage).content;
			assert.ok(Array.isArray(content));
			const imgBlock = content.find((b) => b.type === "image");
			assert.ok(imgBlock && imgBlock.type === "image");
			assert.equal(imgBlock.mimeType, "image/png");
			assert.equal(imgBlock.data, TINY_PNG.toString("base64"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pins path images per record across overwrites, resume, and revert without embedding bytes in JSONL", (t) => {
		const root = makeTempDir();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const options = { sessionDir: join(root, "session"), cwd: root };
		const mgr = new TranscriptManager(options);
		const file = join(root, "preview.png");
		const image = { type: "image", path: "preview.png" };
		const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
		writeFileSync(file, TINY_PNG);
		appendFileSync(mgr.transcriptPath, `${JSON.stringify({ role: "user", content: [image, image] })}\n`);
		assert.equal(mgr.detectAndApplyEdits().applied?.addedImages, 2);
		mgr.markAccepted();

		writeFileSync(file, gif);
		appendFileSync(mgr.transcriptPath, `${JSON.stringify({ role: "user", content: [image] })}\n`);
		assert.equal(mgr.detectAndApplyEdits().applied?.addedImages, 1);
		mgr.saveState();
		rmSync(file);

		const resumed = new TranscriptManager(options);
		assert.equal(resumed.loadExistingState(), true);
		const pngBlock = { type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") };
		assert.deepEqual((resumed.getActiveMessages()[0] as UserMessage).content, [
			pngBlock, pngBlock, { type: "image", mimeType: "image/gif", data: gif.toString("base64") },
		]);
		assert.equal(readdirSync(join(options.sessionDir, ".state", "images")).length, 2);
		assert.ok(!readFileSync(mgr.transcriptPath, "utf8").includes(pngBlock.data));
		assert.ok(resumed.revertToLastGood("provider rejected edit"));
		assert.deepEqual((resumed.getActiveMessages()[0] as UserMessage).content, [pngBlock, pngBlock]);

		// Undo a drop by editing the JSONL. The old record still owns the same snapshot.
		const original = readFileSync(mgr.transcriptPath);
		appendFileSync(mgr.transcriptPath, '{"replaces":[0,0]}\n');
		assert.equal(resumed.detectAndApplyEdits().changed, true);
		writeFileSync(mgr.transcriptPath, original);
		assert.equal(resumed.detectAndApplyEdits().applied?.mode, "rewrite");
		assert.deepEqual((resumed.getActiveMessages()[0] as UserMessage).content, [pngBlock, pngBlock]);
	});

	it("rejects invalid or oversized new images without committing any part of the edit", (t) => {
		const root = makeTempDir();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const sessionDir = join(root, "session");
		const mgr = new TranscriptManager({ sessionDir, cwd: root, imageMaxBytes: TINY_PNG.length });
		mgr.appendMessages([makeUser("original")]);
		const prefix = readFileSync(mgr.transcriptPath, "utf8");
		writeFileSync(join(root, "valid.png"), TINY_PNG);
		const content = ["valid.png", "bad.png"].map((path) => ({ type: "image", path }));
		for (const [bytes, reason] of [[Buffer.from("text"), /unsupported/], [Buffer.concat([TINY_PNG, TINY_PNG]), /exceeds/]] as const) {
			writeFileSync(join(root, "bad.png"), bytes);
			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [0, 0], content })}\n`);
			assert.match(mgr.detectAndApplyEdits().errorNote!, reason);
			assert.equal(readFileSync(mgr.transcriptPath, "utf8"), prefix);
			assert.ok(!readdirSync(join(sessionDir, ".state")).includes("images"));
		}
	});

	it("resolves chained replacements before opening paths, including images in patch items", (t) => {
		const root = makeTempDir();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const mgr = new TranscriptManager({ sessionDir: join(root, "session"), cwd: root });
		const missing = { type: "image", path: "never-created.png" };
		const edits = [
			{ role: "user", content: [missing] },
			{ replaces: [0, 0], items: [{ content: [missing] }, { content: "temporary" }] },
			{ replaces: [1, 1], content: "summary" },
		];
		appendFileSync(mgr.transcriptPath, edits.map((e) => JSON.stringify(e)).join("\n") + "\n");
		assert.equal(mgr.detectAndApplyEdits().changed, true);
		assert.deepEqual(mgr.getActiveEntries().map((e) => e.record.content), ["summary"]);
	});

	it("can drop a screenshot without accessing its lost snapshot for the pre-edit token estimate", (t) => {
		const root = makeTempDir();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const sessionDir = join(root, "session");
		let warnings = 0;
		const mgr = new TranscriptManager({ sessionDir, cwd: root, onImageUnavailable: () => warnings++ });
		writeFileSync(join(root, "old.png"), TINY_PNG);
		appendFileSync(mgr.transcriptPath, '{"role":"user","content":[{"type":"image","path":"old.png"}]}\n');
		assert.equal(mgr.detectAndApplyEdits().changed, true);
		rmSync(join(sessionDir, ".state", "images"), { recursive: true });
		appendFileSync(mgr.transcriptPath, '{"replaces":[0,0],"content":"reviewed"}\n');
		assert.equal(mgr.detectAndApplyEdits().changed, true);
		assert.equal((mgr.getActiveMessages()[0] as UserMessage).content, "reviewed");
		assert.equal(warnings, 0);
	});

	it("keeps a legacy transcript editable when an image is gone but rejects new bad paths", (t) => {
		const root = makeTempDir();
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const options = { sessionDir: join(root, "session"), cwd: root };
		const mgr = new TranscriptManager(options);
		mgr.appendMessages([makeUser("original"), makeAssistantToolCall("c1", "render"), makeToolResult("c1", "ok")]);
		mgr.saveState();
		// An older session has only a path and no saved image bytes.
		const image = { type: "image", path: "old.png" };
		appendFileSync(mgr.transcriptPath, `${JSON.stringify({ id: 3, replaces: [2, 2], content: ["caption", image] })}\n`);
		const resumed = new TranscriptManager(options);
		assert.equal(resumed.loadExistingState(), true);
		const tr = resumed.getActiveMessages()[2] as ToolResultMessage;
		assert.equal(tr.toolCallId, "c1");
		assert.deepEqual(tr.content[0], { type: "text", text: "caption" });
		assert.match((tr.content[1] as { text: string }).text, /old\.png/);

		appendFileSync(mgr.transcriptPath, `${JSON.stringify({ role: "user", content: [image] })}\n`);
		assert.match(resumed.detectAndApplyEdits().errorNote!, /image not found/);
		appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [3, 3], content: "rendered" })}\n`);
		assert.equal(resumed.detectAndApplyEdits().changed, true);
		assert.deepEqual((resumed.getActiveMessages()[2] as ToolResultMessage).content, [{ type: "text", text: "rendered" }]);
	});

	describe("image binding lifetime", () => {
		const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
		const path = "preview.png";
		const block = { type: "image", path };
		const row = { id: 0, role: "user", content: [block] };
		const drop = { id: 1, replaces: [0, 0], content: "summary" };
		const line = (entry: unknown) => JSON.stringify(entry) + "\n";
		const pngImage = { type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") };

		function setup(t: TestContext) {
			const cwd = makeTempDir();
			t.after(() => rmSync(cwd, { recursive: true, force: true }));
			const sessionDir = join(cwd, "session");
			const file = join(cwd, path);
			writeFileSync(file, TINY_PNG);
			const mgr = new TranscriptManager({ sessionDir, cwd });
			mgr.resetFromMessages([]);
			const resume = () => {
				const other = new TranscriptManager({ sessionDir, cwd });
				assert.equal(other.loadExistingState(), true);
				return other;
			};
			return { mgr, file, transcript: mgr.transcriptPath, resume, sessionDir };
		}

		it("rejects a failed transcript publish without activating the staged edit or consuming its id", (t) => {
			const { mgr, file, transcript } = setup(t);
			const original = structuredClone(mgr.meta);
			const rename = fs.renameSync;
			const publication = t.mock.method(fs, "renameSync", (from: string, to: string) => {
				if (to === transcript) throw new Error("failed publish");
				rename(from, to);
			});
			syncBuiltinESMExports();
			try {
				appendFileSync(transcript, line(row));
				assert.match(mgr.detectAndApplyEdits().errorNote!, /failed publish/);
			} finally {
				publication.mock.restore();
				syncBuiltinESMExports();
			}
			assert.deepEqual(mgr.meta, original);
			assert.deepEqual(mgr.getActiveMessages(), []);
			assert.equal(readFileSync(transcript, "utf8"), "");
			writeFileSync(file, gif);
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			assert.equal(mgr.getActiveEntries()[0]!.id, 0);
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [
				{ type: "image", mimeType: "image/gif", data: gif.toString("base64") },
			]);
		});

		it("preserves retained attachments on rewrite but captures a new path on the same block", (t) => {
			const { mgr, file, transcript, resume } = setup(t);
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			const pinned = JSON.parse(readFileSync(transcript, "utf8"));
			rmSync(file);
			writeFileSync(transcript, " " + line(pinned) + line({ role: "user", content: "other" }));
			assert.equal(mgr.detectAndApplyEdits().applied?.mode, "rewrite");
			assert.deepEqual((resume().getActiveEntries()[0]!.message as UserMessage).content, [pngImage]);
			pinned.content[0].path = "another.gif";
			writeFileSync(join(mgr.sessionDir, "..", "another.gif"), gif);
			writeFileSync(transcript, line(pinned));
			assert.equal(mgr.detectAndApplyEdits().applied?.mode, "rewrite");
			assert.deepEqual((resume().getActiveMessages()[0] as UserMessage).content, [
				{ type: "image", mimeType: "image/gif", data: gif.toString("base64") },
			]);
		});

		it("recovers the committed attachment even before saveState or after a stale state save", (t) => {
			const { mgr, file, transcript, resume } = setup(t);
			const stale = resume();
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			writeFileSync(file, gif);
			assert.deepEqual((resume().getActiveMessages()[0] as UserMessage).content, [pngImage]);
			mgr.saveState();
			stale.saveState();
			rmSync(file);
			assert.deepEqual((resume().getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});

		it("treats a copied line as a new capture and still rejects a missing source", (t) => {
			const { mgr, transcript, file } = setup(t);
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			const pinned = readFileSync(transcript, "utf8");
			rmSync(file);
			appendFileSync(transcript, pinned);
			assert.match(mgr.detectAndApplyEdits().errorNote!, /image not found/);
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});

		it("keeps the original attachment through a rewrite that hides it and a later undo", (t) => {
			const { mgr, file, transcript, resume } = setup(t);
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			const pinned = readFileSync(transcript, "utf8");
			rmSync(file);
			writeFileSync(transcript, " " + pinned + line(drop));
			assert.equal(mgr.detectAndApplyEdits().applied?.mode, "rewrite");
			mgr.saveState();
			const resumed = resume();
			writeFileSync(transcript, pinned);
			assert.equal(resumed.detectAndApplyEdits().applied?.mode, "rewrite");
			assert.deepEqual((resumed.getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});

		it("does not attach a later file when an old hidden path without saved bytes is uncovered", (t) => {
			const { file, transcript, resume } = setup(t);
			writeFileSync(transcript, line(row) + line(drop));
			const restored = resume();
			assert.equal((restored.getActiveMessages()[0] as UserMessage).content, "summary");
			writeFileSync(file, gif);
			const first = readFileSync(transcript, "utf8").split("\n")[0]!;
			writeFileSync(transcript, first + "\n");
			assert.equal(restored.detectAndApplyEdits().changed, true);
			assert.match(String((restored.getActiveMessages()[0] as UserMessage).content), /image unavailable/);
		});

		it("does not reuse a previous binding when a different record reuses an id and path", (t) => {
			const { mgr, file, transcript } = setup(t);
			appendFileSync(transcript, line(row));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			writeFileSync(file, gif);
			writeFileSync(transcript, line({ ...row, content: ["different attachment", block] }));
			assert.equal(mgr.detectAndApplyEdits().applied?.mode, "rewrite");
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [
				{ type: "text", text: "different attachment" },
				{ type: "image", mimeType: "image/gif", data: gif.toString("base64") },
			]);
		});

		it("pins baseline images before taking the last-good snapshot, without mutating the input", (t) => {
			const { mgr, file } = setup(t);
			const user = { role: "user", content: [{ ...block }], timestamp: 1000 } as unknown as UserMessage;
			mgr.resetFromMessages([user]);
			assert.deepEqual(user.content, [block]);
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
			rmSync(file);
			assert.ok(mgr.revertToLastGood("test"));
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});

		it("keeps legacy image bindings when reverting to a path-only checkpoint", (t) => {
			const { transcript, sessionDir, resume, file } = setup(t);
			const snap = join(sessionDir, ".state", "last_good.json");
			const checkpoint = { records: [{ ...row, kind: "message" }], sidecars: {}, nextEntryId: 1 };
			writeFileSync(transcript, line(row));
			writeFileSync(snap, line(checkpoint));
			const mgr = resume();
			rmSync(file);
			appendFileSync(transcript, line(drop));
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			assert.ok(mgr.revertToLastGood("test"));
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});

		it("keeps readable legacy images when the snapshot directory cannot be created", (t) => {
			const { transcript, sessionDir, resume, file } = setup(t);
			const cache = join(sessionDir, ".state", "images");
			writeFileSync(cache, "not a directory");
			writeFileSync(transcript, line(row));
			const mgr = resume();
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
			rmSync(cache);
			assert.deepEqual((mgr.getActiveMessages()[0] as UserMessage).content, [pngImage]);
			rmSync(file);
			assert.deepEqual((resume().getActiveMessages()[0] as UserMessage).content, [pngImage]);
		});
	});

	it("attaches meter trailer directly onto last toolResult on tool turns and skips excludeFromContext bashExecution", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s-turn"), cwd: root });
			const u1 = makeUser("Run check", 1000);
			const privateBash = {
				role: "bashExecution",
				command: "secret-cmd",
				output: "secret-out",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 1500,
			} as unknown as AgentMessage;
			mgr.syncWithSourceMessages([u1, privateBash]);
			assert.equal(mgr.getActiveMessages().length, 1);

			const a1 = makeAssistantToolCall("c1", "ls", 2000);
			const t1 = makeToolResult("c1", "file.txt", 3000);
			mgr.appendTurn(a1, [t1], "[m] t1 ctx 500/200k tot 500/50 0.1m");

			// Should be 3 messages (u1, a1, t1_with_meter) — NO extra synthetic user message!
			const msgs = mgr.getActiveMessages();
			assert.equal(msgs.length, 3);
			assert.equal(msgs[2]?.role, "toolResult");
			const text = ((msgs[2] as ToolResultMessage).content[0] as { text: string }).text;
			assert.equal(text, "file.txt\n[m] t1 ctx 500/200k tot 500/50 0.1m");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reverts cleanly to last_good.json and survives resume reload", () => {
		const root = makeTempDir();
		try {
			const sessionDir = join(root, "s6");
			const mgr = new TranscriptManager({ sessionDir, cwd: root });
			mgr.appendMessages([makeUser("Step 1", 1000), makeAssistantToolCall("c1", "ls", 2000), makeToolResult("c1", "ok", 3000)]);
			mgr.markAccepted();
			mgr.saveState();

			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [1, 2], role: "user", content: "Done ls" })}\n`, "utf8");
			assert.equal(mgr.detectAndApplyEdits().changed, true);
			assert.equal(mgr.meta.editedPending, true);
			assert.equal(mgr.getActiveEntries().length, 2);

			const reverted = mgr.revertToLastGood("HTTP 400 validation failure");
			assert.ok(reverted);
			assert.equal(reverted.itemsRestored, 3);
			assert.equal(mgr.meta.editedPending, false);
			assert.equal(mgr.meta.transcriptReverts, 1);
			assert.equal(mgr.getActiveEntries().length, 3);

			const resumed = new TranscriptManager({ sessionDir, cwd: root });
			assert.equal(resumed.loadExistingState(), true);
			assert.equal(resumed.getActiveEntries().length, 3);
			assert.equal(resumed.meta.transcriptReverts, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("coalesces consecutive user messages cleanly without touching non-adjacent messages", () => {
		const messages: AgentMessage[] = [
			makeUser("Prompt 1", 1),
			makeAssistantToolCall("c1", "echo hi", 2),
			makeToolResult("c1", "hi", 3),
			makeUser("[m] t1 ctx 500 tot 500/50 0.1m", 4),
			makeUser("Prompt 2", 5),
		];
		const merged = coalesceConsecutiveUserMessages(messages);
		assert.equal(merged.length, 4);
		assert.equal((merged[3] as UserMessage).content, "[m] t1 ctx 500 tot 500/50 0.1m\n\nPrompt 2");
	});

	it("tracks recall counts and pins entries recalled >=2x across restarts", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s-recall"), cwd: root });
			mgr.appendMessages([
				makeUser("Initial task", 1000),
				makeAssistantToolCall("call_1", "grep x", 2000),
				makeToolResult("call_1", "payload-alpha", 3000),
			]);
			mgr.markAccepted();

			// One recall: counts reach 1, nothing pinned yet.
			const r1 = mgr.recallEntries(0, 2);
			assert.deepEqual(r1.matchedIds, [0, 1, 2]);
			assert.deepEqual(mgr.pinnedEntryIds(), []);

			// Second recall: all three pinned (>=2x).
			mgr.recallEntries(0, 2);
			assert.deepEqual(mgr.pinnedEntryIds(), [0, 1, 2]);

			// Narrow recall bumps only the target entry.
			mgr.recallEntries(2, 2);
			assert.equal(mgr.meta.recallCounts?.["2"], 3);
			assert.equal(mgr.meta.recallCounts?.["0"], 2);

			// Counts persist through save + load (restart survival).
			mgr.saveState();
			const mgr2 = new TranscriptManager({ sessionDir: join(root, "s-recall"), cwd: root });
			assert.equal(mgr2.loadExistingState(), true);
			assert.deepEqual(mgr2.pinnedEntryIds(), [0, 1, 2]);
			mgr2.recallEntries(0, 0);
			assert.equal(mgr2.meta.recallCounts?.["0"], 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("recall truncation marker points large single-line blobs to read_ref (no char cap)", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s-trunc"), cwd: root });
			const blob = "A".repeat(12_000);
			mgr.appendMessages([
				makeUser("task", 1000),
				makeAssistantToolCall("call_big", "base64 blob", 2000),
				makeToolResult("call_big", blob, 3000),
			]);
			mgr.markAccepted();
			const r = mgr.recallEntries(0, 2);
			assert.equal(r.truncated, true);
			assert.ok(r.text.includes("read_ref({id})"));
			assert.ok(r.text.includes("no char cap"));
			const r2 = mgr.recallEntries(0, 2, { maxChars: 500 });
			assert.equal(r2.truncated, true);
			assert.ok(r2.text.includes("truncated at 500"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
