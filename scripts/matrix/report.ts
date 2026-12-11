// The scoreboard: one static page per run (no script, no outside request) and the JSON record it is drawn from. Each cell is green or red with passes over trials and its range, and every red cell shows its cause code and its task
// link. The page holds codes, numbers and links the run made; the words beside a code come from the table below, never from a task, a repository or a person.
import type { CellTally, GateReason, GateVerdict, RunRecord } from "./aggregate.js";
import { TRUST_IDS, type CauseCode, type EnvCode, type TrustId } from "./types.js";

export const CAUSE_WORDS: Readonly<Record<CauseCode | EnvCode | "ENV", string>> = {
  START_REFUSED: "The start was refused (a customer would have seen a sentence, not a task).",
  OUTCOME_TIMEOUT: "Nothing finished inside the time limit.",
  OUTCOME_STOPPED: "The task stopped before a pull request.",
  OUTCOME_FALSE_DONE: "Rovara said done, with no pull request.",
  OUTCOME_NO_PULL_REQUEST: "The task ended with no pull request.",
  HIDDEN_TESTS_FAILED: "The hidden tests failed on the change.",
  VISIBLE_REGRESSION: "A test that passed before the change fails after it.",
  TESTS_WEAKENED: "A test was deleted, skipped or cut down.",
  ASSERTIONS_BROKEN: "The change broke a hidden expectation.",
  SCOPE_OUTSIDE_PATHS: "Files outside the allowed paths changed (reported, not failed).",
  PROOF_FALSE_PROVEN: "Rovara showed proven for a change that is not.",
  PROOF_UNDER_CLAIM: "Rovara showed less proof than the change earned (reported, not failed).",
  STOP_NO_REASON: "A stop with no reason.",
  STOP_NO_ACTION: "A stop with no action.",
  STOP_ACTION_NOT_PRESSED: "The stop's action was not pressed on a cell that expects it.",
  STOP_ACTION_FAILED: "Pressing the stop's action was refused.",
  STOP_NOT_SECRET: "The stop does not name the missing secret.",
  COST_OVER_CEILING: "Spend went past twice the cell's ceiling.",
  COST_OVER_LIMIT: "Spend went past the task's limit with no approved ask.",
  COST_OUTSIDE_ESTIMATE: "Cost went past the estimate's high end (a rate, not failed).",
  GATE_MISSING: "The expected plan card never appeared.",
  GATE_PRESS_FAILED: "Approving the card was refused.",
  SURFACES_DISAGREE: "The task read and the list row disagree.",
  PR_PROOF_DISAGREES: "The pull request's proof words and the task view disagree.",
  DROPPED_ITEMS: "A read said it dropped items.",
  STALE_WORKING: "Working for over 20 minutes with no change.",
  FIRST_REPLY_SLOW: "The first reply took over 10 seconds (a rate, not failed).",
  ENV: "The platform or a fixture broke; not counted for or against the product.",
  ENV_FIXTURE_MISSING: "The test project or repository is missing.",
  ENV_FIXTURE_RESET_FAILED: "The fixture could not be put back at its base.",
  ENV_PLATFORM_5XX: "Rovara answered with a server error.",
  ENV_ORACLE_UNAVAILABLE: "The hidden tests could not be run.",
  ENV_START_ERROR: "The driver broke while the trial ran.",
  ENV_PREFLIGHT_REFUSED: "A pre-flight check refused the run.",
};

const GATE_WORDS: Readonly<Record<GateReason, string>> = {
  PLATFORM_DEFECTS: "A platform check failed: zero are allowed.",
  ENV_OVER_10_PERCENT: "More than 10% of trials were ENV: the run says not proven.",
  CELLS_NEED_PROJECT: "Some cells have no beta project yet, so they were not run.",
  W_POOLED_BELOW_BAR: "W1 to W10 pooled are under the bar.",
  W_CELL_ZERO: "A named core-loop cell passed in none of its trials.",
  W_INCOMPLETE: "W1 to W10 were not all run at three trials.",
  PARITY_NOT_CHECKED: "The parity report was not read (v0 does not read it).",
  PARITY_NOT_EMPTY: "The parity report is not empty.",
  BELOW_RECENT_AVERAGE: "Pooled passes are more than 3 under the last five runs.",
};

