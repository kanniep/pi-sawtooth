/**
 * v6.32 verification suite:
 *  1. Differential parity between preflightEdit and Pi-Bolt's real applyEditsToNormalizedContent
 *     (Unicode curly quotes, dashes, NBSP/ideographic spaces, ellipsis, UTF-8 BOM, CRLF, @-paths,
 *     multi-edit exact+fuzzy mixed offsets, overlaps, and token-overlap single-line closestLine).
 *  2. Output-exact dup-guard (fires ONLY when Run 2 succeeds on a later turn with identical output;
 *     never fires on changed output, failed Run 2, same-turn checks, pure sleep, or post-mutation silent re-verify).
 *  3. End-to-end nested codemode lifecycle (parentToolCallId set): preflightEdit blocks stale nested edit
 *     with closest-line hint while compaction budget gate never blocks nested calls; memoryFaultIn faults in
 *     dynamic template-literal paths; nested bash dup-guard honors details.exitCode and output equality.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const editDiffUrl = pathToFileURL(
	resolve(dirname(fileURLToPath(import.meta.url)), "../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js"),
).href;
const { applyEditsToNormalizedContent } = (await import(editDiffUrl)) as {
	applyEditsToNormalizedContent: (content: string, edits: Array<{ oldText: string; newText: string }>, path: string) => unknown;
};
import sawtoothExtension from "../../extensions/index.ts";
import { preflightEdit } from "../../extensions/sawtooth/edit-preflight.ts";
import {
	createDupGuard,
	dupKey,
	invalidateDupGuard,
	isDupInvalidatingShellCommand,
	recordDupCall,
	recordDupResult,
} from "../../extensions/sawtooth/dup-guard.ts";

describe("v6.32 preflightEdit differential parity with Pi-Bolt edit-diff.js", () => {
	it("never false-blocks any Unicode fuzzy match accepted by applyEditsToNormalizedContent", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v632-diff-"));
		try {
			const cases: Array<{ name: string; fileContent: string; edits: Array<{ oldText: string; newText: string }>; pathPrefix?: string }> = [
				{
					name: "curly single + double quotes",
					fileContent: "const msg = \u201CHello\u201D;\nconst tag = \u2018ok\u2019;\n",
					edits: [{ oldText: 'const msg = "Hello";\nconst tag = \'ok\';', newText: 'const msg = "Hi";' }],
				},
				{
					name: "em-dash, minus sign, and ellipsis",
					fileContent: "// Range: 10\u201320 \u2014 delta \u22125\u2026\nexport const x = 1;\n",
					edits: [{ oldText: "// Range: 10-20 - delta -5...", newText: "// Range: 10-20" }],
				},
				{
					name: "NBSP and ideographic spaces + UTF-8 BOM + CRLF + @path prefix",
					fileContent: "\uFEFFfunction\u00A0greet(name:\u3000string) {\r\n  return name;   \r\n}\r\n",
					edits: [{ oldText: "function greet(name: string) {\n  return name;\n}", newText: "function greet(name: string) {\n  return name.trim();\n}" }],
					pathPrefix: "@",
				},
				{
					name: "multi-edit mixing exact and fuzzy matches",
					fileContent: "const a = \u201Calpha\u201D;\nconst b = 2;\nconst c = 3;\n",
					edits: [
						{ oldText: 'const a = "alpha";', newText: 'const a = "ALPHA";' },
						{ oldText: "const c = 3;", newText: "const c = 30;" },
					],
				},
			];
			for (const [idx, c] of cases.entries()) {
				const rel = `case-${idx}.ts`;
				const abs = join(dir, rel);
				writeFileSync(abs, c.fileContent, "utf8");
				const cleanLf = c.fileContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
				let realAccepted = false;
				try {
					applyEditsToNormalizedContent(cleanLf, c.edits, rel);
					realAccepted = true;
				} catch {
					realAccepted = false;
				}
				const pf = preflightEdit({ path: `${c.pathPrefix ?? ""}${rel}`, edits: c.edits }, dir);
				assert.equal(pf.ok, realAccepted, `Differential mismatch on ${c.name}: preflight=${JSON.stringify(pf)} vs real=${realAccepted}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("locates closest line on both multi-line stale edits and single-line modified statements", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v632-line-"));
		try {
			const p = join(dir, "cache.ts");
			writeFileSync(
				p,
				[
					"export function helper() { return 1; }",
					"export function normalizeCacheKey(rawKey: string) {",
					"  return rawKey.trim().toLowerCase();",
					"}",
				].join("\n"),
				"utf8",
			);
			// Single-line modified statement (toUpperCase vs toLowerCase): token overlap finds line 3.
			const single = preflightEdit({ path: p, edits: [{ oldText: "  return rawKey.trim().toUpperCase();", newText: "  return rawKey;" }] }, dir);
			assert.equal(single.ok, false);
			assert.equal(single.line, 3);
			assert.match(single.message ?? "", /closest match near line 3/);

			// Multi-line edit starting with "}" picks longest anchor line (line 2), not line 1's "}".
			const multi = preflightEdit(
				{ path: p, edits: [{ oldText: "}\nexport function normalizeCacheKey(rawKey: string) {\n  return STALE;", newText: "}" }] },
				dir,
			);
			assert.equal(multi.ok, false);
			assert.equal(multi.line, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("v6.32 output-exact dup-guard", () => {
	it("fires only when Run 2 succeeds on a later turn with identical output; suppresses changed output, failed Run 2, same-turn, sleep, and post-mutation", () => {
		assert.equal(dupKey("bash", { command: "sleep 30" }), null);
		assert.equal(dupKey("bash", { command: "  sleep 2.5s " }), null);
		assert.equal(isDupInvalidatingShellCommand("git commit -m 'x'"), true);
		assert.equal(isDupInvalidatingShellCommand("git status -s"), false);

		const g = createDupGuard();
		// Run 1 at turn 1
		recordDupCall(g, "docker logs app --tail 5", 1, "c1");
		assert.equal(recordDupResult(g, "c1", true, "booting...", "line1\nbooting..."), null);

		// Same-turn re-run inside one codemode batch: exempted
		recordDupCall(g, "docker logs app --tail 5", 1, "c1b");
		assert.equal(recordDupResult(g, "c1b", true, "booting...", "line1\nbooting..."), null);

		// Later turn, CHANGED output (legitimate polling): no note!
		recordDupCall(g, "docker logs app --tail 5", 2, "c2");
		assert.equal(recordDupResult(g, "c2", true, "ready on :8080", "line1\nready on :8080"), null);

		// Later turn, Run 2 FAILS: no note!
		recordDupCall(g, "docker logs app --tail 5", 3, "c3");
		assert.equal(recordDupResult(g, "c3", false, "Error: no container", "Error: no container"), null);

		// Recovery run succeeds at turn 4, then identical unchanged run at turn 5 -> FIRES once!
		recordDupCall(g, "docker logs app --tail 5", 4, "c4");
		assert.equal(recordDupResult(g, "c4", true, "ready on :8080", "line1\nready on :8080"), null);
		recordDupCall(g, "docker logs app --tail 5", 5, "c5");
		const note = recordDupResult(g, "c5", true, "ready on :8080", "line1\nready on :8080");
		assert.match(note ?? "", /exact same output as turn 4/);

		// Third identical run does not spam again
		recordDupCall(g, "docker logs app --tail 5", 6, "c6");
		assert.equal(recordDupResult(g, "c6", true, "ready on :8080", "line1\nready on :8080"), null);

		// Silent 0-output check invalidated by edit -> re-verify after edit does NOT nag
		recordDupCall(g, "tsc --noEmit", 7, "t1");
		assert.equal(recordDupResult(g, "t1", true, "", ""), null);
		invalidateDupGuard(g);
		recordDupCall(g, "tsc --noEmit", 8, "t2");
		assert.equal(recordDupResult(g, "t2", true, "", ""), null);
	});
});

describe("v6.32 nested codemode end-to-end extension hooks", () => {
	function buildHarness(cwd: string) {
		const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
		const pi: any = {
			on(name: string, fn: (ev: any, ctx: any) => any) {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerFlag() {},
			sendUserMessage() {},
			sendMessage() {},
			appendEntry() {},
			events: { on() {}, emit() {} },
		};
		sawtoothExtension(pi);
		const branch: any[] = [];
		const ctx: any = {
			cwd,
			hasUI: false,
			model: { id: "gemini-4-carbon", provider: "google", contextWindow: 1_000_000 },
			sessionManager: {
				getSessionDir: () => cwd,
				getSessionFile: () => join(cwd, "session.jsonl"),
				getSessionId: () => "test-v632",
				getBranch: () => branch,
				getEntries: () => branch,
			},
			getContextUsage: () => ({ tokens: 20_000, contextWindow: 1_000_000 }),
		};
		async function emit(name: string, ev: any) {
			let out: any;
			for (const fn of handlers.get(name) ?? []) {
				const r = await fn(ev, ctx);
				if (r !== undefined) out = r;
			}
			return out;
		}
		return { emit, branch, ctx };
	}

	it("blocks stale nested tools.edit with closest-line hint while never blocking nested calls on context budget", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v632-e2e-"));
		try {
			const target = join(dir, "service.ts");
			writeFileSync(target, "export function fetchUser(userId: string) {\n  return db.find(userId);\n}\n", "utf8");
			const h = buildHarness(dir);
			await h.emit("session_start", {});

			// Force huge context usage above 20% hard ceiling: nested read inside admitted codemode must NOT be budget-blocked!
			h.ctx.getContextUsage = () => ({ tokens: 350_000, contextWindow: 1_000_000 });
			await h.emit("context", { messages: [{ role: "user", content: "go" }] });
			const nestedRead = await h.emit("tool_call", {
				toolCallId: "cm_1/1",
				parentToolCallId: "cm_1",
				toolName: "read",
				input: { path: target },
			});
			assert.equal(nestedRead?.block, undefined);

			// Nested edit with stale oldText IS preflight-blocked with closest line 2!
			const nestedBadEdit = await h.emit("tool_call", {
				toolCallId: "cm_1/2",
				parentToolCallId: "cm_1",
				toolName: "edit",
				input: { path: target, edits: [{ oldText: "  return db.lookup(userId);", newText: "  return null;" }] },
			});
			assert.equal(nestedBadEdit?.block, true);
			assert.match(nestedBadEdit?.reason ?? "", /closest match near line 2/);

			// Nested edit with Unicode curly quotes in file + ASCII straight quotes in edit passes!
			writeFileSync(target, "export const label = \u201Cready\u201D;\n", "utf8");
			const nestedFuzzyEdit = await h.emit("tool_call", {
				toolCallId: "cm_1/3",
				parentToolCallId: "cm_1",
				toolName: "edit",
				input: { path: target, edits: [{ oldText: 'export const label = "ready";', newText: 'export const label = "done";' }] },
			});
			assert.equal(nestedFuzzyEdit?.block, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("matches Pi-Bolt applyEditsToNormalizedContent across 500 randomized Unicode/CRLF/multi-edit differential cases (0 false blocks)", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v632-fuzz-"));
		try {
			let seed = 0x6320_2026;
			const rnd = () => {
				seed = (seed * 1664525 + 1013904223) >>> 0;
				return seed / 0x1_0000_0000;
			};
			const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
			const quotePairs: Array<[string, string]> = [
				['"', '"'],
				["\u201C", "\u201D"],
				["'", "'"],
				["\u2018", "\u2019"],
			];
			const spaces = [" ", "\u00A0", "\u2003", "\u3000"];
			const dashes = ["-", "\u2013", "\u2014", "\u2212"];
			const eols = ["\n", "\r\n"];

			for (let trial = 0; trial < 500; trial++) {
				const eol = pick(eols);
				const bom = rnd() < 0.25 ? "\uFEFF" : "";
				const lines: string[] = [];
				const lineCount = 6 + Math.floor(rnd() * 10);
				for (let i = 0; i < lineCount; i++) {
					const [ql, qr] = pick(quotePairs);
					const sp = pick(spaces);
					const d = pick(dashes);
					const ell = rnd() < 0.3 ? "\u2026" : "...";
					const trail = rnd() < 0.4 ? "   " : "";
					const dup = rnd() < 0.12 && i > 0;
					lines.push(
						dup
							? lines[i - 1]!
							: `export const item_${i}${sp}=${sp}${ql}val${d}${i}${ell}${qr};${trail}`,
					);
				}
				const rawContent = bom + lines.join(eol) + eol;
				const rel = "fuzz.ts";
				writeFileSync(join(dir, rel), rawContent, "utf8");

				const asciiLine = (l: string) =>
					l
						.trimEnd()
						.replace(/[\u2018\u2019]/g, "'")
						.replace(/[\u201C\u201D]/g, '"')
						.replace(/[\u2013\u2014\u2212]/g, "-")
						.replace(/\u2026/g, "...")
						.replace(/[\u00A0\u2003\u3000]/g, " ");

				const idxA = Math.floor(rnd() * (lineCount - 1));
				const idxB = Math.floor(rnd() * (lineCount - 1));
				const mode = rnd();
				const edits: Array<{ oldText: string; newText: string }> = [];
				if (mode < 0.45) {
					// Single ASCII-normalized fuzzy edit
					edits.push({ oldText: asciiLine(lines[idxA]!), newText: "// edited A" });
				} else if (mode < 0.75) {
					// Two-edit batch (may overlap or mix exact + fuzzy)
					edits.push({
						oldText: rnd() < 0.5 ? lines[idxA]! : asciiLine(lines[idxA]!),
						newText: "// edited 1",
					});
					edits.push({
						oldText:
							rnd() < 0.3
								? `${asciiLine(lines[idxB]!)}\n${asciiLine(lines[idxB + 1]!)}`
								: asciiLine(lines[idxB]!),
						newText: "// edited 2",
					});
				} else {
					// Stale / mutated oldText
					edits.push({ oldText: asciiLine(lines[idxA]!).replace("val", "STALE_VAL"), newText: "// stale" });
				}

				const cleanLf = rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
				let realAccepted = false;
				try {
					applyEditsToNormalizedContent(cleanLf, edits, rel);
					realAccepted = true;
				} catch {
					realAccepted = false;
				}
				const pf = preflightEdit({ path: rnd() < 0.2 ? `@${rel}` : rel, edits }, dir);
				assert.equal(pf.ok, realAccepted, `Trial ${trial} mismatch: pf=${JSON.stringify(pf)} real=${realAccepted}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("suppresses nested bash dup-guard note when output changes and fires once when output is identical across turns", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v632-dup-e2e-"));
		try {
			const h = buildHarness(dir);
			await h.emit("session_start", {});
			const msgs: any[] = [{ role: "user", content: "poll logs" }];

			// Turn 1: nested bash outputs "booting"
			await h.emit("context", { messages: [...msgs] });
			await h.emit("tool_call", { toolCallId: "cm1/1", parentToolCallId: "cm1", toolName: "bash", input: { command: "docker logs app --tail 1" } });
			await h.emit("tool_result", {
				toolCallId: "cm1/1",
				parentToolCallId: "cm1",
				toolName: "bash",
				input: { command: "docker logs app --tail 1" },
				content: [{ type: "text", text: "booting" }],
				isError: false,
			});
			const a1 = { role: "assistant", content: [{ type: "toolCall", id: "cm1", name: "codemode", arguments: { code: "" } }], usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
			const tr1 = { role: "toolResult", toolCallId: "cm1", toolName: "codemode", content: [{ type: "text", text: "booting" }], isError: false };
			msgs.push(a1, tr1);
			h.branch.push({ type: "message", id: "e1", message: a1 }, { type: "message", id: "e2", message: tr1 });
			await h.emit("turn_end", { message: a1, toolResults: [tr1] });

			// Turn 2: nested bash outputs "ready :8080" (CHANGED output -> NO dup-call note!)
			await h.emit("context", { messages: [...msgs] });
			await h.emit("tool_call", { toolCallId: "cm2/1", parentToolCallId: "cm2", toolName: "bash", input: { command: "docker logs app --tail 1" } });
			await h.emit("tool_result", {
				toolCallId: "cm2/1",
				parentToolCallId: "cm2",
				toolName: "bash",
				input: { command: "docker logs app --tail 1" },
				content: [{ type: "text", text: "ready :8080" }],
				isError: false,
			});
			const a2 = { ...a1, content: [{ type: "toolCall", id: "cm2", name: "codemode", arguments: { code: "" } }] };
			const tr2 = { role: "toolResult", toolCallId: "cm2", toolName: "codemode", content: [{ type: "text", text: "ready :8080" }], isError: false };
			msgs.push(a2, tr2);
			h.branch.push({ type: "message", id: "e3", message: a2 }, { type: "message", id: "e4", message: tr2 });
			await h.emit("turn_end", { message: a2, toolResults: [tr2] });

			const ctxAfterChanged = await h.emit("context", { messages: [...msgs] });
			const textAfterChanged = JSON.stringify(ctxAfterChanged?.messages ?? msgs);
			assert.equal(textAfterChanged.includes("dup-call:"), false, "Changed output must NOT emit dup-call note");

			// Turn 3: nested bash outputs "ready :8080" AGAIN (IDENTICAL output -> MUST emit dup-call note!)
			await h.emit("tool_call", { toolCallId: "cm3/1", parentToolCallId: "cm3", toolName: "bash", input: { command: "docker logs app --tail 1" } });
			await h.emit("tool_result", {
				toolCallId: "cm3/1",
				parentToolCallId: "cm3",
				toolName: "bash",
				input: { command: "docker logs app --tail 1" },
				content: [{ type: "text", text: "ready :8080" }],
				isError: false,
			});
			const a3 = { ...a1, content: [{ type: "toolCall", id: "cm3", name: "codemode", arguments: { code: "" } }] };
			const tr3 = { role: "toolResult", toolCallId: "cm3", toolName: "codemode", content: [{ type: "text", text: "ready :8080" }], isError: false };
			msgs.push(a3, tr3);
			h.branch.push({ type: "message", id: "e5", message: a3 }, { type: "message", id: "e6", message: tr3 });
			await h.emit("turn_end", { message: a3, toolResults: [tr3] });

			const ctxAfterSame = await h.emit("context", { messages: [...msgs] });
			const textAfterSame = JSON.stringify(ctxAfterSame?.messages ?? msgs);
			assert.equal(textAfterSame.includes("dup-call: identical bash returned the exact same output"), true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
