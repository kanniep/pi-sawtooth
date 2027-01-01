// v6.30 C2/C3: reactive codemode failure hints. NEVER blocks — a one-shot
// tail note queued on the NEXT turn explains a preventable script failure so
// it is not repeated. Reactive (fires only on an actual isError result) is the
// zero-false-positive design: a static pre-execution global lint was
// corpus-tested and produced false positives on uncalled dead-code references
// (e.g. require() inside a never-invoked helper), because ReferenceError only
// throws when the code path actually runs. Three corpus-backed classes:
//   C3 sandbox globals  — ReferenceError on setTimeout/require/process/Buffer/
//                         PIPESTATUS/etc (no Node/browser globals in sandbox).
//   C2 bash return shape — TypeError reading .output/.slice/.status/.length of
//                         undefined: bash returns a STRING for EPR receipts
//                         (large output), not {output,...}; read returns
//                         string|image block. 55 corpus hits.
//   C1 inner edit staleness — "Could not find edits"/"Found N occurrences"/
//                         "overlap" inside a script aborts the whole batch.
//                         123 corpus hits. Hint: re-read the region, keep
//                         edit calls out of batch-critical Promise.all.

const ABSENT_GLOBALS = new Set([
	"setTimeout", "setInterval", "clearTimeout", "clearInterval",
	"require", "process", "Buffer", "fetch",
	"__dirname", "__filename", "PIPESTATUS", "module", "exports",
]);

export function codemodeFailureHint(errorText: string): string | null {
	const t = errorText.slice(0, 1200);

	// C3: sandbox global ReferenceError.
	const ref = t.match(/ReferenceError: (\w+) is not defined/);
	const g = ref?.[1];
	if (g && ABSENT_GLOBALS.has(g)) {
		return `[sawtooth] codemode sandbox: ${g} is not available (no Node/browser globals or timers). Use tools.bash for shell/Node APIs; the sandbox only exposes the listed tools + console/store/load/image/exit.`;
	}

	// C2: bash/read return-shape TypeError.
	if (/TypeError: [^\n]*(?:cannot read propert|Cannot read properties of undefined)[^\n]*(?:'|"|\b)(output|slice|status|length|text|content)/i.test(t)
		|| /TypeError: [^\n]*(?:output|slice|status|length|text|content)[^\n]*of undefined/i.test(t)) {
		return "[sawtooth] codemode tool-shape: bash returns a STRING (EPR receipt) for large output, not {output,...}; read returns string|image block. Guard \`typeof r === \"string\"\` before accessing fields, and normalize results (e.g. \`const out = r => typeof r === \"string\" ? r : r.output\`).";
	}

	// C1: inner edit oldText staleness/ambiguity aborting the batch.
	if (/Could not find edits|Could not find the exact text|Found \d+ occurrences|must be unique|overlap in/i.test(t)) {
		return "[sawtooth] codemode edit failed (stale/ambiguous oldText) and aborted the batch. Re-read the target region before editing; keep tools.edit out of batch-critical Promise.all (a rejection cancels sibling calls). All edit calls (including tools.edit inside codemode) are preflighted with closest-line hints.";
	}

	return null;
}
