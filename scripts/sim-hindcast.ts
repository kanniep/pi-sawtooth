import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CHARS_PER_TOKEN, DEFAULT_SYS_OVERHEAD_TOKENS, createRng } from "./sim-rng.ts";
import { resolveSimModel } from "./sim-models.ts";
import { KvPrefixCacheSimulator, buildChainedBlockHashes } from "./sim-cache.ts";
import { extractArtifacts } from "./sim-run-meters.ts";
import { type WorkloadStep } from "./sim-workloads.ts";

interface SessionCalibration {
	charsPerToken: number;
	sysOverheadTokens: number;
}


/**
 * Calibrate chars/token from clean turn deltas + turn-1 static system overhead.
 * Uses CONTENT-ONLY serialized chars (matches provider wire payload, excludes usage/cost
 * metadata) — validated against fleet invoices (Law & Kelton hindcast methodology).
 */
function calibrateSessionRecords(recs: Array<Record<string, any>>): SessionCalibration {
	let firstCtx: number | null = null;
	let firstMsgChars = 0;
	let prevCtx: number | null = null;
	let pendingChars = 0;
	let sawEdit = false;
	let sumChars = 0;
	let sumToks = 0;

	for (const r of recs) {
		const rt = r.type;
		if (rt === "compaction" || rt === "context_edit" || (rt === "custom" && r.customType === "sawtooth-edit")) {
			sawEdit = true;
		}
		if (rt !== "message" || !r.message) continue;
		const msg = r.message;
		const cLen = JSON.stringify(msg.content ?? "").length;
		if (msg.role !== "assistant") {
			pendingChars += cLen;
			continue;
		}
		const u = msg.usage;
		const ctx = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
		if (ctx > 0) {
			if (firstCtx === null) {
				firstCtx = ctx;
				firstMsgChars = pendingChars;
			} else if (prevCtx !== null && !sawEdit && ctx > prevCtx && pendingChars > 200) {
				const dTok = ctx - prevCtx;
				const ratio = dTok / pendingChars;
				if (ratio > 0.05 && ratio < 1.0) {
					sumChars += pendingChars;
					sumToks += dTok;
				}
			}
			prevCtx = ctx;
			sawEdit = false;
		}
		pendingChars = cLen;
	}

	const cpt = sumToks > 0 ? sumChars / sumToks : DEFAULT_CHARS_PER_TOKEN;
	const sysOverheadTokens = Math.max(
		1_500,
		firstCtx !== null ? Math.round(firstCtx - firstMsgChars / cpt) : DEFAULT_SYS_OVERHEAD_TOKENS,
	);
	return { charsPerToken: Math.round(cpt * 1000) / 1000, sysOverheadTokens };
}


function findSessionFile(sidPrefix: string): string | null {
	const sessRoot = join(homedir(), ".pi", "agent", "sessions");
	if (!existsSync(sessRoot)) return null;
	for (const sub of readdirSync(sessRoot, { withFileTypes: true })) {
		if (!sub.isDirectory()) continue;
		const dir = join(sessRoot, sub.name);
		for (const f of readdirSync(dir)) {
			if (f.endsWith(".jsonl") && f.includes(sidPrefix)) return join(dir, f);
		}
	}
	return null;
}


function readSessionRecords(file: string): Array<Record<string, any>> {
	const out: Array<Record<string, any>> = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try { out.push(JSON.parse(line)); } catch { /* skip malformed */ }
	}
	return out;
}


/** Strip provider-billing metadata (usage/cost/timestamps) — mirrors convertToLlm wire payload. */
export function cleanWire(m: any): any {
	if (!m || typeof m !== "object") return m;
	if (m.role === "toolResult") {
		return { role: "toolResult", toolCallId: m.toolCallId, toolName: m.toolName, content: m.content, isError: m.isError };
	}
	return { role: m.role, content: m.content };
}


