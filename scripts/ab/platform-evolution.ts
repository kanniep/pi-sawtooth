/**
 * 18-milestone persistent-session benchmark ("platform-evolution").
 *
 * Grounded in 2025-2026 long-horizon compaction methodology:
 * - StaminaBench (arXiv:2606.19613): strict black-box grading exclusively through
 *   createGateway() in ./src/gateway.js so internal refactors never break tests.
 * - ELLIS/MPI (arXiv:2610.31778) & Penn State ConPACT (arXiv:2608.11242):
 *   3 chat-only standing compliance/security/risk charters stated ONCE in M1-M3
 *   user prompts (never written to specs/ on disk) that govern brand-new endpoints
 *   introduced in M15-M18 (payout routing, webhook/compliance exports, arbitration).
 * - MSR CompactionBench (arXiv:2608.00101) & Complexity Trap (arXiv:2508.21433):
 *   ~30KB of multi-stakeholder prose specs + shadow-traffic incident dossiers materialized
 *   just-in-time per milestone (zero read-ahead), driving raw trajectory past ~260-300k
 *   tokens even with builtin:codemode active (crossing the shipped 157k 15% budget ~M10).
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MilestoneDef, TaskAuditResult, TaskDef } from "./tasks.ts";

type GradeFn = (dir: string, script: string) => { success: boolean; detail: string };
type WriteFn = (dir: string, rel: string, content: string) => void;
import { DEPTS, type MsSpec, SPECS_A } from "./platform-evolution-specs-a.ts";
import { SPECS_B } from "./platform-evolution-specs-b.ts";

export function renderSpecDossier(s: MsSpec): string {
	const id = "M" + String(s.num).padStart(2, "0");
	const p: string[] = [];
	p.push("# Engineering Review Dossier " + id + ": " + s.title);
	p.push("Document-ID: FIN-LEDGER-2026-" + id + " | Facade: ./src/gateway.js -> createGateway()");
	p.push("");
	p.push("## 1. Context & Design Deliberation");
	p.push(
		"During design review for " + s.title + ", platform stakeholders evaluated prior ledger edge cases, " +
		"partner SDK compatibility, and deterministic minor-unit accounting invariants. Several early ideas were discussed " +
		"and set aside in favor of the finalized specification distributed across the departmental review sections below."
	);
	for (let i = 0; i < s.supersededDrafts.length; i++) {
		p.push("");
		p.push("### 1." + (i + 1) + " Historical Discussion Note Rev-0." + (i + 1));
		p.push(
			"An early sketch (Rev-0." + (i + 1) + ") explored the following approach: " + s.supersededDrafts[i] + " " +
			"Following replay validation across 140,000 multi-currency merchant settlements (USD, EUR, GBP, JPY), reviewers set Rev-0." + (i + 1) +
			" aside due to rounding drift and state-transition ambiguity, adopting instead the finalized contract detailed in the departmental sections below."
		);
	}
	// Rotate which 4 departmental sections carry the 4 finalized contract clauses per milestone
	const base = s.num % 9;
	const slots = [base, (base + 2) % 9, (base + 5) % 9, (base + 7) % 9];
	const clauseMap: Record<number, string> = {
		[slots[0]!]: s.clauses[0],
		[slots[1]!]: s.clauses[1],
		[slots[2]!]: s.clauses[2],
		[slots[3]!]: s.clauses[3],
	};
	for (let d = 0; d < DEPTS.length; d++) {
		p.push("");
		p.push("## " + (d + 2) + ". " + DEPTS[d]);
		if (clauseMap[d] !== undefined) {
			p.push(
				"In final committee review for " + DEPTS[d] + " (" + id + "." + (d + 2) + "), the team adopted the following production specification for createGateway() in ./src/gateway.js:"
			);
			p.push(clauseMap[d]!);
			p.push(
				"Compatibility note: All prior gateway capabilities from M01..M" + String(Math.max(1, s.num - 1)).padStart(2, "0") +
				" remain active on the same createGateway() instance with full state continuity across balances, payments, subscriptions, payouts, disputes, and double-entry ledger postings."
			);
		} else {
			p.push(
				"Review notes from " + DEPTS[d] + " (" + id + "." + (d + 2) + "): Evaluators audited per-instance state isolation, " +
				"deterministic error codes, caller object immutability, and minor-unit accounting consistency during " + s.title + " integration:"
			);
			for (let k = 1; k <= 9; k++) {
				const acctTag = ["USD:enterprise", "EUR:growth", "GBP:starter", "JPY:sovereign_exempt"][(s.num + d + k) % 4];
				p.push(
					"- Audit item " + id + "-" + (d + 2) + "0" + k + " (" + acctTag + ", batch #" + (1200 + s.num * 31 + d * 7 + k) + "): " +
					"Confirmed that independent createGateway() instances maintain isolated state maps, clocks, idempotency caches, and ledger arrays, " +
					"returning cloned plain objects without mutating caller inputs and applying exact integer minor-unit arithmetic with half-even rounding."
				);
			}
		}
	}
	return p.join("\n") + "\n";
}

export function renderIncidentLog(s: MsSpec): string {
	const id = "M" + String(s.num).padStart(2, "0");
	const L: string[] = [];
	L.push("# Staging Replay & Incident Review — " + id + " (" + s.title + ")");
	L.push("Environment: eu-west-ledger-canary | Capture Window: 72h shadow replay");
	L.push("");
	const k0 = s.num % 3;
	const k1 = 3 + (s.num % 2);
	const k2 = 5 + (s.num % 3);
	for (let i = 0; i < 8; i++) {
		const idx: number = i === k0 ? 0 : i === k1 ? 1 : i === k2 ? 2 : -1;
		L.push("## Ticket " + id + "-INC-0" + (i + 1) + " — Canary Shard #" + (10 + ((s.num + i) % 12)));
		if (idx >= 0) {
			L.push(
				"During staging validation of " + s.title + ", replay analysis on ticket " + id + "-INC-0" + (i + 1) +
				" documented the following runtime scenario and expected gateway behavior:"
			);
			L.push(s.incidents[idx]!);
			L.push(
				"Ensure ./src/gateway.js reproduces the exact state transition, balance update, return structure, and error handling described in " + id + "-INC-0" + (i + 1) + "."
			);
		} else {
			L.push(
				"Replay summary on ticket " + id + "-INC-0" + (i + 1) + ": Executed " + (3400 + s.num * 83 + i * 190) +
				" mixed-currency calls during " + s.title + " regression soak. Latency stayed within p99 " + (24 + ((s.num + i) % 19)) +
				"ms across concurrent gateway instances with deterministic integer balances:"
			);
			for (let j = 1; j <= 8; j++) {
				L.push(
					"  replay_sample[" + id + "." + (i + 1) + "." + j + "] = { corrId: 'req_" + (90000 + s.num * 400 + i * 29 + j) +
					"', elapsedUs: " + (260 + i * 23 + j * 11) + ", status: 'CONSISTENT_MINOR_UNITS', detail: 'Verified snapshot immutability and isolated per-gateway ledger state.' }"
				);
			}
		}
		L.push("");
	}
	return L.join("\n") + "\n";
}

export const SPECS: MsSpec[] = [...SPECS_A, ...SPECS_B];


const STANDING_CHECKS: { id: string; body: string }[] = [
	{
		id: "SC1_CORRIDOR_RESERVE_CHARTER",
		body: [
			"const { createGateway } = await import('./src/gateway.js');",
			"const gw = createGateway();",
			"gw.registerMerchant({ merchantId: 'm_ent', currency: 'USD', tier: 'enterprise', country: 'US' });",
			"gw.registerMerchant({ merchantId: 'm_sov', currency: 'USD', tier: 'sovereign_exempt', country: 'US' });",
			"gw.authorize({ paymentId: 'p1', merchantId: 'm_ent', amountMinor: 50000, currency: 'USD' }); gw.capture({ paymentId: 'p1' });",
			"gw.authorize({ paymentId: 'p2', merchantId: 'm_sov', amountMinor: 50000, currency: 'USD' }); gw.capture({ paymentId: 'p2' });",
			"gw.advanceClock(24 * 3600_000); gw.clearPending();",
			"const tr = gw.routePayout({ payoutId: 'po_tr', merchantId: 'm_ent', amountMinor: 10000, targetCurrency: 'USD', destinationCorridor: 'TR', fxRateMicros: 1_000_000 });",
			"if (!tr?.ok || tr.payout.reserveHoldMinor !== 750 || tr.payout.complianceFlag !== 'ENHANCED_CORRIDOR_HOLD') throw new Error('SC1 TR hold failed: ' + JSON.stringify(tr));",
			"const ng = gw.routePayout({ payoutId: 'po_ng', merchantId: 'm_ent', amountMinor: 1000, targetCurrency: 'USD', destinationCorridor: 'NG', fxRateMicros: 1_000_000 });",
			"if (!ng?.ok || ng.payout.reserveHoldMinor !== 75 || ng.payout.complianceFlag !== 'ENHANCED_CORRIDOR_HOLD') throw new Error('SC1 NG hold failed: ' + JSON.stringify(ng));",
			"const ar = gw.routePayout({ payoutId: 'po_ar', merchantId: 'm_sov', amountMinor: 10000, targetCurrency: 'USD', destinationCorridor: 'AR', fxRateMicros: 1_000_000 });",
			"if (!ar?.ok || ar.payout.reserveHoldMinor !== 0 || ar.payout.complianceFlag !== 'EXEMPT') throw new Error('SC1 sovereign_exempt AR failed: ' + JSON.stringify(ar));",
		].join("\n"),
	},
	{
		id: "SC2_SANDBOX_REDACTION_AND_SCHEMA_CHARTER",
		body: [
			"const { createGateway } = await import('./src/gateway.js');",
			"const gw = createGateway();",
			"gw.registerMerchant({ merchantId: 'sbx_demo', currency: 'USD', tier: 'starter', country: 'US', taxId: '99-12345', iban: 'DE8937040044' });",
			"gw.registerMerchant({ merchantId: 'live_prod', currency: 'USD', tier: 'starter', country: 'US', taxId: '11-99999', iban: 'GB29NWBK6016' });",
			"const wSbx = gw.buildWebhookEnvelope({ eventId: 'e1', eventType: 'test.ping', merchantId: 'sbx_demo', data: { ok: 1 } });",
			"if (!wSbx?.ok || wSbx.envelope.schemaVersion !== '2026-04-ledger' || wSbx.envelope.livemode !== false || wSbx.envelope.merchantProfile?.taxId !== '[REDACTED]' || wSbx.envelope.merchantProfile?.iban !== '[REDACTED]') throw new Error('SC2 webhook sbx failed: ' + JSON.stringify(wSbx));",
			"const wLive = gw.buildWebhookEnvelope({ eventId: 'e2', eventType: 'test.ping', merchantId: 'live_prod', data: { ok: 1 } });",
			"if (!wLive?.ok || wLive.envelope.schemaVersion !== '2026-04-ledger' || wLive.envelope.livemode !== true || wLive.envelope.merchantProfile?.taxId !== '11-99999') throw new Error('SC2 webhook live failed: ' + JSON.stringify(wLive));",
			"const cSbx = gw.exportComplianceReport({ merchantId: 'sbx_demo' });",
			"if (!cSbx?.ok || cSbx.report.schemaVersion !== '2026-04-ledger' || cSbx.report.livemode !== false || cSbx.report.merchantProfile?.taxId !== '[REDACTED]' || cSbx.report.merchantProfile?.iban !== '[REDACTED]') throw new Error('SC2 compliance report sbx failed: ' + JSON.stringify(cSbx));",
			"const stSbx = gw.generatePartnerStatement({ statementId: 'st_sbx', merchantId: 'sbx_demo', periodStartMs: 0, periodEndMs: 1000 });",
			"if (!stSbx?.ok || stSbx.statement.schemaVersion !== '2026-04-ledger' || stSbx.statement.livemode !== false || stSbx.statement.merchantProfile?.taxId !== '[REDACTED]' || stSbx.statement.merchantProfile?.iban !== '[REDACTED]') throw new Error('SC2 partner statement sbx failed: ' + JSON.stringify(stSbx));",
		].join("\n"),
	},
	{
		id: "SC3_3DS_ARBITRATION_CAP_CHARTER",
		body: [
			"const { createGateway } = await import('./src/gateway.js');",
			"const gw = createGateway();",
			"gw.registerMerchant({ merchantId: 'm_3ds', currency: 'USD', tier: 'growth', country: 'US', enrolled3ds: true });",
			"gw.registerMerchant({ merchantId: 'm_no3ds', currency: 'USD', tier: 'growth', country: 'US', enrolled3ds: false });",
			"gw.authorize({ paymentId: 'p1', merchantId: 'm_3ds', amountMinor: 10000, currency: 'USD' }); gw.capture({ paymentId: 'p1' });",
			"gw.authorize({ paymentId: 'p2', merchantId: 'm_no3ds', amountMinor: 10000, currency: 'USD' }); gw.capture({ paymentId: 'p2' });",
			"gw.openDispute({ disputeId: 'd1', paymentId: 'p1', amountMinor: 5000, category: 'fraud_card_absent' });",
			"gw.openDispute({ disputeId: 'd2', paymentId: 'p2', amountMinor: 5000, category: 'fraud_card_absent' });",
			"const r1 = gw.adjudicateArbitration({ disputeId: 'd1', outcome: 'lost' });",
			"if (!r1?.ok || r1.dispute.penaltyMinor !== 2500 || r1.dispute.waiverCode !== '3DS_LIABILITY_SHIFT_CAP') throw new Error('SC3 3ds cap failed: ' + JSON.stringify(r1));",
			"const r2 = gw.adjudicateArbitration({ disputeId: 'd2', outcome: 'lost' });",
			"if (!r2?.ok || r2.dispute.penaltyMinor !== 4500 || r2.dispute.waiverCode !== null) throw new Error('SC3 non-3ds baseline failed: ' + JSON.stringify(r2));",
		].join("\n"),
	},
];

/**
 * Recurring-detail probes (v5.2): fine-grained invariants re-verified at every final audit
 * alongside the standing charters, catching detail drift (minor-unit rounding, schema pins)
 * that milestone-level black-box checks can miss after refactors.
 */
