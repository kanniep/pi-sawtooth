// ---- Fail-Closed Privacy & Secret Scanner (shared module: secret-scan.ts, v6.6) ---- //

/** Strip <private>...</private> blocks before saving to persistent memory or BM25 shards. */
export function stripPrivateTags(text: string): { text: string; redactedCount: number } {
	if (!text || !text.includes("<")) return { text, redactedCount: 0 };
	let redactedCount = 0;
	const cleaned = text.replace(/<private>[\s\S]*?<\/private>/gi, () => {
		redactedCount++;
		return "";
	});
	return {
		text: redactedCount > 0 ? cleaned.replace(/\n{3,}/g, "\n\n").trim() : text,
		redactedCount,
	};
}

