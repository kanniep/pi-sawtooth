import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import sawtoothExtension from "../../extensions/index.ts";
import { runSimulation } from "../../scripts/sim.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function makeFixture(stale: boolean): string {
	const root = mkdtempSync(join(tmpdir(), "tm-sim-"));
	const ws = join(root, "workspace");
	mkdirSync(ws, { recursive: true });
	git(ws, "init", "-q");
	git(ws, "config", "user.email", "t@t");
	git(ws, "config", "user.name", "t");
	writeFileSync(join(ws, "a.ts"), "export const A = 1;\n");
	git(ws, "add", ".");
	git(ws, "commit", "-qm", "init");
	const buf = readFileSync(join(ws, "a.ts"));
	const prov = `a.ts@${createHash("sha256").update(buf).digest("hex").slice(0, 12)}:${buf.length}`;
	if (stale) writeFileSync(join(ws, "a.ts"), "export const A = 2; // mutated\n");
	const sha8 = git(ws, "rev-list", "--max-parents=0", "--all").slice(0, 8);
	const memDir = join(root, "memory", "memories", `workspace-${sha8}`);
	mkdirSync(memDir, { recursive: true });
	writeFileSync(
		join(memDir, "20261226-000000-aaaa.md"),
		[
			"---",
			"id: 20261226-000000-aaaa",
			"type: fact",
			'title: "DECISION: keep A=1"',
			"tags: [sawtooth]",
			"created: 2026-12-26T00:00:00.000Z",
			"source: pi-sawtooth",
			`prov: ["${prov}"]`,
			"---",
			"",
			"choice: keep A=1",
			"why: integration probe",
			"",
		].join("\n"),
	);
	return root;
}

