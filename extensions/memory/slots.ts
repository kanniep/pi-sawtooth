// ---- Slot Matching, Contradiction Radar & Loading ---- //

import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync
} from "node:fs";
import {
	join
} from "node:path";
import {
	type MemoryEntry,
	parseMemory
} from "./codec.ts";
import {
	memoryStoreHome,
	memoryBaseStoreHome
} from "./env.ts";
import {
	findSlugsBySuffix
} from "./identity.ts";
import {
	stemAscii
} from "./search.ts";

export function normTitle(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ").trim();
}

export function extractProvAnchors(prov?: readonly string[]): string[] {
	if (!prov || prov.length === 0) return [];
	return prov
		.map((p) => {
			const at = p.lastIndexOf("@");
			return at > 0 ? p.slice(0, at) : p;
		})
		.filter(Boolean)
		.sort();
}

export const SLOT_STOPWORDS = new Set([
	"decision", "must", "dead", "end", "use", "using", "keep", "always", "never",
	"for", "the", "and", "with", "from", "into", "that", "this", "when", "only",
	"via", "per", "not", "all", "are", "was", "has", "have", "instead",
]);

function significantTitleTokens(title: string, excludeTokens?: ReadonlySet<string>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string): void => {
		const w = /^[a-z]+$/.test(raw) ? stemAscii(raw) : raw;
		if ((w.length < 2 && !/[^\x00-\x7f]/.test(w)) || SLOT_STOPWORDS.has(w) || excludeTokens?.has(w)) return;
		if (!seen.has(w)) {
			seen.add(w);
			out.push(w);
		}
	};
	for (const raw of title.split(/[^A-Za-z0-9_\p{L}\p{N}]+/u)) {
		if (!raw) continue;
		const full = raw.toLowerCase().replace(/_/g, "");
		if (full) push(full);
		// Also emit camelCase/snake_case subtokens so e.g. findVideoFilesForCode overlaps with code/file.
		const parts = raw
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
			.replace(/_/g, " ")
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		if (parts.length > 1) {
			for (const p of parts) push(p);
		}
	}
	return out;
}

export function hasDecisionSubjectOverlap(aTitle: string, bTitle: string, strict = false, excludeTokens?: ReadonlySet<string>): boolean {
	const aToks = significantTitleTokens(aTitle, excludeTokens);
	const bToks = significantTitleTokens(bTitle, excludeTokens);
	if (aToks.length === 0 || bToks.length === 0) return false;
	const bSet = new Set(bToks);
	let shared = 0;
	for (const t of aToks) {
		if (bSet.has(t)) shared++;
	}
	const minShared = strict ? 3 : 2;
	if (shared >= minShared) return true;
	const union = new Set([...aToks, ...bToks]).size;
	return union > 0 && shared / union >= (strict ? 0.45 : 0.35);
}

export function decisionSymbolAnchorKey(mem: MemoryEntry): string | null {
	if (mem.type !== "fact" || !mem.title.startsWith("DECISION:")) return null;
	const anchors = extractProvAnchors(mem.prov).filter((x) => x.includes("#"));
	if (anchors.length === 0) return null;
	return (mem.branch ?? "") + "|" + anchors.join("|");
}

function isTestFilePath(p: string): boolean {
	return /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/.]+$/i.test(p);
}

/** v6.8 same-session file-level decision bucket key (dedups iterative fold refinements on the same file). */
function decisionPrimaryFileKey(mem: MemoryEntry): string | null {
	if (mem.type !== "fact" || !mem.title.startsWith("DECISION:") || !mem.session) return null;
	const files = Array.from(
		new Set(
			extractProvAnchors(mem.prov)
				.map((a) => {
					const h = a.indexOf("#");
					return h >= 0 ? a.slice(0, h) : a;
				})
				.filter(Boolean),
		),
	).sort();
	if (files.length === 0) return null;
	const nonTests = files.filter((f) => !isTestFilePath(f));
	const primary = nonTests.length > 0 ? nonTests : files;
	return mem.session + "|" + (mem.branch ?? "") + "|" + primary.join("|");
}

