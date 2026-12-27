/**
 * v6.6 recall-artifact secret scrub: walks pi-sawtooth shards / paging refs / checkpoints / EPR logs
 * (and optionally Pi session JSONLs with byte-length-preserving redaction).
 * Reports counts + rule IDs only — never echoes secret material.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { redactSecrets, redactSecretsSameLength, scanForSecrets } from "./secret-scan.ts";

export interface ScrubResult {
	scanned: number;
	filesWithSecrets: number;
	filesScrubbed: number;
	rules: Record<string, number>;
}

function walkFiles(dir: string, out: string[] = [], depth = 0): string[] {
	if (depth > 6 || !existsSync(dir)) return out;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		const p = join(dir, name);
		let st;
		try {
			st = statSync(p);
		} catch {
			continue;
		}
		if (st.isDirectory()) walkFiles(p, out, depth + 1);
		else if (st.isFile()) out.push(p);
	}
	return out;
}

function isRecallArtifact(rel: string): boolean {
	return (
		/^projects\/[^/]+\/shards\/[^/]+\.json$/.test(rel) ||
		/^sessions\/[^/]+\/(?:v4-paging\.json|transcript\.jsonl)$/.test(rel) ||
		/^sessions\/[^/]+\/\.state\/[^/]+$/.test(rel) ||
		/^sessions\/[^/]+\/refs\/[^/]+$/.test(rel) ||
		/^sessions\/[^/]+\/epr\/[^/]+$/.test(rel)
	);
}

function isSessionJsonl(rel: string): boolean {
	// rel is relative to <agentDir>/sessions: <project-dir>/<session>.jsonl
	return /^[^/]+\/[^/]+\.jsonl$/.test(rel);
}

export function scrubAgentArtifacts(
	agentDir: string,
	opts: { apply?: boolean; sessions?: boolean } = {},
): ScrubResult {
	const result: ScrubResult = { scanned: 0, filesWithSecrets: 0, filesScrubbed: 0, rules: {} };
	const bump = (rules: string[]): void => {
		for (const r of rules) result.rules[r] = (result.rules[r] ?? 0) + 1;
	};

	const sawtoothDir = join(agentDir, "pi-sawtooth");
	for (const file of walkFiles(sawtoothDir)) {
		const rel = relative(sawtoothDir, file).split("\\").join("/");
		if (!isRecallArtifact(rel)) continue;
		result.scanned++;
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const scan = scanForSecrets(text);
		if (scan.clean) continue;
		result.filesWithSecrets++;
		bump(scan.rules);
		if (!opts.apply) continue;
		const red = redactSecrets(text);
		if (red.text !== text) {
			try {
				writeFileSync(file, red.text, "utf8");
				result.filesScrubbed++;
			} catch {
				// leave file untouched on write failure
			}
		}
	}

	if (opts.sessions) {
		const sessionsDir = join(agentDir, "sessions");
		for (const file of walkFiles(sessionsDir)) {
			const rel = relative(sessionsDir, file).split("\\").join("/");
			if (!isSessionJsonl(rel)) continue;
			result.scanned++;
			let text: string;
			try {
				text = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			const scan = scanForSecrets(text);
			if (scan.clean) continue;
			result.filesWithSecrets++;
			bump(scan.rules);
			if (!opts.apply) continue;
			const red = redactSecretsSameLength(text);
			if (red.text !== text) {
				try {
					writeFileSync(file, red.text, "utf8");
					result.filesScrubbed++;
				} catch {
					// leave file untouched on write failure
				}
			}
		}
	}

	return result;
}
