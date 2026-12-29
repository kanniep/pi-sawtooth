import { EDIT_ENTRY_TYPE, REVERT_ENTRY_TYPE, type SawtoothState, isNativeBridge } from "./state.ts";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureManager, getBranchMessages } from "./backend.ts";
import { compileHandoffBaton } from "./handoff.ts";
import { ensureRecordStore, loadMergedLedgerEntries, refreshLedgerFooterCache } from "./ledger-store.ts";
import { resolveLedgerPath, searchLedgerEntries, verifyLedgerEntry } from "../project-ledger.ts";
import { getMemorySyncStatus, initMemoryGitSync, syncMemoryNow, triggerBackgroundMemorySync } from "../memory-sync.ts";
import { emitMemoryUi, pollMemorySyncStampUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { type MemoryCategory, archiveMemoryById, auditAndPruneMemories, diagnoseMemoryStore, dismissMemoryCandidate, findMemoryById, formatMemoryDetail, formatMemoryDoctorReport, formatMemoryStatusBadge, loadMemoryCandidates, loadProjectAndGlobalMemories, memoryStoreHome, migrateSessionToMemory, promoteMemoryCandidate, refreshMemoryProvenance, restoreMemoryById, sanitizeMemoryLine, saveHumanMemory, verifyMemory } from "../memory-store.ts";
import { singleLine } from "../memory-ui.ts";
import { decideFrameFold } from "../planner.ts";
import { recordSuccessfulCuration, resetGateState } from "./gates.ts";
import { installSawtoothFooter } from "./footer-install.ts";
import { OVER_BUDGET_GRACE_TURNS } from "../economics.ts";
import { type TranscriptEditEvent, type TranscriptRevertEvent, formatFullMeterLine, formatMeterWithFill } from "../meter.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

function editCheckApplied(applied: TranscriptEditEvent): TranscriptEditEvent {
	return applied;
}

export function registerCommands(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerCommand("handoff", {
	description: "Compile <=40-line repo-verified handoff baton into memory store (also written automatically on shutdown)",
	handler: async (args, ctx) => {
		const m = ensureManager(sst, ctx);
		const handoffPath = compileHandoffBaton(sst, ctx, m, args.trim() || undefined);
		sst.resetAdvised = false;
		if (ctx.hasUI) ctx.ui.notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`, "info");
	},
});
pi.registerCommand("ledger", {
	description: "Inspect or search repo-verified project facts (status|search <query>)",
	handler: async (args, ctx) => {
		const { projectDir } = ensureRecordStore(sst, ctx);
		const sourceLabel = sst.memStore ? `memory:${sst.memStore.slug.slug}` : resolveLedgerPath(ctx.cwd, projectDir);
		const trimmed = args.trim();
		const merged = loadMergedLedgerEntries(sst, ctx.cwd, projectDir);
		if (trimmed.toLowerCase().startsWith("search ")) {
			const q = trimmed.slice(7).trim();
			const hits = searchLedgerEntries(merged, ctx.cwd, q, 5);
			const msg =
				hits.length > 0
					? hits.map((h) => `[${h.entry.kind}] [${h.status}] ${h.entry.quote ?? h.entry.choice ?? h.entry.tried ?? ""}`).join("\n")
					: `No ledger matches for ${JSON.stringify(q)}.`;
			if (ctx.hasUI) ctx.ui.notify(msg, "info");
			return;
		}
		refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
		if (merged.length === 0) {
			if (ctx.hasUI) ctx.ui.notify(`Project ledger (${sourceLabel}): 0 entries.`, "info");
			return;
		}
		let stale = 0;
		for (const e of merged) if (verifyLedgerEntry(e, ctx.cwd).status === "STALE") stale++;
		const verified = merged.length - stale;
		if (ctx.hasUI) {
			ctx.ui.notify(`Project ledger (${sourceLabel}): ${merged.length} entries (${verified} current, ${stale} stale).`, "info");
		}
	},
});
pi.registerCommand("memory", {
	description:
		"Native memory store (/memory status|doctor | list [--stale|--global|--archive] | show <id> | save [--global] [--file p#sym] [--tags a,b] <text> | archive|restore <id> | prune [--apply] | handoff [next] | migrate [sid] | init [remote] | sync | ui off|events|all)",
	handler: async (args, ctx) => {
		const trimmed = args.trim();
		const notify = (msg: string, level: "info" | "warning" = "info"): void => {
			if (ctx.hasUI) ctx.ui.notify(msg, level);
		};
		if (/^ui(?:\s|$)/i.test(trimmed)) {
			const mode = trimmed.slice(2).trim().toLowerCase();
			if (mode === "off" || mode === "events" || mode === "all") {
				sst.memoryUiVerbosity = mode;
				notify(`memory UI verbosity: ${sst.memoryUiVerbosity}`);
			} else {
				notify(`memory UI verbosity: ${sst.memoryUiVerbosity} (usage: /memory ui off|events|all)`);
			}
			return;
		}
		if (/^init(?:\s|$)/i.test(trimmed)) {
			const remoteUrl = trimmed.slice(4).trim() || undefined;
			const res = initMemoryGitSync(remoteUrl);
			refreshMemStoreIfChanged(sst, true);
			sst.memorySyncStateCache = res.ok ? "ok" : "error";
			sst.memorySyncCountCache = 0;
			pollMemorySyncStampUi(sst, ctx, memoryStoreHome(), false);
			emitMemoryUi(sst, ctx, {
				kind: res.ok ? "sync" : "sync_error",
				label: res.ok ? "↻ init" : "✗ sync",
				summary: res.message,
				...(res.remote ? { details: { remote: res.remote } } : {}),
			});
			notify(`memory git init: ${res.message}`, res.ok ? "info" : "warning");
			return;
		}
		if (/^sync(?:\s|$)/i.test(trimmed)) {
			const res = syncMemoryNow();
			refreshMemStoreIfChanged(sst, true);
			sst.memorySyncStateCache = res.ok ? "ok" : "error";
			sst.memorySyncCountCache = 0;
			pollMemorySyncStampUi(sst, ctx, memoryStoreHome(), false);
			emitMemoryUi(sst, ctx, {
				kind: res.ok ? "sync" : "sync_error",
				label: res.ok ? "↻ sync" : "✗ sync",
				summary: res.message,
				...(res.remote ? { details: { remote: res.remote } } : {}),
			});
			notify(`memory sync: ${res.message}`, res.ok ? "info" : "warning");
			return;
		}
		if (/^handoff(?:\s|$)/i.test(trimmed)) {
			const m = ensureManager(sst, ctx);
			const handoffPath = compileHandoffBaton(sst, ctx, m, trimmed.slice(7).trim() || undefined);
			sst.resetAdvised = false;
			notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`);
			return;
		}
		if (/^save(?:\s|$)/i.test(trimmed)) {
			const rest = trimmed.slice(4).trim();
			const tokens = rest.split(/\s+/);
			let isGlobal = false;
			const files: string[] = [];
			const tags: string[] = [];
			let slot: string | undefined;
			let memScope: string | undefined;
			let category: MemoryCategory | undefined;
			const textParts: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				const tok = tokens[i]!;
				if (tok === "--global" || tok === "-g") isGlobal = true;
				else if ((tok === "--file" || tok === "-f") && i + 1 < tokens.length) files.push(tokens[++i]!);
				else if ((tok === "--tags" || tok === "-t") && i + 1 < tokens.length) tags.push(...tokens[++i]!.split(","));
				else if (tok === "--slot" && i + 1 < tokens.length) slot = tokens[++i]!;
				else if (tok === "--scope" && i + 1 < tokens.length) memScope = tokens[++i]!;
				else if ((tok === "--category" || tok === "-c") && i + 1 < tokens.length) {
					const rawCat = tokens[++i]!.toLowerCase();
					if (rawCat === "user" || rawCat === "feedback" || rawCat === "project" || rawCat === "reference") category = rawCat;
				}
				else textParts.push(tok);
			}
			const text = textParts.join(" ").trim();
			if (!text) {
				notify("Usage: /memory save [--global] [--category user|feedback|project|reference] [--file path#sym] [--tags a,b] [--slot k] [--scope s] <text>", "warning");
				return;
			}
			const res = saveHumanMemory({
				text,
				files,
				tags,
				slot,
				scope: memScope,
				category,
				global: isGlobal,
				cwd: ctx.cwd,
				session: ctx.sessionManager.getSessionId() || undefined,
			});
			if (res.outcome === "blocked_secret") {
				notify(`Blocked save — secret scanner matched: ${(res.secretRules ?? []).join(", ")}`, "warning");
				return;
			}
			if (res.outcome === "error") {
				notify(`Failed to save memory: ${res.error ?? "unknown error"}`, "warning");
				return;
			}
			refreshMemStoreIfChanged(sst, true);
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			if (res.outcome === "saved") {
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			emitMemoryUi(sst, ctx, {
				kind: res.outcome === "saved" ? "save" : "dup",
				label: res.outcome === "saved" ? "↑ saved" : "= dup",
				summary: `${isGlobal ? "GLOBAL" : "NOTE"} · "${singleLine(text, 72)}"`,
				details: { id: res.id, slug: res.slug, ...(files.length ? { files: files.join(", ") } : {}) },
			});
			notify(`Memory ${res.outcome}: ${res.id} (${res.slug})`);
			return;
		}
		if (/^show(?:\s|$)/i.test(trimmed)) {
			const needle = trimmed.slice(4).trim();
			if (!needle) {
				notify("Usage: /memory show <id-or-prefix>", "warning");
				return;
			}
			const allMems = sst.memStore ? loadProjectAndGlobalMemories(sst.memStore.slug.slug, undefined, true) : [];
			const found = findMemoryById(allMems, needle);
			if (found.ambiguous) {
				notify(`Ambiguous ID "${needle}": ${found.ambiguous.join(", ")}`, "warning");
				return;
			}
			if (!found.mem) {
				notify(`Memory "${needle}" not found.`, "warning");
				return;
			}
			notify(formatMemoryDetail(found.mem, ctx.cwd));
			return;
		}
		if (/^archive(?:\s|$)/i.test(trimmed)) {
			const needle = trimmed.slice(7).trim();
			if (!needle || !sst.memStore) {
				notify("Usage: /memory archive <id-or-prefix>", "warning");
				return;
			}
			const res = archiveMemoryById(needle, sst.memStore.slug.slug);
			refreshMemStoreIfChanged(sst, true);
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			if (res.ok) {
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			notify(res.message, res.ok ? "info" : "warning");
			return;
		}
		if (/^restore(?:\s|$)/i.test(trimmed)) {
			const needle = trimmed.slice(7).trim();
			if (!needle || !sst.memStore) {
				notify("Usage: /memory restore <id-or-prefix>", "warning");
				return;
			}
			const res = restoreMemoryById(needle, sst.memStore.slug.slug);
			refreshMemStoreIfChanged(sst, true);
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			if (res.ok) {
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			notify(res.message, res.ok ? "info" : "warning");
			return;
		}
		if (/^candidates(?:\s|$)/i.test(trimmed)) {
			if (!sst.memStore) {
				notify("Memory store is disabled.", "warning");
				return;
			}
			const sub = trimmed.slice(10).trim();
			if (/^promote\s+/i.test(sub)) {
				const cid = sub.slice(7).trim();
				const pr = promoteMemoryCandidate(sst.memStore.slug.slug, cid, ctx.cwd);
				if (pr.ok) {
					refreshMemStoreIfChanged(sst, true);
					const { projectDir } = ensureRecordStore(sst, ctx);
					refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
					sst.memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				notify(pr.message, pr.ok ? "info" : "warning");
				return;
			}
			if (/^dismiss\s+/i.test(sub)) {
				const cid = sub.slice(7).trim();
				const dr = dismissMemoryCandidate(sst.memStore.slug.slug, cid);
				notify(dr.message, dr.ok ? "info" : "warning");
				return;
			}
			const cands = loadMemoryCandidates(sst.memStore.slug.slug);
			if (cands.length === 0) {
				notify("No staged memory candidates (state/candidates.json is empty).");
				return;
			}
			const lines = [
				`Staged memory candidates (${cands.length}) — /memory candidates promote <id> | dismiss <id>:`,
				...cands.slice(0, 12).map((c) => `  - [${c.id}] [${c.category}/${c.kind}] ${sanitizeMemoryLine(c.text, 84)}`),
			];
			notify(lines.join("\n"));
			return;
		}
		if (/^doctor(?:\s|$)/i.test(trimmed)) {
			const rep = diagnoseMemoryStore(ctx.cwd, memoryStoreHome());
			notify(formatMemoryDoctorReport(rep), rep.ok ? "info" : "warning");
			return;
		}
		if (/^verify(?:\s|$)/i.test(trimmed)) {
			if (!sst.memStore) {
				notify("Memory store is disabled.", "warning");
				return;
			}
			const rest = trimmed.slice(6).trim();
			const force = /--force\b/i.test(rest);
			const all = /--all\b/i.test(rest);
			const fileMatch = /--file\s+(\S+)/i.exec(rest);
			const overrideFiles = fileMatch ? [fileMatch[1]!] : undefined;
			const needle = rest.replace(/--(force|all)\b/gi, "").replace(/--file\s+\S+/gi, "").trim();
			const targets = all
				? sst.memStore.mems.filter((m) => {
						const st = verifyMemory(m, ctx.cwd);
						return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
					})
				: (() => {
						if (!needle) return [];
						const f = findMemoryById(sst.memStore.mems, needle);
						return f.mem ? [f.mem] : [];
					})();
			if (targets.length === 0) {
				notify(all ? "No drifted (~sym) or stale memories to verify." : "Usage: /memory verify <id> | --all [--force] [--file p#sym]", "warning");
				return;
			}
			const results = targets.map((m) => refreshMemoryProvenance(m, ctx.cwd, { force, overrideFiles }));
			refreshMemStoreIfChanged(sst, true);
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			if (results.some((r) => r.ok && r.action !== "unchanged" && r.action !== "skipped")) {
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			notify(results.map((r) => r.message).join("\n"), results.every((r) => r.ok) ? "info" : "warning");
			return;
		}
		if (/^prune(?:\s|$)/i.test(trimmed)) {
			if (!sst.memStore) {
				notify("Memory store is disabled.", "warning");
				return;
			}
			const apply = /--apply\b/i.test(trimmed);
			const unvMatch = /--unverified-days\s+(\d+)/i.exec(trimmed);
			const unverifiedDays = unvMatch ? Number.parseInt(unvMatch[1]!, 10) : undefined;
			const rep = auditAndPruneMemories(sst.memStore.slug.slug, ctx.cwd, { apply, unverifiedDays });
			if (apply && rep.archivedIds.length > 0) {
				refreshMemStoreIfChanged(sst, true);
				const { projectDir } = ensureRecordStore(sst, ctx);
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			const unvNote = rep.staleUnverifiedFacts > 0 ? `, unverified_aging=${rep.staleUnverifiedFacts}` : "";
			const summary = `Prune (${apply ? "APPLIED" : "dry-run"}) | scanned=${rep.scanned} (verified=${rep.verifiedCurrent}, sym=${rep.modifiedSymbolPresent}, unverified=${rep.unverified}) | candidates=${rep.candidates.length} (stale=${rep.staleFacts}, dup=${rep.supersededDuplicates}, aging=${rep.agingSessions}${unvNote})${apply ? ` | archived=${rep.archivedIds.length}` : " — pass --apply to archive (reversible)"}`;
			const candLines = rep.candidates.slice(0, 8).map((c) => `  - [${c.reason}] ${c.id}: ${sanitizeMemoryLine(c.title, 72)}`);
			notify([summary, ...candLines].join("\n"));
			return;
		}
		if (/^migrate(?:\s|$)/i.test(trimmed)) {
			const targetSid = trimmed.slice(7).trim() || ctx.sessionManager.getSessionId() || "";
			if (!targetSid) {
				notify("Usage: /memory migrate <sessionId>", "warning");
				return;
			}
			const res = migrateSessionToMemory({
				sessionId: targetSid,
				agentDir: getAgentDir(),
				cwd: targetSid === ctx.sessionManager.getSessionId() ? ctx.cwd : undefined,
			});
			refreshMemStoreIfChanged(sst, true);
			const { projectDir } = ensureRecordStore(sst, ctx);
			refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
			if (res.ok && (res.handoffSaved > 0 || res.factsSaved > 0 || res.milestonesSaved > 0)) {
				triggerBackgroundMemorySync("push");
			}
			notify(res.message, res.ok ? "info" : "warning");
			return;
		}
		if (/^list(?:\s|$)/i.test(trimmed)) {
			refreshMemStoreIfChanged(sst);
			const showArchive = /--archive\b/i.test(trimmed);
			const onlyStale = /--stale\b/i.test(trimmed);
			const onlyGlobal = /--global\b/i.test(trimmed);
			let mems = sst.memStore
				? showArchive
					? loadProjectAndGlobalMemories(sst.memStore.slug.slug, undefined, true).filter((m) => m.archived)
					: sst.memStore.mems
				: [];
			if (onlyGlobal) mems = mems.filter((m) => m.slugDir === "_global");
			if (onlyStale) mems = mems.filter((m) => verifyMemory(m, ctx.cwd) === "STALE");
			if (mems.length === 0) {
				notify("memory: 0 matching memories for this workspace.");
				return;
			}
			const lines = mems.slice(0, 15).map((mem) => {
				const v = formatMemoryStatusBadge(mem, verifyMemory(mem, ctx.cwd));
				const scopeTag = mem.slugDir === "_global" ? "[global] " : "";
				const archTag = mem.archived ? "[archived] " : "";
				return `${archTag}${scopeTag}[${mem.type}] [${v}] ${sanitizeMemoryLine(mem.title, 84)} (${mem.id})`;
			});
			if (mems.length > 15) lines.push(`… (+${mems.length - 15} more)`);
			notify(lines.join("\n"));
			return;
		}
		refreshMemStoreIfChanged(sst);
		const st = getMemorySyncStatus();
		const slugLabel = sst.memStore ? `${sst.memStore.slug.slug} (${sst.memStore.slug.how})` : "disabled";
		let verified = 0;
		let symbolMod = 0;
		let unverified = 0;
		let stale = 0;
		let sessions = 0;
		for (const mem of sst.memStore?.mems ?? []) {
			if (mem.type === "session") sessions++;
			const v = verifyMemory(mem, ctx.cwd);
			if (v === "VERIFIED-CURRENT") verified++;
			else if (v === "MODIFIED-SYMBOL-PRESENT") symbolMod++;
			else if (v === "UNVERIFIED") unverified++;
			else stale++;
		}
		if (!sst.memStore) {
			sst.memorySyncStateCache = "off";
			sst.memorySyncCountCache = 0;
		} else if (st.lastSyncOk === false) {
			sst.memorySyncStateCache = "error";
			sst.memorySyncCountCache = 0;
		} else if (st.dirtyCount > 0) {
			sst.memorySyncStateCache = "dirty";
			sst.memorySyncCountCache = st.dirtyCount;
		} else if (st.ahead > 0) {
			sst.memorySyncStateCache = "ahead";
			sst.memorySyncCountCache = st.ahead;
		} else if (st.behind > 0) {
			sst.memorySyncStateCache = "behind";
			sst.memorySyncCountCache = st.behind;
		} else {
			sst.memorySyncStateCache = "ok";
			sst.memorySyncCountCache = 0;
		}
		const errPart = st.lastError ? `, lastErr=${singleLine(st.lastError, 80)}` : "";
		const syncDesc = !st.gitInitialized
			? "git-sync: off (run /memory init <git-remote-url> for multi-machine sync)"
			: `git-sync: ${st.remote ?? "local-only"} (branch=${st.branch ?? "?"}, dirty=${st.dirtyCount}, ahead=${st.ahead}, behind=${st.behind}${errPart})`;
		const sessPart = sessions > 0 ? `, sessions=${sessions}` : "";
		notify(
			`memory (${st.home}) | slug=${slugLabel} | loaded=${sst.memStore?.mems.length ?? 0} (verified=${verified}, sym=${symbolMod}, unverified=${unverified}, stale=${stale}${sessPart}) | ${syncDesc}`,
			"info",
		);
	},
});
pi.registerCommand("frame", {
	description:
		"Scoped exploration frame: /frame <label> opens; /frame return <finding> folds it cache-safely; /frame status|cancel",
	handler: async (args, ctx) => {
		const m = ensureManager(sst, ctx);
		const trimmed = args.trim();
		const notify = (msg: string): void => {
			if (ctx.hasUI) ctx.ui.notify(msg, "info");
		};
		if (!trimmed || /^status\b/i.test(trimmed)) {
			notify(
				sst.activeFrame
					? `frame open: ${sst.activeFrame.label} (from #${sst.activeFrame.startId})`
					: sst.pendingFrame
						? `frame pending fold: #${sst.pendingFrame.start}..#${sst.pendingFrame.end}`
						: "no active frame",
				);
			return;
		}
		if (/^cancel\b/i.test(trimmed)) {
			sst.activeFrame = null;
			sst.pendingFrame = null;
			notify("frame cancelled");
			return;
		}
		if (/^return\b/i.test(trimmed)) {
			if (!sst.activeFrame) {
				notify("no open frame; use /frame <label> first");
				return;
			}
			const finding = trimmed.replace(/^return\s*/i, "").trim();
			const startId = sst.activeFrame.startId;
			const endId = m.meta.nextEntryId - 1;
			const label = sst.activeFrame.label;
			sst.activeFrame = null;
			if (endId < startId) {
				notify(`frame "${label}" closed (empty span)`);
				return;
			}
			const summary = `[Frame: ${label}] ${finding || "(no finding recorded)"}`;
			const entries = m.getActiveEntries(ctx.model);
			if (decideFrameFold(entries, startId, endId)) {
				const staged = m.stageCompactionPatches([{ start: startId, end: endId, summary }], ctx.model);
				const frameEarliestId = staged.edits.length > 0 ? Math.min(...staged.edits.map((e) => e.appliedRange[0]!)) : startId;
				sst.stagedPreservedPrefixCount = entries.filter((e) => e.id < frameEarliestId).length;
				sst.stagedThisTurn = true;
				recordSuccessfulCuration(sst, m.meta.turn);
				notify(
					`frame "${label}" folded #${startId}..#${endId} (${staged.entriesBefore}->${staged.entriesAfter} entries); applies next turn`,
					);
			} else {
				sst.pendingFrame = { start: startId, end: endId, summary };
				m.queueNote(`[m] frame "${label}" queued (#${startId}..#${endId}); folds at next batch boundary`);
				notify(`frame "${label}" queued; still hot — folds at next batch boundary`);
			}
			return;
		}
		sst.activeFrame = { startId: m.meta.nextEntryId, label: trimmed.slice(0, 80) };
		notify(`frame open: ${sst.activeFrame.label} (from #${sst.activeFrame.startId}); /frame return <finding> to close`);
	},
});
pi.registerCommand("footer", {
	description: "Toggle sawtooth footer (off restores stock pi footer)",
	handler: async (_args, ctx) => {
		sst.footerEnabled = !sst.footerEnabled;
		if (sst.footerEnabled) installSawtoothFooter(sst, ctx);
		else if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
		if (ctx.hasUI) ctx.ui.notify(sst.footerEnabled ? "Sawtooth footer enabled" : "Stock footer restored", "info");
	},
});
pi.registerCommand("transcript", {
	description: "Editable context log (status|edit|revert|reset)",
	handler: async (args, ctx) => {
		const [rawSub] = args.trim().split(/\s+/);
		switch ((rawSub ?? "").toLowerCase()) {
			case "":
			case "status": {
				const m = sst.manager ?? ensureManager(sst, ctx);
				const active = m.getActiveEntries(ctx.model);
				const idSpan: [number, number] | null =
					active.length > 0 ? [active[0]!.id, active[active.length - 1]!.id] : null;
				const modeTag = isNativeBridge(m) ? "native-v2 (SessionManager DAG)" : "legacy-v1 (shadow JSONL)";
				ctx.ui.notify(
					[
						`Transcript [${modeTag}]: ${m.transcriptPath}`,
						`Entries: ${active.length} active (${m.getLogRecordCount()} lines) · edits: ${m.meta.transcriptEdits} · reverts: ${m.meta.transcriptReverts} · turns>=15%: ${sst.turnsOverSoftBudget}/${OVER_BUDGET_GRACE_TURNS}`,
						`Telemetry: ${formatFullMeterLine(m.meta)}`,
						`Model meter: ${formatMeterWithFill(m.meta, { idSpan, turnsOverSoftBudget: sst.turnsOverSoftBudget })}`,
					].join("\n"),
					"info",
				);
				return;
			}
			case "edit": {
				if (!ctx.hasUI) {
					ctx.ui.notify("/transcript edit requires an interactive UI.", "warning");
					return;
				}
				const m = sst.manager ?? ensureManager(sst, ctx);
				if (isNativeBridge(m)) {
					ctx.ui.notify("Native v2 stores context_edit nodes directly in the Pi session tree; use compact_context or /tree.", "info");
					return;
				}
				const current = existsSync(m.transcriptPath) ? readFileSync(m.transcriptPath, "utf8") : "";
				const edited = await ctx.ui.editor(`Edit ${m.transcriptPath}`, current);
				if (edited === undefined || edited === current) return;
				writeFileSync(m.transcriptPath, edited, "utf8");
				const res = m.detectAndApplyEdits(ctx.model);
				if (res.applied) {
					pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheckApplied(res.applied));
					recordSuccessfulCuration(sst, m.meta.turn);
					m.saveState();
					ctx.ui.notify(`Applied edit (${res.applied.itemsBefore} → ${res.applied.itemsAfter} items).`, "info");
				} else if (res.errorNote) {
					ctx.ui.notify(res.errorNote, "error");
				}
				return;
			}
			case "revert": {
				const m = sst.manager ?? ensureManager(sst, ctx);
				if (isNativeBridge(m)) {
					ctx.ui.notify("Native v2 edits are tree nodes in SessionManager; use /tree to branch before an edit.", "info");
					return;
				}
				const reverted = m.revertToLastGood("manual /transcript revert", ctx.model);
				if (reverted) {
					pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
					ctx.ui.notify(`Reverted transcript (${reverted.itemsRestored} items).`, "info");
				} else {
					ctx.ui.notify("No last-good snapshot available.", "warning");
				}
				return;
			}
			case "reset": {
				const m = sst.manager ?? ensureManager(sst, ctx);
				if (isNativeBridge(m)) {
					m.discardStaged();
					m.syncFromSession(ctx.sessionManager, ctx.model);
					resetGateState(sst);
					ctx.ui.notify(`Resynced native v2 projection (${m.getActiveEntries(ctx.model).length} active entries).`, "info");
					return;
				}
				const branch = getBranchMessages(ctx);
				m.resetFromMessages(branch);
				resetGateState(sst);
				ctx.ui.notify(`Reset transcript.jsonl (${branch.length} messages).`, "info");
				return;
			}
			default:
				ctx.ui.notify("Usage: /transcript [status|edit|revert|reset]", "warning");
		}
	},
});
}
