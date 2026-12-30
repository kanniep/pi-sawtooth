// Split from commands.ts: /handoff command (compile + write handoff baton).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { compileHandoffBaton } from "./handoff.ts";

export function registerHandoffCommands(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerCommand("handoff", {
	description: "Compile <=40-line repo-verified handoff baton into memory store (also written automatically on shutdown)",
	handler: async (args, ctx) => {
		const m = ensureManager(sst, ctx);
		const handoffPath = compileHandoffBaton(sst, ctx, m, args.trim() || undefined);
		sst.resetAdvised = false;
		if (ctx.hasUI) ctx.ui.notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`, "info");
	},
});
}
