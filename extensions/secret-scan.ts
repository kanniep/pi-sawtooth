/**
 * Fail-closed secret scanner + redactor (pure stdlib, zero imports).
 * Shared by memory store, BM25 shards, L3 paging refs, EPR logs, and session scrub.
 * Returns rule IDs only — NEVER echoes secret material.
 */

export interface SecretRule {
	id: string;
	pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
	{ id: "private_key_pem", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
	{ id: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
	{ id: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
	{ id: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
	{ id: "openai_key", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
	{ id: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
	{ id: "stripe_key", pattern: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}\b/g },
	{ id: "slack_token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
	{ id: "jwt_token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
	{ id: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+\/=-]{24,}\b/g },
	{ id: "database_url_creds", pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s\/]+:[^@\s]{4,}@/gi },
	{
		id: "generic_secret_assign",
		pattern: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DB_PASSWORD|CLIENT_SECRET)\s*[:=]\s*["']?[A-Za-z0-9\/+=._-]{16,}/gi,
	},
	{
		// v6.6: inline credential assignments such as "user: x, pass: Secret123" (excludes types/env refs).
		id: "password_assign",
		pattern:
			/\b(?:pass(?:word|wd)?|pwd)\s*[:=]\s*["']?(?!process\.env\.|import\.meta\.env\.|\$\{|\[REDACTED)(?=[^\s"',;]{6,})(?=[^\s"',;]*[0-9!@#$%^&*_\-+=])[^\s"',;]+/gi,
	},
];

export interface SecretScanResult {
	clean: boolean;
	rules: string[];
}

/** Pure-stdlib fail-closed secret scanner. Returns rule IDs only — NEVER echoes secret material. */
export function scanForSecrets(text: string): SecretScanResult {
	if (!text) return { clean: true, rules: [] };
	const rules: string[] = [];
	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(text)) rules.push(rule.id);
	}
	return { clean: rules.length === 0, rules };
}

/** Redact matched secrets in-place (used for auto-generated handoffs/summaries and recall artifacts). */
export function redactSecrets(text: string): { text: string; redactedRules: string[] } {
	if (!text) return { text, redactedRules: [] };
	let out = text;
	const redactedRules: string[] = [];
	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(out)) {
			redactedRules.push(rule.id);
			rule.pattern.lastIndex = 0;
			out = out.replace(rule.pattern, "[REDACTED:" + rule.id + "]");
		}
	}
	return { text: out, redactedRules };
}

/**
 * Byte-length-preserving redaction (matches replaced with '*'): safe for live append-only
 * session JSONL files because no offsets or JSON structure shift.
 */
export function redactSecretsSameLength(text: string): { text: string; redactedRules: string[] } {
	if (!text) return { text, redactedRules: [] };
	let out = text;
	const redactedRules: string[] = [];
	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(out)) {
			redactedRules.push(rule.id);
			rule.pattern.lastIndex = 0;
			out = out.replace(rule.pattern, (m) => "*".repeat(m.length));
		}
	}
	return { text: out, redactedRules };
}
