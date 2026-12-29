/** Own-cache LCP meter (H_t = min(P_t, LCP_t)). Split from v4-paging.ts. */
import type { PagingMessageLike } from "./paging-contracts.ts";
import { estimateMessageTokens, getMessageFingerprint } from "./paging-tokens.ts";

// ---- Own-Cache LCP Meter (H_t = min(P_t, LCP_t)) ---- //

export interface LcpMeasurement {
	promptTokens: number;
	lcpTokens: number;
	hitRatio: number;
	prefixBroken: boolean;
}

export class OwnCacheLcpMeter {
	private prevSerialized: string[] = [];
	private prevTokens: number[] = [];

	public reset(): void {
		this.prevSerialized = [];
		this.prevTokens = [];
	}

	public measure(
		messages: readonly PagingMessageLike[],
		opts?: { charsPerToken?: number; headSnapshotCache?: boolean },
	): LcpMeasurement {
		const cpt = opts?.charsPerToken ?? 3.8;
		const len = messages.length;
		const curSerialized = new Array<string>(len);
		const curTokens = new Array<number>(len);
		let promptTokens = 0;
		for (let i = 0; i < len; i++) {
			const m = messages[i]!;
			curSerialized[i] = getMessageFingerprint(m);
			const tok = estimateMessageTokens(m, cpt);
			curTokens[i] = tok;
			promptTokens += tok;
		}

		if (this.prevSerialized.length === 0) {
			this.prevSerialized = curSerialized;
			this.prevTokens = curTokens;
			return { promptTokens, lcpTokens: 0, hitRatio: 0, prefixBroken: false };
		}

		let matchCount = 0;
		const limit = Math.min(this.prevSerialized.length, curSerialized.length);
		while (matchCount < limit && this.prevSerialized[matchCount] === curSerialized[matchCount]) {
			matchCount += 1;
		}

		const prefixBroken = matchCount < this.prevSerialized.length;
		let lcpTokens = 0;
		if (opts?.headSnapshotCache && prefixBroken) {
			// Head-snapshot implicit cache: any mutation behind previous head busts dynamic transcript cache.
			lcpTokens = 0;
		} else {
			for (let i = 0; i < matchCount; i++) lcpTokens += curTokens[i]!;
		}
		lcpTokens = Math.min(promptTokens, lcpTokens);
		const hitRatio = promptTokens > 0 ? Math.round((lcpTokens / promptTokens) * 10000) / 10000 : 0;

		this.prevSerialized = curSerialized;
		this.prevTokens = curTokens;

		return { promptTokens, lcpTokens, hitRatio, prefixBroken };
	}
}

