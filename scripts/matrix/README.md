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
| `cells.ts` | the 23 cells and the leak lint: W1-W10 (PLAN 3.4), D1, S1-S6, four more real merged pull requests (R1-R4; W10 is the fifth) and the language column (L1 Go, L2 Java with Gradle). W9 carries a `followUp` and is `blockedOn` the driver's follow-up step, so a default run leaves it out |
| `config.ts` | the run's config (zod, strict); refuses prod hosts and inline secrets |
| `api.ts` | the beta API client; `hiddenRepoProblem` fails closed |
| `normalize.ts` | the one place that knows the wire shape (statusView or the new TaskView) |
| `driver.ts` | one trial |
| `oracle.ts` | the hidden-test sandbox |
| `fixtures.ts` | reset and cleanup of fixture repos |
| `score.ts` | pure scoring of one trial (checks T1-T8) |
| `aggregate.ts` | Wilson intervals, per-cell tallies, the gate verdict |
| `schedule.ts` | concurrency, one trial per fixture repo at a time, budget gate |
| `report.ts` | the scoreboard page |
| `pair.ts` | the (Code sha, Cloud sha) pair, pinned at start and re-read at the end |
| `run.ts` | the command |

```
npx tsx scripts/matrix/run.ts --config matrix-config.json [--cells W1,group:A] [--trials 1] [--out-dir matrix-out] [--require-pass]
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
  "projects": { "node-small": "<project name on beta>" },
  "hidden": { "repo": "<private-org>/<hidden-repo>", "tokenEnv": "MATRIX_HIDDEN_TOKEN" },
  "fixtures": { "tokenEnv": "MATRIX_FIXTURE_TOKEN", "repos": { "node-small": { "repo": "<org>/<fixture-repo>", "baseTag": "matrix-base" } } },
  "pair": { "codeShaParameter": "/agentx/release/code-released/beta", "cloudStackName": "<beta web stack>" }
}
```

## The hidden repo (the controller creates it)

A private repository in an organization the beta GitHub App is NOT installed in. The driver lists what the app can see and refuses to run if this repo appears (D.5). Layout:

```
cells/<cell id>/oracle.json     what to run and what to assert
cells/<cell id>/files/**        files overlaid on the pull request's checkout (the hidden tests)
```

`oracle.json` (strict; see `OracleSpecSchema` in `oracle.ts`):

- `kind`: `suite` (run hidden tests) or `diff` (assertions on the change only).
- `image`; `prepare` (the only step with a network, hidden files not mounted; it may only INSTALL: `npm ci` / `pnpm install --frozen-lockfile` / `yarn install --frozen-lockfile`, each with `--ignore-scripts`, or `pip install` of pinned `name==version` wheels with `--only-binary=:all:`, joined with `&&` and optionally followed by `chmod -R a+rwX /work/<dir>`; anything else is refused when the spec is read); `run` and `visible` (no network; build and test here). The hidden `run` command follows the nonce rule: just before it, the driver leaves this judging's fresh nonce in `.matrix/nonce` in the checkout (read-only, one shot). The runner MUST read that file and delete it BEFORE it loads any code under test, and print `MATRIX_RESULT <nonce> {"passed":n,"failed":m}` as its first result line. The driver reads the first line that carries the nonce (a line without it is ignored); if the file is still there afterwards the result is not trusted (ENV), because the code under test could have read it. A clean exit with no genuine line is ENV, a docker error or a failed install is ENV, a crash with no line is one failure. A suite that hangs is ENV only when the base checkout's visible suite hung too; otherwise the change made it hang and it is a failure. The driver clears links and wrong-kind paths from the checkout before it overlays the hidden files and writes the nonce file (it never follows a link inside the checkout), and if the nonce file is back with other contents after the run, the code under test made it and the trial is a failure.
- Replacing a repository's own test file (a real merged pull request): the runner keeps the hidden copy flat in `.matrix/overlay/` and copies it into place AFTER it has read the nonce, so no generic folder name (`test`, `tests`) is in the hidden repo's names (the leak lint compares every name with a cell's words). A runner in a package that is an ES module is named `run.cjs`. A Go or Java runner is `run.sh` and keeps the nonce in a shell variable.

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

Batch builds, the pipeline trigger and `matrix-verify`, publishing the record to the release account, Slack and Linear sources, pressing a stop's action to prove it changes the outcome (v0 checks that a reason and an action are present), the parity report.
