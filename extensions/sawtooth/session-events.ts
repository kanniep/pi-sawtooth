import { type SawtoothState, isNativeBridge } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSessionDate, installCodemodeSectionCompactor } from "../prompt-hygiene.ts";
import { attemptAutoFrameFold, recordModelSwitch, resetGateState } from "./gates.ts";
import { ensureManager, getBranchMessages } from "./backend.ts";
import { ensureRecordStore, refreshLedgerFooterCache, startSyncStampWatcher } from "./ledger-store.ts";
import { computeMemoryStoreStamp, isEphemeralWorkspace, isMemoryStoreEnabled, loadProjectAndGlobalMemories, memoryStoreHome, migrateLegacyProjectContinuity, readHandoffMemory, resolveProjectSlug, saveMilestoneMemory } from "../memory-store.ts";
import { emitMemoryUi, pollMemorySyncStampUi, stopSyncStampWatcher } from "./memory-sync.ts";
import { readMemorySyncStamp, triggerBackgroundMemorySync } from "../memory-sync.ts";
import { collectRepoSnapshot, readHandoffPacket, sanitizeHandoffState } from "../project-ledger.ts";
import { installSawtoothFooter } from "./footer-install.ts";
import { compileHandoffBaton } from "./handoff.ts";
import { entryTextPreview, isCondensedSummaryEntry } from "../planner.ts";
import { buildTranscriptSection } from "./tools.ts";



