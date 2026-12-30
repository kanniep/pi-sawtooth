// Split from context-events.ts: context event registration facade — context and turn_end live in their own modules.
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SawtoothState } from "./state.ts";
import { registerMeterEvents } from "./context-events-meter.ts";
import { registerTurnEndEvents } from "./context-events-turn-end.ts";

export function registerContextEvents(pi: ExtensionAPI, sst: SawtoothState): void {
	registerMeterEvents(pi, sst);
	registerTurnEndEvents(pi, sst);
}
