import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { commitUnifiedLedgerEntries, ensurePagingEngine, ensureRecordStore, loadMergedLedgerEntries, refreshLedgerFooterCache } from "./ledger-store.ts";
import { emitMemoryUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { type MemoryEntry, archiveMemoryById, canonicalLedgerKey, canonicalMemoryKey, detectSearchConflicts, extractFoldCandidates, factToLedgerEntry, findMemoryById, formatMemoryDetail, loadProjectAndGlobalMemories, readHandoffMemory, recordMemoryUsage, refreshMemoryProvenance, sanitizeMemoryLine, sanitizeMemorySnippet, searchMemories, stageMemoryCandidates, strictAnchorHarvest, verifyMemory } from "../memory-store.ts";
import { formatLedgerSummary, formatSearchSummary, singleLine } from "../memory-ui.ts";
import { type LedgerEntryInput, entryToBlock, parseLedger, readHandoffPacket, resolveLedgerPath, resolveTeamLedgerPath, searchLedgerEntries, verifyLedgerEntry } from "../project-ledger.ts";
import { existsSync, readFileSync } from "node:fs";
import { appendTelemetry } from "./budget.ts";
import { type CompactionPatchInput } from "../transcript.ts";
import { buildBreakEvenAdvisory, computeStagedFoldFacts, decideFrameFold, entryTextPreview, estimateTokensFromChars, isCondensedSummaryEntry, planSurgicalCuration } from "../planner.ts";
import { triggerBackgroundMemorySync } from "../memory-sync.ts";
import { enrichSummaryWithFolioL2, findUnverifiedSummaryPaths, findUnverifiedSummarySymbols } from "../v3-mechanisms.ts";
import { extractRepoFileTokens } from "../project-record.ts";
import { recordSuccessfulCuration, useHeadSnapshotCache } from "./gates.ts";
import { formatCompactTokens, getContextFillRatio } from "../meter.ts";
import { HARD_PCT_LABEL, SOFT_BUDGET_RATIO, SOFT_PCT_LABEL, TARGET_POST_PRUNE_RATIO, computeCachePenaltyFactor } from "../economics.ts";
import { Type } from "typebox";

const SingleEditSchema = Type.Object({
	replaces: Type.Array(Type.Integer({ minimum: 0 }), {
		minItems: 2,
		maxItems: 2,
		description: "Inclusive [startId, endId] span ([id,id] trims one toolResult).",
	}),
	summary: Type.Optional(
		Type.String({
			description: "4-anchor summary; omit to drop span or stub bulky [id,id].",
		}),
	),
});

const ReadRefParams = Type.Object({
	id: Type.Optional(
		Type.String({
			description: 'Paged-out ref ("obs_001"), "manifest", "ledger", or "handoff".',
		}),
	),
	startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed start line." })),
	endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed end line." })),
	query: Type.Optional(
		Type.String({ description: "Cross-session BM25 + repo-verified LEDGER search query." }),
	),
	scope: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Literal("ledger"), Type.Literal("sessions")], {
			description: 'Search scope when query is provided (default "all").',
		}),
	),
	sessionId: Type.Optional(
		Type.String({ description: "Prior sessionId for cross-session #obs_NNN or JSONL span drill-down." }),
	),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 15, description: "Max search hits (default 5)." }),
	),
});

const LedgerWriteItemSchema = Type.Object({
	kind: Type.Union([Type.Literal("MUST"), Type.Literal("DECISION"), Type.Literal("DEAD_END")]),
	quote: Type.Optional(Type.String({ description: "Exact verbatim substring from a user message (MUST; <=600c)." })),
	sourceId: Type.Optional(Type.Integer({ minimum: 0, description: "Entry #id containing the verbatim MUST quote." })),
	files: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: 'Repo files or "path#symbol" anchors.' })),
	choice: Type.Optional(Type.String({ description: "Chosen design/invariant (DECISION; choice+why <=600c)." })),
	why: Type.Optional(Type.String({ description: "Rationale (DECISION; choice+why <=600c)." })),
	tried: Type.Optional(Type.String({ description: "Rejected approach (DEAD_END; tried+failedBecause+revisitOnlyIf <=600c)." })),
	failedBecause: Type.Optional(Type.String({ description: "Root cause / failure metric (DEAD_END)." })),
	revisitOnlyIf: Type.Optional(Type.String({ description: "Precondition to revisit (DEAD_END)." })),
	details: Type.Optional(Type.String({ description: "Optional richer L2 context (commands, edge cases, root-cause narrative; <=1200 chars)." })),
	tags: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: "Optional topical search tags." })),
	slot: Type.Optional(Type.String({ description: "Optional deterministic replacement slot key (e.g. 'cache-backend')." })),
	scope: Type.Optional(Type.String({ description: "Optional conditional scope (e.g. 'prod', 'test'); distinct scopes never supersede." })),
	category: Type.Optional(
		Type.Union(
			[Type.Literal("user"), Type.Literal("feedback"), Type.Literal("project"), Type.Literal("reference")],
			{ description: "Durable memory category: user/feedback (standing rules, unanchored), project (code-anchored), reference (external pointers)." },
		),
	),
});

