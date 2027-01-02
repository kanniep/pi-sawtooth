// Split from v3-mechanisms.ts: pre-insertion verified deterministic log reduction (SoL-Pi EPR-lite).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./secret-scan.ts";

// ---- 3. Pre-Insertion Verified Deterministic Log Reduction (SoL-Pi EPR-lite) ---- //

export const EPR_MIN_BYTES = 4_096;
export const EPR_MIN_CHARS = 3_500; // Prevents UTF-8 non-ASCII (e.g. Thai/CJK at ~2.5-3B/char) from shredding short outputs
export const CODEMODE_EPR_MIN_BYTES = 16_384;
export const READ_EPR_MIN_BYTES = 16_384;
const EPR_MAX_RATIO = 0.60; // Require >= 40% reduction; otherwise return raw verbatim
const EPR_JSON_SKIP_MAX_BYTES = 32_768;
const EPR_PROSE_SKIP_MAX_BYTES = 32_768;
const EPR_PROSE_SKIP_MAX_CHARS = 24_000;
const SIGNAL_LINE_RE = /\b(?:error|fail(?:ed|ure|s)?|exception|assert(?:ion)?|traceback|warning|warn|pass(?:ed|ing)?|exit\s*code|not\s+ok|ok\s+\d+|expected|received|diff|typeerror|syntaxerror|referenceerror|err_[a-z0-9_]+|summary|tests?\s+\d+)\b|[✗×✓]/i;
const LOG_NOISE_LINE_RE =
	/^\s*(?:[✔✓✗✖×]|\[?(?:info|debug|trace|warn|notice|ok|pass|fail|skip|verbose)\]?\b|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\d{2}:\d{2}:\d{2}|ok\s+\d+|not\s+ok\s+\d+|\+\s|npm\s|yarn\s|pnpm\s|cargo\s|gcc\s|clang\s|tsc\s|compiling\b|building\b|downloading\b|fetching\b|installing\b|unpacking\b|step\s+\d+\/\d+|#\d+\s+(?:DONE|CACHED|\d+\.\d+))/i;
const PRETTY_JSON_LINE_RE = /^\s*(?:"[^"\\]*(?:\\.[^"\\]*)*"\s*:|[\[\]{}],?$|(?:true|false|null|-?\d+(?:\.\d+)?),?$)/;

/**
 * Detect structured data payloads (JSON, JSONL, or non-repetitive markdown/tables/reports)
 * where stripping middle lines forces an immediate boomerang re-read of the archived file.
 */
/** Strip Pi-Bolt / runner metadata envelope lines ("Wall time ...", "Exit code ...", "Output:") before inspecting payload shape. */
function stripShellEnvelope(rawText: string): string {
	const lines = rawText.split("\n");
	let start = 0;
	while (start < Math.min(6, lines.length)) {
		const t = lines[start]!.trim();
		if (!t || /^(?:Wall time\s+[\d.]+\s*(?:s|sec(?:ond)?s?)|Exit code\s*:?\s*-?\d+|Script completed|Output\s*:)$/i.test(t)) {
			start++;
		} else {
			break;
		}
	}
	return start > 0 ? lines.slice(start).join("\n") : rawText;
}

function isStructuredDataShellOutput(
	rawText: string,
	lines: readonly string[],
	rawBytes: number,
	headSnapshotCache = false,
): boolean {
	const body = stripShellEnvelope(rawText);
	const bodyLines = body === rawText ? lines : body.split("\n");
	const trimmed = body.trim();
	const nonEmpty = bodyLines.map((l) => l.trim()).filter((l) => l.length > 0);
	const jsonSkipMaxBytes = headSnapshotCache ? 4_096 : EPR_JSON_SKIP_MAX_BYTES;
	const proseSkipMaxBytes = headSnapshotCache ? 4_096 : EPR_PROSE_SKIP_MAX_BYTES;
	const proseSkipMaxChars = headSnapshotCache ? 4_000 : EPR_PROSE_SKIP_MAX_CHARS;

	if (rawBytes <= jsonSkipMaxBytes) {
		if (
			(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
			(trimmed.startsWith("[") && trimmed.endsWith("]"))
		) {
			try {
				JSON.parse(trimmed);
				return true;
			} catch {
				// Not valid JSON; continue structural checks
			}
		}
		if (nonEmpty.length >= 6) {
			let jsonlLines = 0;
			let prettyJsonLines = 0;
			const startsJson = trimmed.startsWith("{") || trimmed.startsWith("[");
			for (const l of nonEmpty) {
				if ((l.startsWith("{") && l.endsWith("}")) || (l.startsWith("[") && l.endsWith("]"))) {
					jsonlLines++;
				}
				if (startsJson && PRETTY_JSON_LINE_RE.test(l)) {
					prettyJsonLines++;
				}
			}
			if (jsonlLines / nonEmpty.length >= 0.6) return true;
			if (startsJson && prettyJsonLines / nonEmpty.length >= 0.65) return true;
		}
	}

	if (rawBytes <= proseSkipMaxBytes || body.length <= proseSkipMaxChars) {
		// Unified git diffs & patches: model needs exact hunks; shredding causes immediate boomerangs.
		let diffHunks = 0;
		let mdHeadings = 0;
		let mdTableRows = 0;
		let noisy = 0;
		const hasFrontmatter = trimmed.startsWith("---") && /\n(?:url|title|words|source)\s*:/i.test(trimmed.slice(0, 600));
		if (hasFrontmatter) return true;
		for (const l of nonEmpty) {
			if (l.startsWith("diff --git ") || l.startsWith("@@ -")) diffHunks++;
			if (/^#{1,4}\s+\S/.test(l)) mdHeadings++;
			if (/^\|.+\|$/.test(l)) mdTableRows++;
			if (LOG_NOISE_LINE_RE.test(l)) noisy++;
		}
		if (diffHunks >= 2) return true;
		if ((mdHeadings >= 3 || mdTableRows >= 4) && nonEmpty.length > 0 && noisy / nonEmpty.length < 0.1) return true;

		if (bodyLines.length < 300 && nonEmpty.length >= 10) {
			// Normalize numbers so repetitive log lines ("step 1", "step 2", "module_3") collapse
			// to one template while genuine reports/tables/exports keep high template diversity.
			const templates = new Set(nonEmpty.map((l) => l.replace(/\b\d+\b/g, "#")));
			const uniqueTemplateRatio = templates.size / nonEmpty.length;
			if (noisy / nonEmpty.length < 0.08 && uniqueTemplateRatio >= 0.80) {
				return true;
			}
		}
	}
	return false;
}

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
	opts?: { minBytes?: number; archiveDir?: string; headSnapshotCache?: boolean; archiveHandle?: string },
): EprReceiptResult | null {
	if (toolName !== "bash" && toolName !== "powershell") return null;
	const minBytes = opts?.minBytes ?? (opts?.headSnapshotCache ? 3_072 : EPR_MIN_BYTES);
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	if (rawBytes < minBytes) return null;
	// Guard against UTF-8 multi-byte expansion (Thai/CJK ~2.5-3B/char): require proportional character length too.
	if (opts?.minBytes == null && !opts?.headSnapshotCache && rawText.length < EPR_MIN_CHARS) return null;

	const lines = rawText.split("\n");
	if (lines.length < (opts?.headSnapshotCache ? 24 : 36)) return null; // dense single-line/JSON payloads -> keep raw verbatim
	if (isStructuredDataShellOutput(rawText, lines, rawBytes, Boolean(opts?.headSnapshotCache))) return null;

	const sha8 = createHash("sha256").update(rawText).digest("hex").slice(0, 8);
	let archivePath: string | null = null;
	if (opts?.archiveDir) {
		try {
			const dir = join(opts.archiveDir, "epr");
			mkdirSync(dir, { recursive: true });
			archivePath = join(dir, `${toolName}-${sha8}.log`);
			writeFileSync(archivePath, redactSecrets(rawText).text, "utf8");
		} catch {
			archivePath = null;
		}
	}

	const headCount = 10;
	const tailCount = 14;
	const keepIdx = new Set<number>();
	for (let i = 0; i < Math.min(headCount, lines.length); i++) keepIdx.add(i);
	for (let i = Math.max(0, lines.length - tailCount); i < lines.length; i++) keepIdx.add(i);

	// Prioritize failure/error lines over passing lines so the 20-line signal budget is
	// never crowded out by early ✔/ok output (real npm test / rg logs).
	const ERROR_SIGNAL_RE =
		/\b(?:error|fail(?:ed|ure|s)?|exception|assert(?:ion)?|traceback|not\s+ok|typeerror|syntaxerror|referenceerror|err_[a-z0-9_]+)\b|[✗×✖]/i;
	let signalAdded = 0;
	for (let i = headCount; i < lines.length - tailCount && signalAdded < 20; i++) {
		if (ERROR_SIGNAL_RE.test(lines[i]!)) {
			keepIdx.add(i);
			signalAdded++;
		}
	}
	for (let i = headCount; i < lines.length - tailCount && signalAdded < 20; i++) {
		if (!keepIdx.has(i) && SIGNAL_LINE_RE.test(lines[i]!)) {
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
		bodyLines.push(redactSecrets(lines[idx]!.slice(0, 320)).text);
		prev = idx;
	}

	// Advertise read_ref (supports bounded startLine/endLine) rather than raw filesystem path
	// so agents slice instead of dumping the whole archived log back into context via tools.read.
	const handle = opts?.archiveHandle
		? ` | ${opts.archiveHandle}`
		: archivePath
			? ` | recall: read_ref({id:"epr_${sha8}"}) (slice with startLine/endLine)`
			: "";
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

/**
 * Deterministic pre-insertion reducer for bulky `read` results (>= 16 KiB).
 * Pi's read caps at 2000 lines / 50 KB, so wide-but-short files (minified bundles,
 * long-line logs, CJK prose) can enter context at ~12k tokens untouched.
 * Head/tail preview + lossless on-disk archive; the source file remains sliceable
 * via read({path, offset, limit}). Runs BEFORE first prompt insertion -> 0 KV-cache
 * invalidation. Verifies strict compression (< 60% of raw bytes); null = raw fallback.
 */
export function reduceBulkyReadOutput(
	rawText: string,
	opts: { path: string; offset?: number; archiveDir?: string; minBytes?: number },
): EprReceiptResult | null {
	const minBytes = opts.minBytes ?? READ_EPR_MIN_BYTES;
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	if (rawBytes < minBytes) return null;
	const lines = rawText.split("\n");
	const sha8 = createHash("sha256").update(rawText).digest("hex").slice(0, 8);
	let archivePath: string | null = null;
	if (opts.archiveDir) {
		try {
			mkdirSync(opts.archiveDir, { recursive: true });
			archivePath = join(opts.archiveDir, `read-${sha8}.log`);
			writeFileSync(archivePath, redactSecrets(rawText).text, "utf8");
		} catch {
			archivePath = null;
		}
	}
	// Head/tail preview with byte budgets (head <= 6 KiB / 120 lines, tail <= 3 KiB / 60 lines).
	// Long lines capped at 320 chars; archive + source file are the lossless stores.
	const HEAD_LINES = 120;
	const TAIL_LINES = 60;
	const HEAD_BYTES = 6_144;
	const TAIL_BYTES = 3_072;
	const LINE_CAP = 320;
	let capped = false;
	const head: string[] = [];
	let headBytes = 0;
	for (let i = 0; i < Math.min(HEAD_LINES, lines.length); i++) {
		const full = lines[i]!;
		if (full.length > LINE_CAP) capped = true;
		const l = redactSecrets(full.slice(0, LINE_CAP)).text;
		const b = Buffer.byteLength(l, "utf8") + 1;
		if (headBytes + b > HEAD_BYTES && head.length > 0) break;
		head.push(l);
		headBytes += b;
	}
	const tail: string[] = [];
	let tailBytes = 0;
	const tailStart = Math.max(head.length, lines.length - TAIL_LINES);
	for (let i = lines.length - 1; i >= tailStart; i--) {
		const full = lines[i]!;
		if (full.length > LINE_CAP) capped = true;
		const l = redactSecrets(full.slice(0, LINE_CAP)).text;
		const b = Buffer.byteLength(l, "utf8") + 1;
		if (tailBytes + b > TAIL_BYTES && tail.length > 0) break;
		tail.unshift(l);
		tailBytes += b;
	}
	const omitted = lines.length - head.length - tail.length;
	const handle = archivePath ? ` | recall: read_ref({id:"epr_${sha8}"}) (slice with startLine/endLine)` : "";
	const header = `[EPR receipt read #${sha8}: ${lines.length} lines, ${rawBytes}B -> head ${head.length}/tail ${tail.length}${handle}]`;
	const parts: string[] = [header, ...head];
	if (omitted > 0 || capped) {
		const baseOffset = opts.offset ?? 1;
		const sliceHint =
			omitted > 0
				? `; slice: read({path:${JSON.stringify(opts.path)}, offset:${baseOffset + head.length}, limit:${omitted}})`
				: "";
		parts.push(`... [${omitted} lines omitted — full file: ${opts.path} (${rawBytes}B, ${lines.length} lines)${sliceHint}] ...`);
	}
	parts.push(...tail);
	const receiptText = parts.join("\n");
	const receiptBytes = Buffer.byteLength(receiptText, "utf8");
	// Deterministic verifier: >= 40% reduction + hash anchor; otherwise keep raw verbatim.
	if (receiptBytes >= rawBytes * EPR_MAX_RATIO) return null;
	if (!receiptText.includes(sha8)) return null;
	return { receiptText, archivePath, sha8, rawBytes, receiptBytes, rawLines: lines.length };
}

function unescapeJsonStringFragment(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && i + 1 < raw.length) {
			const nxt = raw[i + 1]!;
			if (nxt === "n") { out += "\n"; i++; continue; }
			if (nxt === "r") { out += "\r"; i++; continue; }
			if (nxt === "t") { out += "\t"; i++; continue; }
			if (nxt === '"') { out += '"'; i++; continue; }
			if (nxt === "\\") { out += "\\"; i++; continue; }
			if (nxt === "/") { out += "/"; i++; continue; }
			if (nxt === "u" && i + 5 < raw.length && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
				out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
				i += 5;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/**
 * Best-effort top-level key extractor for Pi-Bolt-truncated single-line JSON objects
 * (e.g. 40 KiB codemode outputs cut mid-string before the closing brace).
 */
function extractTruncatedJsonEntries(text: string): Array<{ key: string; value: string; truncated: boolean }> | null {
	const s = text.trim();
	if (!s.startsWith("{")) return null;
	const entries: Array<{ key: string; value: string; truncated: boolean }> = [];
	let i = 1;
	const n = s.length;
	const skipWs = () => {
		while (i < n && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++;
	};
	const readString = (): { value: string; closed: boolean } | null => {
		if (s[i] !== '"') return null;
		i++;
		const start = i;
		while (i < n) {
			const c = s[i]!;
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === '"') {
				const raw = s.slice(start, i);
				i++;
				return { value: unescapeJsonStringFragment(raw), closed: true };
			}
			i++;
		}
		return { value: unescapeJsonStringFragment(s.slice(start)), closed: false };
	};

	while (i < n && entries.length < 64) {
		skipWs();
		if (i >= n || s[i] === "}") break;
		if (s[i] === ",") { i++; continue; }
		const keyRes = readString();
		if (!keyRes || !keyRes.closed) break;
		skipWs();
		if (s[i] !== ":") break;
		i++;
		skipWs();
		if (i >= n) break;
		const ch = s[i]!;
		if (ch === '"') {
			const valRes = readString();
			if (!valRes) break;
			entries.push({ key: keyRes.value, value: valRes.value, truncated: !valRes.closed });
			if (!valRes.closed) break;
		} else if (ch === "{" || ch === "[") {
			const start = i;
			let depth = 0;
			let inStr = false;
			let closed = false;
			while (i < n) {
				const c = s[i]!;
				if (inStr) {
					if (c === "\\") { i += 2; continue; }
					if (c === '"') inStr = false;
				} else {
					if (c === '"') inStr = true;
					else if (c === "{" || c === "[") depth++;
					else if (c === "}" || c === "]") {
						depth--;
						if (depth === 0) { i++; closed = true; break; }
					}
				}
				i++;
			}
			const rawSlice = s.slice(start, i);
			let rendered = rawSlice;
			if (closed) {
				try {
					rendered = JSON.stringify(JSON.parse(rawSlice), null, 2);
				} catch {
					rendered = unescapeJsonStringFragment(rawSlice);
				}
			} else {
				rendered = unescapeJsonStringFragment(rawSlice);
			}
			entries.push({ key: keyRes.value, value: rendered, truncated: !closed });
			if (!closed) break;
		} else {
			const start = i;
			while (i < n && s[i] !== "," && s[i] !== "}") i++;
			entries.push({ key: keyRes.value, value: s.slice(start, i).trim(), truncated: i >= n });
		}
	}
	return entries.length > 0 ? entries : null;
}

/**
 * Conservative pre-insertion structured reducer for mega codemode returns (>= 24 KiB).
 * Expands JSON object payloads (including Pi-Bolt-truncated JSON) into unescaped multi-line
 * per-key sections before archiving so read_ref({id:"cm_...", startLine, endLine}) supports
 * real line-range slicing, and keeps small keys + generous previews inline to avoid boomerangs.
 */
export function reduceBulkyCodemodeOutput(
	rawText: string,
	opts?: {
		minBytes?: number;
		archiveDir?: string;
		isError?: boolean;
		headSnapshotCache?: boolean;
		archiveHandle?: string;
	},
): EprReceiptResult | null {
	if (opts?.isError) return null;
	if (/^Script failed\b/i.test(rawText.trimStart())) return null;
	// Never re-EPR an explicit read_ref page-in result.
	if (/\[Ref\s+#/.test(rawText.slice(0, 600))) return null;
	const minBytes = opts?.minBytes ?? (opts?.headSnapshotCache ? 4_096 : CODEMODE_EPR_MIN_BYTES);
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	if (rawBytes < minBytes) return null;

	const sha8 = createHash("sha256").update(rawText).digest("hex").slice(0, 8);

	// Split Pi-Bolt codemode envelope ("Script completed\nWall time ...\nOutput:\n...") from body.
	let envelopePrefix = "";
	let bodyRaw = rawText;
	const outMarker = "\nOutput:\n";
	const outIdx = rawText.indexOf(outMarker);
	if (outIdx >= 0 && outIdx < 240) {
		envelopePrefix = rawText.slice(0, outIdx + outMarker.length);
		bodyRaw = rawText.slice(outIdx + outMarker.length);
	}

	// Detect leading blank lines + Pi-Bolt truncation warning lines before JSON body.
	let warningPrefix = "";
	let payloadText = bodyRaw;
	const bodyLines = bodyRaw.split("\n");
	let firstPayloadLine = 0;
	while (firstPayloadLine < Math.min(8, bodyLines.length)) {
		const t = bodyLines[firstPayloadLine]!.trim();
		if (!t || /^(?:Warning: truncated output|Total output lines:)/i.test(t)) {
			firstPayloadLine++;
		} else {
			break;
		}
	}
	if (firstPayloadLine > 0) {
		const bannerLines = bodyLines.slice(0, firstPayloadLine).filter((l) => l.trim().length > 0);
		warningPrefix = bannerLines.length > 0 ? bannerLines.join("\n") + "\n" : "";
		payloadText = bodyLines.slice(firstPayloadLine).join("\n");
	}

	// Attempt to parse JSON object payload (or best-effort unpack truncated JSON) into key sections.
	let keyEntries: Array<{ key: string; value: string; truncated: boolean }> | null = null;
	const trimmedPayload = payloadText.trim();
	if (trimmedPayload.startsWith("{") && trimmedPayload.endsWith("}")) {
		try {
			const val = JSON.parse(trimmedPayload);
			if (val && typeof val === "object" && !Array.isArray(val)) {
				keyEntries = Object.entries(val as Record<string, unknown>).map(([k, v]) => ({
					key: k,
					value: typeof v === "string" ? v : JSON.stringify(v, null, 2),
					truncated: false,
				}));
			}
		} catch {
			// Fall through to truncated-JSON unpacker
		}
	}
	if (!keyEntries && trimmedPayload.startsWith("{")) {
		keyEntries = extractTruncatedJsonEntries(trimmedPayload);
	}

	const keyStartLine = new Map<string, number>();
	const keyEndLine = new Map<string, number>();
	let redactedArchiveText: string;
	if (keyEntries && keyEntries.length > 0) {
		// Render each key as an unescaped multi-line section so read_ref(startLine, endLine) slices cleanly.
		const prefixText = redactSecrets(envelopePrefix + warningPrefix).text;
		const linesOut: string[] = prefixText.length > 0 ? prefixText.replace(/\n$/, "").split("\n") : [];
		for (const entry of keyEntries) {
			const safeVal = redactSecrets(entry.value).text;
			const valLines = safeVal.split("\n");
			const valBytes = Buffer.byteLength(safeVal, "utf8");
			const truncTag = entry.truncated ? ", truncated" : "";
			const startLine = linesOut.length + 1;
			linesOut.push(`=== [${entry.key}] (${valBytes}B, ${valLines.length} lines${truncTag}) ===`);
			for (const l of valLines) linesOut.push(l);
			const endLine = linesOut.length;
			if (!keyStartLine.has(entry.key)) {
				keyStartLine.set(entry.key, startLine);
				keyEndLine.set(entry.key, endLine);
			}
		}
		redactedArchiveText = linesOut.join("\n");
	} else {
		// Non-object single-line escaped text (e.g. truncated JSON array): expand literal \n if ultra-wide.
		const rawLineCount = trimmedPayload.split("\n").length;
		if (rawLineCount <= 4 && rawBytes >= 8_192 && (trimmedPayload.match(/\\n/g)?.length ?? 0) >= 8) {
			redactedArchiveText = redactSecrets(
				envelopePrefix + warningPrefix + unescapeJsonStringFragment(trimmedPayload),
			).text;
		} else {
			redactedArchiveText = redactSecrets(rawText).text;
		}
	}
	const archiveLines = redactedArchiveText.split("\n");

	let archivePath: string | null = null;
	if (opts?.archiveDir) {
		try {
			const dir = join(opts.archiveDir, "epr");
			mkdirSync(dir, { recursive: true });
			archivePath = join(dir, `codemode-${sha8}.txt`);
			writeFileSync(archivePath, redactedArchiveText, "utf8");
		} catch {
			archivePath = null;
		}
	}

	const refTag = opts?.archiveHandle
		? opts.archiveHandle.replace(/^recall:\s*/, "")
		: `read_ref({id:"cm_${sha8}"})`;
	const handle = opts?.archiveHandle
		? ` | ${opts.archiveHandle}`
		: archivePath
			? ` | recall: read_ref({id:"cm_${sha8}"}) (slice with startLine/endLine)`
			: "";
	const inlineBudgetChars = opts?.headSnapshotCache ? 1_600 : 6_000;
	const inlineEntryCap = opts?.headSnapshotCache ? 600 : 1_400;
	const headMaxChars = opts?.headSnapshotCache ? 1_100 : 4_200;
	const tailMaxChars = opts?.headSnapshotCache ? 600 : 2_000;

	let summaryBody: string;
	if (keyEntries && keyEntries.length > 0) {
		let inlineUsed = 0;
		const keySections: string[] = [];
		for (const entry of keyEntries) {
			const k = entry.key;
			const safeVal = redactSecrets(entry.value).text;
			const valBytes = Buffer.byteLength(safeVal, "utf8");
			const sLn = keyStartLine.get(k);
			const eLn = keyEndLine.get(k);
			const lineHint = sLn !== undefined && eLn !== undefined ? `L${sLn}-${eLn}, ` : "";
			const truncTag = entry.truncated ? ", truncated" : "";
			if (safeVal.length <= inlineEntryCap && inlineUsed + safeVal.length <= inlineBudgetChars) {
				inlineUsed += safeVal.length;
				keySections.push(`[${k}] (${lineHint}${valBytes}B${truncTag}):\n${safeVal}`);
			} else {
				const headPreview = safeVal.slice(0, opts?.headSnapshotCache ? 320 : 480).replace(/\n+$/g, "");
				const tailPreview = safeVal.length > 720 ? safeVal.slice(-(opts?.headSnapshotCache ? 140 : 200)).replace(/^\n+/g, "") : "";
				const preview = tailPreview
					? `${headPreview}\n... [${valBytes}B total] ...\n${tailPreview}`
					: headPreview;
				keySections.push(`[${k}] (${lineHint}${valBytes}B${truncTag} — use ${refTag} L${sLn ?? 1}-${Math.min(eLn ?? 120, (sLn ?? 1) + 120)}):\n${preview}`);
			}
		}
		summaryBody = keySections.join("\n\n");
	} else {
		// Non-JSON bulky output: keep head + error/signal lines + tail
		const safeLines = redactSecrets(payloadText).text.split("\n");
		const outParts: string[] = [];
		if (safeLines.length <= 8) {
			// Few ultra-long lines (e.g. truncated single-line JSON): slice head + tail by characters
			const flat = safeLines.join("\n");
			outParts.push(flat.slice(0, headMaxChars));
			outParts.push(`... [${Math.max(0, flat.length - (headMaxChars + tailMaxChars))} chars omitted — page in via ${refTag}] ...`);
			outParts.push(flat.slice(-tailMaxChars));
		} else {
			const keepIdx = new Set<number>();
			let headChars = 0;
			for (let i = 0; i < Math.min(opts?.headSnapshotCache ? 22 : 45, safeLines.length) && headChars < headMaxChars; i++) {
				keepIdx.add(i);
				headChars += safeLines[i]!.length + 1;
			}
			let tailChars = 0;
			for (let i = safeLines.length - 1; i >= Math.max(0, safeLines.length - 20) && tailChars < tailMaxChars; i--) {
				keepIdx.add(i);
				tailChars += safeLines[i]!.length + 1;
			}
			let sigCount = 0;
			for (let i = 0; i < safeLines.length && sigCount < 15; i++) {
				if (!keepIdx.has(i) && SIGNAL_LINE_RE.test(safeLines[i]!)) {
					keepIdx.add(i);
					sigCount++;
				}
			}
			const sorted = [...keepIdx].sort((a, b) => a - b);
			let prev = -1;
			for (const idx of sorted) {
				if (prev >= 0 && idx > prev + 1) {
					outParts.push(`... [${idx - prev - 1} lines omitted] ...`);
				}
				outParts.push(safeLines[idx]!.slice(0, 400));
				prev = idx;
			}
		}
		summaryBody = outParts.join("\n");
	}

	const header = `[EPR receipt codemode #${sha8}: ${archiveLines.length} lines, ${rawBytes}B${handle}]`;
	const receiptText = `${envelopePrefix}${warningPrefix}${header}\n${summaryBody}`;
	const receiptBytes = Buffer.byteLength(receiptText, "utf8");
	if (receiptBytes >= rawBytes * EPR_MAX_RATIO) return null;
	if (!receiptText.includes(sha8)) return null;

	return {
		receiptText,
		archivePath,
		sha8,
		rawBytes,
		receiptBytes,
		rawLines: archiveLines.length,
	};
}
