#!/usr/bin/env node
import { readFileSync } from "node:fs";
const file = process.argv[2];
const WINDOW = +(process.argv[3] || 1_000_000);
const RESERVE = 16384;
const THRESHOLD = Math.min(WINDOW - RESERVE, Math.floor(WINDOW * 0.9));
const KEEP_RECENT = Math.max(20000, Math.floor(WINDOW * 0.05));
const SUMMARY_CAP = Math.max(Math.floor(RESERVE * 0.8), 4096, Math.floor(WINDOW * 0.032));
const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
const turns = []; let cur = null;
let sums = { input: 0, output: 0, cacheRead: 0 }, toks = { input: 0, output: 0, cacheRead: 0 };
for (const line of lines) {
  let o; try { o = JSON.parse(line); } catch { continue; }
  if (o.type !== "message") continue;
  const m = o.message;
  if (m.role === "assistant") {
    if (cur) turns.push(cur);
    const u = m.usage || {}, c = u.cost || {};
    cur = { output: u.output || 0, toolResults: [], userTokens: 0, actualCost: c.total || 0 };
    sums.input += c.input || 0; sums.output += c.output || 0; sums.cacheRead += c.cacheRead || 0;
    toks.input += u.input || 0; toks.output += u.output || 0; toks.cacheRead += u.cacheRead || 0;
  } else if (m.role === "toolResult" && cur) {
    const text = (m.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
    const epr = text.match(/\[EPR receipt \w+ #[a-f0-9]+: (\d+) lines?, (\d+)B/);
    cur.toolResults.push(epr ? Math.ceil(+epr[2] / 4) : Math.ceil(text.length / 4));
  } else if (m.role === "user" && cur) {
    const c = m.content;
    const chars = typeof c === "string" ? c.length : (c || []).filter(x => x.type === "text").reduce((s, x) => s + (x.text?.length || 0), 0);
    cur.userTokens += Math.ceil(chars / 4);
  }
}
if (cur) turns.push(cur);
const P_CR = toks.cacheRead ? sums.cacheRead / toks.cacheRead : 0;
const P_IN = toks.input ? sums.input / toks.input : 0;
const P_OUT = toks.output ? sums.output / toks.output : 0;

function simStock() {
  let ctx = 0, cr = 0, inp = 0, out = 0, comp = 0;
  for (const t of turns) {
    const g = t.output + t.toolResults.reduce((a, b) => a + b, 0) + t.userTokens;
    ctx += g; inp += g; out += t.output;
    if (ctx > THRESHOLD) { comp++; out += SUMMARY_CAP; inp += KEEP_RECENT + SUMMARY_CAP; ctx = KEEP_RECENT + SUMMARY_CAP; }
    cr += ctx;
  }
  return { cost: cr * P_CR + inp * P_IN + out * P_OUT, avgCtx: Math.round(cr / turns.length), comp };
}

// Correct cache model: track cached prefix length. On fold, prefix invalidated ->
// the fold turn reads rebuilt prefix as INPUT (cache break), then it becomes cached.
function simSaw({ eprThreshold, foldBudget, hotTail, summaryTokens = 1500, foldCooldown = 6, maxSummaries = 18000 }) {
  const RECEIPT = 60;
  let ctx = 0, cached = 0, cr = 0, inp = 0, out = 0;
  let uncompacted = 0, lastFold = -999, summaries = 0, folds = 0;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    let toolG = 0; for (const tr of t.toolResults) toolG += (tr >= eprThreshold ? RECEIPT : tr);
    const growth = t.output + toolG + t.userTokens;
    out += t.output;
    // decide fold BEFORE this turn's cache read
    const willFold = uncompacted > foldBudget && (i - lastFold) >= foldCooldown && (ctx + growth) > hotTail + summaryTokens + 2000;
    if (willFold) {
      folds++; lastFold = i;
      // new prefix after fold = summaries + summaryTokens + hotTail (approx)
      summaries = Math.min(summaries + summaryTokens, maxSummaries);
      if (summaries >= maxSummaries) summaries = summaryTokens; // roll
      const newPrefix = summaries + hotTail;
      // cache break: this turn reads newPrefix + growth as input (old cache invalidated)
      inp += newPrefix + growth;
      ctx = newPrefix + growth;
      cached = ctx; // after turn, new prefix cached
      uncompacted = growth;
    } else {
      cr += cached;       // cached prefix read
      inp += growth;      // new tokens
      ctx += growth;
      cached = ctx;
      uncompacted += growth;
    }
  }
  return { cost: cr * P_CR + inp * P_IN + out * P_OUT, avgCtx: Math.round(cr / turns.length), folds, cr, inp };
}

const stock = simStock();
const actual = turns.reduce((s, t) => s + t.actualCost, 0);
const results = [];
for (const eprThreshold of [64, 128, 256, 512]) {
  for (const foldBudget of [20000, 30000, 45000, 60000]) {
    for (const hotTail of [12000, 16000, 20000, 24000]) {
      const s = simSaw({ eprThreshold, foldBudget, hotTail });
      results.push({ eprThreshold, foldBudget, hotTail, cost: +s.cost.toFixed(2), folds: s.folds, avgCtx: s.avgCtx, reductionPct: +((1 - s.cost / stock.cost) * 100).toFixed(1) });
    }
  }
}
results.sort((a, b) => b.reductionPct - a.reductionPct);
console.log(JSON.stringify({
  turns: turns.length, stock: { cost: +stock.cost.toFixed(2), avgCtx: stock.avgCtx },
  actual: { cost: +actual.toFixed(2), reductionPct: +((1 - actual / stock.cost) * 100).toFixed(1) },
  top8: results.slice(0, 8),
}, null, 2));
