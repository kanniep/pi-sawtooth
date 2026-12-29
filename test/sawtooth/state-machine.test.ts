import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LivelockProgressMonitor } from "../../extensions/livelock.ts";
import { VirtualPagingEngine, type PagingMessageLike } from "../../extensions/v4-paging.ts";

function makePrng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(1664525, s) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

function makeLargeBody(tag: string, lines = 80): string {
	const out: string[] = [];
	for (let i = 0; i < lines; i++) {
		out.push(`${tag}: line ${i} — payload content padding to exceed minFoldableTokens cleanly`);
	}
	return out.join("\n");
}

function extractText(msg: PagingMessageLike): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
		.map((b) => b.text)
		.join("\n");
}

describe("v5.1 Model-Based State-Machine Property Suite (100 seeds x 60 steps)", () => {
	it("preserves prefix-cache handle monotonicity, edit/epoch fault invariants, codemode provenance, and lossless recovery across 6,000 transitions", () => {
		const FILES = ["src/a.ts", "src/b.ts", "src/c.ts", "extensions/index.ts"];
		const CMDS = [
			"npm run test -- --grep suite_alpha_with_a_very_long_command_prefix_exceeding_sixty_four_chars_part_one",
			"npm run test -- --grep suite_alpha_with_a_very_long_command_prefix_exceeding_sixty_four_chars_part_two",
			"tsc --noEmit && npm run lint",
		];

		for (let seed = 1; seed <= 100; seed++) {
			const rand = makePrng(seed * 7919 + 17);
			const dir = mkdtempSync(join(tmpdir(), `sawtooth-sm-${seed}-`));
			try {
				const cwd = "/repo";
				const engine = new VirtualPagingEngine(dir, {
					cwd,
					hotWindowTurns: 6,
					minHotWindowTurns: 2,
					supersededHotTurns: 2,
					minBatchTokens: 1_500,
					minFoldableTokens: 80,
				});
				const livelock = new LivelockProgressMonitor();

				const messages: PagingMessageLike[] = [{ role: "user", content: "implement v5.1 invariants" }];
				// Ground-truth oracle: once folded, projected handle text MUST remain byte-identical forever.
				const committedHandles = new Map<string, string>();
				const errorToolCallIds = new Set<string>();
				// Track per-file last mutation step and folded refs to verify zero false faults.
				const lastEditStep = new Map<string, number>();
				const refCreatedStep = new Map<string, number>();
				const refReadFiles = new Map<string, string[]>();
				let callCounter = 0;

				for (let step = 1; step <= 60; step++) {
					const roll = rand();
					const tcId = `tc_${seed}_${step}_${++callCounter}`;

					if (roll < 0.30) {
						// Direct file read (absolute or relative path)
						const file = FILES[Math.floor(rand() * FILES.length)]!;
						const rawPath = rand() < 0.5 ? `${cwd}/${file}` : `./${file}`;
						const body = makeLargeBody(`read_${file}_s${step}`, 65);
						const rec = engine.recordAndWrapToolResult({
							toolCallId: tcId,
							toolName: "read",
							input: { path: rawPath },
							content: [{ type: "text", text: body }],
						});
						livelock.recordReadLikeOutput("read", body);
						if (rec.refRecord) {
							refCreatedStep.set(tcId, step);
							refReadFiles.set(tcId, [file]);
						}
						messages.push(
							{ role: "assistant", content: [{ type: "toolCall", id: tcId, name: "read", arguments: { path: rawPath } }] },
							{ role: "toolResult", toolCallId: tcId, toolName: "read", content: [{ type: "text", text: body }] },
						);
					} else if (roll < 0.48) {
						// Direct file edit (MUST NEVER cause a fault)
						const file = FILES[Math.floor(rand() * FILES.length)]!;
						const rawPath = rand() < 0.5 ? `${cwd}/${file}` : file;
						const body = `Edited ${file} cleanly at step ${step}`;
						const faultsBefore = engine.getStats().faultCount;
						const rec = engine.recordAndWrapToolResult({
							toolCallId: tcId,
							toolName: "edit",
							input: { path: rawPath, oldText: "a", newText: "b" },
							content: [{ type: "text", text: body }],
						});
						assert.equal(rec.detectedFault, false, `seed=${seed} step=${step}: edit must never fault`);
						assert.equal(engine.getStats().faultCount, faultsBefore, `seed=${seed} step=${step}: edit faultCount changed`);
						lastEditStep.set(file, step);
						livelock.recordWriteLikeAction("edit", { path: rawPath, step }, false);
						messages.push(
							{ role: "assistant", content: [{ type: "toolCall", id: tcId, name: "edit", arguments: { path: rawPath } }] },
							{ role: "toolResult", toolCallId: tcId, toolName: "edit", content: [{ type: "text", text: body }] },
						);
					} else if (roll < 0.66) {
						// Bash command (some sharing >64-char prefix, some erroring)
						const cmd = CMDS[Math.floor(rand() * CMDS.length)]!;
						const isErr = rand() < 0.15;
						const body = isErr
							? `Error: test failed at step ${step}\n` + makeLargeBody(`err_${step}`, 50)
							: makeLargeBody(`cmd_ok_${step}`, 65);
						if (isErr) errorToolCallIds.add(tcId);
						engine.recordAndWrapToolResult({
							toolCallId: tcId,
							toolName: "bash",
							input: { command: cmd },
							content: [{ type: "text", text: body }],
							isError: isErr,
						});
						livelock.recordWriteLikeAction("bash", { command: cmd, step }, isErr);
						livelock.recordReadLikeOutput("bash", body);
						messages.push(
							{ role: "assistant", content: [{ type: "toolCall", id: tcId, name: "bash", arguments: { command: cmd } }] },
							{ role: "toolResult", toolCallId: tcId, toolName: "bash", content: [{ type: "text", text: body }], isError: isErr },
						);
					} else if (roll < 0.84) {
						// Nested codemode batch reading 2 files (or reading + editing 1)
						const f1 = FILES[Math.floor(rand() * FILES.length)]!;
						const f2 = FILES[(FILES.indexOf(f1) + 1) % FILES.length]!;
						const alsoWrites = rand() < 0.35;
						engine.recordAndWrapToolResult({
							toolCallId: `${tcId}_c1`,
							parentToolCallId: tcId,
							toolName: "read",
							input: { path: f1 },
							content: [{ type: "text", text: "child read 1" }],
						});
						engine.recordAndWrapToolResult({
							toolCallId: `${tcId}_c2`,
							parentToolCallId: tcId,
							toolName: "read",
							input: { path: f2 },
							content: [{ type: "text", text: "child read 2" }],
						});
						if (alsoWrites) {
							engine.recordAndWrapToolResult({
								toolCallId: `${tcId}_c3`,
								parentToolCallId: tcId,
								toolName: "edit",
								input: { path: f1 },
								content: [{ type: "text", text: "child edit" }],
							});
							lastEditStep.set(f1, step);
							livelock.recordWriteLikeAction("edit", { path: f1, step }, false);
						}
						const body = makeLargeBody(`codemode_${f1}_${f2}_${step}`, 70);
						engine.recordAndWrapToolResult({
							toolCallId: tcId,
							toolName: "codemode",
							input: { code: `read("${f1}"); read("${f2}"); // ${step}` },
							content: [{ type: "text", text: body }],
						});
						if (!alsoWrites) {
							refCreatedStep.set(tcId, step);
							refReadFiles.set(tcId, [f1, f2]);
						}
						livelock.recordReadLikeOutput("codemode", body);
						messages.push(
							{ role: "assistant", content: [{ type: "toolCall", id: tcId, name: "codemode", arguments: { code: "batch" } }] },
							{ role: "toolResult", toolCallId: tcId, toolName: "codemode", content: [{ type: "text", text: body }] },
						);
					} else {
						// Page in an already-folded ref via read_ref
						const foldedIds = [...committedHandles.keys()];
						if (foldedIds.length > 0) {
							const targetTc = foldedIds[Math.floor(rand() * foldedIds.length)]!;
							const targetHandle = committedHandles.get(targetTc)!;
							const refMatch = /#(obs_\d+)/.exec(targetHandle);
							assert.ok(refMatch, `expected refId in handle: ${targetHandle}`);
							const paged = engine.pageInAndPin(refMatch[1]!);
							assert.equal(paged.found, true, `seed=${seed} step=${step}: lossless archive missing ${refMatch[1]}`);
						}
						messages.push({ role: "assistant", content: `step ${step} note` });
					}

					// Project messages at every step & verify all invariants
					const proj = engine.projectMessages(messages, {
						contextWindow: 120_000,
						cachePriceRatio: 0.10,
						cacheWriteMultiplier: 1.25,
						headSnapshotCache: seed % 5 === 0,
						turn: step,
					});

					for (const pm of proj.messages) {
						if (pm.role !== "toolResult" || !pm.toolCallId) continue;
						const txt = extractText(pm);
						const isPaged = txt.startsWith("[Paged out #obs_");
						if (isPaged) {
							// I4: Error tool results MUST NEVER be paged out
							assert.equal(
								errorToolCallIds.has(pm.toolCallId),
								false,
								`seed=${seed} step=${step}: error toolResult ${pm.toolCallId} was folded`,
							);
							// I1: Prefix-cache handle monotonicity
							const prev = committedHandles.get(pm.toolCallId);
							if (prev !== undefined) {
								assert.equal(
									txt,
									prev,
									`seed=${seed} step=${step}: folded handle mutated for ${pm.toolCallId}\nprev=${prev}\nnow=${txt}`,
								);
							} else {
								committedHandles.set(pm.toolCallId, txt);
							}
						} else {
							// Once committed to foldedMap, a toolResult MUST NEVER un-fold in projection
							assert.equal(
								committedHandles.has(pm.toolCallId),
								false,
								`seed=${seed} step=${step}: folded toolResult ${pm.toolCallId} unfolded`,
							);
						}
					}

					// I3: Verify multi-file codemode supersession invariant
					for (const [refTc, files] of refReadFiles.entries()) {
						const created = refCreatedStep.get(refTc)!;
						const allMutatedAfter = files.every((f) => (lastEditStep.get(f) ?? 0) > created);
						const manifest = engine.getManifest().find((m) => m.toolCallId === refTc);
						if (!manifest || committedHandles.has(refTc)) continue;
						if (allMutatedAfter) {
							assert.equal(
								manifest.status,
								"superseded",
								`seed=${seed} step=${step}: ref ${refTc} [${files.join(",")}] should be superseded`,
							);
						} else if (files.length > 1) {
							assert.notEqual(
								manifest.status,
								"superseded",
								`seed=${seed} step=${step}: multi-file ref ${refTc} [${files.join(",")}] prematurely superseded`,
							);
						}
					}

					// Periodically verify checkpoint round-trip preserves handles identically
					if (step === 30 || step === 60) {
						engine.saveCheckpoint();
						const reloaded = new VirtualPagingEngine(dir, {
							cwd,
							hotWindowTurns: 6,
							minHotWindowTurns: 2,
							supersededHotTurns: 2,
							minBatchTokens: 1_500,
							minFoldableTokens: 80,
						});
						const projReloaded = reloaded.projectMessages(messages, {
							contextWindow: 120_000,
							cachePriceRatio: 0.10,
							cacheWriteMultiplier: 1.25,
							headSnapshotCache: seed % 5 === 0,
							turn: step,
						});
						for (const pm of projReloaded.messages) {
							if (pm.role === "toolResult" && pm.toolCallId && committedHandles.has(pm.toolCallId)) {
								assert.equal(
									extractText(pm),
									committedHandles.get(pm.toolCallId),
									`seed=${seed} step=${step}: checkpoint reload broke handle for ${pm.toolCallId}`,
								);
							}
						}
					}
				}

				// I5: Active progress session must NEVER trigger livelock breaker
				const ll = livelock.onCompactionEpoch({
					turn: 60,
					tokensBefore: 120_000,
					softBudgetTokens: 150_000,
					contextWindow: 1_000_000,
				});
				assert.equal(ll.stage, "healthy", `seed=${seed}: progressing session triggered livelock`);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});
