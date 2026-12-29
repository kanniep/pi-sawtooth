import type { SawtoothState } from "./state.ts";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MEM_UI_ENTRY_TYPE, type MemoryUiEvent, shouldEmitMemoryUiEvent, singleLine } from "../memory-ui.ts";
import { computeMemoryStoreStamp, loadProjectAndGlobalMemories, memoryStoreHome } from "../memory-store.ts";
import { join } from "node:path";
import { statSync } from "node:fs";
import { getMemorySyncStatus, readMemorySyncStamp, triggerBackgroundMemorySync } from "../memory-sync.ts";

export function stopSyncStampWatcher(sst: SawtoothState): void {
	if (sst.syncStampWatcher) {
		try { sst.syncStampWatcher.close(); } catch { /* ignore */ }
		sst.syncStampWatcher = null;
	}
	if (sst.memFooterRefreshTimer) {
		clearTimeout(sst.memFooterRefreshTimer);
		sst.memFooterRefreshTimer = null;
	}
	sst.syncWatchCtx = null;
}

export function emitMemoryUi(sst: SawtoothState, ctx: ExtensionContext, event: Omit<MemoryUiEvent, "ts"> & { ts?: number }): void {
	if (!ctx.hasUI) return;
	const full: MemoryUiEvent = { ...event, ts: event.ts ?? Date.now() };
	if (!shouldEmitMemoryUiEvent(full, sst.memoryUiVerbosity)) return;
	try {
		sst.appendUiEntry?.(MEM_UI_ENTRY_TYPE, full);
	} catch {
		/* display-only hook must never fail a turn */
	}
}

export function pollMemorySyncStampUi(sst: SawtoothState, ctx: ExtensionContext, memHome = memoryStoreHome(), emitChanges = true): void {
	if (!sst.memStore) {
		sst.memorySyncStateCache = "off";
		sst.memorySyncCountCache = 0;
		return;
	}
	const stampPath = join(memHome, ".sync.stamp");
	let mtimeMs = -1;
	try {
		mtimeMs = statSync(stampPath).mtimeMs;
	} catch {
		return;
	}
	if (mtimeMs === sst.lastSeenSyncStampMtimeMs) return;
	sst.lastSeenSyncStampMtimeMs = mtimeMs;
	const stamp = readMemorySyncStamp(memHome);
	if (!stamp) return;
	const isNew = sst.lastSeenSyncStampTs >= 0 && stamp.ts > sst.lastSeenSyncStampTs;
	sst.lastSeenSyncStampTs = stamp.ts;
	if (!stamp.ok) {
		sst.memorySyncStateCache = "error";
		sst.memorySyncCountCache = 0;
		if (emitChanges && isNew) {
			emitMemoryUi(sst, ctx, {
				kind: "sync_error",
				label: "✗ sync",
				summary: stamp.error ? singleLine(stamp.error, 110) : "background git sync failed",
				details: {
					mode: stamp.mode ?? "bg",
					...(stamp.error ? { stderr: stamp.error } : {}),
						hint: "run /memory sync to retry",
				},
			});
		}
		return;
	}
	sst.memorySyncStateCache = "ok";
	sst.memorySyncCountCache = 0;
	if (emitChanges && isNew) {
		const n = stamp.committed ?? 0;
			const fileWord = `${n} ${n === 1 ? "file" : "files"}`;
		const isBgSync = (stamp.mode ?? "bg") === "bg";
		if (stamp.pushed) {
			emitMemoryUi(sst, ctx, {
				kind: "sync",
				label: "↻ pushed",
					summary: n > 0 ? `${fileWord} → origin` : "up to date → origin",
				details: { mode: stamp.mode ?? "bg", ...(stamp.pulled ? { pulled: "yes" } : {}) },
				verboseOnly: isBgSync,
			});
		} else if (stamp.pulled) {
			emitMemoryUi(sst, ctx, {
					kind: "sync",
				label: "↻ pulled",
					summary: n > 0 ? `updates (+${fileWord} local)` : "updates ← origin",
				details: { mode: stamp.mode ?? "bg" },
				verboseOnly: isBgSync,
			});
		} else if (n > 0) {
			emitMemoryUi(sst, ctx, {
				kind: "sync",
					label: "↻ sync",
					summary: `saved ${fileWord} locally`,
				details: { mode: stamp.mode ?? "bg" },
				verboseOnly: isBgSync,
				});
		} else if (stamp.mode === "pull") {
				emitMemoryUi(sst, ctx, {
				kind: "sync",
					label: "↻ pull",
				summary: "up to date",
				verboseOnly: true,
			});
		}
	}
}

export function refreshMemStoreIfChanged(sst: SawtoothState, force = false): void {
	if (!sst.memStore) return;
	const nextStamp = computeMemoryStoreStamp(sst.memStore.slug.slug);
	if (force || nextStamp !== sst.memStore.stamp) {
		const externalChange = !force && nextStamp !== sst.memStore.stamp;
		sst.memStore.mems = loadProjectAndGlobalMemories(sst.memStore.slug.slug);
		sst.memStore.stamp = computeMemoryStoreStamp(sst.memStore.slug.slug);
		if (externalChange && Date.now() - sst.lastExternalMemSyncAt >= 30_000) {
			try {
				const st = getMemorySyncStatus();
				if (st.gitInitialized && st.dirtyCount > 0) {
					sst.lastExternalMemSyncAt = Date.now();
					sst.memorySyncStateCache = "dirty";
					sst.memorySyncCountCache = st.dirtyCount;
					triggerBackgroundMemorySync("push");
				}
			} catch {
				/* best effort */
			}
		}
	}
}