function pathSegmentStopTokens(fileKey: string): Set<string> {
	const out = new Set<string>();
	for (const part of fileKey.split(/[^A-Za-z0-9]+/)) {
		const w = part.toLowerCase();
		if (w.length >= 2) {
			out.add(w);
			if (/^[a-z]+$/.test(w)) out.add(stemAscii(w));
		}
	}
	return out;
}

function normSlotVal(s?: string): string {
	return (s ?? "").trim().toLowerCase();
}

export function sameSlot(a: MemoryEntry, b: MemoryEntry): boolean {
	if (a.type !== b.type) return false;
	const aHandoff = a.type === "session" && a.tags.includes("handoff");
	const bHandoff = b.type === "session" && b.tags.includes("handoff");
	if (aHandoff && bHandoff) {
		return (a.branch ?? "") === (b.branch ?? "");
	}
	// Conditional scope isolation (MemConflict): distinct explicit scopes never supersede each other.
	const aScope = normSlotVal(a.scope);
	const bScope = normSlotVal(b.scope);
	if (aScope !== bScope) return false;
	if ((a.branch ?? "") !== (b.branch ?? "")) return false;

	// Deterministic explicit slot supersession (MemStrata): exact slot+scope+branch match always supersedes.
	const aSlot = normSlotVal(a.slot);
	const bSlot = normSlotVal(b.slot);
	if (aSlot && bSlot && aSlot === bSlot) return true;

	if (normTitle(a.title) === normTitle(b.title)) {
		return true;
	}
	const aKey = decisionSymbolAnchorKey(a);
	if (aKey !== null && aKey === decisionSymbolAnchorKey(b)) {
		return hasDecisionSubjectOverlap(a.title, b.title);
	}
	const aFileKey = decisionPrimaryFileKey(a);
	if (aFileKey !== null && aFileKey === decisionPrimaryFileKey(b)) {
		return hasDecisionSubjectOverlap(a.title, b.title, true, pathSegmentStopTokens(aFileKey));
	}
	return false;
}

/** O(N) slot collapse using hash buckets (handoff, explicit slot+scope, title+branch+scope, symbol-anchored & primary-file decision buckets). */
export function collapseSuperseded(mems: MemoryEntry[]): MemoryEntry[] {
	if (mems.length <= 1) return [...mems];
	const sorted = [...mems].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	const kept: MemoryEntry[] = [];
	const seenHandoff = new Set<string>();
	const seenExplicitSlot = new Set<string>();
	const seenTitle = new Set<string>();
	const decisionBySym = new Map<string, MemoryEntry[]>();
	const decisionByFile = new Map<string, MemoryEntry[]>();

	for (const m of sorted) {
		const branch = m.branch ?? "";
		if (m.type === "session" && m.tags.includes("handoff")) {
			if (seenHandoff.has(branch)) continue;
			seenHandoff.add(branch);
			kept.push(m);
			continue;
		}
		const scope = normSlotVal(m.scope);
		const slot = normSlotVal(m.slot);
		if (slot) {
			const slotKey = m.type + "|" + branch + "|" + scope + "|" + slot;
			if (seenExplicitSlot.has(slotKey)) continue;
			seenExplicitSlot.add(slotKey);
		}
		const titleKey = m.type + "|" + branch + "|" + scope + "|" + normTitle(m.title);
		if (seenTitle.has(titleKey)) continue;

		const symKey = decisionSymbolAnchorKey(m);
		if (symKey !== null) {
			const scopedSymKey = scope + "|" + symKey;
			const bucket = decisionBySym.get(scopedSymKey);
			if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, m.title))) {
				continue;
			}
			if (bucket) bucket.push(m);
			else decisionBySym.set(scopedSymKey, [m]);
		}

		const fileKey = decisionPrimaryFileKey(m);
		if (fileKey !== null) {
			const scopedFileKey = scope + "|" + fileKey;
			const bucket = decisionByFile.get(scopedFileKey);
			const stop = pathSegmentStopTokens(fileKey);
			if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, m.title, true, stop))) {
				continue;
			}
			if (bucket) bucket.push(m);
			else decisionByFile.set(scopedFileKey, [m]);
		}

		seenTitle.add(titleKey);
		kept.push(m);
	}
	return kept;
}

