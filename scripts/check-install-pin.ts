#!/usr/bin/env node
/**
 * Audits ~/.pi/agent/settings.json (or --settings <path>) for unpinned git package
 * installations of pi-sawtooth that can silently drift from the local checkout or break
 * across upstream Pi updates.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const sIdx = args.indexOf("--settings");
const settingsPath = resolve(sIdx >= 0 && args[sIdx + 1] ? args[sIdx + 1]! : join(homedir(), ".pi/agent/settings.json"));
const strict = args.includes("--strict");

export interface PinAuditResult {
	settingsPath: string;
	found: boolean;
	entries: Array<{ raw: string; status: "local_path" | "pinned_git" | "unpinned_git"; recommendation?: string }>;
}

export function auditSettingsPin(pathToSettings: string): PinAuditResult {
	if (!existsSync(pathToSettings)) return { settingsPath: pathToSettings, found: false, entries: [] };
	const rawJson = JSON.parse(readFileSync(pathToSettings, "utf8")) as { packages?: unknown[] };
	const pkgs = Array.isArray(rawJson.packages) ? rawJson.packages : [];
	const entries: PinAuditResult["entries"] = [];
	for (const item of pkgs) {
		const raw = typeof item === "string" ? item : item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string" ? (item as { source: string }).source : "";
		if (!raw || !raw.includes("pi-sawtooth")) continue;
		if (!raw.startsWith("git:")) {
			entries.push({ raw, status: "local_path" });
		} else if (/@[^/]+$/.test(raw)) {
			entries.push({ raw, status: "pinned_git" });
		} else {
			entries.push({
				raw,
				status: "unpinned_git",
				recommendation: `Pin to an immutable release tag (e.g. "${raw}@v6.21") or use a local checkout path during development.`,
			});
		}
	}
	return { settingsPath: pathToSettings, found: true, entries };
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const res = auditSettingsPin(settingsPath);
	console.log(JSON.stringify(res, null, 2));
	if (strict && res.entries.some((e) => e.status === "unpinned_git")) process.exit(1);
}
