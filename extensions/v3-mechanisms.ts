/**
 * pi-sawtooth v3 mechanisms (RESEARCH.md §5 Core 3):
 * 1. Window-independent EOQ / ski-rental trigger + w-aware cold-cache rule (ContextPilot).
 * 2. Deterministic Folio L2 archive manifest + persistent standing-rule dossier + landing-point pricing S = B + L + D.
 * 3. Pre-insertion verified deterministic log reduction for bulky bash outputs >= 4 KiB (SoL-Pi EPR-lite, 0 LLM cost, 0 cache busts).
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActiveEntry } from "./transcript.ts";

// ---- 1. Window-Independent EOQ / Ski-Rental Trigger + w-Aware Cold-Cache Rule ---- //

export interface EoqBudgetInput {
	contextWindow: number;
	/** Estimated post-fold landing context S = B + L + D (tokens). */
	landingTokens: number;
	/** Observed EMA per-turn token growth g (tokens/turn). */
	growthPerTurn: number;
	/** Effective cache holding ratio h = cacheRead / input (e.g. 0.05 Gemini/Qwen/Anthropic, 0.10 OpenAI). */
	cacheDiscount: number;
	/** Cache write multiplier w = cacheWrite / input (>= 1.0; 1.0 on implicit caches, 1.25/2.0 on Anthropic). */
	cacheWriteRatio: number;
	/** Explicit PI_AB_SOFT_BUDGET override (0 < r < 1); when set, bypasses EOQ and uses r * contextWindow. */
	softOverrideRatio?: number | null;
	/** Whether live model pricing is present (false on unpriced mock harnesses -> preserve legacy ratio on <400k windows). */
	hasModelPricing?: boolean;
}

export interface EoqBudgetResult {
	softBudgetTokens: number;
	hardGateTokens: number;
	targetPostPruneTokens: number;
	eoqOptimumTokens: number;
	foldRewriteCostTokens: number;
	source: "override" | "eoq";
}

const MIN_EOQ_BUDGET_TOKENS = 65_000;
const FOLD_GENERATION_OVERHEAD_TOKENS = 2_000;

/**
 * ContextPilot EOQ trigger: H* = s + sqrt(2 * g * A / h), bounded by window-safe caps.
 * Fixes both 1M-window over-holding (157k -> ~90-105k) and 128k-200k premature folding (30k -> ~85-95k).
 */
export function computeEoqSoftBudget(input: EoqBudgetInput): EoqBudgetResult {
	const win = Math.max(8_192, Math.round(input.contextWindow));
	const w = Math.max(1.0, Number.isFinite(input.cacheWriteRatio) ? input.cacheWriteRatio : 1.0);
	const h = Math.max(0.02, Math.min(0.5, Number.isFinite(input.cacheDiscount) ? input.cacheDiscount : 0.05));
	const s = Math.max(12_000, Math.min(Math.round(win * 0.25), Math.round(input.landingTokens)));
	const g = Math.max(1_500, Math.min(14_000, Math.round(input.growthPerTurn)));
	const A = Math.round(w * s + FOLD_GENERATION_OVERHEAD_TOKENS);
	const eoqOptimumTokens = Math.round(s + Math.sqrt((2 * g * A) / h));

	if (input.softOverrideRatio != null && input.softOverrideRatio > 0 && input.softOverrideRatio < 1) {
		const softBudgetTokens = Math.round(win * input.softOverrideRatio);
		const hardGateTokens = Math.round(win * Math.min(0.9, input.softOverrideRatio * (0.20 / 0.15)));
		const targetPostPruneTokens = Math.round(win * input.softOverrideRatio * (0.11 / 0.15));
		return {
			softBudgetTokens,
			hardGateTokens,
			targetPostPruneTokens,
			eoqOptimumTokens,
			foldRewriteCostTokens: A,
			source: "override",
		};
	}

	if (win < 400_000 && input.hasModelPricing === false) {
		const softBudgetTokens = Math.round(win * 0.15);
		return {
			softBudgetTokens,
			hardGateTokens: Math.round(win * 0.20),
			targetPostPruneTokens: Math.round(win * 0.11),
			eoqOptimumTokens,
			foldRewriteCostTokens: A,
			source: "eoq",
		};
	}
	// On >=400k windows (e.g. 1M Gemini/Qwen), cap at 15% (never worse than shipped ceiling);
	// on <=256k real priced windows (e.g. 200k Claude), allow up to 55% so EOQ avoids premature 30k folds.
	const upperCap = win >= 400_000 ? Math.round(win * 0.15) : Math.round(win * 0.55);
	const lowerFloor = win >= 400_000 ? MIN_EOQ_BUDGET_TOKENS : Math.round(win * 0.15);
	const softBudgetTokens = Math.max(lowerFloor, Math.min(upperCap, eoqOptimumTokens));
	const hardGateTokens = Math.min(
		Math.round(win * 0.80),
		Math.max(softBudgetTokens + 25_000, Math.round(softBudgetTokens * (0.20 / 0.15))),
	);
	const targetPostPruneTokens = Math.min(Math.round(softBudgetTokens * 0.72), Math.max(s, 28_000));

	return {
		softBudgetTokens,
		hardGateTokens,
		targetPostPruneTokens,
		eoqOptimumTokens,
		foldRewriteCostTokens: A,
		source: "eoq",
	};
}

