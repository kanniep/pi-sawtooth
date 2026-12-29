/**
 * v6.23 Session audit fixes:
 *  1. Subtree-merge root-commit slug hijack (primary --first-parent HEAD root + exact-name match before fallback).
 *  2. Codemode nested edit/write tool_result counting (enables GovMem fold-candidate staging & shutdown milestones).
 *  3. Payload-only 600-char ledger cap (auto-generated header/files/prov no longer steal authored budget).
 *  4. Stale-memory cue text aligned with v6.21 compact_context({memoryAction:{verify|archive}}).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import sawtoothExtension from "../../extensions/index.ts";
import {
	findStaleMemoriesForPaths,
	loadProjectAndGlobalMemories,
	resolveProjectSlug,
	saveMemory,
	verifyMemory,
} from "../../extensions/memory-store.ts";
import { computeFileProvenance, validateAndNormalizeLedgerEntries } from "../../extensions/project-ledger.ts";
import { clearRepoIdentityCaches, resolveWorkspaceIdentity } from "../../extensions/repo-identity.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function makeWorkspace(name = "repo"): { root: string; repo: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "sawtooth-v623-"));
	const repo = join(root, name);
	const home = join(root, "memory-home");
	mkdirSync(repo, { recursive: true });
	mkdirSync(home, { recursive: true });
	git(repo, ["init", "-q", "-b", "main"]);
	writeFileSync(join(repo, "cache.ts"), "export function cacheKey(k: string) { return k.toLowerCase(); }\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-q", "-m", "init"]);
	return { root, repo, home };
}

function makeAssistantCall(id: string, command: string, timestamp: number): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp,
	} as unknown as AgentMessage;
}

function makeToolRes(id: string, text: string, timestamp: number): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	} as unknown as AgentMessage;
}

function createHarness(repo: string, sessionId: string) {
	const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
	const tools = new Map<string, any>();
	const sessionFile = join(repo, `.pi-sess-${sessionId}.jsonl`);
	const pi: any = {
		on(event: string, fn: (ev: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		registerShortcut() {},
		appendEntry() {},
		sendMessage() {},
		sendUserMessage() {},
	};
	sawtoothExtension(pi);
	const ctx: any = {
		cwd: repo,
		hasUI: false,
		model: { id: "claude-sonnet-4-5", provider: "anthropic", contextWindow: 200_000 },
		ui: { notify() {}, setFooter() {}, setStatus() {}, setWidget() {}, setEditorText() {} },
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getBranch: () => [],
		},
		getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
	};
	return {
		tools,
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

describe("v6.23 session audit fixes", () => {
	it("prevents subtree/unrelated-history merge root commits from hijacking project slug", () => {
		const { root, repo, home } = makeWorkspace("pi-sawtooth");
		try {
			const primaryRoot = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).slice(0, 8);
			// Merge an unrelated history (subtree) into main so git rev-list --max-parents=0 --all has 2 roots.
			git(repo, ["checkout", "-q", "--orphan", "subtree-quiet"]);
			git(repo, ["rm", "-rfq", "."]);
			writeFileSync(join(repo, "quiet.ts"), "export const q = 1;\n");
			git(repo, ["add", "."]);
			git(repo, ["commit", "-q", "-m", "quiet root"]);
			const subtreeRoot = git(repo, ["rev-list", "--max-parents=0", "HEAD"]).slice(0, 8);
			assert.notEqual(primaryRoot, subtreeRoot);
			git(repo, ["checkout", "-q", "main"]);
			git(repo, ["merge", "-q", "--allow-unrelated-histories", "-m", "merge subtree", "subtree-quiet"]);

			// Pre-create an existing memory dir for the merged-in subtree repo.
			mkdirSync(join(home, "memories", `pi-quiet-${subtreeRoot}`), { recursive: true });

			clearRepoIdentityCaches();
			const ws = resolveWorkspaceIdentity(repo, home);
			assert.equal(ws.rootSha8s[0], primaryRoot, "primary --first-parent HEAD root must be first");
			assert.ok(ws.rootSha8s.includes(subtreeRoot), "secondary root retained after primary");

			// Even when pi-sawtooth-<primary> does not exist yet, pi-quiet-<subtree> must NOT hijack it.
			const slugFresh = resolveProjectSlug(repo, home)!;
			assert.equal(slugFresh.slug, `pi-sawtooth-${primaryRoot}`);

			// Even if a pre-fix repo-roots.json cache had [subtreeRoot, primaryRoot] in alphabetical order,
			// an existing pi-sawtooth-<primaryRoot> directory wins via exact name match.
			mkdirSync(join(home, "memories", `pi-sawtooth-${primaryRoot}`), { recursive: true });
			const cachePath = join(home, "state", "repo-roots.json");
			const cacheObj = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, string[]>;
			for (const k of Object.keys(cacheObj)) cacheObj[k] = [subtreeRoot, primaryRoot];
			writeFileSync(cachePath, JSON.stringify(cacheObj) + "\n", "utf8");
			clearRepoIdentityCaches();
			assert.equal(resolveProjectSlug(repo, home)!.slug, `pi-sawtooth-${primaryRoot}`);

			// Rename survival still works on primary lineage root.
			const renamedRepo = join(root, "pi-sawtooth-v2");
			renameSync(repo, renamedRepo);
			rmSync(cachePath, { force: true });
			clearRepoIdentityCaches();
			assert.equal(resolveProjectSlug(renamedRepo, home)!.slug, `pi-sawtooth-${primaryRoot}`);
		} finally {
			clearRepoIdentityCaches();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("counts nested codemode edit/write tool_results so GovMem fold candidate staging fires", async () => {
		const { root, repo, home } = makeWorkspace("codemode-repo");
		const prevMem = process.env.PI_SAWTOOTH_MEMORY_DIR;
		const prevAgent = process.env.PI_CODING_AGENT_DIR;
		const prevBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		process.env.PI_SAWTOOTH_MEMORY_DIR = home;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";
		try {
			clearRepoIdentityCaches();
			const h = createHarness(repo, "sess-v623-cm");
			await h.emit("session_start", { type: "session_start", reason: "startup" });
			const compactTool = h.tools.get("compact_context")!;

			// Failed nested edit should NOT enable candidate staging.
			await h.emit("tool_result", {
				toolCallId: "e-fail",
				parentToolCallId: "cm-1",
				toolName: "edit",
				input: { path: "cache.ts" },
				content: [{ type: "text", text: "error" }],
				isError: true,
			});

			// Successful nested edit inside codemode (parentToolCallId set) MUST increment repoEditsThisSession.
			await h.emit("tool_result", {
				toolCallId: "e-ok",
				parentToolCallId: "cm-1",
				toolName: "edit",
				input: { path: "cache.ts" },
				content: [{ type: "text", text: "Successfully replaced 1 block(s) in cache.ts." }],
				isError: false,
			});

			const msgs: AgentMessage[] = [
				{ role: "user", content: "Fix cache key normalization", timestamp: 1000 },
				makeAssistantCall("c1", "npm test", 1100),
				makeToolRes("c1", "X".repeat(6_000), 1200),
				{ role: "user", content: "Next step", timestamp: 1500 },
			];
			await h.emit("context", { type: "context", messages: msgs });

			const res = await compactTool.execute(
				"f1",
				{
					replaces: [0, 2],
					summary: "2) DECISIONS\n- Keep cacheKey lowercase in cache.ts so lookups stay deterministic across platforms.",
				},
				undefined,
				undefined,
				h.ctx,
			);
			assert.notEqual(res.isError, true, JSON.stringify(res.content));
			const candPath = join(home, "state", "candidates.json");
			assert.equal(existsSync(candPath), true, "candidates.json must be staged after codemode edit + fold");
			const staged = JSON.parse(readFileSync(candPath, "utf8")) as Record<string, Array<{ text: string }>>;
			const allCands = Object.values(staged).flat();
			assert.ok(allCands.length >= 1, JSON.stringify(staged));
		} finally {
			if (prevMem === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
			else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMem;
			if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgent;
			if (prevBg === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
			else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevBg;
			clearRepoIdentityCaches();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("measures the 600-char ledger cap on authored payload fields, not header/files/prov overhead", () => {
		const { root, repo } = makeWorkspace("ledger-cap");
		try {
			const longDir = join(repo, "packages", "core-runtime", "internal", "subsystems");
			mkdirSync(longDir, { recursive: true });
			const relFiles = [
				"packages/core-runtime/internal/subsystems/cache-manager.ts",
				"packages/core-runtime/internal/subsystems/paging-engine.ts",
				"packages/core-runtime/internal/subsystems/ledger-store.ts",
				"packages/core-runtime/internal/subsystems/memory-bridge.ts",
			];
			for (const f of relFiles) {
				writeFileSync(join(repo, f), "export function runSubsystem() { return 1; }\n");
			}
			// 480-char payload + 4 long files/prov (~500 chars metadata -> >950 total block chars).
			const choice = "A".repeat(240);
			const why = "B".repeat(240);
			const ok = validateAndNormalizeLedgerEntries(repo, [
				{ kind: "DECISION", files: relFiles.map((f) => `${f}#runSubsystem`), choice, why },
			]);
			assert.equal(ok.length, 1);

			// Authored payload > 600 chars is still rejected.
			assert.throws(
				() =>
					validateAndNormalizeLedgerEntries(repo, [
						{ kind: "DECISION", files: ["cache.ts#cacheKey"], choice: "C".repeat(310), why: "D".repeat(310) },
					]),
				/exceeds the 600-char cap/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stale-memory cues reference compact_context memoryAction verify/archive", () => {
		const { root, repo, home } = makeWorkspace("stale-cue");
		try {
			clearRepoIdentityCaches();
			const slug = resolveProjectSlug(repo, home)!;
			const pInfo = computeFileProvenance(repo, "cache.ts#cacheKey");
			const symProv = `${pInfo.path}#${pInfo.symbol}@${pInfo.sha256_12}:${pInfo.size}`;
			const saved = saveMemory(
				{
					id: "",
					type: "fact",
					title: "DECISION: keep cacheKey pure",
					category: "project",
					tags: ["sawtooth"],
					prov: [symProv],
					created: Date.now() - 1000,
					createdRaw: new Date(Date.now() - 1000).toISOString(),
					body: "choice: keep cacheKey pure",
				},
				slug.slug,
				{ home },
			);
			// Break the anchor by renaming the file while keeping the symbol.
			renameSync(join(repo, "cache.ts"), join(repo, "cache-v2.ts"));
			const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
			assert.equal(verifyMemory(mems[0]!, repo), "STALE");

			const nudgedA = new Set<string>();
			const hitsDirect = findStaleMemoriesForPaths(mems, repo, ["cache.ts"], nudgedA, 2);
			assert.equal(hitsDirect.length, 1);
			assert.ok(hitsDirect[0]!.note.includes(`compact_context({memoryAction:{verify:"${saved.id.slice(-8)}"}})`), hitsDirect[0]!.note);
			assert.ok(hitsDirect[0]!.note.includes(`{memoryAction:{archive:"${saved.id.slice(-8)}"}}`), hitsDirect[0]!.note);

			const nudgedB = new Set<string>();
			const hitsMoved = findStaleMemoriesForPaths(mems, repo, ["cache-v2.ts"], nudgedB, 2);
			assert.equal(hitsMoved.length, 1);
			assert.ok(hitsMoved[0]!.note.includes(`compact_context({memoryAction:{verify:"${saved.id.slice(-8)}"}})`), hitsMoved[0]!.note);
			assert.ok(hitsMoved[0]!.note.includes(`{memoryAction:{archive:"${saved.id.slice(-8)}"}}`), hitsMoved[0]!.note);
		} finally {
			clearRepoIdentityCaches();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
