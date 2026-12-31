// Shared real-trace loader for Tier-1 counterfactual replays ($0, immutable fixtures).
// Extracted verbatim from replay-lazysweep.ts so multiple replay harnesses share one
// parser (no drift). Behavior-preserving: identical turn segmentation + outputTokens rule.
import { readFileSync } from "node:fs";
import type { PagingMessageLike } from "../extensions/v4-paging.ts";

export interface ReplayTurn {
	messages: PagingMessageLike[];
	toolInputs: Record<string, Record<string, unknown>>;
	outputTokens: number;
}

export const REAL_HINDCAST_FIXTURE = "test/fixtures/hindcast-real-v3.jsonl";

export function loadRealHindcastTurns(fixturePath: string): ReplayTurn[] {
	const raw = readFileSync(fixturePath, "utf8").split("\n").filter(Boolean);
	const turns: ReplayTurn[] = [];
	let cur: PagingMessageLike[] = [];
	let curInputs: Record<string, Record<string, unknown>> = {};
	const callArgsById = new Map<string, Record<string, unknown>>();
	let toolSeq = 0;
	for (const line of raw) {
		let rec: Record<string, unknown>;
		try {
			rec = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (rec.type !== "message" || !rec.message || typeof rec.message !== "object") continue;
		const m = rec.message as Record<string, unknown>;
		const role = typeof m.role === "string" ? m.role : "";
		if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
		if (role === "assistant" && Array.isArray(m.content)) {
			for (const blk of m.content as Array<Record<string, unknown>>) {
				if (blk && blk.type === "toolCall" && typeof blk.id === "string") {
					const args = blk.arguments && typeof blk.arguments === "object" ? (blk.arguments as Record<string, unknown>) : { callId: blk.id };
					callArgsById.set(blk.id, args);
				}
			}
		}
		const tcId = typeof m.toolCallId === "string" ? m.toolCallId : role === "toolResult" ? `real_tc_${++toolSeq}` : undefined;
		const msg: PagingMessageLike = {
			role,
			content: m.content,
			toolCallId: tcId,
			toolName: typeof m.toolName === "string" ? m.toolName : role === "toolResult" ? "tool" : undefined,
			isError: m.isError === true,
		};
		if (tcId) curInputs[tcId] = callArgsById.get(tcId) ?? { path: `call_${tcId}` };
		cur.push(msg);
		if (role === "assistant") {
			const usage = (m.usage ?? {}) as { output?: number };
			turns.push({ messages: cur, toolInputs: curInputs, outputTokens: Math.max(200, usage.output ?? 600) });
			cur = [];
			curInputs = {};
		}
	}
	if (cur.length > 0 && turns.length > 0) {
		turns[turns.length - 1]!.messages.push(...cur);
	}
	return turns;
}
