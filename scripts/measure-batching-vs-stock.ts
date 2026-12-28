import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSIONS_DIR = join(homedir(), ".pi/agent/sessions/--home-kannie-marauder--");
const SAWTOOTH_DIR = join(homedir(), ".pi/agent/pi-sawtooth/sessions");

interface SessionMetrics {
  id: string; type: "stock" | "sawtooth"; turns: number;
  codemodeTurns: number; singleCallTurns: number; batchedTurns: number;
  totalCost: number; totalCacheRead: number; totalInput: number;
  avgCacheReadPerTurn: number; singleCallPct: number;
}

function analyzeSession(filePath: string, id: string, type: "stock" | "sawtooth"): SessionMetrics {
  const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  let turns = 0, codemodeTurns = 0, singleCallTurns = 0, batchedTurns = 0;
  let totalCost = 0, totalCacheRead = 0, totalInput = 0;
  for (const line of lines) {
    let obj: any; try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === "message" && obj.message?.role === "assistant") {
      turns++;
      const usage = obj.message.usage;
      if (usage) { totalCost += usage.cost?.total || 0; totalCacheRead += usage.cacheRead || 0; totalInput += usage.input || 0; }
      const content = obj.message.content || [];
      const toolCalls = content.filter((c: any) => c.type === "toolCall");
      const cmCalls = toolCalls.filter((c: any) => c.name === "codemode");
      if (cmCalls.length > 0) {
        codemodeTurns++;
        const code = cmCalls[0].arguments?.code || cmCalls[0].input?.code || "";
        const awaitCount = (code.match(/await\s+tools\./g) || []).length;
        const hasPromiseAll = /Promise\.all/.test(code);
        if (awaitCount > 1 || hasPromiseAll) batchedTurns++; else singleCallTurns++;
      }
    }
  }
  return { id, type, turns, codemodeTurns, singleCallTurns, batchedTurns, totalCost, totalCacheRead, totalInput,
    avgCacheReadPerTurn: turns > 0 ? Math.round(totalCacheRead / turns) : 0,
    singleCallPct: codemodeTurns > 0 ? +(singleCallTurns / codemodeTurns * 100).toFixed(1) : 0 };
}

const files = readdirSync(SESSIONS_DIR).filter(f => f.endsWith(".jsonl"));
const results: SessionMetrics[] = [];
for (const f of files) {
  const id = f.replace(/\.jsonl$/, "").split("_").pop()!;
  const type = existsSync(join(SAWTOOTH_DIR, id)) ? "sawtooth" : "stock";
  const m = analyzeSession(join(SESSIONS_DIR, f), id, type);
  if (m.turns >= 20) results.push(m);
}
const stock = results.filter(r => r.type === "stock");
const sawtooth = results.filter(r => r.type === "sawtooth");
function aggregate(sessions: SessionMetrics[]) {
  const totalTurns = sessions.reduce((s, r) => s + r.turns, 0);
  const totalCm = sessions.reduce((s, r) => s + r.codemodeTurns, 0);
  const totalSingle = sessions.reduce((s, r) => s + r.singleCallTurns, 0);
  const totalBatched = sessions.reduce((s, r) => s + r.batchedTurns, 0);
  const totalCost = sessions.reduce((s, r) => s + r.totalCost, 0);
  const totalCacheRead = sessions.reduce((s, r) => s + r.totalCacheRead, 0);
  return { sessions: sessions.length, totalTurns, totalCm, totalSingle, totalBatched,
    singleCallPct: totalCm > 0 ? +(totalSingle / totalCm * 100).toFixed(1) : 0,
    totalCost: +totalCost.toFixed(4), avgCostPerTurn: totalTurns > 0 ? +(totalCost / totalTurns).toFixed(6) : 0,
    avgCacheReadPerTurn: totalTurns > 0 ? Math.round(totalCacheRead / totalTurns) : 0 };
}
const stockAgg = aggregate(stock);
const sawtoothAgg = aggregate(sawtooth);
console.log(JSON.stringify({ stock: stockAgg, sawtooth: sawtoothAgg,
  comparison: {
    singleCallPctDelta: +(sawtoothAgg.singleCallPct - stockAgg.singleCallPct).toFixed(1),
    costPerTurnDelta: +((sawtoothAgg.avgCostPerTurn - stockAgg.avgCostPerTurn) / stockAgg.avgCostPerTurn * 100).toFixed(1),
    note: "Negative singleCallPctDelta = sawtooth batches more. Negative costPerTurnDelta = sawtooth cheaper per turn."
  },
  topSessions: results.sort((a, b) => b.turns - a.turns).slice(0, 10).map(r => ({
    id: r.id.slice(0, 8), type: r.type, turns: r.turns, singlePct: r.singleCallPct, cost: +r.totalCost.toFixed(4)
  }))
}, null, 2));
