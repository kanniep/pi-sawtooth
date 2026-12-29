// ---- v6.2: REM Milestone Session Records & In-Loop Struggle-Gate Recall ---- //

import {
	join
} from "node:path";
import {
	computeFileProvenance,
	normalizeRepoRelPath,
	readGitHeadFast
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	searchMemories
} from "./diversity.ts";
import {
	memoryStoreHome
} from "./env.ts";
import {
	extractFaultInRationale
} from "./paths.ts";
import {
	sanitizeMemoryLine
} from "./provenance.ts";
import {
	loadSingleSlugDir
} from "./slots.ts";
import {
	recordMemoryImpression
} from "./usage.ts";
import {
	type SaveMemoryResult,
	archiveMemoryFile,
	saveMemory
} from "./write.ts";

export interface SaveMilestoneInput {
	title: string;
	summary: string;
	files?: string[];
	tags?: string[];
	sessionId?: string;
	branch?: string;
	gitHead?: string;
}

const MAX_ACTIVE_MILESTONES = 12;

/**
 * REM-style compact phase-structured milestone record (`type: session`, tag `milestone`).
 * Separate from the rolling `handoff` slot so completed releases/milestones remain searchable
 * across machines; caps active milestones at 12 (archiving oldest beyond cap).
 */
export function saveMilestoneMemory(
	slug: string,
	projectName: string,
	input: SaveMilestoneInput,
	cwd: string,
	home = memoryStoreHome(),
): SaveMemoryResult {
	const now = new Date();
	const head = readGitHeadFast(cwd);
	const prov: string[] = [];
	const normFiles: string[] = [];
	for (const f of (input.files ?? []).slice(0, 6)) {
		const fp = computeFileProvenance(cwd, f);
		normFiles.push(fp.symbol ? fp.path + "#" + fp.symbol : fp.path);
		if (fp.exists) {
			prov.push(fp.symbol ? fp.path + "#" + fp.symbol + "@" + fp.sha256_12 + ":" + fp.size : fp.prov);
		}
	}
	const bodyParts = [input.summary.trim()];
	if (normFiles.length > 0) bodyParts.push("", "files: " + normFiles.join(", "));

	const res = saveMemory(
		{
			id: "",
			type: "session",
			title: "milestone: " + input.title.trim().slice(0, 88),
			project: projectName,
			tags: Array.from(new Set(["sawtooth", "milestone", ...(input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)])),
			created: now.getTime(),
			createdRaw: now.toISOString(),
			source: "pi-sawtooth",
			session: input.sessionId,
			branch: input.branch ?? head?.branch,
			gitHead: input.gitHead ?? head?.head,
			category: "project",
			prov: prov.length > 0 ? prov : undefined,
			body: bodyParts.join("\n") + "\n",
		},
		slug,
		{ home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true },
	);

	if (res.outcome === "saved") {
		const milestones = loadSingleSlugDir(slug, home, false)
			.filter((m) => m.type === "session" && m.tags.includes("milestone") && !m.tags.includes("handoff"))
			.sort((a, b) => b.created - a.created);
		for (const old of milestones.slice(MAX_ACTIVE_MILESTONES)) {
			if (old.path && archiveMemoryFile(old.path)) res.archived.push(old.id);
		}
	}
	return res;
}

/** v6.4: minimum BM25 score for ordinary facts to surface as struggle cues (same gate as hook user-prompt). */
const STRUGGLE_MIN_SCORE = 4;
/** v6.4: lower floor for DEAD_END/milestone lessons so distinctive single-term failure recall survives. */
const STRUGGLE_MIN_SCORE_PRIORITY = 2;

/**
 * REM + PROJECTMEM in-loop struggle gate: called ONLY after consecutive tool errors (>=2).
 * Prioritizes DEAD_ENDs, milestone records, and verified facts relevant to the failing file/error.
 */
export function struggleRecall(
	mems: readonly MemoryEntry[],
	cwd: string,
	touchedPaths: readonly string[],
	errorText: string,
	shownIds: Set<string>,
	maxNotes = 2,
	opts?: { home?: string; trackUsage?: boolean },
): string[] {
	if (mems.length === 0 || maxNotes <= 0) return [];
	const errTerms = errorText
		.replace(/[^a-zA-Z0-9_./#-]+/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 4 && !/^(?:error|failed|line|file|node|true|false|null)$/i.test(w))
		.slice(0, 12);
	const pathTerms = touchedPaths.map((p) => normalizeRepoRelPath(cwd, p)).filter(Boolean);
	const query = [...pathTerms, ...errTerms].join(" ").trim();
	if (!query) return [];

	const pool = mems.filter((m) => !shownIds.has(m.id) && !(m.type === "session" && m.tags.includes("handoff")));
	if (pool.length === 0) return [];
	const hits = searchMemories(pool, cwd, query, maxNotes * 3, { home: opts?.home, trackUsage: false, diversityPenalty: 0.45 });
	// v6.4 precision gate: weak incidental matches (e.g. a reference fact sharing one common token
	// with the error text) must not surface as struggle cues; DEAD_END/milestone lessons keep a
	// lower floor so single-distinctive-term failure lessons still recall.
	const gated = hits.filter((h) => {
		const priority = h.mem.title.startsWith("DEAD_END:") || h.mem.tags.includes("milestone");
		return h.score >= (priority ? STRUGGLE_MIN_SCORE_PRIORITY : STRUGGLE_MIN_SCORE);
	});
	if (gated.length === 0) return [];

	// Boost DEAD_END & milestone memories during struggle so prior failure lessons surface first.
	const reranked = gated
		.map((h) => ({
			...h,
			score:
				h.score *
				(h.mem.title.startsWith("DEAD_END:") ? 1.8 : h.mem.tags.includes("milestone") ? 1.35 : 1.0),
		}))
		.sort((a, b) => b.score - a.score)
		.slice(0, maxNotes);

	const notes: string[] = [];
	const surfaced: string[] = [];
	for (const h of reranked) {
		const { line, hasDeepDetails } = extractFaultInRationale(h.mem);
		const deepHint = hasDeepDetails ? ` · read_ref("mem:${h.mem.id}")` : ` (id ${h.mem.id})`;
		notes.push(`[mem struggle] ${sanitizeMemoryLine(h.mem.title, 80)}${line ? " — " + line : ""}${deepHint}`);
		shownIds.add(h.mem.id);
		surfaced.push(h.mem.id);
	}
	if (opts?.trackUsage && surfaced.length > 0) recordMemoryImpression(surfaced, opts.home);
	return notes;
}

