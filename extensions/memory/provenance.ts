// ---- Provenance Verification & OWASP ASI06 Sanitization ---- //

import {
	join
} from "node:path";
import {
	verifyProvenanceSpecs,
	type VerifyStatus
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	stripPrivateTags
} from "./privacy.ts";

export type MemoryVerifyStatus = VerifyStatus;

export function verifyMemory(mem: MemoryEntry, cwd: string): MemoryVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	return verifyProvenanceSpecs(mem.prov, cwd).status;
}

/** Human-facing list badge: distinguishes intentional file-less rules/sessions from unanchored code facts. */
export function formatMemoryStatusBadge(mem: MemoryEntry, status: MemoryVerifyStatus): string {
	if (status !== "UNVERIFIED") return status;
	if (mem.type === "session") return "SESSION";
	if (
		mem.slugDir === "_global" ||
		mem.slugDir === "_leads" ||
		mem.category === "user" ||
		mem.category === "feedback" ||
		mem.category === "reference" ||
		mem.tags.includes("must")
	) {
		return "RULE";
	}
	return "UNVERIFIED";
}

const INJECTION_RE =
	/(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s+prompt|you\s+are\s+now\s+|disregard\s+all\s+|jailbreak|<\/?(?:system|assistant|tool_call|instructions)[^>]*>)/gi;

export function sanitizeMemoryLine(text: string, maxChars = 140): string {
	const cleaned = stripPrivateTags(text)
		.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\[m\]/gi, "[mem]")
		.replace(INJECTION_RE, "[filtered]")
		.replace(/\s{2,}/g, " ")
		.trim();
	return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;
}

export function sanitizeMemorySnippet(body: string, maxLines = 4): string {
	const cleaned = stripPrivateTags(body).text;
	const lines = cleaned
		.split("\n")
		.map((l) => sanitizeMemoryLine(l, 160))
		.filter(Boolean);
	return lines.slice(0, maxLines).join("\n");
}