const CompactContextParams = Type.Object({
	replaces: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Inclusive [startId, endId] span to fold/drop (omit when using edits/recall).",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description:
				"4-anchor handoff summary (optional '- LEDGER DECISION: <choice> | why: <why> | files: a.ts', DEAD_END, or MUST lines auto-persist to memory store); omit to drop.",
		}),
	),
	edits: Type.Optional(
		Type.Array(SingleEditSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Batch non-overlapping trims in one commit.",
		}),
	),
	recall: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Read-only lossless recall of archived [startId, endId] from disk.",
		}),
	),
	grep: Type.Optional(Type.String({ description: "Regex/substring filter for recall (±1 line)." })),
	maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 32_000, description: "Recall char limit (default 8000)." })),
	ledger: Type.Optional(
		Type.Array(LedgerWriteItemSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Append typed <=10-line (<=600c payload) repo-verified MUST / DECISION / DEAD_END entries to project memory.",
		}),
	),
	memoryAction: Type.Optional(
		Type.Object(
			{
				verify: Type.Optional(
					Type.String({ description: 'Memory id/prefix or "all": re-verify & refresh drifted/stale anchors (zero-LLM, rename-aware).' }),
				),
				archive: Type.Optional(Type.String({ description: "Memory id/prefix to archive (reversible soft-delete)." })),
			},
			{ description: "Optional durable-memory maintenance piggybacked on this call (suggestion-only; never required)." },
		),
	),
});

export function isCompactingToolCall(toolName: string, input: unknown): boolean {
	if (toolName === "ask_user_question") return true;
	if (!input || typeof input !== "object") return false;
	const rec = input as Record<string, unknown>;
	if (toolName === "compact_context") {
		const hasReplaces = Array.isArray(rec.replaces) && rec.replaces.length === 2;
		const hasEdits = Array.isArray(rec.edits) && rec.edits.length > 0;
		return hasReplaces || hasEdits;
	}
	if (toolName === "codemode" && typeof rec.code === "string") {
		if (rec.code.includes("transcript.jsonl")) return true;
		if (!/\bcompact_context\b/.test(rec.code)) return false;
		// Require mutating replaces/edits (read-only recall/memoryAction-only scripts must not bypass an active gate)
		const hasMutatingField = /\b(replaces|edits)\s*:/.test(rec.code);
		const isReadOnlyMaintenance =
			(/\brecall\s*:/.test(rec.code) || /\bmemoryAction\s*:/.test(rec.code)) && !hasMutatingField;
		return !isReadOnlyMaintenance;
	}
	if ((toolName === "bash" || toolName === "powershell") && typeof rec.command === "string") {
		return rec.command.includes("transcript.jsonl");
	}
	if ((toolName === "write" || toolName === "edit") && typeof rec.path === "string") {
		return rec.path.endsWith("transcript.jsonl");
	}
	return false;
}

export function buildTranscriptSection(transcriptPath: string): string {
	return [
		`Working-memory target: <=${SOFT_PCT_LABEL} of window (ctx X/Y-bud in [m]); fold trigger only, never a task limit—continue working after folding.`,
		`- Sawtooth batching: skip warm below-budget [id,id] trims unless [m] suggests one; at >=${SOFT_PCT_LABEL} (!), prepend await tools.compact_context(...) to your next codemode call (0 extra turns). After 3 uncurated turns >=${SOFT_PCT_LABEL} (or >=${HARD_PCT_LABEL} !!), non-curating calls pause.`,
		'- Stale memory: "[m] unchecked memory" notes are optional suggestions — re-anchor via compact_context({memoryAction:{verify:"<id>"|"all"}}) or archive via {memoryAction:{archive:"<id>"}} alongside your next work call (0 extra turns; never blocking, skip if mid-task).',
		'- Keep 4 anchors in summaries: file paths/symbols, decisions + why, VERIFIED status vs OPEN hypotheses, next step + standing session rules. Recall via compact_context({recall:[start,end], grep?}); prior continuity via read_ref({query}) or read_ref({id:"ledger"|"handoff"}); persist rules via ledger:[...] or "- LEDGER DECISION: x | why: y | files: a.ts" (DEAD_END / MUST).',
		`Backing log (JSONL, integer id per line): ${transcriptPath}`,
	].join("\n");
}

