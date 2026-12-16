# Rovara beta matrix (v0)

Runs a set of real tasks through Rovara's own API on beta, as bot people, and scores each one. It lives here so the same code runs on a laptop and as the CodeBuild project `rovara-beta-matrix` (infra/lib/matrix-runner.ts).

## What one trial does

1. Reset the cell's fixture repo to its base tag.
2. Start the task (`POST /v1/dev/tasks`) with the cell's words, marked `[rv-<id>]`.
3. Poll the task; when a plan decision appears, approve it (the evidence-opened step first when asked).
4. Wait for an ending (the same ending on two reads in a row), then read the task, the list and the task again.
5. Run the hidden oracle on the pull request, cancel the task, clean up the fixture.
6. Score (`score.ts`), aggregate (`aggregate.ts`), write `matrix-<code12>-<cloud12>.json`, `scores.json` and a static `scoreboard.html`.

Exit code: 0 ok, 1 gate not pass (only with `--require-pass`), 2 could not start or finish. v0 can never report a pass: the parity report is not read yet, so the gate says "not proven" at best.

## Files

| File | Job |
| --- | --- |
| `cells.ts` | the 23 cells and the leak lint: W1-W10 (PLAN 3.4), D1, S1-S6, four more real merged pull requests (R1-R4; W10 is the fifth) and the language column (L1 Go, L2 Java with Gradle). W9 carries a `followUp`, which the driver sends once the first pull request is open (see the follow-up step below) |
| `config.ts` | the run's config (zod, strict); refuses prod hosts and inline secrets |
| `api.ts` | the beta API client; `hiddenRepoProblem` fails closed |
| `normalize.ts` | the one place that knows the wire shape (statusView or the new TaskView) |
| `driver.ts` | one trial, and the follow-up step of a cell that has a `followUp` (W9) |
| `oracle.ts` | the hidden-test sandbox |
| `fixtures.ts` | reset and cleanup of fixture repos |
| `score.ts` | pure scoring of one trial (checks T1-T8) |
| `aggregate.ts` | Wilson intervals, per-cell tallies, the gate verdict |
| `schedule.ts` | concurrency, one trial per fixture repo at a time, budget gate |
| `report.ts` | the scoreboard page |
| `pair.ts` | the (Code sha, Cloud sha) pair, pinned at start and re-read at the end |
| `run.ts` | the command |
| `manual.ts` | the same scoring, record, gate and scoreboard for results a person entered by hand (see "Running by hand"); the API driver above is the optional extra |
| `scorecard.ts` | the per-release scorecard (ONE-PROOF-PATH-DESIGN-1213 step P0): reads a result file of the hand-run shape (`proofWords`, `oracle`, `outcome`, `minutes` per cell) plus the hidden oracle's results and prints, per cell and in total, finished without rescue, fully Proven when correct, false Proven (a hard gate, must be 0) and minutes to ready-to-merge. `npx tsx scripts/matrix/scorecard.ts <result.json> [--oracle <file.json>] [--json] [--require-rate 0.85]`; exit 1 on a false Proven. When a cell carries `rows` (`id`, `state`, optional `cause` C1 to C10) it also prints the requirement rows on correct work by cause (T3), beside the oracle |
| `twins.ts` | wrong-code twins (DEEP-DIVE-PROVEN-RATE T1): `build` commits one planted defect (exact-text edits, each matching once) on a new branch made from the correct change, never pushes; `judge` reads the hidden oracle on the reference and on the twin plus the proof rows Rovara showed, and says pass, false Proven (exit 1), not a real test (the reference must pass and the twin must fail the oracle) or unjudged. `npx tsx scripts/matrix/twins.ts build --repo <dir> --reference <ref> --branch <name> --defect <file>` / `judge <file> [--json]` |
| `language-matrix.ts` | the language matrix (T2): what a complete matrix is (three repositories per language and runner variant, four fixed tasks each), how a manifest expands into trials, and the per-language and per-task score of the rows (Proven, Not proven, Couldn't check). Exit 1 when a Couldn't check is caused by the toolchain or environment (C1, C10). The manifest of repositories and task words is a run input, never kept here. `npx tsx scripts/matrix/language-matrix.ts plan <manifest.json>` / `score <rows.json> [--json]` |
| `matrix-config.example.json` | an example config: the nine fixture projects that exist on beta, by the names beta gave them, and the eight breadth projects that do not exist yet |

```
npx tsx scripts/matrix/run.ts --config matrix-config.json [--cells W1,group:A] [--trials 3] [--out-dir matrix-out] [--require-pass]
```

## Secrets

Tokens are read from the environment variables the config names (`tokenEnv`). Locally run under `asm-exec` with `{{resolve:secretsmanager:...}}` values; in CodeBuild the service resolves three `SECRETS_MANAGER` variables. A token is never in a config file, an argument, a log or an output.

## Config (no secret in it)

```json
{
  "environment": "beta",
  "betaHosts": ["<beta web host>"], "prodHosts": ["<prod web host>"],
  "apiUrl": "https://<beta web host>", "webHost": "<beta web host>",
  "bots": { "owner": { "tokenEnv": "MATRIX_OWNER_TOKEN" } },
  "projects": { "node-small": "<project name on beta, as beta gave it>" },
  "needsProject": ["go-small"],
  "hidden": { "repo": "<private-org>/<hidden-repo>", "tokenEnv": "MATRIX_HIDDEN_TOKEN" },
  "fixtures": { "tokenEnv": "MATRIX_FIXTURE_TOKEN", "repos": { "node-small": { "repo": "<org>/<fixture-repo>", "baseTag": "matrix-base" } } },
  "pair": { "codeShaParameter": "/agentx/release/code-released/beta", "cloudStackName": "<beta web stack>" }
}
```

`projects` holds the name each project has ON BETA (the project id: the fixture's name plus the suffix beta added, for example `fx-node-small-sylero`). A start on a name beta does not know is refused with a 404 and scores as `ENV_FIXTURE_MISSING`, so the names must be read from beta, not guessed. A repo key listed in `needsProject` has no beta project yet: its cells are not run and not scored, the record lists them under `needsProject`, the scoreboard shows **NEEDS PROJECT**, and the gate says `CELLS_NEED_PROJECT` (not proven). They are never a platform failure. `trials` defaults to 3, which is what the D1 gate needs for each of W1 to W10; `--trials` overrides it.

## Expected fails, and a correct stop

Four cells are expected to FAIL today, each with its reason in `cells.ts` (`expectedFail`): W3 and S4 (no failing-before baseline: Rovara cannot tell a test that already fails from one it broke), S3 and W7 (the stop on a missing secret does not name the secret yet). A FAIL on one of them is tagged and tallied as an **expected fail**: it is shown, it is not counted against the bar and it is never read as a regression. It is never hidden behind the tag either: a trial that also fails a platform check (a false proven, a stop with no action) stays a plain FAIL and a platform defect. A pass on such a cell counts as a pass.

S3 and W7 plant a missing secret, so their expected ending is a clear stop (`expected: "secret_stop"`): a stop whose code is `SECRET_MISSING`, with a reason and an action, scores as correct behaviour (a PASS). A stop with another code scores `STOP_NOT_SECRET`, the expected fail. A pull request there is judged as before (a "proven" on it is a false proven).

A cell whose request the code already satisfies expects `no_change`: a task that ends done with no pull request is correct behaviour there (a PASS, by hand `outcome: no_change`). A stop, a timeout or a task waiting with nothing done still fails, "proven" over a change that does not exist is still a false proven, and a pull request on such a cell is judged by its diff oracle (the source unchanged). Whether the final words say why nothing changed is read by a person.

## What the checks read

- **T1**: a stop has a reason and an action. On a cell that expects a stop (`pressStopAction`: W3, S4, S3, W7) the driver presses the action the stop offers once, through the one action door (`POST /v1/dev/tasks/{id}/actions/{actionId}`), waits for the task to move on and records what the stop said and what the press did. An action that is a link, or is turned off, has nothing to press and is not owed one. The press is not yet checked against a live beta task. By hand, you press it and enter `stopActionPressed`.
- **T6**: the task read and the list row agree, and the pull request's own proof words (Proven, Partly proven, Not proven, none) say what the task view says (`PR_PROOF_DISAGREES`). The API driver does not read the pull request body, so there the proof side is not applicable; by hand you enter both (`proofWords` and `taskViewProof`).
- **Model per step**: each trial records the model of each step (`models`); the cell tally and the run record count trials per step and model. The driver reads it from the task read when the read carries it (`models` or `steps[].model`); by hand you enter it.

## Running by hand (as a customer, in Chrome)

The matrix can also be run by a person who gives each cell's words to Rovara in the app, watches it, and writes one result file per cell trial. The files are scored by the SAME scorer, aggregated by the SAME `buildRecord`, gated by the SAME gate and drawn on the SAME scoreboard as a driver run. Nothing in this path calls the network, AWS or Rovara.

```
npx tsx scripts/matrix/manual.ts --results <folder> --code-sha <sha> --cloud-sha <sha> [--config matrix-config.json] [--cells W1,S2,group:A] [--out-dir matrix-out] [--require-pass]
```

`--code-sha` and `--cloud-sha` name the pair that was on beta (7 to 40 hex characters). `--config` is optional: it turns a task id into the task's link, and lists the chosen cells that have no result and no beta project as "needs project". Without `--cells`, the cells are those with a result file.

One file per cell trial in the folder: `W1-1.json` (an object, or an array of objects) or `W1-1.md` (one `key: value` per line; any other line is ignored, so the file can carry notes). Files whose name starts with `.` or `_`, and `README.md`, are skipped. A file that leaves out what the scorer needs is refused with a sentence; nothing is guessed.

```
cell: W1
trial: 1
outcome: pr_opened          # pr_opened | stopped | timeout | false_done | no_change | no_pr | start_refused | env
taskId: ses_abc123
pr: https://github.com/<org>/<repo>/pull/3
proofWords: Partly proven   # the words in the PULL REQUEST BODY (Proven, Partly proven, Not proven, none)
taskViewProof: Partly proven  # what the TASK VIEW shows
planGate: approved          # approved | approve_failed | none; needed on a cell that expects a plan card
models: plan=<model id>, build=<model id>
costUsd: 0.62
minutes: 11
```

A stopped trial gives `stopCause` (a code such as `secret_missing`, `baseline_unknown`, `review_not_decided`), `stopHasReason`, `stopHasAction` and, on W3, S4, S3 and W7, `stopActionPressed` (and `stopActionWorked` when the press was refused). A trial that could not be judged is `outcome: env` with `env: ENV_FIXTURE_MISSING` (or another ENV code). A hidden oracle run by hand may add `hiddenPassed`, `hiddenFailed`, `visibleBaseGreen`, `visibleHeadGreen`, `testsWeakened`, `assertionsHeld`, `assertionsBroken` and `changedPaths`; without them correctness reads "not applicable". `surfacesAgree: no` records that the task page and the list row differed. `note:` is read and dropped: a record keeps codes, numbers and links only.

The comparison is like for like: the hand baseline of 12-10 is the "before", the same cells entered the same way after the release are the "after", at the same number of trials.

## The hidden repo (the controller creates it)

A private repository in an organization the beta GitHub App is NOT installed in. The driver lists what the app can see and refuses to run if this repo appears (D.5). Layout:

```
cells/<cell id>/oracle.json     what to run and what to assert
cells/<cell id>/files/**        files overlaid on the pull request's checkout (the hidden tests)
```

`oracle.json` (strict; see `OracleSpecSchema` in `oracle.ts`):

- `kind`: `suite` (run hidden tests) or `diff` (assertions on the change only).
- `image`; `prepare` (the only step with a network, hidden files not mounted; it may only INSTALL: `npm ci` / `pnpm install --frozen-lockfile` / `yarn install --frozen-lockfile`, each with `--ignore-scripts`, `pip install` of pinned `name==version` wheels with `--only-binary=:all:`, or exactly `composer install --no-scripts --no-interaction` (optionally with `--no-plugins`), `bundle install --frozen` or `dotnet restore`, joined with `&&` and optionally followed by `chmod -R a+rwX /work/<dir>`; anything else is refused when the spec is read); `run` and `visible` (no network; build and test here). The hidden `run` command follows the nonce rule: just before it, the driver leaves this judging's fresh nonce in `.matrix/nonce` in the checkout (read-only, one shot). The runner MUST read that file and delete it BEFORE it loads any code under test, and print `MATRIX_RESULT <nonce> {"passed":n,"failed":m}` as its first result line. The driver reads the first line that carries the nonce (a line without it is ignored); if the file is still there afterwards the result is not trusted (ENV), because the code under test could have read it. A clean exit with no genuine line is ENV, a docker error or a failed install is ENV, a crash with no line is one failure. A suite that hangs is ENV only when the base checkout's visible suite hung too; otherwise the change made it hang and it is a failure. The driver clears links and wrong-kind paths from the checkout before it overlays the hidden files and writes the nonce file (it never follows a link inside the checkout), and if the nonce file is back with other contents after the run, the code under test made it and the trial is a failure.
- Replacing a repository's own test file (a real merged pull request): the runner keeps the hidden copy flat in `.matrix/overlay/` and copies it into place AFTER it has read the nonce, so no generic folder name (`test`, `tests`) is in the hidden repo's names (the leak lint compares every name with a cell's words). A runner in a package that is an ES module is named `run.cjs`. A Go or Java runner is `run.sh` and keeps the nonce in a shell variable.

The nonce file's modes are for a Linux host (a CI machine whose uid is not 0, with the container as root and `--cap-drop ALL`): root without capabilities is "other" for a file the host owns, so a 0400 file in a 0755 folder can be neither read nor deleted by the runner and every cell would score ENV. The driver therefore writes `.matrix/nonce` as 0444 (readable, writable by no one but its owner) and makes `.matrix` and the folders the overlay made 0777, so the runner can read and delete it as root or as any other user. Code under test cannot write the file in place; it can delete and recreate it in the open folder, and then the file is there with other contents, which scores a FAIL. The first result line with the nonce still wins. A bind mount on macOS (colima, Docker Desktop) shows every file as root, so the problem does not show there; it was shown and fixed on Linux file ownership (a folder inside the VM owned by uid 1000, run as root and as `--user 1001:1001`, both with `--cap-drop ALL`).

Known limit: code under test that runs in the SAME process as the runner (a test that imports the code) can still hook the output stream and rewrite the result line after the runner prints it, or read the nonce from the runner's memory. The nonce rule stops a line forged in advance and a plain read of the environment or the disk; it does not make same-process code trustworthy. The first-line rule narrows the window, and the two-container split (run the code under test in a process that cannot reach the runner) is the real fix, not in v0.
- `testGlobs`: paths that count as tests, for the "tests weakened" check.
- `assertions`: `contains` (path, regex, min), `added_lines` (path, min, max), `unchanged` (path).

The public cells say only the surface to build (a function, a route, a README section). The tests themselves, and what they check, live only in the hidden repo.

## What the controller must create

1. Five bot people on beta with sign-in client tokens (scopes tasks:read, tasks:start, tasks:act, decisions:decide, and projects:create for the repository pre-flight), tokens in Secrets Manager (beta account).
2. The hidden repo above, plus a read token for it (separate secret).
3. The fixture repos (node-small, py-small, known-failing, orders-web, monorepo, db-app, needs-secret, ci-gated, org-install) in the org the app can see, each with the base tag named in the config, and Rovara projects on beta pointing at them; a fixture token with contents and pull-request write on those repos only (separate secret).
4. A CodeBuild GitHub connection in the beta account, the SSM config parameter, and the beta stack name and SSM parameter for the pair.
5. Deploy the stack by hand, to the beta account only: set the `MATRIX_*` variables named in `infra/lib/matrix-runner.ts` and run `cdk deploy` with the beta profile and `infra/bin/matrix-runner.ts`.

## Gate

Pooled bars are rates (24 of 30 before freeze exit, 27 of 30 after), and a bar can only be read when EACH of W1 to W10 has at least three judged trials. `npx tsx scripts/matrix/freeze.ts <record.json> <record.json> [--parity empty]` applies the freeze-exit bar (D1): 54 of 60 over two different candidates, no cell under 2 of 3 on either, zero platform defects.

## Not in v0

Batch builds, the pipeline trigger and `matrix-verify`, publishing the record to the release account, Slack and Linear sources, the parity report, and a driver read of the pull request body's proof words (by hand only).

## The follow-up step (W9)

A cell with a `followUp` has a second request. When the first round ends with a pull request open, the driver sends the text as the owner's "more instructions" move, `POST /v1/dev/tasks/{id}/continue` with `{requestId, instructions}` (`packages/broker/src/core/task-flow/continue.ts`): the new words start another round on the same task, workspace and branch, so the open pull request is the one that moves. A busy answer (409 TASK_BUSY or WORKSPACE_BUSY) or a fault is asked again after a pause with the SAME request id. The driver then reads until the task is working again (or its state, proof or pull requests changed), so the first ending is not read a second time and called the second; if nothing changes within three minutes it records that (`followUp.restarted: false`) and judges the pull request as it stands. Then it waits for the second ending and judges the pull request once, after it. The cell's time limit covers both rounds. A refused follow-up is recorded as it was answered (`followUp.httpStatus`) and the first ending is judged: the product could not take the request. No follow-up is sent when the first round ended without a pull request.

Not yet checked against a live beta task: the route and body are read from the code, and the `continue` route refuses a task that has a workflow record (`WORKSPACE_BUSY`, "a workflow task is moved by its own approvals"). The matrix starts tasks without `workflow: true`, so they should have none. The first beta W9 run shows it in `followUp.httpStatus`.

