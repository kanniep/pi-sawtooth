// ---- Tool-Call Path Extraction & Path-First 0-Turn Fault-In ---- //

import {
	join
} from "node:path";
import {
	normalizeRepoRelPath
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	selectWithMmr
} from "./diversity.ts";
import {
	type MemoryVerifyStatus,
	verifyMemory,
	sanitizeMemoryLine,
	sanitizeMemorySnippet
} from "./provenance.ts";
import {
	normTitle
} from "./slots.ts";
import {
	type MemoryUsageEntry,
	loadMemoryUsage,
	recordMemoryImpression,
	computeUtilityFactor
} from "./usage.ts";

export function extractTouchedPathsFromToolCall(toolName: string, input: unknown): string[] {
	const inp = input as { path?: unknown; code?: unknown } | null | undefined;
	if ((toolName === "read" || toolName === "edit" || toolName === "write") && typeof inp?.path === "string") {
		const p = inp.path.trim();
		return p ? [p] : [];
	}
	if (toolName !== "codemode" || typeof inp?.code !== "string") return [];
	const code = inp.code;
	const seen = new Set<string>();
	const callRe = /\btools\.(?:read|edit|write)\s*\(/g;
	let cm: RegExpExecArray | null;
	while ((cm = callRe.exec(code)) !== null) {
		const openIdx = cm.index + cm[0].length - 1;
		let depth = 0;
		let quote: string | null = null;
		let esc = false;
		let endIdx = Math.min(code.length, openIdx + 8192);
		for (let i = openIdx; i < endIdx; i++) {
			const ch = code[i]!;
			if (quote) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === quote) quote = null;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					endIdx = i + 1;
					break;
				}
			}
		}
		const argSlice = code.slice(openIdx, endIdx);
		for (const pm of argSlice.matchAll(/\bpath\s*:\s*(?:"([^"\\\n]+)"|'([^'\\\n]+)'|`([^`\$\\\n]+)`)/g)) {
			const val = (pm[1] ?? pm[2] ?? pm[3] ?? "").trim();
			if (val) seen.add(val);
		}
	}
	return [...seen];
}

export function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mentionsRepoPath(text: string, relPath: string): boolean {
	if (!relPath || relPath.length < 3) return false;
	const re = new RegExp("(^|[\\s\"'`(\\[,:])" + escapeRegex(relPath) + "($|[\\s\"'`)\\],:;#])");
	return re.test(text);
}

export function extractFaultInRationale(mem: MemoryEntry): { line: string; hasDeepDetails: boolean } {
	const rawLines = mem.body.split("\n").map((l) => l.trim()).filter(Boolean);
	const hasDeepDetails =
		mem.body.includes("## Details") ||
		rawLines.length > 4 ||
		mem.body.trim().length > 260;

	const findField = (prefix: string): string | undefined =>
		rawLines.find((l) => l.toLowerCase().startsWith(prefix));

	// Prefer high-signal rationale over duplicating the title ("choice:"/"tried:" often mirror title).
	let chosen = "";
	if (mem.title.startsWith("DECISION:")) {
		chosen = findField("why:") ?? findField("choice:") ?? rawLines[0] ?? "";
	} else if (mem.title.startsWith("DEAD_END:")) {
		const fb = findField("failed_because:");
		const rev = findField("revisit_only_if:");
		chosen = fb && rev ? fb + " | " + rev : (fb ?? findField("tried:") ?? rawLines[0] ?? "");
	} else if (mem.title.startsWith("MUST:")) {
		chosen = findField("quote:") ?? rawLines[0] ?? "";
	} else {
		const normT = normTitle(mem.title);
		chosen = rawLines.find((l) => normTitle(l) !== normT && !l.startsWith("## ")) ?? rawLines[0] ?? "";
	}
	return { line: sanitizeMemoryLine(chosen, 140), hasDeepDetails };
}

