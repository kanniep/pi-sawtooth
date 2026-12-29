import type { SawtoothState } from "./state.ts";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SawtoothBackend } from "./state.ts";
import { collectRepoSnapshot, sanitizeHandoffState, truncateHandoffLine, verifyLedgerEntry, writeHandoffPacket } from "../project-ledger.ts";
import { entryTextPreview, isCondensedSummaryEntry } from "../planner.ts";
import { saveHandoffMemory } from "../memory-store.ts";
import { triggerBackgroundMemorySync } from "../memory-sync.ts";
import { ensureRecordStore, indexActiveDeltaEntries, loadMergedLedgerEntries } from "./ledger-store.ts";
import { emitMemoryUi, refreshMemStoreIfChanged } from "./memory-sync.ts";

export function compileHandoffBaton(sst: SawtoothState, ctx: ExtensionContext, m: SawtoothBackend, nextStep?: string): string {
	indexActiveDeltaEntries(sst, ctx, m, true);
	const { store, projectDir, sessionId } = ensureRecordStore(sst, ctx);
	store.flushIfDirty();
	sst.pagingEngine?.flushCheckpointIfDirty();
	const entries = loadMergedLedgerEntries(sst, ctx.cwd, projectDir);
	const musts = entries.filter((e) => e.kind === "MUST");
	const deadEnds = entries.filter(
		(e) => e.kind === "DEAD_END" && verifyLedgerEntry(e, ctx.cwd).status === "VERIFIED-CURRENT",
	);
	const active = m.getActiveEntries(ctx.model);
	let latestSummaryIdx = -1;
	for (let i = active.length - 1; i >= 0; i--) {
		if (isCondensedSummaryEntry(active[i]!)) {
			latestSummaryIdx = i;
			break;
		}
	}
	const latestSummary = latestSummaryIdx >= 0 ? active[latestSummaryIdx] : undefined;
	const state =
		latestSummary != null
			? sanitizeHandoffState(entryTextPreview(latestSummary).text, 10, 160)
				: `Active entries: ${active.length}; turns: ${m.meta.turn}; folds: ${m.meta.transcriptEdits}`;
	const tailSlice = latestSummaryIdx >= 0 ? active.slice(latestSummaryIdx + 1) : active;
	const recentActivity: string[] = [];
	for (const entry of tailSlice) {
		const role = entry.record.role;
		if (role !== "user" && role !== "assistant") continue;
		if (isCondensedSummaryEntry(entry)) continue;
		const rawText = entryTextPreview(entry).text;
		const cleanedLines = rawText
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0 && !l.startsWith("[m] t") && !l.startsWith("[sawtooth"));
		if (cleanedLines.length === 0) continue;
		const firstLine = cleanedLines[0]!;
		if (role === "user" && /^\/(?:handoff|memory\s+handoff)\b/i.test(firstLine)) continue;
		const snippet = truncateHandoffLine(cleanedLines.slice(0, 2).join(" "), 140);
		if (snippet) recentActivity.push(`[${role} #${entry.id}] ${snippet}`);
	}
	const repo = collectRepoSnapshot(ctx.cwd);
	const packetInput = {
		sessionId,
		createdAt: new Date().toISOString().slice(0, 19) + "Z",
		repo,
		musts,
		state,
		stateIsPriorFold: latestSummary != null && recentActivity.length > 0,
		recentActivity: recentActivity.slice(-6),
		deadEnds,
		nextStep,
	};
	if (sst.memStore) {
		const saved = saveHandoffMemory(sst.memStore.slug.slug, sst.memStore.slug.name, packetInput, ctx.cwd);
		refreshMemStoreIfChanged(sst, true);
		sst.memorySyncStateCache = "dirty";
		triggerBackgroundMemorySync("push");
			emitMemoryUi(sst, ctx, {
			kind: "handoff",
				label: saved.outcome === "saved" ? "↑ handoff" : "= dup",
			summary: "saved session baton",
			details: { ...(saved.path ? { path: saved.path } : {}), ...(saved.archived.length > 0 ? { archived: saved.archived.join(", ") } : {}) },
			});
			return saved.path ?? `memory:${sst.memStore.slug.slug}/${saved.id}`;
	}
	return writeHandoffPacket(projectDir, packetInput);
}
