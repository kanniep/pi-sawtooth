// ---- v6.2: MemHouse Active Staleness Lifecycle + Rename Following ---- //

import {
	existsSync,
	readFileSync,
	statSync
} from "node:fs";
import {
	join
} from "node:path";
import {
	normalizeRepoRelPath,
	runGitSync
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	escapeRegex,
	getPathMemoryIndex
} from "./paths.ts";
import {
	verifyMemory,
	sanitizeMemoryLine
} from "./provenance.ts";

export interface StaleMemoryNudge {
	id: string;
	title: string;
	anchorPath: string;
	movedTo?: string;
	note: string;
}

const gitRenameCache = new Map<string, string | null>();

/**
 * Lightweight on-demand rename detector for vanished anchor files (MemHouse).
 * 1) Checks if a vanished #symbol appears in any currently touched file (0 spawns).
 * 2) Falls back to a single cached `git log --follow --diff-filter=R` check if the old path vanished.
 */
export function detectMovedAnchorPath(
	cwd: string,
	oldRelPath: string,
	symbol?: string,
	touchedRelPaths: readonly string[] = [],
): string | undefined {
	const absOld = join(cwd, oldRelPath);
	if (existsSync(absOld)) return undefined;

	if (symbol && touchedRelPaths.length > 0) {
		const symRe = new RegExp("\\b" + escapeRegex(symbol) + "\\b");
		for (const cand of touchedRelPaths) {
			if (cand === oldRelPath) continue;
			try {
				const abs = join(cwd, cand);
				if (!existsSync(abs)) continue;
				const st = statSync(abs);
				if (!st.isFile() || st.size > 512_000) continue;
				if (symRe.test(readFileSync(abs, "utf8"))) return cand;
			} catch {
				// ignore
			}
		}
	}

	const cacheKey = cwd + "\0" + oldRelPath;
	if (gitRenameCache.has(cacheKey)) return gitRenameCache.get(cacheKey) ?? undefined;
	if (gitRenameCache.size > 256) gitRenameCache.clear();
	let found: string | null = null;
	try {
		const out = runGitSync(cwd, ["log", "-n", "40", "-M", "--name-status", "--diff-filter=R", "--format="]);
		if (out) {
			for (const line of out.split("\n")) {
				const parts = line.trim().split(/\t+/);
				if (parts.length >= 3 && parts[0]?.startsWith("R")) {
					const fromRel = normalizeRepoRelPath(cwd, parts[1]!);
					if (fromRel !== oldRelPath) continue;
					const newRel = normalizeRepoRelPath(cwd, parts[2]!);
					if (newRel && existsSync(join(cwd, newRel))) {
						found = newRel;
						break;
					}
				}
			}
		}
	} catch {
		// ignore non-git
	}
	gitRenameCache.set(cacheKey, found);
	return found ?? undefined;
}

/**
 * MemHouse-style stale-on-touch detector: when an agent reads/edits files that have STALE
 * (unchecked) memories — or edits a file containing a symbol from a vanished STALE anchor —
 * emit a compact maintenance cue (NEVER injecting stale content as truth; 100% STALE suppression intact).
 */
export function findStaleMemoriesForPaths(
	mems: readonly MemoryEntry[],
	cwd: string,
	filePaths: string[],
	alreadyNudgedIds: Set<string>,
	maxNotes = 2,
): StaleMemoryNudge[] {
	const wanted = filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean);
	if (wanted.length === 0 || maxNotes <= 0) return [];
	const idx = getPathMemoryIndex(mems, cwd);
	const nudges: StaleMemoryNudge[] = [];
	const seen = new Set<string>();

	for (const rel of wanted) {
		const hits = idx.byPath.get(rel);
		if (!hits) continue;
		for (const entry of hits) {
			if (nudges.length >= maxNotes) break;
			const { mem, symbol } = entry;
			if (mem.type !== "fact" || alreadyNudgedIds.has(mem.id) || seen.has(mem.id)) continue;
			seen.add(mem.id);
			if (verifyMemory(mem, cwd) !== "STALE") continue;
			const movedTo = detectMovedAnchorPath(cwd, rel, symbol, wanted);
			const shortId = mem.id.slice(-8);
			const movedPart = movedTo ? ` (file moved -> ${movedTo})` : "";
			const note = `[m] unchecked memory ${mem.id} ("${sanitizeMemoryLine(mem.title, 72)}") on ${rel}${movedPart} — re-anchor via compact_context({memoryAction:{verify:"${shortId}"}}) or archive via {memoryAction:{archive:"${shortId}"}}`;
			alreadyNudgedIds.add(mem.id);
			nudges.push({ id: mem.id, title: mem.title, anchorPath: rel, movedTo, note });
		}
	}

	// Also check if any touched file inherited a #symbol from a STALE memory whose original file vanished.
	if (nudges.length < maxNotes) {
		for (const [oldRel, entries] of idx.byPath) {
			if (nudges.length >= maxNotes) break;
			if (wanted.includes(oldRel) || existsSync(join(cwd, oldRel))) continue;
			for (const entry of entries) {
				if (nudges.length >= maxNotes) break;
				const { mem, symbol } = entry;
				if (!symbol || mem.type !== "fact" || alreadyNudgedIds.has(mem.id) || seen.has(mem.id)) continue;
				if (verifyMemory(mem, cwd) !== "STALE") continue;
				const movedTo = detectMovedAnchorPath(cwd, oldRel, symbol, wanted);
				if (!movedTo || !wanted.includes(movedTo)) continue;
				seen.add(mem.id);
				alreadyNudgedIds.add(mem.id);
				const shortId = mem.id.slice(-8);
				const note = `[m] unchecked memory ${mem.id} ("${sanitizeMemoryLine(mem.title, 72)}") anchored to vanished ${oldRel}#${symbol} (moved -> ${movedTo}) — re-anchor via compact_context({memoryAction:{verify:"${shortId}"}}) or archive via {memoryAction:{archive:"${shortId}"}}`;
				nudges.push({ id: mem.id, title: mem.title, anchorPath: oldRel, movedTo, note });
			}
		}
	}
	return nudges;
}

