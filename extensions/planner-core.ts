// Split from planner.ts: entry text preview, hot-tail safe cutoff, shared break-even const.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { IMAGE_TOKENS_EST, type ActiveEntry } from "./transcript.ts";

const PROTECTED_TAIL_CHARS = 32_000; // ~8k tokens Hot Tail — lowers post-fold landing floor P (~40k -> ~22-26k)
const MIN_PROTECTED_TAIL_ENTRIES = 6;
export const MAX_TAIL_SURGICAL_BREAKEVEN_TURNS = 15; // Yang et al. Eq. 2: R* <= 15 turns

export function entryTextPreview(entry: ActiveEntry): { text: string; chars: number } {
	const raw = entry.record.content;
	if (typeof raw === "string") return { text: raw, chars: raw.length };
	if (Array.isArray(raw)) {
		const parts: string[] = [];
		let chars = 0;
		for (const b of raw) {
			if (typeof b === "string") {
				parts.push(b);
				chars += b.length;
			} else if (b && typeof b === "object") {
				const obj = b as Record<string, unknown>;
				if (obj.type === "image") {
					// Match transcript.ts IMAGE_TOKENS_EST (1,500 tok ≈ 6,000 chars); never count raw base64 bytes.
					chars += IMAGE_TOKENS_EST * 4;
				} else if (typeof obj.text === "string") {
					parts.push(obj.text);
					chars += obj.text.length;
				} else {
					chars += JSON.stringify(obj).length;
				}
			}
		}
		return { text: parts.join(" "), chars };
	}
	const s = raw == null ? "" : JSON.stringify(raw);
	return { text: s, chars: s.length };
}
export function snapCutoffBackward(entries: ActiveEntry[], idx: number): number {
	let cutIdx = idx;
	while (cutIdx > 0 && entries[cutIdx]!.message.role === "toolResult") {
		cutIdx -= 1;
	}
	if (cutIdx > 0 && entries[cutIdx]!.message.role === "assistant") {
		const hasCall = (entries[cutIdx]!.message as AssistantMessage).content.some((b) => b.type === "toolCall");
		if (hasCall) cutIdx -= 1;
	}
	return cutIdx;
}

/**
 * Compute the highest index in entries eligible for curation, protecting
 * both >=MIN_PROTECTED_TAIL_ENTRIES recent entries and ~24k tokens of active
 * Hot Tail (capped at 45% of total chars so smaller contexts still expose a prefix).
 */
export function computeSafeCutoffIndex(entries: ActiveEntry[]): number {
	if (entries.length <= 3) return -1;
	const entryChars = entries.map((e) => entryTextPreview(e).chars);
	const totalChars = entryChars.reduce((a, b) => a + b, 0);
	const targetTailChars = Math.min(PROTECTED_TAIL_CHARS, Math.floor(totalChars * 0.45));

	const maxCutIdx = entries.length > 8 ? entries.length - (MIN_PROTECTED_TAIL_ENTRIES + 1) : entries.length - 3;
	let tailChars = 0;
	for (let i = entries.length - 1; i > maxCutIdx; i--) {
		tailChars += entryChars[i]!;
	}
	let cutIdx = maxCutIdx;
	while (cutIdx > 1 && tailChars < targetTailChars) {
		tailChars += entryChars[cutIdx]!;
		cutIdx -= 1;
	}
	return snapCutoffBackward(entries, cutIdx);
}

export function computeSafeCutoffId(entries: ActiveEntry[]): number | null {
	const idx = computeSafeCutoffIndex(entries);
	return idx >= 0 ? entries[idx]!.id : null;
}
