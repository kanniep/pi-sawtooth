import { execFile } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseGitStatus, renderSawtoothFooter, type FooterPaint } from "../footer.ts";
import { createInitialMeta } from "../meter.ts";
import { HARD_GATE_RATIO, SOFT_BUDGET_RATIO } from "../economics.ts";
import type { SawtoothState } from "./state.ts";

export function installSawtoothFooter(sst: SawtoothState, ctx: ExtensionContext): void {
	if (!ctx.hasUI || typeof ctx.ui.setFooter !== "function") return;
	ctx.ui.setFooter((tui, theme, footerData) => {
		const refreshGit = () => {
			const now = Date.now();
			if (sst.gitProbeInFlight || now - sst.lastGitProbeAt < 2000) return;
			sst.lastGitProbeAt = now;
			sst.gitProbeInFlight = true;
			execFile("git", ["status", "--porcelain=v2", "--branch"], { cwd: ctx.sessionManager.getCwd(), timeout: 3000 }, (err, stdout) => {
				sst.gitProbeInFlight = false;
				sst.gitStatusCache = err ? null : parseGitStatus(stdout);
				tui.requestRender();
			});
		};
		sst.footerGitRefresh = refreshGit;
		const unsub = footerData.onBranchChange(() => { refreshGit(); tui.requestRender(); });
		refreshGit();
		const paint: FooterPaint = (kind, text) =>
			theme.fg(kind === "dim" ? "dim" : kind === "ok" ? "success" : kind === "warn" ? "warning" : "error", text);
		return {
			dispose() {
				sst.footerGitRefresh = null;
				unsub();
			},
			invalidate() {},
			render(width: number): string[] {
				const meta = sst.manager ? sst.manager.meta : createInitialMeta(ctx.model?.contextWindow ?? null);
				return renderSawtoothFooter({
					width,
					cwd: ctx.sessionManager.getCwd(),
					home: process.env.HOME || process.env.USERPROFILE || null,
					branch: footerData.getGitBranch(),
					gitStatus: sst.gitStatusCache,
					sessionName: ctx.sessionManager.getSessionName(),
					meta,
					softRatio: SOFT_BUDGET_RATIO,
					hardRatio: HARD_GATE_RATIO,
					foldCount: sst.observedFoldCount,
					pinCount: sst.pagingEngine ? sst.pagingEngine.getStats().pinnedCount : 0,
					memoryCount: sst.ledgerCountCache,
					memoryStaleCount: sst.ledgerStaleCountCache,
					memorySyncState: sst.memorySyncStateCache,
					memorySyncCount: sst.memorySyncCountCache,
					handoffPending: sst.handoffPending,
					resetAdvised: sst.resetAdvised,
					emergencySweeps: sst.emergencySweepCount,
					livelockActive: sst.livelockMonitor.isLivelockWarningActive(),
					modelId: ctx.model?.id ?? null,
					modelProvider: ctx.model?.provider ?? null,
					reasoning: Boolean(ctx.model?.reasoning),
					thinkingLevel: ctx.thinkingLevel ?? null,
					providerCount: footerData.getAvailableProviderCount(),
					extensionStatuses: footerData.getExtensionStatuses(),
					paint,
				});
			},
		};
	});
}
