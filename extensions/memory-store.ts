/**
 * Native pi-sawtooth cross-session & multi-machine memory store (v6.0).
 *
 * Self-contained plain-Markdown + YAML-frontmatter engine — zero external binaries,
 * zero daemons, zero MCP servers, zero SQLite/vector DBs, zero startup prompt tokens.
 *
 * Store layout (default ~/.pi/agent/memory, override PI_SAWTOOTH_MEMORY_DIR):
 *   memories/<slug>/YYYYMMDD-HHMMSS-<4hex>.md     (O_EXCL write-once, 0 git conflicts)
 *   memories/<slug>/archive/                      (reversible archive on supersede/prune)
 *   memories/_global/                             (cross-repo global preferences & rules)
 *   state/repo-roots.json                         (gitignored immutable root-SHA cache)
 *   state/usage.json                              (gitignored local hit counts for ranking)
 *
 * Security & quality guarantees:
 * - Fail-closed 12-rule pre-write secret scanner (zero secret echo) + <private> redaction.
 * - Live 3-tier SHA-256 + #symbol provenance verification (100% STALE suppression).
 * - Automatic contradiction/slot supersession into archive/ with supersedes: lineage.
 * - 3-layer progressive disclosure: L1 fault-in/search -> L2 read_ref({id:"mem:<id>"}) -> L3 transcript.
 * - IDF-weighted BM25 + CJK/substring + path/symbol + recency + utility ranking.
 */

export { redactSecrets, scanForSecrets, redactSecretsSameLength, type SecretScanResult } from "./secret-scan.ts";

export {
	memoryStoreHome,
	memoryBaseStoreHome,
	isMemoryStoreEnabled,
	migrateLegacyStoreDir
} from "./memory/env.ts";
export {
	stripPrivateTags
} from "./memory/privacy.ts";
export {
	fnv8,
	findSlugsBySuffix,
	isEphemeralWorkspace,
	type ProjectSlug,
	resolveProjectSlug
} from "./memory/identity.ts";
export {
	type MemoryType,
	type MemoryCategory,
	normalizeMemoryCategory,
	isUnanchoredDurableCategory,
	type MemoryEntry,
	serializeMemory,
	parseMemory
} from "./memory/codec.ts";
export {
	sameSlot,
	collapseSuperseded,
	loadSlugMemories,
	loadProjectAndGlobalMemories
} from "./memory/slots.ts";
export {
	computeMemoryStoreStamp
} from "./memory/stamp.ts";
export {
	type MemoryUsageEntry,
	loadMemoryUsage,
	recordMemoryUsage,
	recordMemoryImpression,
	dropMemoryUsage,
	computeUtilityFactor
} from "./memory/usage.ts";
export {
	type MemoryVerifyStatus,
	verifyMemory,
	formatMemoryStatusBadge,
	sanitizeMemoryLine,
	sanitizeMemorySnippet
} from "./memory/provenance.ts";
export {
	type SaveMemoryResult,
	type SaveMemoryOptions,
	archiveMemoryFile,
	restoreMemoryFile,
	saveMemory,
	findMemoryById,
	archiveMemoryById,
	restoreMemoryById,
	type SaveHumanMemoryInput,
	saveHumanMemory,
	formatMemoryDetail
} from "./memory/write.ts";
export {
	type PruneCandidate,
	type PruneReport,
	auditAndPruneMemories
} from "./memory/audit.ts";
export {
	type SaveHandoffResult,
	saveHandoffMemory,
	readHandoffMemory
} from "./memory/handoff.ts";
export {
	type LegacyMigrationResult,
	migrateLegacyProjectContinuity,
	type MigrateSessionOptions,
	type MigrateSessionResult,
	migrateSessionToMemory
} from "./memory/migration.ts";
export {
	type MemorySessionMeta,
	ledgerEntryToFact,
	factToLedgerEntry,
	canonicalLedgerKey,
	canonicalMemoryKey,
	strictAnchorHarvest
} from "./memory/ledger-convert.ts";
export {
	type MemorySearchHit,
	stemAscii
} from "./memory/search.ts";
export {
	selectWithMmr,
	detectSearchConflicts,
	searchMemories
} from "./memory/diversity.ts";
export {
	extractTouchedPathsFromToolCall,
	memoryFaultIn,
	buildRecallBlock
} from "./memory/paths.ts";
export {
	type StaleMemoryNudge,
	detectMovedAnchorPath,
	findStaleMemoriesForPaths
} from "./memory/lifecycle.ts";
export {
	type MemoryCandidate,
	extractFoldCandidates,
	loadMemoryCandidates,
	stageMemoryCandidates,
	dismissMemoryCandidate,
	promoteMemoryCandidate
} from "./memory/gate.ts";
export {
	type SaveMilestoneInput,
	saveMilestoneMemory,
	struggleRecall
} from "./memory/records.ts";
export {
	type RefreshMemoryProvenanceResult,
	refreshMemoryProvenance,
	type MemoryDoctorIssue,
	type MemoryDoctorSync,
	type MemoryDoctorReport,
	diagnoseMemoryStore,
	formatMemoryDoctorReport
} from "./memory/doctor.ts";
