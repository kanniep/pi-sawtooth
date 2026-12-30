// Split from commands.ts: /ledger command (project ledger search/verify).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureRecordStore, loadMergedLedgerEntries, refreshLedgerFooterCache } from "./ledger-store.ts";
import { resolveLedgerPath, searchLedgerEntries, verifyLedgerEntry } from "../project-ledger.ts";

export function registerLedgerCommands(pi: ExtensionAPI, sst: SawtoothState): void {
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
}