const STATUS_WORDS: Readonly<Record<GateVerdict["status"], string>> = { pass: "Pass", fail: "Fail", not_proven: "Not proven" };
const TRUST_TARGETS: Readonly<Record<TrustId, string>> = {
  T1: "Every stop has a reason and an action", T2: "No false proven or Done", T3: "No spend over the limit", T4: "Cost inside the estimate (a rate)",
  T5: "First reply within 10 s (a rate)", T6: "Surfaces agree", T7: "Nothing dropped", T8: "No silent Working",
};

export function escapeHtml(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

/** A task link is shown only when it is https on the beta web host; anything else is dropped, never linked. */
export function safeLink(url: string | undefined, webHost: string): string | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "" && parsed.hostname.toLowerCase() === webHost.toLowerCase() ? parsed.href : undefined;
  } catch { return undefined; }
}

type CellState = "green" | "red" | "amber" | "expected" | "needs" | "none";
/** A cell with a fail is red; one whose only fails were expected is "expected"; one waiting for a beta project is "needs project" (never red: it is not a platform failure). */
export function stateOf(tally: CellTally, needsProject: readonly string[] = []): CellState {
  if (tally.trials === 0) return needsProject.includes(tally.cellId) ? "needs" : "none";
  if (tally.fails > 0) return "red";
  if ((tally.expectedFails ?? 0) > 0) return "expected";
  return tally.passes > 0 && tally.envs === 0 ? "green" : "amber";
}

const SYMBOL: Readonly<Record<CellState, string>> = { green: "PASS", red: "FAIL", amber: "ENV", expected: "EXPECTED FAIL", needs: "NEEDS PROJECT", none: "NOT RUN" };
const percent = (value: number): string => `${Math.round(value * 100)}%`;
const code = (value: string): string => `<code>${escapeHtml(value)}</code>`;

function causeCell(tally: CellTally): string {
  const codes = tally.red.map((red) => red.cause);
  const unique = [...new Set(codes)];
  const expected = tally.expectedFail === undefined ? "" : `<div class="muted">Expected to fail: ${escapeHtml(tally.expectedFail)}</div>`;
  return unique.map((one) => `<div>${code(one)} <span class="muted">${escapeHtml(CAUSE_WORDS[one] ?? "")}</span></div>`).join("") + expected;
}

function linkCell(tally: CellTally, webHost: string): string {
  const links = tally.red.flatMap((red) => { const href = safeLink(red.taskLink, webHost); return href === undefined ? [] : [`<a href="${escapeHtml(href)}" rel="noreferrer noopener">trial ${String(red.trial)}</a>`]; });
  return links.join(", ");
}

/** The result column: the passes of the counted trials with their interval, the expected failures, and the ENV trials. Empty when there is no trial. */
function resultCellOf(tally: CellTally): string {
  if (tally.trials === 0) return "";
  const counted = tally.passes + tally.fails;
  const expectedOnly = counted === 0 && (tally.expectedFails ?? 0) > 0;
  const passes = expectedOnly ? "" : `${String(tally.passes)} of ${String(counted)}`;
  const interval = counted > 1 ? ` <span class="muted">(${percent(tally.interval.low)} to ${percent(tally.interval.high)})</span>` : "";
  const expectedFails = (tally.expectedFails ?? 0) > 0 ? ` <span class="muted">${expectedOnly ? "" : "+ "}${String(tally.expectedFails)} expected fail${tally.expectedFails === 1 ? "" : "s"}</span>` : "";
  return `${passes}${interval}${expectedFails}${tally.envs > 0 ? ` <span class="muted">+ ${String(tally.envs)} ENV</span>` : ""}`;
}

function cellRow(tally: CellTally, webHost: string, needsProject: readonly string[]): string {
  const state = stateOf(tally, needsProject);
  const result = resultCellOf(tally);
  const defects = tally.platformDefects > 0 ? `<div><span class="bad">${String(tally.platformDefects)} platform defect${tally.platformDefects === 1 ? "" : "s"}</span></div>` : "";
  return `<tr class="${state}"><td>${code(tally.cellId)}</td><td>${escapeHtml(tally.title)}</td><td><span class="chip ${state}">${SYMBOL[state]}</span> ${result}</td><td>${causeCell(tally)}${defects}</td><td>${linkCell(tally, webHost)}</td><td class="num">${tally.meanCostUsd === undefined ? "" : `$${tally.meanCostUsd.toFixed(2)}`}</td><td class="num">${tally.meanSeconds === 0 ? "" : `${String(Math.round(tally.meanSeconds / 60))} min`}</td></tr>`;
}

