// ---- Store Home & Environment ---- //

import {
	cpSync,
	existsSync,
	mkdirSync,
	renameSync,
	rmSync
} from "node:fs";
import {
	homedir
} from "node:os";
import {
	dirname,
	isAbsolute,
	join,
	relative,
	resolve
} from "node:path";

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/**
 * Resolve the native memory store root directory.
 * Precedence:
 *   1. PI_SAWTOOTH_MEMORY_DIR (primary native override)
 *   2. TINYMEMORY_HOME (silent legacy compatibility env)
 *   3. ~/.pi/agent/memory (native default; falls back to ~/.tinymemory only if
 *      native dir does not exist yet and legacy ~/.tinymemory already exists)
 */
export function memoryStoreHome(): string {
	const memDir = process.env.PI_SAWTOOTH_MEMORY_DIR?.trim();
	if (memDir) return memDir;
	const legacyEnv = process.env.TINYMEMORY_HOME?.trim();
	if (legacyEnv) return legacyEnv;
	// Hermetic test/harness isolation: never leak test writes into live user memory store.
	const projOverride = process.env.PI_SAWTOOTH_PROJECT_DIR?.trim();
	if (projOverride) return join(projOverride, "_memory");
	const agentOverride = process.env.PI_CODING_AGENT_DIR?.trim();
	if (agentOverride) return join(agentOverride, "memory");
	const nativeDefault = join(homedir(), ".pi", "agent", "memory");
	if (existsSync(nativeDefault)) return nativeDefault;
	const legacyDir = join(homedir(), ".tinymemory");
	if (existsSync(legacyDir)) return legacyDir;
	return nativeDefault;
}

/**
 * Resolve optional read-only base memory store layered beneath the active overlay store.
 * Configured via PI_SAWTOOTH_BASE_MEMORY_DIR (e.g. herdr-orbit Dev worktree overlays).
 *
 * Only applies when `home` is the active default store (so isolated callers passing a
 * custom `home` path are never affected by the process environment), and never returns
 * `home` itself. Base stores are strictly read-only: durable non-session facts are read
 * through live, while all writes/archives/prunes target `home` exclusively.
 */
export function memoryBaseStoreHome(home = memoryStoreHome()): string | undefined {
	const raw = process.env.PI_SAWTOOTH_BASE_MEMORY_DIR?.trim();
	if (!raw) return undefined;
	const resolvedHome = resolve(home);
	if (resolvedHome !== resolve(memoryStoreHome())) return undefined;
	const resolvedBase = resolve(raw);
	if (resolvedBase === resolvedHome) return undefined;
	if (!existsSync(resolvedBase)) return undefined;
	return resolvedBase;
}

export function isPathInsideDir(filePath: string, dir: string): boolean {
	const rel = relative(resolve(dir), resolve(filePath));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isMemoryStoreEnabled(): boolean {
	return (
		process.env.PI_SAWTOOTH_MEMORY_DISABLE !== "1" &&
		process.env.PI_SAWTOOTH_TINYMEMORY_DISABLE !== "1"
	);
}

export function migrateLegacyStoreDir(
	fromDir: string,
	toDir = join(agentDir(), "memory"),
): { ok: boolean; fromDir: string; toDir: string; moved: boolean; message: string } {
	if (!existsSync(fromDir)) {
		if (existsSync(join(toDir, "memories"))) {
			return { ok: true, fromDir, toDir, moved: false, message: "Already migrated to " + toDir };
		}
		return { ok: false, fromDir, toDir, moved: false, message: "Source store not found: " + fromDir };
	}
	if (fromDir === toDir) {
		return { ok: true, fromDir, toDir, moved: false, message: "Already using " + toDir };
	}
	if (existsSync(toDir) && existsSync(join(toDir, "memories"))) {
		return {
			ok: false,
			fromDir,
			toDir,
			moved: false,
			message: "Target store already exists at " + toDir + "; merge manually or remove target first.",
		};
	}
	mkdirSync(dirname(toDir), { recursive: true });
	try {
		renameSync(fromDir, toDir);
	} catch {
		cpSync(fromDir, toDir, { recursive: true });
		rmSync(fromDir, { recursive: true, force: true });
	}
	return { ok: true, fromDir, toDir, moved: true, message: "Moved memory store " + fromDir + " -> " + toDir };
}