export interface HindcastResult {
	sessionId: string;
	calls: number;
	sysOverheadTokens: number;
	charsPerToken: number;
	actualHitPct: number;
	simHitPct: number;
	ctxMapePct: number;
	actualCostUsd: number;
	simCostUsd: number;
	costErrorPct: number;
	totalCalls: number;
	coveragePct: number;
}


/**
 * Phase 0: replay REAL session traces through the KV-cache physics engine and compare against
 * ACTUAL provider-billed usage invoices (ctx MAPE / hit% / cost$) BEFORE counterfactual claims.
 *
 * Unified shadow replay handles BOTH backends:
 * - native v2: context_edit masks (incl. null-drops) + compaction summary/firstKept projection
 * - legacy v1 / mixed migrations: sawtooth-edit custom folds are in-memory only (no native
 *   entries), so we re-anchor projected token mass to the recorded tokensAfterEst ground truth.
 */
export function runHindcastValidation(sessionPrefixes: string[]): HindcastResult[] {
	const results: HindcastResult[] = [];
	for (const prefix of sessionPrefixes) {
		const file = existsSync(prefix) ? prefix : findSessionFile(prefix);
		if (!file) continue;
		const recs = readSessionRecords(file);
		const cal = calibrateSessionRecords(recs);
		const hasNativeEdits = recs.some((r) => r.type === "context_edit");
		// Native-v2 sessions: only score calls AFTER the first compaction, where the projection
		// is unambiguous (summary + kept branch). Pre-compaction v1-portion folds are approximated.
		const firstCompIdx = recs.findIndex((r) => r.type === "compaction");
		let passedFirstComp = firstCompIdx < 0;
		let recIdx = -1;

		const shadow: Array<{ key: string; msg: any }> = [];
		const edits = new Map<string, any>();
		let comp: { firstKept: string; summary: string } | null = null;

		const projectShadow = (): unknown[] => {
			let start = 0;
			const out: unknown[] = [];
			if (comp) {
				const idx = shadow.findIndex((s) => s.key === comp!.firstKept);
				if (idx >= 0) {
					start = idx;
					out.push({ role: "user", content: comp.summary });
				}
			}
			for (let i = start; i < shadow.length; i++) {
				const s = shadow[i]!;
				if (edits.has(s.key)) {
					const rep = edits.get(s.key);
					if (rep === null || rep === undefined) continue;
					out.push(cleanWire({ ...s.msg, content: rep.content ?? rep }));
				} else {
					out.push(cleanWire(s.msg));
				}
			}
			return out;
		};

		const estTokens = (wire: readonly unknown[]): number =>
			buildChainedBlockHashes("CALIBRATED_SYSTEM_PROMPT", wire, cal.charsPerToken, cal.sysOverheadTokens).totalTokens;

		const kv = new KvPrefixCacheSimulator();
		const rng = createRng(42);
		let calls = 0;
		let totalCalls = 0;
		let callIdx = 0;
		let lastAnchorCall = -1000;
		let v1HeadLimit = 50;
		let actualIn = 0, actualCr = 0, actualCost = 0;
		let simIn = 0, simCr = 0, simCost = 0, mapeSum = 0;
		let clockMs = 1_770_000_000_000;

		// Forward-fill the next observed billed ctx per record, to classify v1 fold semantics.
		const nextActualCtx: number[] = new Array(recs.length).fill(0);
		{
			let nxt = 0;
			for (let i = recs.length - 1; i >= 0; i--) {
				const rr = recs[i]!;
				if (rr.type === "message" && rr.message?.role === "assistant") {
					const uu = rr.message.usage;
					const a = (uu?.input ?? 0) + (uu?.cacheRead ?? 0) + (uu?.cacheWrite ?? 0);
					if (a > 0) nxt = a;
				}
				nextActualCtx[i] = nxt;
			}
		}

		for (const r of recs) {
			recIdx++;
			const rt = r.type;
			if (rt === "context_edit") {
				edits.set(r.targetId, r.replacement);
				continue;
			}
			if (rt === "compaction") {
				comp = { firstKept: r.firstKeptEntryId, summary: r.summary ?? "" };
				if (recIdx >= firstCompIdx) passedFirstComp = true;
				lastAnchorCall = callIdx;
				if (!hasNativeEdits) v1HeadLimit = Math.min(v1HeadLimit, callIdx);
				continue;
			}
			if (rt === "custom" && r.customType === "sawtooth-edit") {
				if (!hasNativeEdits) v1HeadLimit = Math.min(v1HeadLimit, callIdx);
				const d = r.data ?? {};
				// Legacy-v1 folds are in-memory only (no native entries) and their int-id spans
				// do not map 1:1 to native append order, so we do NOT splice. Instead we re-anchor
				// the projected token mass to the recorded tokensAfterEst ground truth at every
				// fold boundary; between folds, growth is governed by the calibrated chars/token.
				// Native-v2 folds are already represented by context_edit/compaction entries.
				const tokAfter = typeof d.tokensAfterEst === "number" ? d.tokensAfterEst : null;
				const nextAct = nextActualCtx[recIdx] ?? 0;
				// v1 tokensAfterEst is heterogeneous: full-context estimates vs per-edit deltas.
				// Only re-anchor (and score the following window) when it matches the next billed
				// ctx within 2x — otherwise the fold is a surgical delta we cannot reconstruct.
				const isFullCtxFold = tokAfter !== null && tokAfter > 0 && nextAct > 0 &&
					tokAfter >= nextAct * 0.5 && tokAfter <= nextAct * 2.0;
				if (isFullCtxFold) {
					lastAnchorCall = callIdx;
					const cur = estTokens(projectShadow());
					if (cur > tokAfter! * 1.10) {
						const targetChars = Math.max(400, Math.round((tokAfter - cal.sysOverheadTokens) * cal.charsPerToken));
						let start = 0;
						if (comp) {
							const idx = shadow.findIndex((s) => s.key === comp!.firstKept);
							if (idx >= 0) start = idx;
						}
						let curChars = projectShadow().reduce((s: number, m: any) => s + JSON.stringify(m.content ?? m).length, 0);
						const keepFrom = Math.max(start, shadow.length - 8);
						for (let k = start; k < keepFrom && curChars > targetChars * 1.02; k++) {
							const s = shadow[k]!;
							if (edits.has(s.key)) continue;
							const oldLen = JSON.stringify(s.msg.content ?? s.msg).length;
							if (oldLen > 600) {
								const newLen = Math.max(200, oldLen - (curChars - targetChars));
								shadow[k] = { key: s.key, msg: { ...s.msg, content: "S".repeat(newLen) } };
								curChars -= oldLen - newLen;
							}
						}
					}
				}
				continue;
			}
			if (rt === "custom_message") {
				if (r.display !== false) shadow.push({ key: r.id, msg: { role: "user", content: r.content ?? "" } });
				continue;
			}
			if (rt !== "message" || !r.message) continue;
			const msg = r.message;
			if (msg.role !== "assistant") {
				shadow.push({ key: r.id, msg });
				continue;
			}

			const u = msg.usage;
			const actualCtx = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
			const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : clockMs + 8_000;
			clockMs = ts;
			if (actualCtx > 0) totalCalls++;
			callIdx++;

			// Score reconstructible segments only:
			//  - native-v2: post-first-compaction (summary + kept branch is unambiguous)
			//  - legacy-v1: clean-growth head (first 50 calls). Between-fold v1 in-memory state
			//    is pruned by the TranscriptManager beyond what native logs record, so full
			//    trajectory replay is not identifiable; the head validates tokenizer + KV physics.
			const scorable = actualCtx > 0 && (
				hasNativeEdits ? passedFirstComp : callIdx < v1HeadLimit
			);
			if (scorable) {
				const spec = resolveSimModel(String(msg.model ?? "gemini-4-carbon"));
				const sim = kv.evaluateCall(spec, "CALIBRATED_SYSTEM_PROMPT", projectShadow(), {
					outputTokens: u?.output ?? 0,
					nowMs: ts,
					rng,
					// Hindcast reproduces the OBSERVED trajectory in expectation: spontaneous
					// misses use the empirical per-model bust rate (calibrated to fleet invoices);
					// wall-clock TTL no longer double-penalizes implicit providers.
					stochasticEviction: true,
					charsPerTokenOverride: cal.charsPerToken,
					staticSysOverheadTokens: cal.sysOverheadTokens,
				});
				calls++;
				actualIn += actualCtx;
				actualCr += u?.cacheRead ?? 0;
				actualCost += u?.cost?.total ?? 0;
				simIn += sim.totalInputTokens;
				simCr += sim.usage.cacheRead;
				simCost += sim.usage.cost.total;
				mapeSum += Math.abs(sim.totalInputTokens - actualCtx) / actualCtx;
			}

			if (msg.stopReason !== "error" && msg.stopReason !== "aborted") shadow.push({ key: r.id, msg });
		}

		if (calls > 0) {
			results.push({
				sessionId: prefix,
				calls,
				sysOverheadTokens: cal.sysOverheadTokens,
				charsPerToken: cal.charsPerToken,
				actualHitPct: Math.round((actualCr / Math.max(1, actualIn)) * 1000) / 10,
				simHitPct: Math.round((simCr / Math.max(1, simIn)) * 1000) / 10,
				ctxMapePct: Math.round((mapeSum / calls) * 1000) / 10,
				actualCostUsd: Math.round(actualCost * 100) / 100,
				simCostUsd: Math.round(simCost * 100) / 100,
				costErrorPct: Math.round(((simCost - actualCost) / Math.max(0.01, actualCost)) * 1000) / 10,
				totalCalls,
				coveragePct: Math.round((calls / Math.max(1, totalCalls)) * 1000) / 10,
			});
		}
	}
	return results;
}