function createHarness(cwd: string, sessionId: string) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const commands = new Map<string, any>();
	const toolsMap = new Map<string, any>();
	const entries: Array<any> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const branchMessages: Array<any> = [];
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
			entries.push({ type: "custom", customType, data });
		},
	};
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		model: { id: "test-model", provider: "provider-a", api: "anthropic-messages", contextWindow: 200_000 },
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => entries,
			buildSessionProjection: () => ({ messages: branchMessages }),
		},
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
		},
	};
	sawtoothExtension(pi as any);
	return {
		commands,
		tools: toolsMap,
		notifications,
		branchMessages,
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

describe("native memory engine (sim & extension end-to-end)", () => {
	it("faults a verified memory in as a 0-turn tail note on file touch (0 prompt mutation)", async () => {
		const root = makeFixture(false);
		try {
			const res = await runSimulation({
				scenario: "ci-coding",
				policy: "opportunistic-v2",
				steps: [{ toolName: "read", codeOverride: 'await tools.read({ path: "a.ts" });', toolOutput: "export const A = 1;" }],
				initialModel: "qwen4-max",
				rootDir: root,
				keepFiles: true,
			});
			const wire = readFileSync(res.sessionFile, "utf8");
			assert.ok(wire.includes("[mem] DECISION: keep A=1"), "fault-in note must appear in the session wire");
			assert.equal((wire.match(/\[mem\] DECISION: keep A=1/g) ?? []).length, 1, "note fires exactly once per session");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("suppresses stale memories (prov hash mismatch -> 0 fault-in)", async () => {
		const root = makeFixture(true);
		try {
			const res = await runSimulation({
				scenario: "ci-coding",
				policy: "opportunistic-v2",
				steps: [{ toolName: "read", codeOverride: 'await tools.read({ path: "a.ts" });', toolOutput: "export const A = 2;" }],
				initialModel: "qwen4-max",
				rootDir: root,
				keepFiles: true,
			});
			const wire = readFileSync(res.sessionFile, "utf8");
			assert.ok(!wire.includes("[mem]"), "stale memory must never fault in");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("bootstraps missing store on first write, live-reloads mid-session, dedupes read_ref, fault-isolates fold harvest, and syncs across Machine A -> Machine B via /memory", async () => {
		const root = mkdtempSync(join(tmpdir(), "tm-e2e-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevMemDir = process.env.PI_SAWTOOTH_MEMORY_DIR;
		const prevDisableBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";
		try {
			const bareOrigin = join(root, "tm-origin.git");
			mkdirSync(bareOrigin, { recursive: true });
			git(bareOrigin, "init", "--bare", "-q");

			const projOrigin = join(root, "proj-origin");
			mkdirSync(projOrigin, { recursive: true });
			git(projOrigin, "init", "-q");
			git(projOrigin, "config", "user.email", "t@t");
			git(projOrigin, "config", "user.name", "t");
			writeFileSync(join(projOrigin, "a.ts"), "export const A = 1;\n");
			git(projOrigin, "add", ".");
			git(projOrigin, "commit", "-qm", "init");

			const wsA = join(root, "ws-machine-a");
			const wsB = join(root, "ws-machine-b");
			execFileSync("git", ["clone", "-q", projOrigin, wsA]);
			execFileSync("git", ["clone", "-q", projOrigin, wsB]);

			// ---- Machine A: fresh TINYMEMORY_HOME does NOT exist at session_start ----
			const homeA = join(root, "fresh-tm-a");
			assert.equal(existsSync(homeA), false);
			process.env.PI_CODING_AGENT_DIR = join(root, "agent-a");
			process.env.PI_SAWTOOTH_MEMORY_DIR = homeA;

			const hA = createHarness(wsA, "sess-a");
			await hA.emit("session_start", { type: "session_start", reason: "startup" });

			// Seed a small conversation on Machine A so we can test fault-isolated fold harvest too.
			hA.branchMessages.push(
				{ role: "user", content: "Inspect a.ts and record architecture", timestamp: 1000 },
				{ role: "assistant", content: [{ type: "text", text: " reading " + "x".repeat(1200) }], timestamp: 1001 },
				{ role: "user", content: "Continue", timestamp: 1002 },
				{ role: "assistant", content: [{ type: "text", text: " done " + "y".repeat(1200) }], timestamp: 1003 },
			);
			await hA.emit("context", { type: "context", messages: hA.branchMessages });

			// 1) Ledger commit creates homeA lazily & syncs to tinymemory (bootstrap deadlock fixed!).
			const compactTool = hA.tools.get("compact_context")!;
			const lRes = await compactTool.execute(
				"c1",
				{ ledger: [{ kind: "DECISION", choice: "keep A monotonic", why: "prefix cache safety", files: ["a.ts"] }] },
				undefined,
				undefined,
				hA.ctx,
			);
			assert.match(lRes.content[0].text, /Appended 1 ledger entry/);
			assert.equal(existsSync(join(homeA, "memories")), true);

			// 2) read_ref({query}) deduplicates LEDGER vs tinymemory (ledger=1, tm=0).
			const readRefTool = hA.tools.get("read_ref")!;
			const qRes = await readRefTool.execute("r1", { query: "monotonic", scope: "ledger" }, undefined, undefined, hA.ctx);
			assert.equal(qRes.details.ledgerHitCount, 1);
			assert.equal(qRes.details.memHitCount, 0);

			// 3) Fault-isolated fold harvest: 1 valid DECISION + 1 oversized (>1600 total block chars) DECISION -> valid one still commits!
			const longFiles = ["d1/" + "f".repeat(160) + ".ts", "d2/" + "g".repeat(160) + ".ts", "d3/" + "h".repeat(160) + ".ts", "d4/" + "k".repeat(160) + ".ts"].join(", ");
			const foldSummary = [
				"1) FILES: a.ts",
				"2) DECISIONS",
				"- LEDGER DECISION: use O_EXCL atomic writes | why: zero lock contention | files: a.ts",
				`- LEDGER DECISION: ${"oversized ".repeat(35)} | why: ${"too long ".repeat(35)} | files: ${longFiles}`,
				"3) VERIFIED: ok",
				"4) NEXT: continue",
			].join("\n");
			const fRes = await compactTool.execute("c2", { replaces: [0, 1], summary: foldSummary }, undefined, undefined, hA.ctx);
			assert.match(fRes.content[0].text, /Harvested 1 ledger entry from fold anchors/);

			// 4) Mid-session live reload: touching a.ts faults in the newly created tinymemory facts!
			await hA.emit("tool_call", {
				type: "tool_call",
				toolCallId: "tc1",
				toolName: "codemode",
				input: { code: 'await tools.edit({ edits: [{ oldText: "1", newText: "1" }], path: "a.ts" });' },
			});
			const aTurn = {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "codemode", arguments: { code: "ok" } }],
				timestamp: 2000,
				stopReason: "toolUse",
				usage: { input: 2000, output: 50 },
			};
			const trTurn = {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "codemode",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 2001,
			};
			hA.branchMessages.push(aTurn, trTurn);
			await hA.emit("turn_end", { type: "turn_end", message: aTurn, toolResults: [trTurn] });
			const ctxNext = await hA.emit("context", { type: "context", messages: hA.branchMessages });
			const wireNext = JSON.stringify(ctxNext.messages);
			assert.ok(wireNext.includes("[mem] DECISION: keep A monotonic"), `fault-in missing: ${wireNext.slice(-600)}`);
			assert.ok(!wireNext.includes("memory bridge disabled"), wireNext);

			// 5) Machine A runs /memory init <bareOrigin> -> pushes memories to remote.
			await hA.commands.get("memory")!.handler(`init ${bareOrigin}`, hA.ctx);
			assert.ok(hA.notifications.some((n) => n.message.includes("pushed to origin")));

			// ---- Machine B: completely separate PI_CODING_AGENT_DIR (no local LEDGER.md!) + separate TINYMEMORY_HOME ----
			const homeB = join(root, "fresh-tm-b");
			process.env.PI_CODING_AGENT_DIR = join(root, "agent-b");
			process.env.PI_SAWTOOTH_MEMORY_DIR = homeB;

			const hB = createHarness(wsB, "sess-b");
			await hB.emit("session_start", { type: "session_start", reason: "startup" });
			await hB.commands.get("memory")!.handler(`init ${bareOrigin}`, hB.ctx);
			await hB.commands.get("memory")!.handler("status", hB.ctx);
			assert.ok(
				hB.notifications.some((n) => n.message.includes("loaded=2 (verified=2")),
				`status notifications: ${JSON.stringify(hB.notifications)}`,
			);

			// Machine B read_ref({id:"ledger"}) backfills both synced [sawtooth] facts as [VERIFIED-CURRENT]!
			const ledgerOnB = await hB.tools.get("read_ref")!.execute("rb1", { id: "ledger" }, undefined, undefined, hB.ctx);
			assert.equal(ledgerOnB.details.entries, 2);
			assert.equal((ledgerOnB.content[0].text.match(/\[VERIFIED-CURRENT\]/g) ?? []).length, 2);
			assert.match(ledgerOnB.content[0].text, /keep A monotonic/);
			assert.match(ledgerOnB.content[0].text, /use O_EXCL atomic writes/);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevMemDir === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
			else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMemDir;
			if (prevDisableBg === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevDisableBg;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