export function registerSessionEvents(pi: ExtensionAPI, sst: SawtoothState): void {
pi.on("session_start", (_event, ctx) => {
	sst.sessionDate = formatSessionDate();
	if (sst.recordStore) sst.recordStore.flushIfDirty();
	sst.manager = null;
	sst.pagingEngine = null;
	sst.pagingSessionDir = null;
	sst.recordStore = null;
	sst.recordStoreKey = null;
	sst.lcpMeter.reset();
	sst.livelockMonitor.reset();
	resetGateState(sst);
	// Always attempt the persisted-state load: a fresh process continuing a session
	// fires reason "startup" (not "resume"/"reload"), and skipping the disk load there
	// silently wiped folded transcripts and re-materialized the full raw history
	// (observed live: a folded ~8k-token state reset to 764k raw on restart, locking
	// the gate at 73% and paying a full uncached re-read). loadExistingState returns
	// false for genuinely new sessions (no state.json), so resetFromMessages remains
	// the correct fallback there.
	const m = ensureManager(sst, ctx, true);
	const { projectDir, sessionId } = ensureRecordStore(sst, ctx);
	sst.emergencySweepCount = 0;
	sst.handoffPending = false;
	sst.lastAutoFrameTurn = undefined;
	// Seed lastAssistantTs from persisted session branch so process restarts after idle gaps
	// still detect expired provider prompt caches on the first resumed turn.
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const ent = branch[i] as { type?: string; timestamp?: string | number; message?: { role?: string; timestamp?: string | number } } | undefined;
			if (ent?.type === "message" && ent.message?.role === "assistant") {
				const rawTs = ent.timestamp ?? ent.message.timestamp;
				const parsed = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
				if (Number.isFinite(parsed) && parsed > 0) {
					sst.lastAssistantTs = parsed;
					break;
				}
			}
		}
	} catch { /* ignore */ }
	sst.transcriptPathChecked = null;
	sst.transcriptPathExists = false;
	// v6.0 native memory store: zero external binaries, single git spawn + persisted root cache,
	// auto-migrate any legacy LEDGER.md / HANDOFF.md once, and load memories in-process.
	sst.memStore = null;
	const memHome = memoryStoreHome();
	sst.lastSeenSyncStampMtimeMs = -1;
	sst.lastSeenSyncStampTs = -1;
	if (!isMemoryStoreEnabled()) {
		stopSyncStampWatcher(sst);
		sst.memorySyncStateCache = "off";
		sst.memorySyncCountCache = 0;
		emitMemoryUi(sst, ctx, {
			kind: "disabled",
			label: "○ off",
			summary: "memory store disabled via PI_SAWTOOTH_MEMORY_DISABLE=1",
		});
	} else {
		const slug = resolveProjectSlug(ctx.cwd, memHome);
		if (slug) {
			const mig = migrateLegacyProjectContinuity(ctx.cwd, projectDir, memHome);
			sst.memStore = {
				slug,
				mems: loadProjectAndGlobalMemories(slug.slug, memHome),
				stamp: computeMemoryStoreStamp(slug.slug, memHome),
				shownIds: new Set(),
				staleNotedIds: new Set(),
				notesSent: 0,
				consecutiveToolErrors: 0,
				struggleNotesSent: 0,
				durableWritesThisSession: 0,
				repoEditsThisSession: 0,
			};
			const stamp = readMemorySyncStamp(memHome);
			sst.memorySyncStateCache = stamp ? (stamp.ok ? "ok" : "error") : undefined;
			sst.memorySyncCountCache = 0;
			pollMemorySyncStampUi(sst, ctx, memHome, false);
			const syncLabel = sst.memorySyncStateCache === "error" ? "sync error" : sst.memorySyncStateCache === "ok" ? "sync ok" : "local";
			emitMemoryUi(sst, ctx, {
				kind: sst.memorySyncStateCache === "error" ? "sync_error" : "startup",
				label: sst.memorySyncStateCache === "error" ? "✗ sync" : "● ready",
				summary: `${slug.slug} · ${sst.memStore.mems.length} ${sst.memStore.mems.length === 1 ? "memory" : "memories"} · ${syncLabel}`,
				details: {
					home: memHome,
					identity: slug.how,
					...(stamp?.error ? { stderr: stamp.error } : {}),
					...(mig.ledgerMigrated > 0 || mig.handoffMigrated
						? { migrated: `facts=${mig.ledgerMigrated}, handoff=${mig.handoffMigrated ? 1 : 0}` }
						: {}),
				},
			});
			startSyncStampWatcher(sst, ctx, memHome);
			if (mig.ledgerMigrated > 0 || mig.handoffMigrated) {
				triggerBackgroundMemorySync("push", memHome);
			} else {
				triggerBackgroundMemorySync("pull", memHome);
			}
		} else if (isEphemeralWorkspace(ctx.cwd) && !isEphemeralWorkspace(memHome)) {
			// v6.28.4: ephemeral workspace — project memory suppressed; no store
			// writes, migration, or git sync. Local ledger/handoff still work.
			emitMemoryUi(sst, ctx, {
				kind: "disabled",
				label: "○ tmp",
				summary: "ephemeral workspace — project memory suppressed (PI_SAWTOOTH_ALLOW_TMP_MEMORY=1 to override)",
			});
		}
	}
	refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
	const handoff = sst.memStore ? readHandoffMemory(sst.memStore.mems, ctx.cwd) : readHandoffPacket(projectDir, ctx.cwd);
	if (
		handoff.found &&
		(handoff.ageMs ?? Number.POSITIVE_INFINITY) < 24 * 3600 * 1000 &&
		handoff.previousSessionId !== sessionId
	) {
		sst.handoffPending = true;
		const notice = `[m] handoff baton from ${handoff.previousSessionId ?? "prior session"} available via read_ref({id:"handoff"})`;
		m.queueNote(notice);
		if (ctx.hasUI) ctx.ui.notify(notice, "info");
	}
	if (sst.footerEnabled) installSawtoothFooter(sst, ctx);
});
pi.on("agent_end", (_event, ctx) => {
	sst.pagingEngine?.flushCheckpointIfDirty();
	sst.recordStore?.flushIfDirty();
	pollMemorySyncStampUi(sst, ctx);
	if (sst.manager) {
		try { attemptAutoFrameFold(sst, ctx, sst.manager); } catch { /* automation must never break a turn */ }
	}
});
pi.on("session_shutdown", (_event, ctx) => {
	stopSyncStampWatcher(sst);
	if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
	if (sst.manager && !isNativeBridge(sst.manager)) sst.manager.saveState();
	if (sst.pagingEngine) sst.pagingEngine.saveCheckpoint();
	if (sst.recordStore) sst.recordStore.flushIfDirty();
	if (sst.manager && sst.manager.meta.turn >= 2) {
		try { compileHandoffBaton(sst, ctx, sst.manager); } catch { /* shutdown must never throw */ }
		if (sst.memStore && sst.memStore.repoEditsThisSession >= 2 && sst.manager.meta.turn >= 4) {
			try {
				const active = sst.manager.getActiveEntries(ctx.model);
				let latestFold = "";
				for (let i = active.length - 1; i >= 0; i--) {
					if (isCondensedSummaryEntry(active[i]!)) {
						latestFold = sanitizeHandoffState(entryTextPreview(active[i]!).text, 8, 160);
						break;
					}
				}
				const repo = collectRepoSnapshot(ctx.cwd);
				const touchedFiles = Array.from(
					new Set([...sst.recentFilesWindow.flatMap((w) => w.files), ...sst.foldedPrefixFiles]),
				).slice(0, 6);
				saveMilestoneMemory(
					sst.memStore.slug.slug,
					sst.memStore.slug.name,
					{
						sessionId: ctx.sessionManager.getSessionId() || "session",
						title: `Milestone (${repo.branch ?? "session"}, ${sst.manager.meta.turn}t, ${sst.memStore.repoEditsThisSession} edits)`,
						summary: latestFold || `Completed ${sst.manager.meta.turn} turns with ${sst.memStore.repoEditsThisSession} file edit(s).`,
						files: touchedFiles,
						branch: repo.branch ?? undefined,
						gitHead: repo.head ?? undefined,
					},
					ctx.cwd,
				);
			} catch { /* shutdown must never throw */ }
		}
	}
	if (sst.memStore) {
		try { triggerBackgroundMemorySync("push"); } catch { /* shutdown must never throw */ }
	}
	sst.memStore = null;
	sst.manager = null;
	sst.pagingEngine = null;
	sst.pagingSessionDir = null;
	sst.recordStore = null;
	sst.recordStoreKey = null;
	sst.ledgerCountCache = 0;
	sst.ledgerStaleCountCache = 0;
	sst.handoffPending = false;
	sst.emergencySweepCount = 0;
	sst.activeFrame = null;
	sst.pendingFrame = null;
	sst.lastAutoFrameTurn = undefined;
	sst.lcpMeter.reset();
	resetGateState(sst);
});
pi.on("session_tree", (_event, ctx) => {
	resetGateState(sst);
	sst.lcpMeter.reset();
	sst.livelockMonitor.reset();
	sst.emergencySweepCount = 0;
	sst.lastAutoFrameTurn = undefined;
	sst.activeFrame = null;
	sst.pendingFrame = null;
	const m = ensureManager(sst, ctx);
	if (isNativeBridge(m)) {
		m.discardStaged();
		m.syncFromSession(ctx.sessionManager, ctx.model);
	} else {
		m.resetFromMessages(getBranchMessages(ctx));
	}
});
pi.on("model_select", (event) => {
	if (sst.manager) {
		recordModelSwitch(sst, sst.manager.meta.turn, isNativeBridge(sst.manager));
	} else {
		sst.justSwitchedModel = true;
		sst.accumulatedExcessRentTokens = 0;
		sst.prevWarmCtxTokens = 0;
		sst.observedHeadSnapshotCache = false;
		sst.observedBilledCacheWrite = false;
		sst.lastSoftBudgetTokens = null;
		sst.lastBudgetWindow = null;
	}
	sst.manager?.configure({ contextWindow: event.model.contextWindow });
	if (sst.manager && !isNativeBridge(sst.manager)) sst.manager.saveState();
});
pi.on("session_before_compact", (event) => {
	if (event.reason === "manual") return;
	return { cancel: true };
});
pi.on("session_compact", (_event, ctx) => {
	if (!sst.manager) return;
	resetGateState(sst);
	sst.lcpMeter.reset();
	const compactWin = sst.manager.meta.contextWindow ?? 0;
	sst.livelockMonitor.onCompactionEpoch({
		turn: sst.manager.meta.turn,
		tokensBefore: sst.manager.meta.contextEstimate ?? sst.manager.meta.lastContextTokens,
		softBudgetTokens: sst.lastSoftBudgetTokens ?? Math.round(compactWin * 0.15),
		contextWindow: compactWin,
	});
	if (isNativeBridge(sst.manager)) {
		sst.manager.discardStaged();
		sst.manager.syncFromSession(ctx.sessionManager, ctx.model);
		sst.manager.queueNote("[m] compacted; transcript resynced");
	} else {
		sst.manager.resetFromMessages(getBranchMessages(ctx));
		sst.manager.queueNote("[m] compacted; transcript resynced");
		sst.manager.saveState();
	}
});
pi.on("before_agent_start", (event, ctx) => {
	const m = ensureManager(sst, ctx);
	sst.livelockMonitor.recordUserPrompt();
	if (!event.systemPromptOptions) return;
	const prevSections = event.systemPromptOptions.sections ?? {};
	installCodemodeSectionCompactor(event.systemPromptOptions, {
		...prevSections,
		date: sst.sessionDate,
		transcript: buildTranscriptSection(m.transcriptPath),
	});
});
}
