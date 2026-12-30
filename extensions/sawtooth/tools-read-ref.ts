// Split from tools.ts: read_ref tool registration (paged-out refs, manifest, ledger, handoff, BM25 search).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { ensurePagingEngine, ensureRecordStore, loadMergedLedgerEntries, refreshLedgerFooterCache } from "./ledger-store.ts";
import { emitMemoryUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { canonicalLedgerKey, canonicalMemoryKey, detectSearchConflicts, factToLedgerEntry, findMemoryById, formatMemoryDetail, loadProjectAndGlobalMemories, readHandoffMemory, recordMemoryUsage, sanitizeMemoryLine, sanitizeMemorySnippet, searchMemories, verifyMemory } from "../memory-store.ts";
import { formatLedgerSummary, formatSearchSummary, singleLine } from "../memory-ui.ts";
import { entryToBlock, parseLedger, readHandoffPacket, resolveLedgerPath, resolveTeamLedgerPath, searchLedgerEntries, verifyLedgerEntry } from "../project-ledger.ts";
import { existsSync, readFileSync } from "node:fs";
import { appendTelemetry } from "./budget.ts";
import { Type } from "typebox";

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
