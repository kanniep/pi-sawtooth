// Split from commands.ts: /footer command (meter footer install).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installSawtoothFooter } from "./footer-install.ts";

export function registerFooterCommands(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerCommand("footer", {
	description: "Toggle sawtooth footer (off restores stock pi footer)",
	handler: async (_args, ctx) => {
		sst.footerEnabled = !sst.footerEnabled;
		if (sst.footerEnabled) installSawtoothFooter(sst, ctx);
		else if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
		if (ctx.hasUI) ctx.ui.notify(sst.footerEnabled ? "Sawtooth footer enabled" : "Stock footer restored", "info");
	},
});
}
