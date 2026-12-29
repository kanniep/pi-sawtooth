

export function createRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// ---- Provider-Calibrated Model Catalog (verified against models.json + 13,555 billed calls) ---- //


/** Empirical fleet average: JSON-serialized wire chars per provider-billed token ~3.5-4.0. */
export const DEFAULT_CHARS_PER_TOKEN = 3.75;

export const DEFAULT_SYS_OVERHEAD_TOKENS = 3_900;

// ---- Working-set information-loss model (calibrated + bounded assumptions) ----
// Empirical anchor (106 real sessions, 13,638 assistant turns): compact_context recall
// invocations are STANDALONE turns 97.2% of the time (35/36), inline only 2.8%. Natural
// (non-meta) sessions rarely recall explicitly — agents re-read from disk instead. The
// inline fraction is calibrated to that observation; recall is predominantly a dedicated turn.
export const RECALL_INLINE_FRACTION = 0.05;

// Assumed conditional probabilities. NOT directly identifiable from native logs: real
// sessions fold far less aggressively than the counterfactual policies, and explicit recall
// is confounded by meta-task manual recalls. These are bounded via the --sensitivity sweep
// rather than claimed as measured. Provenance: Compact-Bench / Complexity-Trap literature priors.
export const STUB_RECALL_NEED_PROB = 0.28; // P(deep recall | artifact referenced & Tier-0 stubbed & verbatim probe absent)

export const PROSE_RETAIN_BASE = 0.78; // P(prose detail retained at fold depth 1)

export const PROSE_RETAIN_DECAY = 0.72; // multiplicative retention decay per extra fold generation


/**
 * Content-aware subword density estimator, calibrated so JSON-serialized messages average
 * ~3.75 chars/token (fleet hindcast), NOT the chars/4 naive assumption nor the old 5.45
 * JSON ratio which undercounted tokens by ~45%.
 */
export function estimateRealisticSubwordTokens(text: string, charsPerTokenOverride?: number): number {
	if (!text) return 0;
	const base = charsPerTokenOverride ?? DEFAULT_CHARS_PER_TOKEN;
	const trimmed = text.trimStart();
	let ratio = base;
	if (trimmed.startsWith("{") || trimmed.startsWith("[") || text.includes('":')) {
		ratio = base * 0.96; // JSON compresses slightly better than prose in BPE
	} else if (trimmed.startsWith("diff --git") || text.includes("@@ -")) {
		ratio = base * 1.04;
	} else if (text.includes("function ") || text.includes("const ") || text.includes("export ")) {
		ratio = base * 1.02;
	}
	return Math.max(1, Math.ceil(text.length / ratio));
}

