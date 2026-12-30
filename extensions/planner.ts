/**
 * Two-regime cache-aware curation planner for pi-sawtooth (pure functions; no Pi lifecycle deps).
 * Extracted from index.ts (v5.2 Phase C): tail-surgical vs sawtooth-fold, hot-tail cutoff,
 * break-even advisories, and scoped-frame fold decisions.
 */

export { estimateTokensMinOne as estimateTokensFromChars } from "./lib.ts";
export * from "./planner-core.ts";
export * from "./planner-fold.ts";
export * from "./planner-surgical.ts";
export * from "./planner-advisories.ts";