export function registerReadRefTool(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerTool({
	name: "read_ref",
	label: "Read Paged-Out Output or Project Continuity",
	description:
		'Page in #obs_NNN, "manifest", "ledger", or "handoff" at tail (100% prefix-cache-safe), or search/drill into prior project sessions.',
	parameters: ReadRefParams,
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const m = ensureManager(sst, ctx);
		const pe = ensurePagingEngine(sst, m.sessionDir, ctx.cwd);
		const rawId = typeof params.id === "string" ? params.id.trim() : "";
		const rawQuery = typeof params.query === "string" ? params.query.trim() : "";
		const targetSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
		const limit = Math.max(1, Math.min(15, Math.floor(params.limit ?? 5)));

		// 0) L2 full memory detail drill-down (read_ref({id:"mem:<id>"}))
		if (/^mem:/i.test(rawId) && !targetSessionId) {
			refreshMemStoreIfChanged(sst);
			const allMems = sst.memStore ? loadProjectAndGlobalMemories(sst.memStore.slug.slug, undefined, true) : [];
			const found = findMemoryById(allMems, rawId);
			if (found.ambiguous) {
				return {
					content: [{ type: "text", text: `Ambiguous memory id "${rawId}": ${found.ambiguous.join(", ")}` }],
					details: { found: false, ambiguous: found.ambiguous },
					isError: true,
				};
			}
			if (!found.mem) {
				return {
					content: [{ type: "text", text: `Memory "${rawId}" not found.` }],
					details: { found: false },
					isError: true,
				};
			}
			recordMemoryUsage([found.mem.id]);
			const detail = formatMemoryDetail(found.mem, ctx.cwd);
			const status = verifyMemory(found.mem, ctx.cwd);
			emitMemoryUi(sst, ctx, {
				kind: "recall",
				label: "↓ mem",
				summary: `${found.mem.id} · ${singleLine(found.mem.title, 70)}`,
				badge: status,
				details: { id: found.mem.id, type: found.mem.type, ...(found.mem.supersedes ? { supersedes: found.mem.supersedes } : {}) },
			});
			return {
				content: [{ type: "text", text: detail }],
				details: { found: true, id: found.mem.id, status, archived: Boolean(found.mem.archived) },
			};
		}

		// 1) Repo-verified Project Ledger read (native memory store + optional team .pi/sawtooth-ledger.md)
		if (rawId === "ledger" && !targetSessionId) {
			const { projectDir } = ensureRecordStore(sst, ctx);
			const sourceLabel = sst.memStore ? `memory:${sst.memStore.slug.slug}` : resolveLedgerPath(ctx.cwd, projectDir);
			const entries = loadMergedLedgerEntries(sst, ctx.cwd, projectDir);
			if (entries.length === 0) {
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				emitMemoryUi(sst, ctx, {
					kind: "recall",
					label: "↓ ledger",
					summary: formatLedgerSummary(0, 0),
					details: { source: sourceLabel },
				});
				return {
					content: [{ type: "text", text: `[Project Ledger | 0 entries | ${sourceLabel}]` }],
					details: { found: true, entries: 0, path: sourceLabel },
				};
			}
			let staleCount = 0;
			const staleDetails: Record<string, string> = {};
			const blocks = entries.map((e) => {
				const v = verifyLedgerEntry(e, ctx.cwd);
				if (v.status === "STALE") {
					staleCount += 1;
					if (staleCount <= 4) {
						const title = singleLine(e.choice ?? e.tried ?? e.quote ?? e.id, 60);
						const why = v.reason ? ` (${v.reason})` : "";
						staleDetails[`stale ${staleCount}`] = `${e.id}: ${title}${why}`;
					}
				}
				return entryToBlock(e).replace(
					/^### \[([A-Z_]+)\]/,
					`### [$1] [${v.status}]`,
				);
			});
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			const allLines = blocks.join("\n\n").split("\n");
			const total = allLines.length;
			const s = Math.max(1, Math.floor(params.startLine ?? 1));
			const e = Math.min(total, Math.floor(params.endLine ?? total));
			const body = allLines.slice(s - 1, e).join("\n");
			emitMemoryUi(sst, ctx, {
				kind: "recall",
				label: "↓ ledger",
				summary: formatLedgerSummary(entries.length, staleCount),
				badge: staleCount > 0 ? "STALE" : "VERIFIED-CURRENT",
				details: { source: sourceLabel, ...staleDetails, lines: `${s}-${e}/${total}` },
			});
			const remediateHint =
				staleCount > 0
					? `\n\n[remediate: /memory verify <id>|--all, /memory prune, or CLI sawtooth-memory verify|archive|prune|doctor|sync]`
					: "";
			return {
				content: [
					{
						type: "text",
						text: `[Project Ledger | ${entries.length} entries | ${sourceLabel}]\n${body}${remediateHint}`,
					},
				],
				details: { found: true, entries: entries.length, path: sourceLabel },
			};
		}

		// 2) Explicit /handoff baton read (from in-memory native session record, 0 extra disk reads)
		if (rawId === "handoff" && !targetSessionId) {
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshMemStoreIfChanged(sst);
			let handoff = sst.memStore ? readHandoffMemory(sst.memStore.mems, ctx.cwd) : readHandoffPacket(projectDir, ctx.cwd);
			if (!handoff.found && sst.memStore) handoff = readHandoffPacket(projectDir, ctx.cwd);
			sst.handoffPending = false;
			if (!handoff.found) {
				emitMemoryUi(sst, ctx, {
					kind: "recall",
					label: "↓ handoff",
					summary: "none",
				});
				return {
					content: [{ type: "text", text: "[HANDOFF | none]" }],
					details: { found: false },
				};
			}
			const gitTag =
				handoff.repoFreshness === "CURRENT"
					? ` | git=CURRENT (${handoff.gitHead})`
					: handoff.repoFreshness === "MOVED"
						? ` | git=MOVED (handoff=${handoff.gitHead} now=${handoff.currentGitHead})`
						: "";
			emitMemoryUi(sst, ctx, {
				kind: "recall",
				label: "↓ handoff",
				summary: `from ${(handoff.previousSessionId ?? "unknown").slice(0, 8)}`,
				badge: handoff.repoFreshness === "CURRENT" || handoff.repoFreshness === "MOVED" ? handoff.repoFreshness : undefined,
				details: {
					previous: handoff.previousSessionId ?? "unknown",
					...(handoff.gitHead ? { head: handoff.gitHead } : {}),
				},
			});
			return {
				content: [
					{
						type: "text",
						text: `[HANDOFF | previous_session=${handoff.previousSessionId ?? "unknown"}${gitTag}]\n${handoff.text.trimEnd()}`,
					},
				],
				details: handoff,
			};
		}

		// 3) Cross-session BM25 + repo-verified LEDGER search
		if (rawQuery) {
			const { store, projectDir } = ensureRecordStore(sst, ctx);
			store.flushIfDirty();
			const scope = params.scope ?? "all";
			const sections: string[] = [];
			let ledgerHitCount = 0;
			let sessionHitCount = 0;

			const seenLedgerKeys = new Set<string>();
			let memHitCount = 0;
			if (scope === "all" || scope === "ledger") {
				const teamPath = resolveTeamLedgerPath(ctx.cwd);
				const localLedgerEntries = teamPath && existsSync(teamPath)
					? parseLedger(readFileSync(teamPath, "utf8"))
					: !sst.memStore
						? (() => {
								const lp = resolveLedgerPath(ctx.cwd, projectDir);
								return existsSync(lp) ? parseLedger(readFileSync(lp, "utf8")) : [];
							})()
						: [];
				const lHits = searchLedgerEntries(localLedgerEntries, ctx.cwd, rawQuery, limit);
				ledgerHitCount = lHits.length;
				for (const h of lHits) {
					seenLedgerKeys.add(canonicalLedgerKey(h.entry));
					sections.push(
						entryToBlock(h.entry).replace(
							/^### \[([A-Z_]+)\]/,
							`[LEDGER:$1] [${h.status}] score=${h.score.toFixed(2)}`,
						),
					);
				}
			}
			if (sst.memStore && (scope === "all" || scope === "ledger")) {
				refreshMemStoreIfChanged(sst);
				const memHits = searchMemories(sst.memStore.mems, ctx.cwd, rawQuery, limit * 2, { trackUsage: true });
				const conflicts = detectSearchConflicts(memHits);
				if (conflicts.length > 0) {
					const summary = conflicts
						.slice(0, 3)
						.map((c) => `${c.anchor} (${c.ids.length}: ${c.ids.slice(0, 3).join(", ")})`)
						.join("; ");
					sections.push(`[conflict-check: multiple active facts on ${summary} — verify dates/scopes]`);
				}
				for (const h of memHits) {
					const cKey = canonicalMemoryKey(h.mem);
					if (cKey && seenLedgerKeys.has(cKey)) continue;
					const asLedger = factToLedgerEntry(h.mem);
					if (asLedger) {
						if (ledgerHitCount >= limit) continue;
						seenLedgerKeys.add(canonicalLedgerKey(asLedger));
						ledgerHitCount++;
						sections.push(
							entryToBlock(asLedger).replace(
								/^### \[([A-Z_]+)\]/,
								`[LEDGER:$1] [${h.status}] score=${h.score.toFixed(2)}`,
							),
						);
						continue;
					}
					if (memHitCount >= limit) continue;
					memHitCount++;
					const bodyLines = sanitizeMemorySnippet(h.mem.body, 4);
					sections.push(
						`[MEM:${sanitizeMemoryLine(h.mem.id, 40)} | ${h.mem.type} | ${h.status} | score=${h.score.toFixed(2)}] ${sanitizeMemoryLine(h.mem.title, 120)}\n${bodyLines}`,
					);
				}
			}
			if (scope === "all" || scope === "sessions") {
				const rawHits = store.search(rawQuery, {
					includeCurrent: Boolean(targetSessionId),
					limit: targetSessionId ? 50 : limit,
				});
				const sHits = targetSessionId
					? rawHits.filter((h) => h.doc.sessionId === targetSessionId).slice(0, limit)
					: rawHits;
				sessionHitCount = sHits.length;
				for (const h of sHits) {
					const refHint = h.doc.refId ? ` ref=#${h.doc.refId}` : "";
					const filesHint = h.doc.files.length > 0 ? ` files=[${h.doc.files.slice(0, 5).join(", ")}]` : "";
					sections.push(
						`[SESSION:${h.doc.sessionId}#${h.doc.entryId} | ${h.doc.kind} | score=${h.score.toFixed(2)}${refHint}${filesHint}]\n${h.doc.snippet}`,
					);
				}
			}

			const header = `[Project Continuity Search | query=${JSON.stringify(rawQuery)} | scope=${scope} | ledger=${ledgerHitCount} | mem=${memHitCount} | sessions=${sessionHitCount}]`;
			const body =
				sections.length > 0
					? sections.join("\n\n")
					: "(no matching ledger notes or prior session records)";
			appendTelemetry(sst, {
				type: "continuity_search",
				query: rawQuery,
				scope,
				ledgerHitCount,
				sessionHitCount,
				memHitCount,
			});
			emitMemoryUi(sst, ctx, {
				kind: "recall",
				label: "↓ search",
				summary: formatSearchSummary(rawQuery, {
					ledger: ledgerHitCount,
					mem: memHitCount,
					sessions: sessionHitCount,
				}),
				details: { query: rawQuery, scope },
			});
			return {
				content: [{ type: "text", text: `${header}\n${body}` }],
				details: { found: true, query: rawQuery, scope, ledgerHitCount, memHitCount, sessionHitCount },
			};
		}

		// 4) Prior-session drill-down (#obs_NNN or archived JSONL line span)
		if (targetSessionId) {
			const { store } = ensureRecordStore(sst, ctx);
			const prior = store.readPriorSessionSpan({
				sessionId: targetSessionId,
				id: rawId || undefined,
				startLine: params.startLine,
				endLine: params.endLine,
				agentDir: getAgentDir(),
			});
			emitMemoryUi(sst, ctx, {
				kind: prior.found ? "recall" : "skip",
				label: "↓ session",
				summary: `${targetSessionId.slice(0, 8)}${rawId ? ` #${rawId}` : ""}${prior.found ? "" : " (not found)"}`,
				details: {
					session: targetSessionId,
					...(params.startLine ? { lines: `${params.startLine}-${params.endLine ?? ""}` } : {}),
				},
			});
			return {
				content: [{ type: "text", text: prior.text }],
				details: prior,
				...(prior.found ? {} : { isError: true }),
			};
		}

		if (!rawId) {
			const msg = 'Pass id ("obs_NNN" | "manifest" | "ledger" | "handoff"), query, or sessionId.';
			return {
				content: [{ type: "text", text: `read_ref rejected: ${msg}` }],
				details: { error: msg },
				isError: true,
			};
		}

		// 5) Current-session L3/L2 paging read & cache-safe pin
		const res = pe.pageInAndPin(rawId, params.startLine, params.endLine);
		appendTelemetry(sst, {
			type: "paging_read_ref",
			refId: res.refId,
			found: res.found,
			pinned: res.pinned,
			faultRecorded: res.faultRecorded,
			artifactKey: res.artifactKey ?? null,
		});
		const rangePart = params.startLine ? ` L${params.startLine}-${params.endLine ?? ""}` : "";
		emitMemoryUi(sst, ctx, {
			kind: res.found ? "recall" : "skip",
			label: "↓ page",
			summary: `${rawId === "manifest" ? "manifest" : "#" + res.refId}${rangePart}${res.found ? "" : " (not found)"}`,
			details: {
				...(res.pinned ? { pinned: "yes" } : {}),
				...(res.artifactKey ? { artifact: res.artifactKey } : {}),
			},
		});
		return {
			content: [{ type: "text", text: res.text }, ...(res.imageBlock ? [res.imageBlock] : [])],
			details: res,
			...(res.found ? {} : { isError: true }),
		};
	},
});
}

