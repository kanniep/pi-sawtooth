// Split from commands.ts: command registration facade — each command domain lives in its own module.
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SawtoothState } from "./state.ts";
import { registerHandoffCommands } from "./commands-handoff.ts";
import { registerLedgerCommands } from "./commands-ledger.ts";
import { registerMemoryCommands } from "./commands-memory.ts";
import { registerFrameCommands } from "./commands-frame.ts";
import { registerFooterCommands } from "./commands-footer.ts";
import { registerTranscriptCommands } from "./commands-transcript.ts";

export function registerCommands(pi: ExtensionAPI, sst: SawtoothState): void {
	registerHandoffCommands(pi, sst);
	registerLedgerCommands(pi, sst);
	registerMemoryCommands(pi, sst);
	registerFrameCommands(pi, sst);
	registerFooterCommands(pi, sst);
	registerTranscriptCommands(pi, sst);
}
