// ---- Zero-LLM Offline Audit & Prune ---- //

import {
	type MemoryType,
	isUnanchoredDurableCategory,
	type MemoryEntry
} from "./codec.ts";
import {
	memoryStoreHome,
	isPathInsideDir
} from "./env.ts";
import {
	verifyMemory
} from "./provenance.ts";
import {
	normTitle,
	hasDecisionSubjectOverlap,
	decisionSymbolAnchorKey,
	loadSingleSlugDir,
	relatedSlugs
} from "./slots.ts";
import {
	loadMemoryUsage
} from "./usage.ts";
import {
	archiveMemoryFile
} from "./write.ts";

export interface PruneCandidate {
	id: string;
	type: MemoryType;
	title: string;
	reason: "stale_provenance" | "superseded_duplicate" | "aging_session" | "stale_unverified";
	path: string;
	ageDays: number;
}

export interface PruneReport {
	slug: string;
	scanned: number;
	verifiedCurrent: number;
	modifiedSymbolPresent: number;
	unverified: number;
	staleFacts: number;
	staleUnverifiedFacts: number;
	supersededDuplicates: number;
	agingSessions: number;
	candidates: PruneCandidate[];
	archivedIds: string[];
	applied: boolean;
}

export function auditAndPruneMemories(
	slug: string,
	cwd: string,
	opts?: { apply?: boolean; staleSessionDays?: number; unverifiedDays?: number; home?: string },
): PruneReport {
	const home = opts?.home ?? memoryStoreHome();
	const staleSessionDays = Math.max(1, opts?.staleSessionDays ?? 30);
	const unverifiedReportDays = Math.max(1, opts?.unverifiedDays ?? 90);
	const pruneUnverified = typeof opts?.unverifiedDays === "number" && opts.unverifiedDays > 0;
	const now = Date.now();
	const usage = loadMemoryUsage(home);
	const slugs = Array.from(new Set([...relatedSlugs(slug, home), "_global", ...(process.env.PI_LEAD === "1" ? ["_leads"] : [])]));
	const rawAll: MemoryEntry[] = [];
	for (const s of slugs) {
		rawAll.push(...loadSingleSlugDir(s, home, false));
	}
	rawAll.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));

	let verifiedCurrent = 0;
	let modifiedSymbolPresent = 0;
	let unverified = 0;
	let staleFacts = 0;
	let staleUnverifiedFacts = 0;
	let supersededDuplicates = 0;
	let agingSessions = 0;

	const seenHandoff = new Set<string>();
	const seenTitle = new Set<string>();
	const decisionBySym = new Map<string, MemoryEntry[]>();
	const candidates: PruneCandidate[] = [];

	for (const mem of rawAll) {
		const ageDays = Math.round(Math.max(0, (now - mem.created) / 86_400_000));
		const branch = mem.branch ?? "";
		let isDup = false;
		if (mem.type === "session" && mem.tags.includes("handoff")) {
			if (seenHandoff.has(branch)) isDup = true;
			else seenHandoff.add(branch);
		} else {
			const titleKey = mem.type + "|" + branch + "|" + normTitle(mem.title);
			if (seenTitle.has(titleKey)) {
				isDup = true;
			} else {
				const symKey = decisionSymbolAnchorKey(mem);
				if (symKey !== null) {
					const bucket = decisionBySym.get(symKey);
					if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, mem.title))) {
						isDup = true;
					} else if (bucket) {
						bucket.push(mem);
					} else {
						decisionBySym.set(symKey, [mem]);
					}
				}
				if (!isDup) seenTitle.add(titleKey);
			}
		}

		if (isDup) {
			supersededDuplicates++;
			if (mem.path) {
				candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "superseded_duplicate", path: mem.path, ageDays });
			}
			continue;
		}

		if (mem.type === "fact") {
			const st = verifyMemory(mem, cwd);
			if (st === "VERIFIED-CURRENT") verifiedCurrent++;
			else if (st === "MODIFIED-SYMBOL-PRESENT") modifiedSymbolPresent++;
			else if (st === "UNVERIFIED") {
				unverified++;
				// v6.2: user/feedback/reference standing rules never decay from missing file hashes.
				const isProtectedCat =
					isUnanchoredDurableCategory(mem.category) || mem.title.startsWith("MUST:");
				const hits = usage[mem.id]?.hits ?? 0;
				if (!isProtectedCat && ageDays >= unverifiedReportDays && hits === 0) {
					staleUnverifiedFacts++;
					if (pruneUnverified && mem.path) {
						candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "stale_unverified", path: mem.path, ageDays });
					}
				}
			} else if (st === "STALE") {
				staleFacts++;
				if (mem.path) {
					candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "stale_provenance", path: mem.path, ageDays });
				}
			}
		} else if (!mem.tags.includes("handoff")) {
			// REM milestone session records retain longer (90d) than transient session logs (30d).
			const sessLimit = mem.tags.includes("milestone") ? Math.max(staleSessionDays, 90) : staleSessionDays;
			if (ageDays >= sessLimit && mem.path) {
				agingSessions++;
				candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "aging_session", path: mem.path, ageDays });
			}
		}
	}

	const archivedIds: string[] = [];
	if (opts?.apply) {
		for (const c of candidates) {
			if (isPathInsideDir(c.path, home) && archiveMemoryFile(c.path)) archivedIds.push(c.id);
		}
	}

	return {
		slug,
		scanned: rawAll.length,
		verifiedCurrent,
		modifiedSymbolPresent,
		unverified,
		staleFacts,
		staleUnverifiedFacts,
		supersededDuplicates,
		agingSessions,
		candidates,
		archivedIds,
		applied: Boolean(opts?.apply),
	};
}

