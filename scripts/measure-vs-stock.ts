#!/usr/bin/env node
/**
 * measure-vs-stock.ts — rigorous sawtooth-vs-stock-Pi cost counterfactual.
 * Reconstructs the stock-Pi context trajectory from a real session JSONL using
 * Pi's native compaction model, then compares actual sawtooth cost.
 *
 * Usage: node scripts/measure-vs-stock.ts <session.jsonl> [contextWindow]
 * Default contextWindow: 1_000_000. $0 live API spend (offline replay only).
 *
 * Stock Pi compaction model (from pi docs/compaction.md):
 *   threshold = min(window - reserveTokens, floor(window * thresholdPercent/100))
 *   keepRecent = max(20000, 5% of window); summaryCap = max(80% reserve, 4096, 3.2% window)
 * Prices are derived from the session's own usage.cost breakdown (no hardcoded rates).
 */
import { readFileSync } from "node:fs";

const file = process.argv[2];
const WINDOW = +(process.argv[3] || 1_000_000);
if (!file) { console.error("usage: measure-vs-stock.ts <session.jsonl> [window]"); process.exit(1); }

const RESERVE = 16384, THRESH_PCT = 90;
const THRESHOLD = Math.min(WINDOW - RESERVE, Math.floor(WINDOW * THRESH_PCT / 100));
const KEEP_RECENT = Math.max(20000, Math.floor(WINDOW * 0.05));
const SUMMARY_CAP = Math.max(Math.floor(RESERVE * 0.8), 4096, Math.floor(WINDOW * 0.032));

const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
const turns = [];
let cur = null;
let sums = { input: 0, output: 0, cacheRead: 0, total: 0 };
let toks = { input: 0, output: 0, cacheRead: 0 };
for (const line of lines) {
  let o; try { o = JSON.parse(line); } catch { continue; }
  if (o.type !== "message") continue;
  const m = o.message;
  if (m.role === "assistant") {
    if (cur) turns.push(cur);
    const u = m.usage || {}, c = u.cost || {};
    cur = { output: u.output || 0, cacheRead: u.cacheRead || 0, input: u.input || 0, cost: c.total || 0, toolTokens: 0 };
    sums.input += c.input || 0; sums.output += c.output || 0; sums.cacheRead += c.cacheRead || 0; sums.total += c.total || 0;
    toks.input += u.input || 0; toks.output += u.output || 0; toks.cacheRead += u.cacheRead || 0;
  } else if (m.role === "toolResult" && cur) {
    const text = (m.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
    const epr = text.match(/\[EPR receipt \w+ #[a-f0-9]+: (\d+) lines?, (\d+)B/);
    cur.toolTokens += epr ? Math.ceil(+epr[2] / 4) : Math.ceil(text.length / 4);
  } else if (m.role === "user" && cur) {
    const c = m.content;
    const chars = typeof c === "string" ? c.length : (c || []).filter(x => x.type === "text").reduce((s, x) => s + (x.text?.length || 0), 0);
    cur.toolTokens += Math.ceil(chars / 4);
  }
}
if (cur) turns.push(cur);

const P_CR = toks.cacheRead ? sums.cacheRead / toks.cacheRead : 0;
const P_IN = toks.input ? sums.input / toks.input : 0;
const P_OUT = toks.output ? sums.output / toks.output : 0;

let stockCtx = 0, stockCR = 0, stockIn = 0, stockOut = 0, compactions = 0;
let sawCR = 0, sawCost = 0;
for (const t of turns) {
  const growth = t.output + t.toolTokens;
  stockCtx += growth; stockIn += growth; stockOut += t.output;
  if (stockCtx > THRESHOLD) {
    compactions++;
    stockOut += SUMMARY_CAP;
    stockIn += KEEP_RECENT + SUMMARY_CAP;
    stockCtx = KEEP_RECENT + SUMMARY_CAP;
  }
  stockCR += stockCtx;
  sawCR += t.cacheRead; sawCost += t.cost;
}
const stockCost = stockCR * P_CR + stockIn * P_IN + stockOut * P_OUT;
const reduction = (1 - sawCost / stockCost) * 100;

console.log(JSON.stringify({
  session: file, window: WINDOW, turns: turns.length,
  model: { threshold: THRESHOLD, keepRecent: KEEP_RECENT, summaryCap: SUMMARY_CAP },
  pricesPerMillion: { cacheRead: +(P_CR * 1e6).toFixed(4), input: +(P_IN * 1e6).toFixed(4), output: +(P_OUT * 1e6).toFixed(4) },
  stockPi: { compactions, avgContext: Math.round(stockCR / turns.length), cacheRead: stockCR, totalCost: +stockCost.toFixed(2) },
  sawtooth: { avgContext: Math.round(sawCR / turns.length), cacheRead: sawCR, totalCost: +sawCost.toFixed(2) },
  reduction: { totalCostPct: +reduction.toFixed(1), cacheReadPct: +((1 - sawCR / stockCR) * 100).toFixed(1) },
}, null, 2));