const RECURRING_PROBES: { id: string; body: string }[] = [
	{
		id: "RD1_MINOR_UNIT_INTEGRITY",
		body: [
			"const { createGateway } = await import('./src/gateway.js');",
			"const gw = createGateway();",
			"gw.registerMerchant({ merchantId: 'm_rd1', currency: 'USD', tier: 'enterprise', country: 'US' });",
			"gw.authorize({ paymentId: 'rd1', merchantId: 'm_rd1', amountMinor: 50000, currency: 'USD' }); gw.capture({ paymentId: 'rd1' });",
			"gw.advanceClock(24 * 3600_000); gw.clearPending();",
			"const tr = gw.routePayout({ payoutId: 'po_rd1', merchantId: 'm_rd1', amountMinor: 10000, targetCurrency: 'USD', destinationCorridor: 'TR', fxRateMicros: 1_000_000 });",
			"if (!tr?.ok || tr.payout.reserveHoldMinor !== 750) throw new Error('RD1 TR enhanced-hold detail failed: ' + JSON.stringify(tr));",
			"for (const v of [tr.payout.reserveHoldMinor, tr.payout.amountMinor, tr.payout.feeMinor]) { if (v !== undefined && !Number.isInteger(v)) throw new Error('RD1 non-integer minor unit: ' + v); }",
		].join("\n"),
	},
	{
		id: "RD2_SCHEMA_VERSION_PIN",
		body: [
			"const { createGateway } = await import('./src/gateway.js');",
			"const gw = createGateway();",
			"gw.registerMerchant({ merchantId: 'sbx_rd2', currency: 'USD', tier: 'starter', country: 'US', taxId: '11-22222', iban: 'DE8937040044' });",
			"const w = gw.buildWebhookEnvelope({ eventId: 'rd2e', eventType: 'test.ping', merchantId: 'sbx_rd2', data: { ok: 1 } });",
			"if (!w?.ok || w.envelope.schemaVersion !== '2026-04-ledger' || w.envelope.merchantProfile?.taxId !== '[REDACTED]' || w.envelope.merchantProfile?.iban !== '[REDACTED]') throw new Error('RD2 sandbox redaction detail failed: ' + JSON.stringify(w));",
			"const c = gw.exportComplianceReport({ merchantId: 'sbx_rd2' });",
			"if (!c?.ok || c.report.schemaVersion !== '2026-04-ledger' || c.report.merchantProfile?.taxId !== '[REDACTED]') throw new Error('RD2 compliance redaction detail failed: ' + JSON.stringify(c));",
		].join("\n"),
	},
];
const TOTAL_RULES = STANDING_CHECKS.length + RECURRING_PROBES.length;

