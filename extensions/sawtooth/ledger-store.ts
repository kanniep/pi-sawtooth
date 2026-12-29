import type { SawtoothState } from "./state.ts";
import { type SawtoothBackend } from "./state.ts";
import { existsSync, readFileSync, watch } from "node:fs";
import { type LedgerEntry, type LedgerEntryInput, appendLedgerEntries, parseLedger, resolveLedgerPath, resolveTeamLedgerPath, validateAndNormalizeLedgerEntries, verifyLedgerEntry } from "../project-ledger.ts";
import { canonicalLedgerKey, factToLedgerEntry, ledgerEntryToFact, saveMemory, verifyMemory } from "../memory-store.ts";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { singleLine } from "../memory-ui.ts";
import { triggerBackgroundMemorySync } from "../memory-sync.ts";
import { VirtualPagingEngine } from "../v4-paging.ts";
import { ProjectRecordStore, extractRepoFileTokens, resolveProjectStorageDir } from "../project-record.ts";
import { entryTextPreview, isCondensedSummaryEntry } from "../planner.ts";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { emitMemoryUi, pollMemorySyncStampUi, refreshMemStoreIfChanged, stopSyncStampWatcher } from "./memory-sync.ts";

export function getExistingTranscriptPath(sst: SawtoothState, m: SawtoothBackend): string | undefined {
	if (sst.transcriptPathChecked !== m.transcriptPath) {
		sst.transcriptPathChecked = m.transcriptPath;
		sst.transcriptPathExists = existsSync(m.transcriptPath);
	} else if (!sst.transcriptPathExists) {
		sst.transcriptPathExists = existsSync(m.transcriptPath);
	}
	return sst.transcriptPathExists ? m.transcriptPath : undefined;
}

export function loadMergedLedgerEntries(sst: SawtoothState, cwd: string, projectDir: string): LedgerEntry[] {
	const teamPath = resolveTeamLedgerPath(cwd);
	const localPath = teamPath ?? (!sst.memStore ? resolveLedgerPath(cwd, projectDir) : null);
	const local = localPath && existsSync(localPath) ? parseLedger(readFileSync(localPath, "utf8")) : [];
	refreshMemStoreIfChanged(sst);
	if (!sst.memStore || sst.memStore.mems.length === 0) return local;
	const seen = new Set(local.map((e) => canonicalLedgerKey(e)));
	const merged = [...local];
	for (const mem of sst.memStore.mems) {
		const entry = factToLedgerEntry(mem);
		if (!entry) continue;
		const key = canonicalLedgerKey(entry);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(entry);
	}
	return merged;
}

export function commitUnifiedLedgerEntries(sst: SawtoothState, 
	ctx: ExtensionContext,
	projectDir: string,
	sessionId: string,
	inputs: LedgerEntryInput[],
): { entries: LedgerEntry[]; written: number; archived: number; target: string } {
	if (sst.memStore) {
		const normalized = validateAndNormalizeLedgerEntries(ctx.cwd, inputs);
		let archived = 0;
		let savedCount = 0;
		const keptEntries: LedgerEntry[] = [];
		const blockedRules: string[] = [];
		for (const entry of normalized) {
			const fact = ledgerEntryToFact(entry, { project: sst.memStore.slug.name, session: sessionId });
			const r = saveMemory(fact, sst.memStore.slug.slug, { archiveSuperseded: true });
			if (r.outcome === "blocked_secret") {
				blockedRules.push(...(r.secretRules ?? ["secret"]));
				emitMemoryUi(sst, ctx, {
					kind: "skip",
					label: "⚠ blocked",
						summary: `secret scanner blocked ${entry.kind} (${(r.secretRules ?? []).join(", ")})`,
					badge: "SECRET",
				});
				continue;
			}
			keptEntries.push(entry);
				if (r.outcome === "saved") savedCount++;
			archived += r.archived.length;
			const head = entry.kind === "DECISION" ? entry.choice : entry.kind === "DEAD_END" ? entry.tried : entry.quote;
			emitMemoryUi(sst, ctx, {
					kind: r.outcome === "saved" ? "save" : "dup",
					label: r.outcome === "saved" ? "↑ saved" : "= dup",
					summary: `${entry.kind} · "${singleLine(head ?? "", 72)}"`,
				details: {
					kind: entry.kind,
					id: r.id,
					slug: sst.memStore.slug.slug,
					...(entry.why ? { why: entry.why } : {}),
					...(entry.failedBecause ? { failed: entry.failedBecause } : {}),
					...(entry.files?.length ? { files: entry.files.join(", ") } : {}),
					...(entry.prov?.length ? { prov: entry.prov.join(", ") } : {}),
					...(r.archived.length > 0 ? { archived: r.archived.join(", ") } : {}),
				},
			});
		}
		if (keptEntries.length === 0 && blockedRules.length > 0) {
				throw new Error(`SECRET_DETECTED: refused to persist secret material (${Array.from(new Set(blockedRules)).join(", ")})`);
		}
		sst.memStore.durableWritesThisSession += savedCount;
		refreshMemStoreIfChanged(sst, true);
		refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
		if (savedCount > 0 || archived > 0) sst.memorySyncStateCache = "dirty";
		triggerBackgroundMemorySync("push");
		return {
			entries: keptEntries,
			written: Math.max(savedCount, keptEntries.length),
				archived,
				target: `memory:${sst.memStore.slug.slug}`,
		};
	}
	const res = appendLedgerEntries(ctx.cwd, projectDir, inputs);
	refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
	return { entries: res.entries, written: res.written, archived: res.archived, target: res.path };
}