// Per-file (mtimeNs, size) parse cache for O(delta) reloads on large stores (5,000+ memories).
interface ParsedFileCacheEntry {
	mtimeNs: bigint;
	size: number;
	mem: MemoryEntry | null;
}

const MAX_FILE_PARSE_CACHE = 50_000;
export const fileParseCache = new Map<string, ParsedFileCacheEntry>();

function loadDirMemories(dir: string, slugDir: string, archived: boolean): MemoryEntry[] {
	if (!existsSync(dir)) return [];
	const out: MemoryEntry[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	if (fileParseCache.size > MAX_FILE_PARSE_CACHE) fileParseCache.clear();
	for (const name of entries) {
		if (!name.endsWith(".md")) continue;
		const full = join(dir, name);
		try {
			const st = statSync(full, { bigint: true });
			const size = Number(st.size);
			if (!st.isFile() || size > 256_000) continue;
			const cached = fileParseCache.get(full);
			let parsed: MemoryEntry | null;
			if (cached && cached.mtimeNs === st.mtimeNs && cached.size === size) {
				parsed = cached.mem;
			} else {
				parsed = parseMemory(readFileSync(full, "utf8"), Number(st.mtimeMs));
				if (parsed) {
					parsed.path = full;
					parsed.slugDir = slugDir;
					parsed.archived = archived;
				}
				fileParseCache.set(full, { mtimeNs: st.mtimeNs, size, mem: parsed });
			}
			if (parsed) out.push(parsed);
		} catch {
			// skip unreadable file
		}
	}
	return out;
}

export function loadSingleSlugDir(slug: string, home: string, includeArchived: boolean): MemoryEntry[] {
	const dir = join(home, "memories", slug);
	const active = loadDirMemories(dir, slug, false);
	if (!includeArchived) return active;
	const archived = loadDirMemories(join(dir, "archive"), slug, true);
	return [...active, ...archived];
}

function appendLayeredBaseFacts(
	slugs: readonly string[],
	home: string,
	seenIds: Set<string>,
	all: MemoryEntry[],
): void {
	const baseHome = memoryBaseStoreHome(home);
	if (!baseHome) return;
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, baseHome, false)) {
			// Never inherit another checkout's ephemeral session handoffs/milestones from base layer.
			if (mem.type === "session") continue;
			const key = mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
}

export function loadSlugMemories(slug: string, home = memoryStoreHome(), includeArchived = false): MemoryEntry[] {
	const slugs = slug === "_global" || slug === "_leads" ? [slug] : relatedSlugs(slug, home);
	const all: MemoryEntry[] = [];
	const seenIds = new Set<string>();
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, home, includeArchived)) {
			const key = (mem.archived ? "A:" : "") + mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
	appendLayeredBaseFacts(slugs, home, seenIds, all);
	if (includeArchived) return all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	return collapseSuperseded(all);
}

export function relatedSlugs(slug: string, home: string): string[] {
	const m = /-([0-9a-f]{8})$/.exec(slug);
	if (!m) return [slug];
	const seen = new Set<string>([slug]);
	for (const s of findSlugsBySuffix(m[1]!, home)) seen.add(s);
	const baseHome = memoryBaseStoreHome(home);
	if (baseHome) {
		for (const s of findSlugsBySuffix(m[1]!, baseHome)) seen.add(s);
	}
	return Array.from(seen);
}

export function loadProjectAndGlobalMemories(
	slug: string,
	home = memoryStoreHome(),
	includeArchived = false,
): MemoryEntry[] {
	const slugs = Array.from(new Set([...relatedSlugs(slug, home), "_global", ...(process.env.PI_LEAD === "1" ? ["_leads"] : [])]));
	const all: MemoryEntry[] = [];
	const seenIds = new Set<string>();
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, home, includeArchived)) {
			const key = (mem.archived ? "A:" : "") + mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
	appendLayeredBaseFacts(slugs, home, seenIds, all);
	if (includeArchived) {
		return all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	}
	return collapseSuperseded(all);
}

