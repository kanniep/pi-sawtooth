/**
 * pi-sawtooth Continuity Types, Validation, /handoff Packet & U-Curve Reset Advisor (v5.5).
 *
 * Writable durable facts and handoffs live in the native memory store (`extensions/memory-store.ts`);
 * this module provides:
 *  - Typed LedgerEntry schema + Markdown parse/serialize (for team `.pi/sawtooth-ledger.md` & legacy migration)
 *  - Verbatim MUST guard + <=10-line / <=600-char entry validation (`validateAndNormalizeLedgerEntries`)
 *  - Delegates MemTrace provenance & verification to `extensions/repo-identity.ts` (0 duplicate hashing/git)
 *  - Compact <=40-line `compileHandoffPacket` + 2-spawn `collectRepoSnapshot` + 3 U-curve reset signals
 */

import { computeFileProvenance, lfNormalizeBuffer, normalizeRepoRelPath, type FileProvenance } from "./repo-identity.ts";

export { computeFileProvenance, lfNormalizeBuffer, normalizeRepoRelPath, type FileProvenance };

export * from "./project-ledger-schema.ts";
export * from "./project-ledger-verify.ts";
export * from "./project-handoff.ts";
export * from "./project-ledger-reset.ts";