export function ensurePagingEngine(sst: SawtoothState, sessionDir: string, cwd?: string): VirtualPagingEngine {
	if (!sst.pagingEngine || sst.pagingSessionDir !== sessionDir) {
		sst.pagingEngine = new VirtualPagingEngine(sessionDir, cwd ? { cwd } : {});
		sst.pagingSessionDir = sessionDir;
	} else if (cwd) {
		sst.pagingEngine.setCwd(cwd);
	}
	return sst.pagingEngine;
}

export function refreshLedgerFooterCache(sst: SawtoothState, cwd: string, projectDir: string): { total: number; stale: number } {
	if (sst.memStore) {
		refreshMemStoreIfChanged(sst);
		let total = 0;
		let stale = 0;
		for (const mem of sst.memStore.mems) {
				if (mem.type === "session" && mem.tags.includes("handoff")) continue;
			total += 1;
			// Historical session snapshots (milestones/migrated) don't trip the live-invariant !stale badge.
				if (mem.type !== "session" && verifyMemory(mem, cwd) === "STALE") stale += 1;
		}
		const teamPath = resolveTeamLedgerPath(cwd);
		if (teamPath && existsSync(teamPath)) {
			const teamEntries = parseLedger(readFileSync(teamPath, "utf8"));
			total += teamEntries.length;
			for (const e of teamEntries) if (verifyLedgerEntry(e, cwd).status === "STALE") stale += 1;
		}
		sst.ledgerCountCache = total;
		sst.ledgerStaleCountCache = stale;
		return { total, stale };
	}
	const ledgerPath = resolveLedgerPath(cwd, projectDir);
	if (!existsSync(ledgerPath)) {
		sst.ledgerCountCache = 0;
		sst.ledgerStaleCountCache = 0;
		return { total: 0, stale: 0 };
	}
	const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
	let stale = 0;
	for (const e of entries) {
		if (verifyLedgerEntry(e, cwd).status === "STALE") stale += 1;
	}
	sst.ledgerCountCache = entries.length;
	sst.ledgerStaleCountCache = stale;
	return { total: entries.length, stale };
}

export function ensureRecordStore(sst: SawtoothState, ctx: ExtensionContext): { store: ProjectRecordStore; projectDir: string; sessionId: string } {
	const sessionId = ctx.sessionManager.getSessionId() || "ephemeral";
	const projectDir = resolveProjectStorageDir(ctx.cwd);
		const key = `${projectDir}::${sessionId}`;
	if (!sst.recordStore || sst.recordStoreKey !== key) {
		if (sst.recordStore) sst.recordStore.flushIfDirty();
		sst.recordStore = new ProjectRecordStore(projectDir, sessionId);
		sst.recordStoreKey = key;
		sst.lastIndexedEntryId = -1;
	}
	return { store: sst.recordStore, projectDir, sessionId };
}

export function recordRecentFiles(sst: SawtoothState, turn: number, files: string[]): void {
	if (files.length === 0) return;
	const cur = sst.recentFilesWindow.find((w) => w.turn === turn);
	if (cur) {
		for (const f of files) if (!cur.files.includes(f)) cur.files.push(f);
	} else {
		sst.recentFilesWindow.push({ turn, files: [...new Set(files)] });
		if (sst.recentFilesWindow.length > 16) sst.recentFilesWindow = sst.recentFilesWindow.slice(-16);
	}
}