export function registerCompactContextTool(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerTool({
	name: "compact_context",
	label: "Compact or Recall Context",
	description: "Curate working memory (replaces/edits), recall archived entries (recall:[start,end]), or maintain durable memory (memoryAction).",
	parameters: CompactContextParams,
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const m = ensureManager(sst, ctx);
		const inputs: CompactionPatchInput[] = [];
		if (Array.isArray(params.edits) && params.edits.length > 0) {
			for (const item of params.edits) {
				inputs.push({ start: item.replaces[0]!, end: item.replaces[1]!, summary: item.summary });
			}
		}
		if (Array.isArray(params.replaces) && params.replaces.length === 2) {
			inputs.push({ start: params.replaces[0]!, end: params.replaces[1]!, summary: params.summary });
		}

		// Consume a queued /frame span once it is fully curatable (batch-boundary piggyback).
		if (sst.pendingFrame) {
			const entriesNow = m.getActiveEntries(ctx.model);
			if (decideFrameFold(entriesNow, sst.pendingFrame.start, sst.pendingFrame.end)) {
				inputs.push({ start: sst.pendingFrame.start, end: sst.pendingFrame.end, summary: sst.pendingFrame.summary });
				sst.pendingFrame = null;
			}
		}

		const hasLedgerWrites = Array.isArray(params.ledger) && params.ledger.length > 0;
		const commitLedgerWrites = (): string => {
			if (!hasLedgerWrites) return "";
			const { projectDir, sessionId } = ensureRecordStore(sst, ctx);
			const activeEntries = m.getActiveEntries(ctx.model);
			const prepared: LedgerEntryInput[] = params.ledger!.map((item) => {
				let sourceText: string | undefined;
				if (item.kind === "MUST") {
					if (item.sourceId != null) {
						const rec = m.recallEntries(item.sourceId, item.sourceId, { maxChars: 32_000 });
						sourceText = rec.text;
					} else {
						const userTexts = activeEntries
							.filter((e) => e.record.role === "user" && !isCondensedSummaryEntry(e))
							.map((e) => entryTextPreview(e).text);
						const maxId = Math.max(0, m.meta.nextEntryId);
						const archived = maxId > 0 ? m.recallEntries(0, maxId, { maxChars: 32_000 }).text : "";
						const combined = [...userTexts, archived].filter(Boolean).join("\n");
						if (combined) sourceText = combined;
					}
				}
				return {
					kind: item.kind,
					quote: item.quote,
					sourceId: item.sourceId,
					sourceText,
					files: item.files,
					choice: item.choice,
					why: item.why,
					tried: item.tried,
					failedBecause: item.failedBecause,
					revisitOnlyIf: item.revisitOnlyIf,
					details: item.details,
					tags: item.tags,
				};
			});
			const res = commitUnifiedLedgerEntries(sst, ctx, projectDir, sessionId, prepared);
			return `Appended ${res.written} ledger entr${res.written === 1 ? "y" : "ies"} to ${res.target}${res.archived > 0 ? ` (archived ${res.archived})` : ""}.`;
		};

		// v6.21 suggestion-only durable-memory maintenance (zero-LLM; mirrors /memory verify|archive).
		const hasMemoryAction = Boolean(params.memoryAction && (params.memoryAction.verify || params.memoryAction.archive));
		const runMemoryAction = (): string => {
			if (!hasMemoryAction) return "";
			if (!sst.memStore) return "[m] memoryAction skipped: memory store disabled";
			const act = params.memoryAction!;
			const msgs: string[] = [];
			let changed = false;
			if (act.verify) {
				let targets: MemoryEntry[] = [];
				if (act.verify === "all") {
					targets = sst.memStore.mems.filter((mm) => {
						const st = verifyMemory(mm, ctx.cwd);
						return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
					});
					if (targets.length === 0) msgs.push("memoryAction verify: no drifted/stale anchors");
				} else {
					const f = findMemoryById(sst.memStore.mems, act.verify);
					if (f.ambiguous) msgs.push(`memoryAction verify: ambiguous id (${f.ambiguous.slice(0, 4).join(", ")})`);
					else if (f.mem) targets = [f.mem];
					else msgs.push(`memoryAction verify: no memory matches "${act.verify}"`);
				}
				if (targets.length > 0) {
					const results = targets.map((mm) => refreshMemoryProvenance(mm, ctx.cwd, {}));
					if (results.some((r) => r.ok && r.action !== "unchanged" && r.action !== "skipped")) changed = true;
					msgs.push(results.map((r) => r.message).join("\n"));
				}
			}
			if (act.archive) {
				const res = archiveMemoryById(act.archive, sst.memStore.slug.slug);
				if (res.ok) changed = true;
				msgs.push(res.message);
			}
			if (changed) {
				refreshMemStoreIfChanged(sst, true);
				const { projectDir } = ensureRecordStore(sst, ctx);
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			return msgs.join("\n");
		};

		// Pure read-only lossless recall mode (and/or standalone ledger append / memoryAction)
		if (inputs.length === 0 && (hasLedgerWrites || hasMemoryAction || (Array.isArray(params.recall) && params.recall.length === 2))) {
			try {
				const parts: string[] = [];
				let details: Record<string, unknown> = {};
				if (hasLedgerWrites) {
					const ledgerMsg = commitLedgerWrites();
					parts.push(ledgerMsg);
					details.ledgerWritten = params.ledger!.length;
				}
				if (hasMemoryAction) {
					parts.push(runMemoryAction());
					details.memoryAction = true;
				}
				if (Array.isArray(params.recall) && params.recall.length === 2) {
					const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
						grep: params.grep,
						maxChars: params.maxChars,
					});
					parts.push(recalled.text);
					details = { ...recalled, ...details };
				}
				return {
					content: [{ type: "text", text: parts.join("\n\n") }],
					details,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		}

		if (inputs.length === 0) {
			const msg =
				"Pass replaces:[start,end], edits:[{replaces:[start,end], summary}], recall:[start,end], ledger:[...], or memoryAction:{verify|archive}";
			return {
				content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
				details: { error: msg },
				isError: true,
			};
		}

		try {
			const ledgerAck = hasLedgerWrites ? commitLedgerWrites() : "";
			const entriesBeforeStage = m.getActiveEntries(ctx.model);
			// Folio L2 deterministic manifest + persistent [Dossier] standing-rule preservation (0 LLM cost)
			const unverifiedPaths = new Set<string>();
			const unverifiedSymbols = new Set<string>();
			for (const inp of inputs) {
				for (const p of findUnverifiedSummaryPaths(inp.summary, entriesBeforeStage, [inp.start, inp.end])) {
					unverifiedPaths.add(p);
				}
				for (const s of findUnverifiedSummarySymbols(inp.summary, entriesBeforeStage, [inp.start, inp.end])) {
					unverifiedSymbols.add(s);
				}
			}
			const enrichedInputs: CompactionPatchInput[] = inputs.map((inp) => ({
				...inp,
				summary: enrichSummaryWithFolioL2(inp.summary, entriesBeforeStage, [inp.start, inp.end]),
			}));
			const { store: foldStore, sessionId: foldSessionId } = ensureRecordStore(sst, ctx);
			const foldSessionPath = existsSync(m.transcriptPath) ? m.transcriptPath : undefined;
			for (const inp of enrichedInputs) {
				if (inp.summary?.trim()) {
					const files = extractRepoFileTokens(inp.summary);
					for (const f of files) sst.foldedPrefixFiles.add(f.split("#")[0]!);
					foldStore.upsertDoc({
						docId: `${foldSessionId}:fold:${inp.start}-${inp.end}`,
						sessionId: foldSessionId,
						sessionPath: foldSessionPath,
						entryId: inp.start,
						kind: "fold_summary",
						timestamp: Date.now(),
						files,
						snippet: inp.summary,
					});
				}
			}
			foldStore.flushIfDirty();
			sst.lastFoldSummaryChars = enrichedInputs.reduce((s, inp) => s + (inp.summary?.length ?? 0), 0);
			const staged = m.stageCompactionPatches(enrichedInputs, ctx.model);
			const earliestStagedId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
			const preservedPrefixEntries = entriesBeforeStage.filter((e) => e.id < earliestStagedId);
			sst.stagedPreservedPrefixCount = preservedPrefixEntries.length;
			sst.stagedPreservedPrefixToks = preservedPrefixEntries.reduce(
				(s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars),
				0,
			);
			sst.stagedThisTurn = true;
			recordSuccessfulCuration(sst, m.meta.turn);
			const rangeDesc = staged.edits
				.map((e) => {
					const snapped =
						e.appliedRange[0] !== e.requestedRange[0] || e.appliedRange[1] !== e.requestedRange[1]
							? ` (auto-snapped from [${e.requestedRange[0]}..${e.requestedRange[1]}])`
							: "";
					return `[${e.appliedRange[0]}..${e.appliedRange[1]}]${snapped}`;
				})
				.join(", ");
			const deltaPct =
				staged.charsBefore > 0
					? ` (${Math.round(((staged.charsAfter - staged.charsBefore) / staged.charsBefore) * 100)}% chars, ~${formatCompactTokens(estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter)))} tok saved)`
					: "";
			let responseText = `Staged compaction ${rangeDesc}: ${staged.entriesBefore}->${staged.entriesAfter} entries${deltaPct}; applies next turn.`;
			// v5.4: strict-anchor harvest — fold summaries may carry deterministic
			// "- LEDGER DECISION/DEAD_END/MUST: ..." lines; persist them to the native
			// memory store. Anything else is a no-op — never best-effort prose extraction.
			const harvested = enrichedInputs.flatMap((inp) => strictAnchorHarvest(inp.summary ?? ""));
			if (harvested.length > 0) {
				const { projectDir: pd, sessionId } = ensureRecordStore(sst, ctx);
				let committedCount = 0;
				const rejectedMsgs: string[] = [];
				try {
					const hres = commitUnifiedLedgerEntries(sst, ctx, pd, sessionId, harvested);
					committedCount = hres.entries.length;
				} catch {
					// Fault-isolate per anchor so one malformed/oversized line never drops valid siblings.
					for (const item of harvested) {
						try {
							const one = commitUnifiedLedgerEntries(sst, ctx, pd, sessionId, [item]);
							committedCount += one.entries.length;
						} catch (err) {
							rejectedMsgs.push(String(err instanceof Error ? err.message : err).slice(0, 140));
						}
					}
				}
				if (committedCount > 0) {
					responseText += ` Harvested ${committedCount} ledger entr${committedCount === 1 ? "y" : "ies"} from fold anchors.`;
				}
				if (rejectedMsgs.length > 0) {
					m.queueNote(`[m] ledger anchor harvest skipped ${rejectedMsgs.length} invalid entry: ${rejectedMsgs[0]}`);
					emitMemoryUi(sst, ctx, {
						kind: "skip",
						label: "⚠ skipped",
						summary: `${rejectedMsgs.length} anchor${rejectedMsgs.length === 1 ? "" : "s"} · ${rejectedMsgs[0] ?? "invalid"}`,
						details: { errors: rejectedMsgs.join(" | ") },
					});
				}
			}
			// Access-frequency pinning (cf. TokenPilot): entries recalled >=2x must
			// survive the fold — tell the curator to preserve them verbatim.
			const pinned = m.pinnedEntryIds();
			if (pinned.length > 0) {
				const inFold = pinned.filter((id) =>
					staged.edits.some((e) => id >= e.appliedRange[0]! && id <= e.appliedRange[1]!),
				);
				if (inFold.length > 0) {
					responseText += `\n\u26a0 pinned (recalled >=2x): ${inFold.map((id) => `#${id}`).join(", ")} — preserve their content verbatim in the summary.`;
				}
			}
			// Below-gate break-even advisory: accept the fold, but flag nibbles that
			// fail Yang Eq. 2 (R* > 15t) and point at the sawtooth alternative.
			const ratioNow = getContextFillRatio(m.meta);
			if (unverifiedPaths.size > 0) {
				responseText += `\n⚠ unverified paths in summary (absent from archived range): ${[...unverifiedPaths].slice(0, 5).join(", ")}`;
			}
			if (unverifiedSymbols.size > 0) {
				responseText += `\n⚠ unverified symbols in summary (absent from archived range): ${[...unverifiedSymbols].slice(0, 5).join(", ")}`;
			}
			if (ratioNow !== null && ratioNow < SOFT_BUDGET_RATIO) {
				const earliestId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
				const netSavedTok = estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter));
				const penaltyFactor = computeCachePenaltyFactor(ctx.model, sst.observedBilledCacheWrite);
				const headSnapshotCache = useHeadSnapshotCache(sst, ctx.model);
				const facts = computeStagedFoldFacts(entriesBeforeStage, earliestId, netSavedTok, penaltyFactor, {
					headSnapshotCache,
				});
				const advisory = buildBreakEvenAdvisory(
					facts,
					planSurgicalCuration(
						entriesBeforeStage,
						Math.max(
							4_000,
							(m.meta.contextEstimate ?? m.meta.lastContextTokens) -
								Math.round((m.meta.contextWindow ?? 0) * TARGET_POST_PRUNE_RATIO),
						),
						{ penaltyFactor, headSnapshotCache, supersededToolCallIds: sst.pagingEngine?.getSupersededToolCallIds() },
					),
				);
				if (advisory) responseText += "\n" + advisory;
			}
			if (sst.pendingFrame) {
				responseText += `\n[m] frame pending (#${sst.pendingFrame.start}..#${sst.pendingFrame.end}): still hot; folds at next batch boundary`;
			}
			if (ledgerAck) {
				responseText += `\n${ledgerAck}`;
			} else if (sst.memStore && sst.memStore.repoEditsThisSession > 0) {
				const foldSummaries = enrichedInputs
					.map((inp) => inp.summary ?? "")
					.filter(Boolean)
					.join("\n");
				const touchedFiles = Array.from(sst.foldedPrefixFiles).slice(0, 8);
				const cands = extractFoldCandidates(foldSummaries, touchedFiles, ctx.cwd, sst.memStore.mems);
				if (cands.length > 0) {
					const added = stageMemoryCandidates(sst.memStore.slug.slug, cands);
					if (added.length > 0) {
						responseText += `\n[m] staged ${added.length} memory candidate(s) (0 durable facts saved in fold) — persist key rules/decisions via compact_context({ledger:[...]}) or /memory candidates`;
					}
				}
			}
			const memoryActionAck = runMemoryAction();
			if (memoryActionAck) responseText += `\n${memoryActionAck}`;
			// Piggyback stale-memory suggestion on an already-scheduled fold result (0 new injection events).
			if (sst.memStore) {
				const { projectDir } = ensureRecordStore(sst, ctx);
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				if (sst.ledgerStaleCountCache > 0) {
					responseText += `\n[m] suggest: ${sst.ledgerStaleCountCache} stale memory anchor(s) — optional compact_context({memoryAction:{verify:"all"}}); skip if mid-task`;
				}
			}
			if (Array.isArray(params.recall) && params.recall.length === 2) {
				const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
					grep: params.grep,
					maxChars: params.maxChars,
				});
				responseText += `\n\n${recalled.text}`;
			}
			return {
				content: [{ type: "text", text: responseText }],
				details: staged,
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
				details: { error: msg },
				isError: true,
			};
		}
	},
});
}