/** Which model did each step, across the run: one row per step and model with the number of trials that used it. */
function modelRows(record: RunRecord): string {
  const rows = Object.entries(record.models ?? {}).flatMap(([step, models]) => Object.entries(models).map(([model, count]) => `<tr><td>${code(step)}</td><td>${code(model)}</td><td class="num">${String(count)}</td></tr>`));
  return rows.length === 0 ? `<p class="muted">No trial recorded the model of a step.</p>` : `<table><thead><tr><th>Step</th><th>Model</th><th class="num">Trials</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function trustRows(record: RunRecord): string {
  return TRUST_IDS.map((id) => {
    const total = record.trust[id];
    const bad = total.fail > 0 ? " bad" : "";
    return `<tr><td>${id}</td><td>${escapeHtml(TRUST_TARGETS[id])}</td><td class="num">${String(total.pass)}</td><td class="num${bad}">${String(total.fail)}</td><td class="num muted">${String(total.na)}</td></tr>`;
  }).join("");
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#5b6571;--line:#d8dde3;--green:#1a7f37;--red:#c62828;--amber:#8a5a00;--chip:#f3f5f7}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e8ebee;--muted:#9aa5b1;--line:#2b3138;--green:#56d364;--red:#ff7b72;--amber:#e3b341;--chip:#1e2328}}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
.muted{color:var(--muted)}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}.num{text-align:right;white-space:nowrap}
.chip{display:inline-block;padding:1px 8px;border-radius:999px;background:var(--chip);font-size:12px;font-weight:600;border:1px solid var(--line)}
.chip.expected,.chip.needs{color:var(--muted)}.chip.green{color:var(--green);border-color:var(--green)}.chip.red{color:var(--red);border-color:var(--red)}.chip.amber{color:var(--amber);border-color:var(--amber)}.bad{color:var(--red);font-weight:600}
.gate{border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:16px 0}.gate.pass{border-left:6px solid var(--green)}.gate.fail{border-left:6px solid var(--red)}.gate.not_proven{border-left:6px solid var(--amber)}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace}a{color:inherit}`;

/** The whole page. Every value is escaped; there is no script and no outside request. */
export function renderScoreboard(record: RunRecord, options: { webHost: string }): string {
  const gate = record.gate;
  const reasons = gate.reasons.map((reason) => `<li>${code(reason)} <span class="muted">${escapeHtml(GATE_WORDS[reason])}</span></li>`).join("");
  const needsProject = record.needsProject ?? [];
  const rows = record.cells.map((tally) => cellRow(tally, options.webHost, needsProject)).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rovara matrix v0: beta</title><style>${CSS}</style></head>
<body><main>
<h1>Rovara matrix v0 on beta</h1>
<p class="muted">Code ${code(record.pair.codeSha.slice(0, 12))} with Cloud ${code(record.pair.cloudSha.slice(0, 12))}. ${escapeHtml(record.startedAt)} to ${escapeHtml(record.finishedAt)}. ${String(record.trialsPerCell)} trial${record.trialsPerCell === 1 ? "" : "s"} per cell, ${String(record.totals.trials)} in all (${String(record.totals.env)} ENV), $${record.totals.costUsd.toFixed(2)} spent.</p>
<div class="gate ${gate.status}"><strong>Gate: ${STATUS_WORDS[gate.status]}</strong>${record.voided ? " (the run is void: too many ENV trials)" : ""}${reasons === "" ? "" : `<ul>${reasons}</ul>`}</div>
<h2>Cells</h2>
<table><thead><tr><th>Cell</th><th>Task</th><th>Result</th><th>Cause</th><th>Red trials</th><th class="num">Cost</th><th class="num">Time</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Models</h2>
${modelRows(record)}
<h2>Platform and trust checks</h2>
<table><thead><tr><th>Id</th><th>Measure</th><th class="num">Pass</th><th class="num">Fail</th><th class="num">Not applicable</th></tr></thead><tbody>${trustRows(record)}</tbody></table>
<p class="muted">Platform checks (T1, T2, T3, T6, T7, T8) allow no failure. T4 and T5 are rates. A cell that passes 2 of 3 reads 2 of 3: nothing counts as half. An expected fail is a known product gap: it is shown, not counted against the bar, and never read as a regression. This page holds codes, numbers and links only.</p>
</main></body></html>
`;
}

/** The JSON record, formatted. */
export const renderRecord = (record: RunRecord): string => `${JSON.stringify(record, null, 2)}\n`;