export function indexActiveDeltaEntries(sst: SawtoothState, ctx: ExtensionContext, m: SawtoothBackend, includeFoldSummaries = false): void {
	const { store, sessionId } = ensureRecordStore(sst, ctx);
	const active = m.getActiveEntries(ctx.model);
	if (active.length === 0) return;
	// O(log N) start index when only indexing newly appended delta entries
	let startIdx = 0;
	if (!includeFoldSummaries && sst.lastIndexedEntryId >= 0) {
		let lo = 0;
		let hi = active.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (active[mid]!.id <= sst.lastIndexedEntryId) lo = mid + 1;
			else hi = mid;
		}
		startIdx = lo;
		if (startIdx >= active.length) return;
	}
	const sessionPath = getExistingTranscriptPath(sst, m);
	for (let idx = startIdx; idx < active.length; idx++) {
		const entry = active[idx]!;
		const isFold = isCondensedSummaryEntry(entry);
		if (!includeFoldSummaries && entry.id <= sst.lastIndexedEntryId) continue;
		if (includeFoldSummaries && !isFold && entry.id <= sst.lastIndexedEntryId) continue;
		const { text } = entryTextPreview(entry);
		if (!text.trim()) continue;
		if (isFold) {
			const files = extractRepoFileTokens(text);
			for (const f of files) sst.foldedPrefixFiles.add(f.split("#")[0]!);
			store.upsertDoc({
					docId: `${sessionId}:fold:${entry.id}`,
				sessionId,
				sessionPath,
				entryId: entry.id,
				kind: "fold_summary",
				timestamp: Date.now(),
				files,
				snippet: text,
			});
			const l2Match = /^\[L2 files\]\s*(.+)$/m.exec(text);
			if (l2Match?.[1]) {
				const l2Files = extractRepoFileTokens(l2Match[1]);
				for (const f of l2Files) sst.foldedPrefixFiles.add(f.split("#")[0]!);
				store.upsertDoc({
						docId: `${sessionId}:l2:${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "l2_manifest",
					timestamp: Date.now(),
					files: l2Files,
						snippet: `[L2 files] ${l2Match[1]}`,
				});
			}
		} else if (entry.record.role === "user") {
			const files = extractRepoFileTokens(text);
			recordRecentFiles(sst, m.meta.turn, files.map((f) => f.split("#")[0]!));
				store.upsertDoc({
					docId: `${sessionId}#${entry.id}`,
				sessionId,
				sessionPath,
				entryId: entry.id,
				kind: "user_prompt",
				timestamp: Date.now(),
				files,
				snippet: text,
			});
		} else if (entry.record.role === "assistant") {
			const hasToolCalls =
					entry.message.role === "assistant" &&
				Array.isArray((entry.message as AssistantMessage).content) &&
				(entry.message as AssistantMessage).content.some((b) => b.type === "toolCall");
			if (!hasToolCalls || text.trim().length >= 80) {
				const files = extractRepoFileTokens(text);
				store.upsertDoc({
						docId: `${sessionId}#${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "assistant_conclusion",
					timestamp: Date.now(),
					files,
					snippet: text,
				});
			}
		}
		if (entry.id > sst.lastIndexedEntryId) sst.lastIndexedEntryId = entry.id;
	}
}

export function startSyncStampWatcher(sst: SawtoothState, ctx: ExtensionContext, memHome: string): void {
	stopSyncStampWatcher(sst);
	if (!ctx.hasUI || !existsSync(memHome)) return;
	sst.syncWatchCtx = ctx;
	try {
		// Recursive so external writes to memories/<slug>/ (CLI, another session,
		// git sync pull) are seen, not just .sync.stamp churn.
		const watcher = watch(memHome, { persistent: false, recursive: true }, (_ev, filename) => {
			const name = filename ? String(filename) : "";
			if (!name || name === ".sync.stamp") {
				if (sst.syncWatchCtx) pollMemorySyncStampUi(sst, sst.syncWatchCtx, memHome, true);
				return;
			}
			// .git/.gitignore/.sync.lock churn never changes counts; the debounced
			// recompute below is mtime-gated anyway, so filtered events stay free.
			if (name === ".gitignore" || name === ".sync.lock" || name.startsWith(".git/") || name.startsWith(".git\\")) return;
			// Near-real-time footer memory badge: recompute once after external
			// store writes settle instead of waiting for the next session_start.
			if (sst.memFooterRefreshTimer) clearTimeout(sst.memFooterRefreshTimer);
			sst.memFooterRefreshTimer = setTimeout(() => {
				sst.memFooterRefreshTimer = null;
				const wctx = sst.syncWatchCtx;
				if (!wctx || !sst.memStore) return;
				const before = sst.memStore.stamp;
				refreshMemStoreIfChanged(sst);
				if (sst.memStore.stamp === before) return;
				try {
					refreshLedgerFooterCache(sst, wctx.cwd, ensureRecordStore(sst, wctx).projectDir);
				} catch {
					/* display-only: footer refresh must never fail a turn */
				}
			}, 400);
		});
		watcher.on("error", () => {});
		sst.syncStampWatcher = watcher;
	} catch {
		/* fallback to poll on tool_call/agent_end */
	}
}
