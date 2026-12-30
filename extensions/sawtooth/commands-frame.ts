// Split from commands.ts: /frame command (scoped-frame fold + cancel/return).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { decideFrameFold } from "../planner.ts";
import { recordSuccessfulCuration } from "./gates.ts";

export function registerFrameCommands(pi: ExtensionAPI, sst: SawtoothState): void {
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
}