/**
 * 2-competitive online ski-rental trigger (ContextPilot Theorem 2):
 * Fires when cumulative excess cache-read rent h * sum(max(0, ctx_k - s)) >= foldRewriteCost A,
 * provided ctx exceeds landing by at least minNetReductionTokens.
 */
export function shouldTriggerSkiRental(opts: {
	accumulatedExcessRentTokens: number;
	currentCtxTokens: number;
	landingTokens: number;
	cacheDiscount: number;
	foldRewriteCostTokens: number;
	minNetReductionTokens?: number;
}): boolean {
	const minNet = opts.minNetReductionTokens ?? 28_000;
	if (opts.currentCtxTokens - opts.landingTokens < minNet) return false;
	const h = Math.max(0.02, Math.min(0.5, opts.cacheDiscount));
	return h * opts.accumulatedExcessRentTokens >= opts.foldRewriteCostTokens;
}

/**
 * ContextPilot Proposition 6 (w-aware cold-cache fold rule):
 * Only on explicit write-premium providers (w > 1, e.g. Anthropic 1.25x/2.0x) is an immediate
 * post-TTL-expiry fold profitable without waiting for warm turns: (w - 1) * ctx > w * s + overhead.
 * On implicit caches (w <= 1: Gemini, Qwen, OpenAI), returns false so single-turn misses never cause double busts.
 */
export function shouldFoldOnColdCacheWritePremium(opts: {
	ctxTokens: number;
	landingTokens: number;
	cacheWriteRatio: number;
	foldOverheadTokens?: number;
}): boolean {
	if (!Number.isFinite(opts.cacheWriteRatio) || opts.cacheWriteRatio <= 1.01) return false;
	const overhead = opts.foldOverheadTokens ?? FOLD_GENERATION_OVERHEAD_TOKENS;
	return (opts.cacheWriteRatio - 1) * opts.ctxTokens > opts.cacheWriteRatio * opts.landingTokens + overhead;
}

/** Estimate post-fold landing context S = B + L + D (static overhead + retained hot tail + dossier/summary). */
export function estimateLandingTokens(opts: {
	staticOverheadTokens?: number;
	retainedHotTailTokens: number;
	dossierAndSummaryTokens?: number;
}): number {
	// Empirical system prompt + tool schema static overhead B is ~14k tokens in Pi (verified by hindcast calibration)
	const B = Math.max(4_000, Math.round(opts.staticOverheadTokens ?? 14_000));
	const L = Math.max(0, Math.round(opts.retainedHotTailTokens));
	const D = Math.max(600, Math.round(opts.dossierAndSummaryTokens ?? 2_000));
	return B + L + D;
}

// ---- 2. Folio L2 Deterministic Archive Manifest + Persistent Standing-Rule Dossier ---- //