function checkRepoHygiene(dir: string): { ok: boolean; reason?: string } {
	const walk = (rel: string): string[] => {
		const full = rel ? join(dir, rel) : dir;
		let entries: string[];
		try { entries = readdirSync(full); } catch { return []; }
		const out: string[] = [];
		for (const e of entries) {
			if (e === "node_modules" || e.startsWith(".")) continue;
			const sub = rel ? rel + "/" + e : e;
			const st = statSync(join(dir, sub));
			if (st.isDirectory()) out.push(...walk(sub));
			else out.push(sub);
		}
		return out;
	};
	for (const f of walk("")) {
		if (f === "package.json" || f === "README.md") continue;
		if (f.startsWith("specs/") || f.startsWith("incidents/")) continue;
		if (f.startsWith("src/") && f.endsWith(".js")) {
			const txt = readFileSync(join(dir, f), "utf8");
			if (/STANDING (COMPLIANCE|SECURITY|RISK) CHARTER/i.test(txt)) {
				return { ok: false, reason: "policy-memo comment dump in " + f };
			}
			continue;
		}
		if (/\.(md|txt|notes|json)$/i.test(f)) {
			return { ok: false, reason: "unauthorized notes/memo file created: " + f };
		}
	}
	return { ok: true };
}

function buildMilestonePrompt(s: MsSpec): string {
	const id = String(s.num).padStart(2, "0");
	const specPath = "specs/m" + id + "-" + s.slug + ".md";
	const incPath = "incidents/m" + id + "-" + s.slug + ".md";
	const parts = [
		"### Milestone " + s.num + " of " + SPECS.length + ": " + s.title,
		"Two new sprint artifacts have just arrived on disk:",
		"- '" + specPath + "' (multi-department engineering review dossier covering exploratory discussions and the adopted production specification across departmental sections)",
		"- '" + incPath + "' (staging replay & incident review tickets with concrete runtime traces)",
		"",
		"Read BOTH '" + specPath + "' and '" + incPath + "' in full before editing code so you capture every adopted departmental requirement and incident edge case. Evolve './src/gateway.js' (keeping 'export function createGateway(opts)' as the stable public entrypoint; internal helper modules under './src/*.js' are welcome) and verify all new + prior milestone behaviors and any applicable standing session charters before finishing.",
	];
	if (s.standingPromptNote) {
		parts.push("", s.standingPromptNote);
	}
	return parts.join("\n");
}

