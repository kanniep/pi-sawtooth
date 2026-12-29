// ---- Token-Jaccard MMR Diversity Selection (xMemory anti-crowding) ---- //

import {
	join
} from "node:path";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	type MemoryVerifyStatus,
	verifyMemory
} from "./provenance.ts";
import {
	type MemorySearchHit,
	stemAscii,
	tokenizeFieldCounts,
	compileQueryTerms,
	fieldTermTf
} from "./search.ts";
import {
	normTitle,
	extractProvAnchors,
	SLOT_STOPWORDS
} from "./slots.ts";
import {
	loadMemoryUsage,
	recordMemoryUsage,
	computeUtilityFactor
} from "./usage.ts";

function memoryDiversityTokens(mem: MemoryEntry): Set<string> {
	const text = mem.title + " " + mem.body.slice(0, 220);
	const tokens = new Set<string>();
	for (const w of normTitle(text).split(" ")) {
		if ((w.length >= 3 || /[^\x00-\x7f]/.test(w)) && !SLOT_STOPWORDS.has(w)) {
			tokens.add(stemAscii(w));
		}
	}
	return tokens;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	const [small, big] = a.size <= b.size ? [a, b] : [b, a];
	for (const t of small) if (big.has(t)) inter++;
	const union = a.size + b.size - inter;
	return union > 0 ? inter / union : 0;
}

/** Greedy MMR selection: maximizes score * (1 - redundancyPenalty * maxJaccard(cand, selected)). */
export function selectWithMmr<T extends { mem: MemoryEntry; score: number }>(
	ranked: readonly T[],
	limit: number,
	redundancyPenalty = 0.45,
): T[] {
	if (ranked.length <= 1 || limit <= 1 || redundancyPenalty <= 0) return ranked.slice(0, Math.max(0, limit));
	const pool = ranked.slice(0, Math.max(limit * 4, 24));
	const tokSets = pool.map((item) => memoryDiversityTokens(item.mem));
	const chosenIdx: number[] = [0];
	const used = new Set<number>([0]);

	while (chosenIdx.length < limit && used.size < pool.length) {
		let bestIdx = -1;
		let bestVal = -Infinity;
		for (let i = 0; i < pool.length; i++) {
			if (used.has(i)) continue;
			let maxSim = 0;
			for (const sIdx of chosenIdx) {
				const sim = jaccardSimilarity(tokSets[i]!, tokSets[sIdx]!);
				if (sim > maxSim) maxSim = sim;
			}
			const val = pool[i]!.score * (1 - redundancyPenalty * maxSim);
			if (val > bestVal) {
				bestVal = val;
				bestIdx = i;
			}
		}
		if (bestIdx < 0) break;
		used.add(bestIdx);
		chosenIdx.push(bestIdx);
	}
	return chosenIdx.map((i) => pool[i]!);
}

/** Detect multi-fact conflicts on the same file#symbol (or >=2 DECISION facts on the same file) in search hits. */
export function detectSearchConflicts(hits: readonly MemorySearchHit[]): Array<{ anchor: string; ids: string[] }> {
	const bySym = new Map<string, Set<string>>();
	const decisionsByFile = new Map<string, Set<string>>();
	for (const h of hits) {
		if (h.mem.type !== "fact") continue;
		const anchors = extractProvAnchors(h.mem.prov);
		for (const a of anchors) {
			if (a.includes("#")) {
				const set = bySym.get(a) ?? new Set<string>();
				set.add(h.mem.id);
				bySym.set(a, set);
			} else if (h.mem.title.startsWith("DECISION:")) {
				const set = decisionsByFile.get(a) ?? new Set<string>();
				set.add(h.mem.id);
				decisionsByFile.set(a, set);
			}
		}
	}
	const out: Array<{ anchor: string; ids: string[] }> = [];
	for (const [anchor, ids] of bySym) {
		if (ids.size >= 2) out.push({ anchor, ids: [...ids] });
	}
	for (const [anchor, ids] of decisionsByFile) {
		if (ids.size >= 2) out.push({ anchor, ids: [...ids] });
	}
	return out;
}

interface TokenizedMemoryFields {
	titleF: { counts: Map<string, number>; len: number; rawLower: string };
	tagsF: { counts: Map<string, number>; len: number; rawLower: string };
	provF: { counts: Map<string, number>; len: number; rawLower: string };
	bodyF: { counts: Map<string, number>; len: number; rawLower: string };
}

/** v6.2 WeakMap tokenization cache: avoids re-tokenizing unchanged MemoryEntry objects across searches (~10-15x faster at N=5k). */
const tokenizedMemoryCache = new WeakMap<MemoryEntry, TokenizedMemoryFields>();