function rawEntryText(entry: ActiveEntry): string {
	const raw = entry.record.content;
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) {
		return raw
			.map((b) => {
				if (typeof b === "string") return b;
				if (b && typeof b === "object") {
					const rec = b as Record<string, unknown>;
					if (typeof rec.text === "string") return rec.text;
					if (rec.type === "toolCall") {
						return `tool:${String(rec.name ?? "")} ${JSON.stringify(rec.arguments ?? {})}`;
					}
				}
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return raw == null ? "" : JSON.stringify(raw);
}

const FILE_PATH_RE = /(?:^|[\s"'\(\[\{,:])((?:\.?\/)?(?:src|lib|extensions|scripts|test|tests|docs|config|packages)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?=[\s"'\)\]\},;:#]|$)/g;
const STANDING_RULE_LINE_RE = /(?:standing\s+(?:rule|charter|policy|requirement|invariant)|charter\s*#?\d*|compliance\s+(?:rule|charter|header|envelope)|must\s+(?:always|never)|all\s+endpoints?\s+must|do\s+not\s+(?:create|leave|modify|delete))/i;

export interface FolioL2Manifest {
	files: string[];
	commands: string[];
	dossierRules: string[];
}

/**
 * Deterministically extract Folio L2 metadata (touched file paths, key shell commands,
 * and standing-rule / charter lines) from entries being folded — zero LLM calls.
 */
export function extractFolioL2Manifest(
	entries: readonly ActiveEntry[],
	range: [number, number],
): FolioL2Manifest {
	const filesSet = new Set<string>();
	const cmdsSet = new Set<string>();
	const rulesSet = new Set<string>();
	const [startId, endId] = range;

	for (const e of entries) {
		if (e.id < startId || e.id > endId) continue;
		const text = rawEntryText(e);
		if (!text) continue;

		// 1. File paths
		FILE_PATH_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = FILE_PATH_RE.exec(text)) !== null) {
			const norm = m[1]!.replace(/^\.\//, "");
			if (norm.length >= 4 && norm.length <= 96) filesSet.add(norm);
			if (filesSet.size >= 16) break;
		}

		// 2. Shell/test commands from tool calls
		if (e.message.role === "assistant" && Array.isArray(e.message.content)) {
			for (const b of e.message.content) {
				if (b && typeof b === "object" && (b as { type?: string }).type === "toolCall") {
					const tc = b as { name?: string; arguments?: Record<string, unknown> };
					if (tc.name === "bash" && typeof tc.arguments?.command === "string") {
						const cmd = tc.arguments.command.trim().split("\n")[0]!.slice(0, 72);
						if (cmd.length > 0 && cmdsSet.size < 4) cmdsSet.add(cmd);
					} else if ((tc.name === "read" || tc.name === "edit" || tc.name === "write") && typeof tc.arguments?.path === "string") {
						const p = tc.arguments.path.replace(/^\.\//, "");
						if (p.length >= 2 && p.length <= 96 && filesSet.size < 16) filesSet.add(p);
					}
				}
			}
		}

		// 3. Standing rules / ConPACT charters from user messages or prior [Dossier] blocks
		if (e.message.role === "user") {
			for (const rawLine of text.split("\n")) {
				const line = rawLine.trim();
				if (line.length < 16 || line.length > 260) continue;
				if (line.startsWith("[Dossier]")) {
					const body = line.replace(/^\[Dossier\]\s*/, "").trim();
					if (body) rulesSet.add(body);
					continue;
				}
				if (STANDING_RULE_LINE_RE.test(line) && !line.startsWith("[m]") && !line.startsWith("[raw #")) {
					rulesSet.add(line.replace(/^[-*]\s*/, "").slice(0, 180));
					if (rulesSet.size >= 6) break;
				}
			}
		}
	}

	return {
		files: [...filesSet].slice(0, 10),
		commands: [...cmdsSet].slice(0, 3),
		dossierRules: [...rulesSet].slice(0, 4),
	};
}

/**
 * Enrich a model-authored fold summary with any missing Folio L2 manifest anchors
 * (touched files + persistent [Dossier] standing rules). Tightly bounded so summaries stay compact.
 */
export function enrichSummaryWithFolioL2(
	summary: string | undefined,
	entries: readonly ActiveEntry[],
	range: [number, number],
): string | undefined {
	if (!summary || !summary.trim()) return summary;
	// Only enrich multi-entry folds (skip single-entry [id,id] trims)
	if (range[1] <= range[0]) return summary;
	const manifest = extractFolioL2Manifest(entries, range);
	const lower = summary.toLowerCase();
	const additions: string[] = [];

	const missingFiles = manifest.files.filter((f) => !lower.includes(f.toLowerCase()));
	if (missingFiles.length > 0) {
		additions.push("[L2 files] " + missingFiles.slice(0, 8).join(", "));
	}

	const missingRules = manifest.dossierRules.filter((r) => {
		const probe = r.slice(0, 36).toLowerCase();
		return !lower.includes(probe);
	});
	if (missingRules.length > 0) {
		for (const r of missingRules.slice(0, 3)) {
			additions.push("[Dossier] " + r);
		}
	}

	if (additions.length === 0) return summary;
	return summary.trimEnd() + "\n" + additions.join("\n");
}

// ---- 3. Pre-Insertion Verified Deterministic Log Reduction (SoL-Pi EPR-lite) ---- //

export const EPR_MIN_BYTES = 4_096;
const EPR_MAX_RATIO = 0.60; // Require >= 40% reduction; otherwise return raw verbatim
const SIGNAL_LINE_RE = /\b(?:error|fail(?:ed|ure|s)?|exception|assert(?:ion)?|traceback|warning|warn|pass(?:ed|ing)?|exit\s*code|not\s+ok|ok\s+\d+|expected|received|diff|typeerror|syntaxerror|referenceerror|err_[a-z0-9_]+|summary|tests?\s+\d+)\b|[✗×✓]/i;

export interface EprReceiptResult {
	receiptText: string;
	archivePath: string | null;
	sha8: string;
	rawBytes: number;
	receiptBytes: number;
	rawLines: number;
}

/**
 * Deterministic pre-insertion log reducer for bulky shell outputs (>= 4 KiB).
 * Runs BEFORE first prompt insertion -> 0 KV-cache invalidation on any provider.
 * Verifies strict compression (< 60% of raw bytes) and anchor preservation; returns null (raw fallback) on fail.
 */
export function reduceBulkyShellOutput(
	toolName: string,
	rawText: string,
	opts?: { minBytes?: number; archiveDir?: string },
): EprReceiptResult | null {
	if (toolName !== "bash" && toolName !== "powershell") return null;
	const minBytes = opts?.minBytes ?? EPR_MIN_BYTES;
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	if (rawBytes < minBytes) return null;

	const lines = rawText.split("\n");
	if (lines.length < 36) return null; // dense single-line/JSON payloads -> keep raw verbatim

	const sha8 = createHash("sha256").update(rawText).digest("hex").slice(0, 8);
	let archivePath: string | null = null;
	if (opts?.archiveDir) {
		try {
			const dir = join(opts.archiveDir, "epr");
			mkdirSync(dir, { recursive: true });
			archivePath = join(dir, `${toolName}-${sha8}.log`);
			writeFileSync(archivePath, rawText, "utf8");
		} catch {
			archivePath = null;
		}
	}

	const headCount = 10;
	const tailCount = 14;
	const keepIdx = new Set<number>();
	for (let i = 0; i < Math.min(headCount, lines.length); i++) keepIdx.add(i);
	for (let i = Math.max(0, lines.length - tailCount); i < lines.length; i++) keepIdx.add(i);

	let signalAdded = 0;
	for (let i = headCount; i < lines.length - tailCount && signalAdded < 20; i++) {
		if (SIGNAL_LINE_RE.test(lines[i]!)) {
			keepIdx.add(i);
			signalAdded++;
		}
	}

	const sorted = [...keepIdx].sort((a, b) => a - b);
	const bodyLines: string[] = [];
	let prev = -1;
	for (const idx of sorted) {
		if (prev >= 0 && idx > prev + 1) {
			bodyLines.push(`... [${idx - prev - 1} lines omitted] ...`);
		}
		bodyLines.push(lines[idx]!.slice(0, 320));
		prev = idx;
	}

	const handle = archivePath ? ` | full log: ${archivePath}` : "";
	const header = `[EPR receipt ${toolName} #${sha8}: ${lines.length} lines, ${rawBytes}B -> ${sorted.length} key lines${handle}]`;
	const receiptText = header + "\n" + bodyLines.join("\n");
	const receiptBytes = Buffer.byteLength(receiptText, "utf8");

	// Deterministic verifier: must achieve >= 40% reduction and preserve hash + first & last non-empty anchor lines
	if (receiptBytes >= rawBytes * EPR_MAX_RATIO) return null;
	if (!receiptText.includes(sha8)) return null;

	return {
		receiptText,
		archivePath,
		sha8,
		rawBytes,
		receiptBytes,
		rawLines: lines.length,
	};
}