/**
 * De-folded real-trace workload: preserves real models/switches/gaps/output sizes/raw payloads
 * and A(T) artifact references, but STRIPS historical compact_context turns so counterfactual
 * policies compete on the clean raw trajectory the agent actually experienced.
 */
export function loadRealSessionWorkload(sidPrefix: string, maxTurns = 350): {
	sessionId: string;
	initialModel: string;
	steps: WorkloadStep[];
	charsPerToken: number;
	sysOverheadTokens: number;
} | null {
	const file = findSessionFile(sidPrefix);
	if (!file) return null;
	const recs = readSessionRecords(file);
	const cal = calibrateSessionRecords(recs);

	let sessionId = sidPrefix;
	let initialModel = "";
	let activeModel = "";
	let pendingUser: string | undefined;
	let lastTs = 0;
	let pendingOutputTokens = 160;
	const steps: WorkloadStep[] = [];

	// Map toolCallId -> raw cleaned output; identify pure-compact assistant turns to de-fold.
	const toolOutputs = new Map<string, { text: string; isError: boolean; toolName: string }>();
	const compactOnlyCallIds = new Set<string>();
	for (const r of recs) {
		if (r.type === "session" && typeof r.id === "string") sessionId = r.id;
		if (r.type !== "message" || !r.message) continue;
		const msg = r.message;
		if (msg.role === "toolResult") {
			const txt = Array.isArray(msg.content)
				? msg.content.map((b: any) => b.text ?? "").join("\n")
				: String(msg.content ?? "");
			const rawClean = txt.replace(/\n?\[m\] (?:t\d+|edit|compacted)[\s\S]*$/, "");
			toolOutputs.set(String(msg.toolCallId ?? ""), { text: rawClean, isError: Boolean(msg.isError), toolName: msg.toolName ?? "bash" });
		} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
			const calls = msg.content.filter((b: any) => b?.type === "toolCall");
			if (calls.length > 0 && calls.every((b: any) => b.name === "compact_context" || (b.name === "codemode" && String(b.arguments?.code ?? "").includes("compact_context") && String(b.arguments?.code ?? "").length < 450))) {
				for (const b of calls) compactOnlyCallIds.add(String(b.id ?? ""));
			}
		}
	}

	for (const r of recs) {
		if (r.type === "model_change" && r.modelId) {
			activeModel = String(r.modelId);
			if (!initialModel) initialModel = activeModel;
			continue;
		}
		if (r.type !== "message" || !r.message) continue;
		const msg = r.message;
		if (msg.role === "user") {
			const txt = typeof msg.content === "string"
				? msg.content
				: Array.isArray(msg.content) ? msg.content.map((b: any) => b.text ?? "").join("\n") : "";
			const cleaned = txt.replace(/\n?\[m\] [\s\S]*$/, "").trim();
			if (cleaned) pendingUser = pendingUser ? pendingUser + "\n" + cleaned : cleaned;
			continue;
		}
		if (msg.role !== "assistant") continue;
		if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;

		const mId = String(msg.model ?? activeModel ?? "gemini-4-carbon");
		if (!initialModel) { initialModel = mId; activeModel = mId; }
		const switchModelTo = activeModel && mId !== activeModel ? mId : undefined;
		activeModel = mId;
		pendingOutputTokens = Math.max(40, Number(msg.usage?.output ?? 160));

		const ts = typeof msg.timestamp === "number" ? msg.timestamp : lastTs + 6_000;
		const gapMs = lastTs > 0 && ts > lastTs ? Math.min(3_600_000, ts - lastTs) : 6_000;
		if (ts > 0) lastTs = ts;

		const serializedAssistant = JSON.stringify(msg.content ?? []);
		const referencedArtifacts = extractArtifacts(serializedAssistant, 4);
		const calls = Array.isArray(msg.content) ? msg.content.filter((b: any) => b?.type === "toolCall") : [];
		let pushed = false;
		for (const tc of calls) {
			const tcId = String(tc.id ?? "");
			if (compactOnlyCallIds.has(tcId)) continue;
			const out = toolOutputs.get(tcId);
			if (!out) continue;
			const producedArtifacts = out.text.length >= 1_200 ? extractArtifacts(out.text, 4) : [];
			steps.push({
				userPrompt: pushed ? undefined : pendingUser,
				toolName: out.toolName,
				toolOutput: out.text,
				isError: out.isError,
				ttlExpired: gapMs > 300_000,
				gapMs: pushed ? 1_000 : gapMs,
				switchModelTo: pushed ? undefined : switchModelTo,
				outputTokens: pushed ? 60 : pendingOutputTokens,
				producedArtifacts,
				referencedArtifacts: pushed ? [] : referencedArtifacts,
			});
			pushed = true;
			if (steps.length >= maxTurns) break;
		}
		if (!pushed && calls.length === 0 && pendingUser) {
			// text-only assistant turn: keep as a no-tool step so user prompts are not lost
			steps.push({
				userPrompt: pendingUser,
				toolName: "text_only",
				toolOutput: "",
				gapMs,
				switchModelTo,
				outputTokens: pendingOutputTokens,
			});
			pushed = true;
		}
		pendingUser = undefined;
		if (steps.length >= maxTurns) break;
	}

	if (steps.length < 20) return null;
	return {
		sessionId,
		initialModel: initialModel || "gemini-4-carbon",
		steps,
		charsPerToken: cal.charsPerToken,
		sysOverheadTokens: cal.sysOverheadTokens,
	};
}

// ---- CLI Runner: Hindcast + Multi-Seed Counterfactual Policy Matrix ---- //