function faultInPriorityScore(
	mem: MemoryEntry,
	status: MemoryVerifyStatus,
	hasSymbolAnchor: boolean,
	usageEntry: MemoryUsageEntry | undefined,
	nowMs: number,
): number {
	let score =
		status === "VERIFIED-CURRENT" ? 30 : status === "MODIFIED-SYMBOL-PRESENT" ? 22 : 8;
	if (mem.title.startsWith("MUST:")) score += 52;
	else if (mem.title.startsWith("DEAD_END:")) score += 15;
	else if (mem.title.startsWith("DECISION:")) score += 12;
	else score += 10;
	if (hasSymbolAnchor) score += 8;
	const ageDays = Math.max(0, (nowMs - mem.created) / 86_400_000);
	score += 4.0 / (1.0 + ageDays / 90.0);
	// AMIE utility factor: boosts opened facts, gently damps repeatedly ignored impressions (floor 0.55x).
	return score * computeUtilityFactor(usageEntry);
}

interface PathIndexedEntry {
	mem: MemoryEntry;
	hasSymbolAnchor: boolean;
	symbol?: string;
}

interface PathMemoryIndex {
	byPath: Map<string, PathIndexedEntry[]>;
	unanchored: MemoryEntry[];
}

/** v6.2 WeakMap path index: turns O(N) fault-in and stale-on-touch lookups into O(matches) (~30-50x faster at N=5k). */
const pathIndexCache = new WeakMap<readonly MemoryEntry[], Map<string, PathMemoryIndex>>();

export function getPathMemoryIndex(mems: readonly MemoryEntry[], cwd: string): PathMemoryIndex {
	let byCwd = pathIndexCache.get(mems);
	if (!byCwd) {
		byCwd = new Map();
		pathIndexCache.set(mems, byCwd);
	}
	const hit = byCwd.get(cwd);
	if (hit) return hit;

	const byPath = new Map<string, PathIndexedEntry[]>();
	const unanchored: MemoryEntry[] = [];
	for (const mem of mems) {
		if (mem.type === "session" && mem.tags.includes("handoff")) continue;
		if (mem.prov && mem.prov.length > 0) {
			const perFileSym = new Map<string, { hasSym: boolean; sym?: string }>();
			for (const p of mem.prov) {
				const at = p.lastIndexOf("@");
				const spec = at > 0 ? p.slice(0, at) : p;
				const h = spec.indexOf("#");
				const rel = normalizeRepoRelPath(cwd, h >= 0 ? spec.slice(0, h) : spec);
				if (!rel) continue;
				const sym = h >= 0 ? spec.slice(h + 1) : undefined;
				const prev = perFileSym.get(rel);
				if (!prev || (sym && !prev.hasSym)) perFileSym.set(rel, { hasSym: Boolean(sym), sym });
			}
			for (const [rel, info] of perFileSym) {
				const list = byPath.get(rel);
				const item: PathIndexedEntry = { mem, hasSymbolAnchor: info.hasSym, symbol: info.sym };
				if (list) list.push(item);
				else byPath.set(rel, [item]);
			}
		} else {
			unanchored.push(mem);
		}
	}
	const idx: PathMemoryIndex = { byPath, unanchored };
	byCwd.set(cwd, idx);
	return idx;
}