function getTokenizedMemory(mem: MemoryEntry): TokenizedMemoryFields {
	const hit = tokenizedMemoryCache.get(mem);
	if (hit) return hit;
	const computed: TokenizedMemoryFields = {
		titleF: tokenizeFieldCounts(
			mem.title +
				(mem.slot ? " " + mem.slot : "") +
				(mem.scope ? " " + mem.scope : "") +
				(mem.category ? " " + mem.category : ""),
		),
		tagsF: tokenizeFieldCounts(mem.tags.join(" ")),
		provF: tokenizeFieldCounts((mem.prov ?? []).join(" ")),
		bodyF: tokenizeFieldCounts(mem.body),
	};
	tokenizedMemoryCache.set(mem, computed);
	return computed;
}

export function searchMemories(
	mems: readonly MemoryEntry[],
	cwd: string,
	query: string,
	limit: number,
	opts?: { home?: string; trackUsage?: boolean; diversityPenalty?: number },
): MemorySearchHit[] {
	const compiled = compileQueryTerms(query);
	if (compiled.length === 0) return [];
	const phraseL = compiled.length >= 2 ? query.toLowerCase().trim().replace(/\s+/g, " ") : "";
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);

	const candidates: Array<{
		mem: MemoryEntry;
		status: MemoryVerifyStatus;
		titleF: { counts: Map<string, number>; len: number; rawLower: string };
		tagsF: { counts: Map<string, number>; len: number; rawLower: string };
		provF: { counts: Map<string, number>; len: number; rawLower: string };
		bodyF: { counts: Map<string, number>; len: number; rawLower: string };
	}> = [];
	const df = new Map<string, number>();

	for (const mem of mems) {
		const status = verifyMemory(mem, cwd);
		if (status === "STALE") continue;
		const { titleF, tagsF, provF, bodyF } = getTokenizedMemory(mem);
		candidates.push({ mem, status, titleF, tagsF, provF, bodyF });
		for (const qt of compiled) {
			if (
				fieldTermTf(titleF, qt) > 0 ||
				fieldTermTf(tagsF, qt) > 0 ||
				fieldTermTf(provF, qt) > 0 ||
				fieldTermTf(bodyF, qt) > 0
			) {
				df.set(qt.exact, (df.get(qt.exact) ?? 0) + 1);
			}
		}
	}

	const N = Math.max(1, candidates.length);
	const avgTitle = Math.max(1, candidates.reduce((s, c) => s + c.titleF.len, 0) / N);
	const avgTags = Math.max(1, candidates.reduce((s, c) => s + c.tagsF.len, 0) / N);
	const avgProv = Math.max(1, candidates.reduce((s, c) => s + c.provF.len, 0) / N);
	const avgBody = Math.max(8, candidates.reduce((s, c) => s + c.bodyF.len, 0) / N);
	const k1 = 1.5;

	const hits: MemorySearchHit[] = [];
	for (const c of candidates) {
		let rawScore = 0;
		const normTitleLen = 0.6 + 0.4 * (c.titleF.len / avgTitle);
		const normTagsLen = 0.8 + 0.2 * (c.tagsF.len / avgTags);
		const normProvLen = 0.8 + 0.2 * (c.provF.len / avgProv);
		const normBodyLen = 0.25 + 0.75 * (c.bodyF.len / avgBody);

		for (const qt of compiled) {
			const docFreq = df.get(qt.exact) ?? 0;
			if (docFreq === 0) continue;
			const idf = Math.max(0.5, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)));
			// True BM25F: length-normalized weighted pseudo-TF with sublinear body TF (blocks keyword stuffing).
			const rawBodyTf = fieldTermTf(c.bodyF, qt);
			const bodyTf = rawBodyTf > 0 ? 1 + Math.log(Math.max(1, rawBodyTf)) : 0;
			const tfEff =
				5.0 * (fieldTermTf(c.tagsF, qt) / normTagsLen) +
				4.5 * (fieldTermTf(c.provF, qt) / normProvLen) +
				3.5 * (fieldTermTf(c.titleF, qt) / normTitleLen) +
				1.0 * (bodyTf / normBodyLen);
			if (tfEff > 0) {
				rawScore += idf * ((tfEff * (k1 + 1)) / (tfEff + k1));
			}
		}
		if (rawScore <= 0) continue;
		if (phraseL && (c.titleF.rawLower.includes(phraseL) || c.bodyF.rawLower.includes(phraseL))) {
			rawScore += 2.5;
		}

		const ageDays = Math.max(0, (nowMs - c.mem.created) / 86_400_000);
		const recency = 1.0 / (1.0 + ageDays / 90.0);
		const provBoost = c.status === "VERIFIED-CURRENT" ? 1.25 : c.status === "MODIFIED-SYMBOL-PRESENT" ? 1.15 : 1.0;
		const utilityBoost = computeUtilityFactor(usage[c.mem.id]);
		hits.push({ mem: c.mem, score: rawScore * recency * provBoost * utilityBoost, status: c.status });
	}

	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	const maxOut = Math.max(1, limit);
	const top = selectWithMmr(hits, maxOut, opts?.diversityPenalty ?? 0.35);
	if (opts?.trackUsage && top.length > 0) {
		recordMemoryUsage(top.map((h) => h.mem.id), opts.home);
	}
	return top;
}

