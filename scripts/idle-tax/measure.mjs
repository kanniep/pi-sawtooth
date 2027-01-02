// Idle-tax measurement — protocol adapted from pi-atlas-memory's published idle prompt tax table
// (github.com/joshua-zyy/pi-atlas-memory; their token-overhead.ts is referenced but not public).
// Offline, $0: renders sawtooth's actual injection functions via jiti, tokenizes with o200k_base.
// Run: node scripts/idle-tax/measure.mjs   (requires: npm i js-tiktoken in scratch dir, or repo devDep)
import { createJiti } from "../../node_modules/jiti/lib/jiti.mjs";
let getEncoding;
try { ({ getEncoding } = await import("js-tiktoken")); }
catch { ({ getEncoding } = await import("/tmp/idle-tax/node_modules/js-tiktoken/dist/index.js")); } // scratch install fallback
import { writeFileSync } from "node:fs";
const enc = getEncoding("o200k_base");
const tok = (s) => enc.encode(s).length;
const REPO = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const jiti = createJiti(REPO + "/scripts/idle-tax/measure.mjs", { interopDefault: true });

// A. Startup injection: transcript section (live function, real session path shape)
const tools = await jiti.import(REPO + "/extensions/sawtooth/tools.ts");
const transcriptSection = tools.buildTranscriptSection("/home/user/.pi/agent/sessions/--project--/2026-01-01T00-00-00-000Z_00000000-0000-0000-0000-000000000000.jsonl");

// B. Tool declarations as injected in <codemode> (verbatim from live session prompt)
const readRefDecl = '  read_ref(args: { id?: string; startLine?: number; endLine?: number; query?: string; scope?: "all" | "ledger" | "sessions"; sessionId?: string; limit?: number }): Promise<string>; // page in #obs_NNN/"manifest"/"ledger"/"handoff" or search prior sessions';
const ccDecl = '  compact_context(args: { replaces?: [number, number]; summary?: string; edits?: Array<{ replaces: [number, number]; summary?: string }>; recall?: [number, number]; grep?: string; maxChars?: number; ledger?: Array<{ kind: "MUST" | "DECISION" | "DEAD_END"; quote?: string; sourceId?: number; files?: string[]; choice?: string; why?: string; tried?: string; failedBecause?: string; revisitOnlyIf?: string }>; memoryAction?: { verify?: string; archive?: string } }): Promise<string>; // curate [start,end]/[id,id], lossless recall, append LEDGER, or maintain memory';

// C. Fold-time dossier scaling: 1 vs 30 standing rules through enrichSummaryWithFolioL2
const folio = await jiti.import(REPO + "/extensions/v3-mechanisms-folio.ts");
const mkEntries = (n) => Array.from({ length: n }, (_, k) => ({
  id: k + 1,
  record: { content: "Standing rule #" + (k + 1) + ": all endpoints must validate input schema before processing request " + (k + 1) + " in extensions/sawtooth/tools.ts and scripts/replay-traces.ts" },
  message: { role: "user", content: [] },
}));
const base = "Folded cold span. Next: continue task.";
const fold = {};
for (const n of [1, 30]) {
  const entries = mkEntries(n === 1 ? 2 : n); // multi-entry fold required by enrichSummaryWithFolioL2
  const enriched = folio.enrichSummaryWithFolioL2(base, entries, [1, entries.length]);
  fold["stored_" + n] = { addedTokens: tok(enriched) - tok(base) };
}

// D. Per-turn [m] meter line (representative live sample)
const meterLine = "[m] t3268 #0..6745 ctx 35.7k/65k-bud (r34.6k u1.1k) tot 195.3M/4.46M $100.56 !unverified";

const result = {
  date: new Date().toISOString().slice(0, 10),
  tokenizer: "o200k_base (js-tiktoken)",
  protocol: "sawtooth-added context only (Pi harness codemode/workflow/skills excluded); states 0/1/30 stored memories",
  startup: {
    transcriptSection_tokens: tok(transcriptSection),
    readRefDecl_tokens: tok(readRefDecl),
    compactContextDecl_tokens: tok(ccDecl),
    idleFloor_total: tok(transcriptSection) + tok(readRefDecl) + tok(ccDecl),
    memoryScalingAtStartup: 0, // session_start handler initializes state only; memories are pull-based via read_ref
  },
  foldTimeDossier: fold, // hard caps: <=3 dossier rules, <=8 files, <=3 plan anchors
  perTurnMeter_tokens: tok(meterLine),
  atlasPublished: { emptyFloor: 1530, oneMemory: 2161, thirtyMemories: 2537, baselineNone: 496, note: "their sandbox disables built-in tools; boundary differs — scaling comparison is the robust part" },
};
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 1));
