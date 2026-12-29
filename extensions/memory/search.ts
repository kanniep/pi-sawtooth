// ---- BM25F + Suffix Stemming + Code-Identifier Splitting + MMR Diversity Search (100% STALE suppression) ---- //

import {
	type MemoryEntry
} from "./codec.ts";
import {
	type MemoryVerifyStatus
} from "./provenance.ts";

export interface MemorySearchHit {
	mem: MemoryEntry;
	score: number;
	status: MemoryVerifyStatus;
}

/**
 * Lightweight, deterministic ASCII suffix normalizer (applied identically to queries & indexed docs).
 * Normalizes common English/code inflections (retries/retry, caching/cached/cache, tokens/token)
 * without touching short tokens (<4 chars, so "go"/"log" stay exact) or -ss/-us/-is words ("redis","status").
 */
export function stemAscii(word: string): string {
	if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
	if (word.endsWith("ss") || word.endsWith("us") || word.endsWith("is")) return word;
	let s = word;
	if (s.length >= 5 && s.endsWith("ies")) return s.slice(0, -3) + "y";
	if (s.length >= 5 && s.endsWith("ied")) return s.slice(0, -3) + "y";
	if (s.length >= 6 && s.endsWith("ing")) {
		s = s.slice(0, -3);
		if (s.length >= 3 && s[s.length - 1] === s[s.length - 2] && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 1]!)) {
			s = s.slice(0, -1);
		}
		return s;
	}
	if (s.length >= 5 && s.endsWith("ed")) {
		s = s.slice(0, -2);
		if (s.length >= 3 && s[s.length - 1] === s[s.length - 2] && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 1]!)) {
			s = s.slice(0, -1);
		}
		return s;
	}
	if (s.length >= 5 && (s.endsWith("ches") || s.endsWith("shes") || s.endsWith("xes") || s.endsWith("zzes") || s.endsWith("sses"))) {
		return s.slice(0, -2);
	}
	if (s.length >= 4 && s.endsWith("s")) {
		s = s.slice(0, -1);
	}
	if (s.length >= 5 && s.endsWith("e") && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 2]!)) {
		return s.slice(0, -1);
	}
	return s;
}

/** Extract identifier-aware word counts (splits camelCase, snake_case, kebab-case, paths; keeps exact + stemmed forms). */
export function tokenizeFieldCounts(text: string): { counts: Map<string, number>; len: number; rawLower: string } {
	const counts = new Map<string, number>();
	const bump = (tok: string) => {
		if (!tok) return;
		const cur = counts.get(tok) ?? 0;
		if (cur < 16) counts.set(tok, cur + 1);
	};
	const rawLower = text.toLowerCase();
	let len = 0;

	// Split on whitespace/punctuation while preserving snake_case/camelCase whole tokens AND their sub-parts.
	const rawChunks = text.split(/[^a-zA-Z0-9_\p{L}\p{N}]+/u).filter(Boolean);
	for (const chunk of rawChunks) {
		const low = chunk.toLowerCase();
		const hasNonAscii = /[^\x00-\x7f]/.test(low);
		if (!hasNonAscii && low.length < 2) continue;
		len++;
		bump(low);
		if (!hasNonAscii) {
			const st = stemAscii(low);
			if (st !== low) bump(st);
		}
		// Split camelCase and snake_case sub-identifiers (e.g. rateLimitConfig / rate_limit_config -> rate, limit, config)
		if (/[A-Z_]/.test(chunk)) {
			const parts = chunk
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
				.split(/[\s_]+/)
				.map((p) => p.toLowerCase())
				.filter((p) => p.length >= 2 && p !== low);
			for (const part of parts) {
				bump(part);
				const pst = stemAscii(part);
				if (pst !== part) bump(pst);
			}
		}
	}
	return { counts, len: Math.max(1, len), rawLower };
}

interface CompiledQueryTerm {
	exact: string;
	stem: string;
	isAscii: boolean;
}

export function compileQueryTerms(query: string): CompiledQueryTerm[] {
	const rawChunks = query.trim().split(/\s+/).filter(Boolean);
	const out: CompiledQueryTerm[] = [];
	const seen = new Set<string>();
	const pushTerm = (raw: string) => {
		const cleaned = raw.replace(/^[.,;:!?()[\]{}"'`]+|[.,;:!?()[\]{}"'`]+$/g, "");
		if (!cleaned) return;
		const exact = cleaned.toLowerCase();
		const isAscii = !/[^\x00-\x7f]/.test(exact);
		if (isAscii && exact.length < 2) return;
		const stem = isAscii ? stemAscii(exact) : exact;
		const key = exact + "|" + stem;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ exact, stem, isAscii });
	};
	for (const chunk of rawChunks) {
		pushTerm(chunk);
		if (/[A-Z_\/-]/.test(chunk)) {
			const sub = chunk
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
				.split(/[\s_\/-]+/);
			for (const p of sub) pushTerm(p);
		}
	}
	return out;
}

export function fieldTermTf(field: { counts: Map<string, number>; rawLower: string }, qt: CompiledQueryTerm): number {
	if (!qt.isAscii) {
		let tf = 0;
		let pos = 0;
		while ((pos = field.rawLower.indexOf(qt.exact, pos)) !== -1) {
			tf++;
			pos += qt.exact.length;
			if (tf >= 16) break;
		}
		return tf;
	}
	const exactTf = field.counts.get(qt.exact) ?? 0;
	const stemTf = qt.stem !== qt.exact ? (field.counts.get(qt.stem) ?? 0) : 0;
	// Exact form gets full TF; morphological stem match gets 0.85x so exact matches win ties.
	return Math.max(exactTf, stemTf * 0.85);
}

