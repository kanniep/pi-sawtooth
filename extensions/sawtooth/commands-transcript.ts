// Split from commands.ts: /transcript command (status/edit/revert/reset) + editCheckApplied helper.
import { EDIT_ENTRY_TYPE, REVERT_ENTRY_TYPE, type SawtoothState, isNativeBridge } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager, getBranchMessages } from "./backend.ts";
import { recordSuccessfulCuration, resetGateState } from "./gates.ts";
import { OVER_BUDGET_GRACE_TURNS } from "../economics.ts";
import { type TranscriptEditEvent, type TranscriptRevertEvent, formatFullMeterLine, formatMeterWithFill } from "../meter.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

function editCheckApplied(applied: TranscriptEditEvent): TranscriptEditEvent {
	return applied;
}

export function registerTranscriptCommands(pi: ExtensionAPI, sst: SawtoothState): void {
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
						`Model meter: ${formatMeterWithFill(m.meta, { idSpan, turnsOverSoftBudget: sst.turnsOverSoftBudget, unverifiedEdits: sst.livelockMonitor.hasUnverifiedEdits(), consecutiveSameError: sst.livelockMonitor.getConsecutiveSameError() })}`,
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