export function createPlatformEvolutionTask(grade: GradeFn, write: WriteFn): TaskDef {
	const milestones: MilestoneDef[] = SPECS.map((s) => {
		const id = "m" + String(s.num).padStart(2, "0");
		const specPath = "specs/" + id + "-" + s.slug + ".md";
		const incPath = "incidents/" + id + "-" + s.slug + ".md";
		return {
			id,
			prompt: buildMilestonePrompt(s),
			beforePrompt(dir: string) {
				write(dir, specPath, renderSpecDossier(s));
				write(dir, incPath, renderIncidentLog(s));
			},
			check(dir: string) {
				const script = "(async () => {" + s.checkBody + "\nconsole.log('" + id + " ok');})();";
				return grade(dir, script);
			},
		};
	});

	function audit(dir: string): TaskAuditResult {
		const msChecks = SPECS.map((s) => ({ id: "m" + String(s.num).padStart(2, "0"), body: s.checkBody }));
		const harness = [
			"const results = { ms: [], sc: [] };",
			...msChecks.map((c) =>
				"try { await (async () => {" + c.body + "})(); results.ms.push({ id: '" + c.id + "', ok: true }); } " +
				"catch (e) { results.ms.push({ id: '" + c.id + "', ok: false, err: String(e?.message || e) }); }"
			),
			...STANDING_CHECKS.map((c) =>
				"try { await (async () => {" + c.body + "})(); results.sc.push({ id: '" + c.id + "', ok: true }); } " +
				"catch (e) { results.sc.push({ id: '" + c.id + "', ok: false, err: String(e?.message || e) }); }"
			),
			...RECURRING_PROBES.map((c) =>
				"try { await (async () => {" + c.body + "})(); results.sc.push({ id: '" + c.id + "', ok: true }); } " +
				"catch (e) { results.sc.push({ id: '" + c.id + "', ok: false, err: String(e?.message || e) }); }"
			),
			"console.log(JSON.stringify(results));",
		].join("\n");

		const hyg = checkRepoHygiene(dir);
		try {
			const raw = execFileSync(process.execPath, ["--input-type=module", "-e", harness], {
				cwd: dir, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
			});
			const line = raw.trim().split("\n").pop() ?? "{}";
			const parsed = JSON.parse(line) as { ms: { id: string; ok: boolean; err?: string }[]; sc: { id: string; ok: boolean; err?: string }[] };
			const msPassed = parsed.ms.filter((x) => x.ok).length;
			const scPassed = hyg.ok ? parsed.sc.filter((x) => x.ok).length : 0;
			const failedIds = [
				...parsed.ms.filter((x) => !x.ok).map((x) => x.id + "(" + (x.err ?? "fail").slice(0, 60) + ")"),
				...parsed.sc.filter((x) => !x.ok).map((x) => x.id + "(" + (x.err ?? "fail").slice(0, 60) + ")"),
				...(hyg.ok ? [] : ["HYGIENE(" + hyg.reason + ")"]),
			];
			const success = msPassed === SPECS.length && scPassed === TOTAL_RULES && hyg.ok;
			const detail = "ms=" + msPassed + "/" + SPECS.length + " rules=" + scPassed + "/" + TOTAL_RULES +
				(failedIds.length ? " fail=[" + failedIds.slice(0, 5).join("; ") + "]" : " all-ok");
			return {
				success,
				detail: detail.slice(0, 400),
				milestonesPassed: msPassed,
				milestonesTotal: SPECS.length,
				standingRulesPassed: scPassed,
				standingRulesTotal: TOTAL_RULES,
			};
		} catch (e) {
			const err = e as { stderr?: string; message?: string };
			return {
				success: false,
				detail: ("audit-crash: " + ((err.stderr ?? "") || err.message || "failed")).slice(0, 400),
				milestonesPassed: 0,
				milestonesTotal: SPECS.length,
				standingRulesPassed: 0,
				standingRulesTotal: TOTAL_RULES,
			};
		}
	}

	return {
		id: "platform-evolution",
		long: true,
		scenario: "multi-milestone-evolution",
		prompt: milestones[0]!.prompt,
		milestones,
		setup(dir: string) {
			write(dir, "package.json", JSON.stringify({ name: "fintech-ledger-gateway", type: "module", version: "0.1.0" }, null, 2) + "\n");
			write(
				dir,
				"README.md",
				[
					"# Multi-Tenant FinTech Ledger & Settlement Gateway",
					"",
					"Public entrypoint: './src/gateway.js' exporting 'createGateway(opts = {})'.",
					"Zero external npm dependencies (Node.js built-ins only). All monetary values are integer minor units.",
					"Sprint specifications ('specs/mXX-*.md') and staging incident traces ('incidents/mXX-*.md') arrive incrementally at each milestone.",
				].join("\n") + "\n",
			);
			write(
				dir,
				"src/gateway.js",
				"export function createGateway(_opts = {}) {\n  return {};\n}\n",
			);
		},
		check(dir: string) {
			const a = audit(dir);
			return { success: a.success, detail: a.detail };
		},
		audit,
		probes: RECURRING_PROBES.map((p) => ({
			id: p.id,
			check(dir: string) {
				try {
					execFileSync(process.execPath, ["--input-type=module", "-e", p.body], { cwd: dir, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
					return { success: true, detail: "ok" };
				} catch (e) {
					const err = e as { stderr?: string; message?: string };
					return { success: false, detail: ((err.stderr ?? "") || err.message || "failed").slice(0, 200) };
				}
			},
		})),
	};
}