export function memoryFaultIn(
	mems: readonly MemoryEntry[],
	cwd: string,
	filePaths: string[],
	shownIds: Set<string>,
	maxNotes = 2,
	opts?: { home?: string; trackUsage?: boolean; diversityPenalty?: number },
): string[] {
	const wanted = new Set(filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean));
	if (wanted.size === 0 || maxNotes <= 0) return [];
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);
	const idx = getPathMemoryIndex(mems, cwd);

	const ranked: Array<{ mem: MemoryEntry; status: MemoryVerifyStatus; score: number }> = [];
	const seenMem = new Set<string>();

	for (const rel of wanted) {
		const hits = idx.byPath.get(rel);
		if (!hits) continue;
		for (const entry of hits) {
			const { mem, hasSymbolAnchor } = entry;
			if (shownIds.has(mem.id) || seenMem.has(mem.id)) continue;
			seenMem.add(mem.id);
			const status = verifyMemory(mem, cwd);
			if (status === "STALE") continue;
			const score = faultInPriorityScore(mem, status, hasSymbolAnchor, usage[mem.id], nowMs);
			ranked.push({ mem, status, score });
		}
	}

	for (const mem of idx.unanchored) {
		if (shownIds.has(mem.id) || seenMem.has(mem.id)) continue;
		const haystack = mem.title + "\n" + mem.body;
		let matched = false;
		for (const rel of wanted) {
			if (mentionsRepoPath(haystack, rel)) {
				matched = true;
				break;
			}
		}
		if (!matched) continue;
		seenMem.add(mem.id);
		const score = faultInPriorityScore(mem, "UNVERIFIED", false, usage[mem.id], nowMs);
		ranked.push({ mem, status: "UNVERIFIED", score });
	}

	if (ranked.length === 0) return [];
	ranked.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	const selected = selectWithMmr(ranked, maxNotes, opts?.diversityPenalty ?? 0.55);

	const notes: string[] = [];
	const surfacedIds: string[] = [];
	for (const cand of selected) {
		const { mem, status } = cand;
		const scopePart = mem.scope ? " scope:" + sanitizeMemoryLine(mem.scope, 24) : "";
		const tag =
			status === "VERIFIED-CURRENT"
				? "[mem" + scopePart + "]"
				: status === "MODIFIED-SYMBOL-PRESENT"
					? "[mem ~sym" + scopePart + "]"
					: "[mem unverified" + scopePart + "]";
		const { line, hasDeepDetails } = extractFaultInRationale(mem);
		const deepHint = hasDeepDetails ? ` · read_ref("mem:${mem.id}")` : ` (id ${mem.id})`;
		notes.push(tag + " " + sanitizeMemoryLine(mem.title, 80) + (line ? " — " + line : "") + deepHint);
		shownIds.add(mem.id);
		surfacedIds.push(mem.id);
	}

	if (opts?.trackUsage && surfacedIds.length > 0) {
		// Record passive L1 impression (AMIE): does NOT inflate explicit opened/hits utility.
		recordMemoryImpression(surfacedIds, opts.home);
	}
	return notes;
}

export function buildRecallBlock(
	mems: readonly MemoryEntry[],
	cwd: string,
	opts?: { budgetChars?: number; maxSessions?: number },
): string {
	const budget = Math.max(400, opts?.budgetChars ?? 4000);
	const maxSessions = Math.max(0, opts?.maxSessions ?? 2);
	const facts = mems
		.filter((m) => m.type === "fact")
		.map((m) => ({ m, st: verifyMemory(m, cwd) }))
		.filter((x) => x.st !== "STALE");
	const sessions = mems.filter((m) => m.type === "session").slice(0, maxSessions);

	const out: string[] = [];
	let used = 0;
	const push = (block: string): boolean => {
		if (used + block.length + 2 > budget) return false;
		out.push(block);
		used += block.length + 2;
		return true;
	};

	if (facts.length > 0) {
		push("## Durable Facts");
		for (const { m, st } of facts) {
			const badge = st === "VERIFIED-CURRENT" ? "VERIFIED" : st === "MODIFIED-SYMBOL-PRESENT" ? "~sym" : "unverified";
			const snippet = sanitizeMemorySnippet(m.body, 2).replace(/\n/g, " | ");
			if (!push("- [" + badge + "] " + sanitizeMemoryLine(m.title, 90) + " (" + m.id + "): " + snippet)) break;
		}
	}
	if (sessions.length > 0) {
		push("\n## Recent Sessions");
		for (const s of sessions) {
			const snippet = sanitizeMemorySnippet(s.body, 4);
			if (!push("### " + sanitizeMemoryLine(s.title, 80) + " (" + s.createdRaw.slice(0, 10) + ", " + s.id + ")\n" + snippet)) break;
		}
	}
	return out.join("\n").trim();
}

