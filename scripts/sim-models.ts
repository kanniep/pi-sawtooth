

export interface PricingTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}


export interface SimModelSpec {
	id: string;
	provider: string;
	api: string;
	contextWindow: number;
	/** True ONLY for APIs billing explicit cache_control writes at 1.25x (Anthropic/Bedrock). */
	explicitCacheWrite: boolean;
	/** True for implicit head-snapshot caches (Gemini): any mid-prefix mutation resets cacheRead to static sysBlocks. */
	headSnapshotCache?: boolean;
	minPrefixTokens: number;
	ttlMs: number;
	/** Empirical warm-eligible spontaneous miss probability per call (replica/capacity eviction). */
	spontaneousMissProb: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	tiers?: PricingTier[];
}


export const SIM_MODELS: Record<string, SimModelSpec> = {
	"qwen4-max": {
		id: "qwen4-max",
		provider: "alibaba-maas",
		api: "openai-completions",
		contextWindow: 1_000_000,
		explicitCacheWrite: false, // cacheWrite=0 on all 2,088 observed calls; bust billed at 1.0x input (19x read)
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.0028,
		cost: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 },
	},
	"gemini-4-carbon": {
		id: "gemini-4-carbon",
		provider: "google",
		api: "google-generative-ai",
		contextWindow: 1_048_576,
		explicitCacheWrite: false,
		headSnapshotCache: true,
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.0172,
		cost: { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
	},
	"gemini-4-neon": {
		id: "gemini-4-neon",
		provider: "google",
		api: "google-generative-ai",
		contextWindow: 1_048_576,
		explicitCacheWrite: false,
		headSnapshotCache: true,
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.0088,
		cost: { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 },
	},
	"gemini-4-hydrogen": {
		id: "gemini-4-hydrogen",
		provider: "google",
		api: "google-generative-ai",
		contextWindow: 1_048_576,
		explicitCacheWrite: false,
		headSnapshotCache: true,
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.025,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	},
	"gemini-3.1-pro-preview": {
		id: "gemini-3.1-pro-preview",
		provider: "google",
		api: "google-generative-ai",
		contextWindow: 1_048_576,
		explicitCacheWrite: false,
		headSnapshotCache: true,
		minPrefixTokens: 2_048,
		ttlMs: 300_000,
		spontaneousMissProb: 0.0148,
		cost: { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
		tiers: [{ inputTokensAbove: 200_000, input: 4.0, output: 18.0, cacheRead: 0.4, cacheWrite: 0 }],
	},
	"glm-5.3": {
		id: "glm-5.3",
		provider: "hwc-maas",
		api: "openai-completions",
		contextWindow: 1_048_576,
		explicitCacheWrite: false,
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.0885, // multi-replica routing eviction measured across 373 warm calls
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	},
	"claude-sonnet-4-5": {
		id: "claude-sonnet-4-5",
		provider: "amazon-bedrock",
		api: "bedrock-converse-stream",
		contextWindow: 200_000,
		explicitCacheWrite: true, // explicit cache_control breakpoints billed at 1.25x input
		minPrefixTokens: 1_024,
		ttlMs: 300_000,
		spontaneousMissProb: 0.002,
		cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
	},
};


export function resolveSimModel(rawModelId: string): SimModelSpec {
	if (SIM_MODELS[rawModelId]) return SIM_MODELS[rawModelId]!;
	const lower = rawModelId.toLowerCase();
	if (lower.includes("qwen4")) return SIM_MODELS["qwen4-max"]!;
	if (lower.includes("gemini-4-neon")) return SIM_MODELS["gemini-4-neon"]!;
	if (lower.includes("gemini-4-hydrogen") || lower.includes("flash")) return SIM_MODELS["gemini-4-hydrogen"]!;
	if (lower.includes("gemini-3.1-pro")) return SIM_MODELS["gemini-3.1-pro-preview"]!;
	if (lower.includes("gemini-4")) return SIM_MODELS["gemini-4-carbon"]!;
	if (lower.includes("glm-5")) return SIM_MODELS["glm-5.3"]!;
	if (lower.includes("claude")) return SIM_MODELS["claude-sonnet-4-5"]!;
	return SIM_MODELS["gemini-4-carbon"]!;
}

// ---- Calibrated Block-Hash Tokenizer & KV-Prefix Cache Physics ---- //

