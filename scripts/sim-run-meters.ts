import { SessionManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";

export const ARTIFACT_PATH_RE = /(?:^|[\s"'(\[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|py|rs|go|json|toml|md|yaml|yml))/g;


export const ARTIFACT_SYM_RE = /\b(?:function|class|interface|struct|enum|fn|def)\s+([A-Za-z_][A-Za-z0-9_]{3,})\b/g;



export function extractArtifacts(text: string, maxCount = 6): string[] {
	const found = new Set<string>();
	for (const m of text.matchAll(ARTIFACT_PATH_RE)) {
		const parts = m[1]!.split("/");
		found.add(parts[parts.length - 1]!);
		if (found.size >= maxCount) return [...found];
	}
	for (const m of text.matchAll(ARTIFACT_SYM_RE)) {
		found.add(m[1]!);
		if (found.size >= maxCount) return [...found];
	}
	return [...found];
}

// ---- Simulated Agent Policies (Closed-Loop on [m] Trailers Only) ---- //



export interface ParsedMeterSignal {
	overSoft: boolean;
	gateActive: boolean;
	opportunistic: boolean;
	coldCacheOpp: boolean;
	suggestedArgs: Record<string, unknown> | null;
	hotTailStartId: number | null;
	bulkyOutlierIds: Array<{ id: number; tokEst: number }>;
	rawTail: string;
}



export function parseSuggestedCallFromMeter(text: string): {
	signal: ParsedMeterSignal;
	parseError?: string;
} {
	const idx = text.lastIndexOf("[m] t");
	const tail = idx >= 0 ? text.slice(idx) : text;
	const overSoft = /\[m\] (?:OVER \d+(?:\.\d+)?%|SKI-RENTAL)/.test(tail);
	const gateActive = tail.includes("[m] CURATE GATE");
	const opportunistic = tail.includes("[m] opportunistic");
	const coldCacheOpp = tail.includes("cold-cache free-fold window");

	const htMatch = /hot tail >=#(\d+)/.exec(tail);
	const hotTailStartId = htMatch ? Number(htMatch[1]) : null;
	const bulkyOutlierIds: Array<{ id: number; tokEst: number }> = [];
	for (const m of tail.matchAll(/#(\d+)\(~([\d.]+)k\)/g)) {
		bulkyOutlierIds.push({ id: Number(m[1]), tokEst: Math.round(parseFloat(m[2]!) * 1_000) });
	}

	const base: ParsedMeterSignal = {
		overSoft, gateActive, opportunistic, coldCacheOpp,
		suggestedArgs: null, hotTailStartId, bulkyOutlierIds, rawTail: tail,
	};

	const callIdx = tail.lastIndexOf("compact_context(");
	if (callIdx < 0) return { signal: base };

	const startBrace = tail.indexOf("{", callIdx);
	if (startBrace < 0) {
		return { signal: base, parseError: "missing '{' in compact_context(...) suggestion: " + tail.slice(callIdx, callIdx + 120) };
	}
	let depth = 0;
	let inStr = false;
	let esc = false;
	let endBrace = -1;
	for (let i = startBrace; i < tail.length; i++) {
		const ch = tail[i]!;
		if (esc) { esc = false; continue; }
		if (ch === "\\") { esc = true; continue; }
		if (ch === '"') { inStr = !inStr; continue; }
		if (!inStr) {
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) { endBrace = i; break; }
			}
		}
	}
	if (endBrace < 0) {
		return { signal: base, parseError: "unbalanced braces in suggestedCallArg: " + tail.slice(startBrace, startBrace + 120) };
	}

	const objLiteral = tail.slice(startBrace, endBrace + 1);
	const jsonReady = objLiteral.replace(/([{,]\s*)(replaces|edits|summary|recall|grep|maxChars)\s*:/g, '$1"$2":');
	try {
		const parsed = JSON.parse(jsonReady) as Record<string, unknown>;
		return { signal: { ...base, suggestedArgs: parsed } };
	} catch (err) {
		return { signal: base, parseError: "JSON parse failed on '" + jsonReady + "': " + String(err) };
	}
}



export function isPureStubArgs(args: Record<string, unknown>): boolean {
	const rep = args.replaces as [number, number] | undefined;
	if (rep && rep[0] === rep[1] && !args.summary) return true;
	if (Array.isArray(args.edits)) {
		const edits = args.edits as Array<{ replaces?: [number, number]; summary?: string }>;
		return edits.length > 0 && edits.every((e) => e.replaces && e.replaces[0] === e.replaces[1] && !e.summary);
	}
	return false;
}



export function hydrateSummaryPlaceholders(args: Record<string, unknown>, turn: number): Record<string, unknown> {
	const clone = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
	const synthSummary = (span: unknown) =>
		"[Condensed " + JSON.stringify(span) + " @ t" + turn + "] Paths: src/core.ts, src/api.ts, extensions/session-bridge.ts. " +
		"Symbols: NativeSessionBridge, buildSessionProjection, validateWire. Decisions: validated schema & cache invariants; " +
		"Tier 0 stubs preserve toolCallId pairing. Verified: tsc --noEmit exit 0, 43/43 tests green. Next: continue implementation.";
	if (clone.summary === "...") clone.summary = synthSummary(clone.replaces);
	if (Array.isArray(clone.edits)) {
		for (const item of clone.edits as Array<Record<string, unknown>>) {
			if (item.summary === "...") item.summary = synthSummary(item.replaces);
		}
	}
	return clone;
}

// ---- Workload Event Stream & Telemetry ---- //



export function applyDraftsToSessionManager(sm: SessionManager, drafts: readonly SessionBoundaryDraft[], estTokensBefore: number): void {
	for (const draft of drafts) {
		switch (draft.type) {
			case "custom":
				sm.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				sm.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
				break;
			case "context_edit":
				sm.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction":
				sm.appendCompaction(draft.summary, draft.firstKeptEntryId, estTokensBefore, draft.details, true, draft.usage);
				break;
		}
	}
}



export interface TrackedArtifact {
	key: string;
	snippet: string;
	entryId: number;
	turn: number;
	lastRefetch: number;
}



