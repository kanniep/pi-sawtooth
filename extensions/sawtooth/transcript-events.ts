// Split from transcript-events.ts: transcript event registration facade — tool_result and tool_call live in their own modules.
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SawtoothState } from "./state.ts";
import { registerToolResultEvents } from "./transcript-events-result.ts";
import { registerToolCallEvents } from "./transcript-events-call.ts";

export function registerTranscriptEvents(pi: ExtensionAPI, sst: SawtoothState): void {
	registerToolResultEvents(pi, sst);
	registerToolCallEvents(pi, sst);
}
