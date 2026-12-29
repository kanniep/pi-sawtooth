import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasNativeBranchEdits, NativeSessionBridge } from "../session-bridge.ts";
import { hasLegacyShadowEdits, TranscriptManager } from "../transcript.ts";
import { isNativeBridge, type SawtoothBackend, type SawtoothState } from "./state.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

export function getBranchMessages(ctx: ExtensionContext): AgentMessage[] {
	try {
		return ctx.sessionManager.buildSessionProjection().messages.filter((m) => m.role !== "system");
	} catch {
		return [];
	}
}

export function getSessionDir(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
	const dir = join(getAgentDir(), "pi-sawtooth", "sessions", safe);
	if (!existsSync(dir)) {
		// One-time migration from the legacy pi-freehand-memory data dir (atomic dir rename).
		const legacy = join(getAgentDir(), "freehand-memory", "sessions", safe);
		if (existsSync(legacy)) {
			mkdirSync(dirname(dir), { recursive: true });
			try {
				renameSync(legacy, dir);
			} catch {
				// concurrent migration or cross-device move; fall through to a fresh dir
			}
		}
	}
	return dir;
}

export function supportsNativeSessionBridge(ctx: ExtensionContext, sessionDir: string): boolean {
	const sm = ctx.sessionManager as Partial<ReadonlySessionManager> | undefined;
	if (!sm || typeof sm.getEntry !== "function" || typeof sm.getLeafId !== "function" || typeof sm.buildSessionProjection !== "function") {
		return false;
	}
	const proj = sm.buildSessionProjection();
	if (!proj || !Array.isArray(proj.entries)) {
		return false;
	}
	if (hasLegacyShadowEdits(sessionDir) && !hasNativeBranchEdits(sm.getBranch?.() ?? [])) {
		return false;
	}
	return true;
}

export function ensureManager(sst: SawtoothState, ctx: ExtensionContext, loadFromDisk = false): SawtoothBackend {
	const sessionDir = getSessionDir(ctx.sessionManager.getSessionId() || "ephemeral");
	const wantNative = supportsNativeSessionBridge(ctx, sessionDir);
	const onImageUnavailable = () => {
		if (ctx.hasUI) ctx.ui.notify("Sawtooth: some saved images are unavailable. Using text placeholders.", "warning");
	};
	if (!sst.manager || sst.manager.sessionDir !== sessionDir || isNativeBridge(sst.manager) !== wantNative) {
		if (wantNative) {
			sst.manager = new NativeSessionBridge({
				sessionManager: ctx.sessionManager,
				sessionDir,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
			});
		} else {
			const tm = new TranscriptManager({
				sessionDir,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
				onImageUnavailable,
			});
			if (!loadFromDisk || !tm.loadExistingState(ctx.model)) {
				tm.resetFromMessages(getBranchMessages(ctx));
			}
			sst.manager = tm;
		}
	} else if (isNativeBridge(sst.manager)) {
		sst.manager.configure({
			sessionManager: ctx.sessionManager,
			cwd: ctx.cwd,
			contextWindow: ctx.model?.contextWindow ?? null,
		});
		sst.manager.syncFromSession(ctx.sessionManager, ctx.model);
	} else {
		sst.manager.configure({ cwd: ctx.cwd, contextWindow: ctx.model?.contextWindow ?? null, onImageUnavailable });
	}
	return sst.manager;
}
