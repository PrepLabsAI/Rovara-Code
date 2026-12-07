// The beta smoke: one REAL task from each place customers start work (the web app's API, Slack and Linear), run after every beta deploy. A red result blocks the prod promote.
// H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 7, owner decision D8 (2026-12-07).
//
//   asm-exec -- npx tsx scripts/test-deploy.ts --smoke --smoke-config <file> [--smoke-only web,slack,linear] [--allow-refusal slack,linear] [--smoke-out <file>] [--deploy-sha <sha>]
//   npx tsx scripts/test-deploy.ts --smoke-verify <result file> --deploy-sha <sha> [--max-age-minutes 240] [--smoke-only web,slack,linear]       (the promote check: reads the result, calls nothing)
//
// WHY: on 12-06 prod could not start a task from Slack, Linear dropped every real event, and a stopped task showed no reason, with every unit test green. Only a real task, started the way a customer
// starts one, finds that. Per source the smoke starts one task and waits for what a customer would see: a task card, a pull request or an answer (PASS); a plain sentence saying why not (REFUSED: the
// surface answered, but a smoke on a test project that is set up is meant to get a task, so it is red unless --allow-refusal names the source); or nothing, an acknowledgement and then silence, an
// error, or a task stopped with no reason (FAIL). Slack and Linear also report SLOW when the first real answer takes longer than `slowSeconds` (10 s by default); slow is shown, not red.
//
// BETA ONLY, TEST ONLY. The config names the environment ("beta"), the hosts every call may go to (`betaHosts`: Rovara's API address; a host on the prod list, or one not in betaHosts, is refused before any
// request) and the test project, Slack channel and Linear team. Before it posts to Slack it reads the channel's name, and before it creates a Linear issue it reads the team's name; neither is used unless
// the name contains `requireNameIncludes` (default "test"). Nothing is read from or written to prod, a pilot project or a customer's workspace; no customer name is in this file or its config.
//
// SECRETS: the config holds the NAMES of environment variables (`tokenEnv`), never a value. Run the command under `asm-exec` with those variables set to `{{resolve:secretsmanager:...}}` references so each secret resolves at
// run time and never enters a session; this file never calls Secrets Manager and never prints a token (the report holds a source's verdict and the words the customer saw, nothing from a header).
//
// COST: each run starts one paid web task (a Quick task on the test project) and, with Slack and Linear, one more task each. The web task is cancelled when the verdict is in (`cancelAfter`, on by default; the
// verdict does not depend on it). Review: Opus (it posts to Slack and Linear and starts paid tasks).
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const SMOKE_SOURCES = ["web", "slack", "linear"] as const;
export type SmokeSource = (typeof SMOKE_SOURCES)[number];
export type SmokeVerdict = "pass" | "refused" | "fail" | "skipped";

export interface WebSmokeConfig { apiUrl: string; tokenEnv: string; project: string; instructions?: string; timeoutSeconds?: number; cancelAfter?: boolean }
export interface SlackSmokeConfig { channel: string; botUserId: string; userTokenEnv: string; apiUrl?: string; message?: string; timeoutSeconds?: number; slowSeconds?: number; requireNameIncludes?: string }
export interface LinearSmokeConfig { teamKey: string; delegateId: string; tokenEnv: string; apiUrl?: string; title?: string; description?: string; taskLinkHost?: string; timeoutSeconds?: number; slowSeconds?: number; requireNameIncludes?: string }
export interface SmokeConfig {
  environment: "beta";
  /** Every host a request may go to besides the chat and tracker vendors' own API hosts. */
  betaHosts: string[];
  /** Hosts that are prod (or a customer's): refused even if listed in betaHosts (a second lock beside the allowlist). */
  prodHosts?: string[];
  web?: WebSmokeConfig;
  slack?: SlackSmokeConfig;
  linear?: LinearSmokeConfig;
}

/** No prod host is written in this public file. The protection is the allowlist: a request goes only to a host listed in `betaHosts` (or a chat or tracker vendor's own API host); `prodHosts` in the config lists hosts that are refused even if `betaHosts` names them. */
export const PROD_HOSTS: readonly string[] = [];
/** The vendors' API hosts the smoke may call (the chat and tracker services themselves; which workspace is decided by the token and the test channel or team). */
export const VENDOR_HOSTS: Readonly<Record<"slack" | "linear", string>> = { slack: "slack.com", linear: "api.linear.app" };

export interface SourceResult { source: SmokeSource; verdict: SmokeVerdict; /** One plain sentence: what the customer saw, or why there is no verdict. */ reason: string; seconds: number; slow?: true; evidence: string[] }
export interface SmokeReport { schemaVersion: 1; environment: "beta"; runId: string; startedAt: string; finishedAt: string; deploySha?: string; allowRefusal: SmokeSource[]; results: SourceResult[]; ok: boolean }

export interface SmokeDeps {
  fetch: typeof fetch;
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  /** The run id, so a test can name it. */
  runId?: string;
}

// ---------- the beta-only guard ----------

const hostOf = (url: string): string => {
  try { return new URL(url).hostname.toLowerCase(); } catch { throw new Error(`"${url}" is not a web address`); }
};

/** The problems with where this config would send requests: empty when every host is a listed beta host and none is prod. */
export function guardProblems(config: SmokeConfig): string[] {
  const problems: string[] = [];
  if (config.environment !== "beta") problems.push(`environment must be "beta" (it is "${String(config.environment)}"): the smoke never runs against anything else`);
  if (!Array.isArray(config.betaHosts) || config.betaHosts.length === 0) problems.push("betaHosts is empty: list the host of the beta API address");
  const prod = new Set([...PROD_HOSTS, ...(config.prodHosts ?? [])].map((host) => host.toLowerCase()));
  const beta = new Set((config.betaHosts ?? []).map((host) => host.toLowerCase()));
  for (const host of beta) if (prod.has(host)) problems.push(`${host} is a prod host and is in betaHosts`);
  const check = (name: string, url: string | undefined, vendor: string | undefined): void => {
    if (url === undefined) return;
    let host: string;
    try { host = hostOf(url); } catch (error) { problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (prod.has(host)) problems.push(`${name} points at ${host}, which is prod`);
    else if (vendor !== undefined && (host === vendor || host.endsWith(`.${vendor}`))) return;
    else if (!beta.has(host)) problems.push(`${name} points at ${host}, which is not in betaHosts`);
    if (url.startsWith("http://") && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::|\/|$)/u.test(url)) problems.push(`${name} must be https`);
  };
  check("web.apiUrl", config.web?.apiUrl, undefined);
  check("slack.apiUrl", config.slack?.apiUrl ?? `https://${VENDOR_HOSTS.slack}/api`, VENDOR_HOSTS.slack);
  check("linear.apiUrl", config.linear?.apiUrl ?? `https://${VENDOR_HOSTS.linear}/graphql`, VENDOR_HOSTS.linear);
  if (config.web === undefined && config.slack === undefined && config.linear === undefined) problems.push("the config names no source (web, slack, linear)");
  return problems;
}

export function parseSmokeConfig(text: string): SmokeConfig {
  const config = JSON.parse(text) as SmokeConfig;
  const problems = guardProblems(config);
  if (problems.length > 0) throw new Error(`the smoke config is refused:\n- ${problems.join("\n- ")}`);
  return config;
}

// ---------- what a customer saw, in words the verdicts read ----------

/** A Slack message that only says the request was received: not an answer. */
export const SLACK_ACK_ONLY = /^\s*(?:got it|on it|working on it|i['’]m on it|one moment)\b[^\n]{0,80}$/iu;
/** Words by which a reply says why the work did not start (the surface answered, but with a refusal). */
export const REFUSAL_WORDS = /\b(?:isn['’]t linked|is not linked|not linked|isn['’]t connected|is not connected|not connected|not a member|can['’]t start|cannot start|could not start|couldn['’]t start|no project is picked|no company|refused|not allowed|no access|don['’]t have access)\b/iu;
/** Linear: the one line the app says as soon as it sees the issue; it is not an answer. */
export const LINEAR_LOOKING = /^\s*Rovara is looking at this\.?\s*$/iu;

export interface WebRead { status?: string; statusView?: { state?: string; reason?: string; next?: string }; pullRequests?: unknown[]; blocked?: { reason?: string } }
export type WebClass = { kind: "waiting"; state: string } | { kind: "pass"; words: string } | { kind: "fail"; words: string };

const WEB_PASS_STATES = new Set(["needs_you", "ready_to_merge", "merged", "finished_run"]);
const WEB_FAIL_STATUSES = new Set(["FAILED", "INTERRUPTED"]);
const WEB_CLOSED_STATUSES = new Set(["CANCELLED", "CLOSED"]);
const withReason = (reason: string | undefined, without: string, withIt: string): string => (reason === undefined ? without : `${withIt}: ${reason}`);

/** Where a web task stands, from what `GET /v1/dev/tasks/{id}` says: a card or a pull request is a pass; a stop with no reason, a failure or a limit pause is a fail; the rest is still going. */
export function classifyWebTask(task: WebRead): WebClass {
  const state = task.statusView?.state ?? "";
  const status = task.status ?? "";
  const reason = task.statusView?.reason ?? task.blocked?.reason;
  if (Array.isArray(task.pullRequests) && task.pullRequests.length > 0) return { kind: "pass", words: "a pull request was opened" };
  if (WEB_PASS_STATES.has(state)) return { kind: "pass", words: withReason(reason, `a task card (${state})`, "a task card") };
  if (state === "failed" || WEB_FAIL_STATUSES.has(status)) return { kind: "fail", words: withReason(reason, "the task failed and the card gives no reason", "the task failed") };
  if (state === "paused_budget") return { kind: "fail", words: withReason(reason, "the task paused at a limit and the card gives no reason", "the task paused at a limit") };
  if (state === "closed" || WEB_CLOSED_STATUSES.has(status)) return { kind: "fail", words: "the task closed before it reached a card" };
  return { kind: "waiting", state: state === "" ? (status || "unknown") : state };
}

export interface SlackReply { user?: string; bot_id?: string; text?: string; blocks?: unknown[]; attachments?: unknown[]; ts?: string }
export type SlackClass = { kind: "waiting"; acknowledged: boolean } | { kind: "pass"; words: string; firstAnswerSeconds: number } | { kind: "refused"; words: string };

const hasCardOf = (message: SlackReply): boolean => (message.blocks?.length ?? 0) > 0 || (message.attachments?.length ?? 0) > 0;
type SlackOne = { kind: "ack" } | { kind: "pass"; words: string } | { kind: "refused"; words: string };

function classifySlackMessage(message: SlackReply): SlackOne {
  const text = (message.text ?? "").trim();
  if (hasCardOf(message)) return { kind: "pass", words: text === "" ? "a task card" : text.slice(0, 300) };
  if (SLACK_ACK_ONLY.test(text)) return { kind: "ack" };
  if (REFUSAL_WORDS.test(text)) return { kind: "refused", words: text.slice(0, 300) };
  return text === "" ? { kind: "ack" } : { kind: "pass", words: text.slice(0, 300) };
}

/** What the replies in the thread say: a task card or an answer is a pass; a refusal sentence is a refusal; only "Got it" is not yet anything. */
export function classifySlackReplies(replies: readonly SlackReply[], botUserId: string, rootTs: string, elapsedSeconds: number): SlackClass {
  const fromBot = replies.filter((message) => message.ts !== rootTs && (message.user === botUserId || message.bot_id !== undefined));
  let acknowledged = false;
  for (const message of fromBot) {
    const one = classifySlackMessage(message);
    if (one.kind === "ack") acknowledged = acknowledged || (message.text ?? "").trim() !== "";
    else return one.kind === "pass" ? { kind: "pass", words: one.words, firstAnswerSeconds: elapsedSeconds } : one;
  }
  return { kind: "waiting", acknowledged };
}

export interface LinearSeen { texts: string[]; urls: string[] }
export type LinearClass = { kind: "waiting" } | { kind: "pass"; words: string } | { kind: "refused"; words: string };

/** What the app said on the issue: a started task or a link to it is a pass; any other sentence from the app is a refusal; "is looking at this" alone is not yet anything. */
export function classifyLinear(seen: LinearSeen, taskLinkHost: string | undefined): LinearClass {
  const said = seen.texts.map((text) => text.trim()).filter((text) => text !== "" && !LINEAR_LOOKING.test(text));
  const link = seen.urls.find((url) => taskLinkHost !== undefined && url.includes(taskLinkHost));
  if (link !== undefined) return { kind: "pass", words: "a link to the task is on the issue" };
  const started = said.find((text) => /\bstarted a task\b|\balready has a task\b|\/tasks?\/|open the task/iu.test(text));
  if (started !== undefined) return { kind: "pass", words: started.slice(0, 300) };
  if (said.length > 0) return { kind: "refused", words: said[0]!.slice(0, 300) };
  return { kind: "waiting" };
}

// ---------- the three runs ----------

const secretOf = (deps: SmokeDeps, name: string): string => {
  const value = deps.env[name];
  if (value === undefined || value === "" || value.startsWith("{{resolve:")) throw new Error(`the environment variable ${name} is not set to a value (run under asm-exec so ${name} resolves; a reference left unresolved is not a token)`);
  return value;
};

const failure = (source: SmokeSource, reason: string, seconds: number, evidence: string[] = []): SourceResult => ({ source, verdict: "fail", reason, seconds, evidence });

async function json(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined);
}

type StartBody = { task?: { taskId?: string }; error?: { message?: string } } | undefined;
const REFUSED_STARTS = new Set([400, 403, 404, 409]);

async function cancelWebTask(base: string, taskId: string, headers: Record<string, string>, deps: SmokeDeps): Promise<number> {
  return deps.fetch(`${base}/v1/dev/tasks/${taskId}/cancel`, { method: "POST", headers, body: JSON.stringify({ requestId: randomUUID() }) }).then((answer) => answer.status, () => 0);
}

/** Polls the task until a card, a pull request or a stop; a timeout is a fail naming the last state. */
async function waitForWebTask(config: WebSmokeConfig, base: string, taskId: string, headers: Record<string, string>, deps: SmokeDeps, started: number, evidence: string[]): Promise<SourceResult> {
  const seconds = () => Math.round((deps.now() - started) / 1000);
  const deadline = started + (config.timeoutSeconds ?? 1200) * 1000;
  let last = "unknown";
  while (deps.now() <= deadline) {
    await deps.sleep(5000);
    const read = await deps.fetch(`${base}/v1/dev/tasks/${taskId}`, { headers });
    if (!read.ok) { evidence.push(`GET task -> ${read.status}`); continue; }
    const task = ((await json(read)) as { task?: WebRead } | undefined)?.task ?? {};
    const state = classifyWebTask(task);
    if (state.kind === "waiting") { last = state.state; continue; }
    evidence.push(`state ${task.statusView?.state ?? task.status ?? "?"}`);
    return state.kind === "pass" ? { source: "web", verdict: "pass", reason: state.words, seconds: seconds(), evidence } : failure("web", state.words, seconds(), evidence);
  }
  return failure("web", `no card or pull request after ${config.timeoutSeconds ?? 1200} s (last state: ${last})`, seconds(), evidence);
}

export async function runWeb(config: WebSmokeConfig, runId: string, deps: SmokeDeps): Promise<SourceResult> {
  const started = deps.now();
  const seconds = () => Math.round((deps.now() - started) / 1000);
  const headers = { authorization: `Bearer ${secretOf(deps, config.tokenEnv)}`, "content-type": "application/json" };
  const base = config.apiUrl.replace(/\/+$/u, "");
  const instructions = `[rovara-smoke ${runId}] ${config.instructions ?? "Add one line to the end of the README that says this is a smoke test."}`;
  const start = await deps.fetch(`${base}/v1/dev/tasks`, { method: "POST", headers, body: JSON.stringify({ requestId: randomUUID(), project: config.project, instructions }) });
  const startBody = (await json(start)) as StartBody;
  const evidence = [`POST /v1/dev/tasks -> ${start.status}`];
  if (REFUSED_STARTS.has(start.status)) return { source: "web", verdict: "refused", reason: startBody?.error?.message ?? `the start was refused (HTTP ${start.status})`, seconds: seconds(), evidence };
  const taskId = startBody?.task?.taskId;
  if (!start.ok || taskId === undefined) return failure("web", `the task did not start (HTTP ${start.status})`, seconds(), evidence);
  const result = await waitForWebTask(config, base, taskId, headers, deps, started, evidence);
  if (config.cancelAfter !== false) result.evidence.push(`cancel -> ${await cancelWebTask(base, taskId, headers, deps)}`);
  return result;
}

/** A provider's error code as words (it is a string; anything else is "unknown"). */
const errorWords = (value: unknown): string => (typeof value === "string" ? value : "unknown");

async function slackCall(deps: SmokeDeps, config: SlackSmokeConfig, token: string, method: string, params: Record<string, string>, post = false): Promise<Record<string, unknown>> {
  const base = (config.apiUrl ?? `https://${VENDOR_HOSTS.slack}/api`).replace(/\/+$/u, "");
  const response = post
    ? await deps.fetch(`${base}/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(params) })
    : await deps.fetch(`${base}/${method}?${new URLSearchParams(params).toString()}`, { headers: { authorization: `Bearer ${token}` } });
  return ((await json(response)) as Record<string, unknown> | undefined) ?? { ok: false, error: `HTTP ${response.status}` };
}

/** Reads the channel's name and refuses (a fail, nothing posted) unless it says test. Returns the problem, or undefined when the channel may be used. */
async function slackChannelProblem(config: SlackSmokeConfig, token: string, deps: SmokeDeps): Promise<string | undefined> {
  const needle = (config.requireNameIncludes ?? "test").toLowerCase();
  const info = await slackCall(deps, config, token, "conversations.info", { channel: config.channel });
  if (info["ok"] !== true) return `could not read the test channel (${errorWords(info["error"])})`;
  const name = String((info["channel"] as { name?: string } | undefined)?.name ?? "");
  return name.toLowerCase().includes(needle) ? undefined : `the channel's name does not contain "${needle}", so it is not used as a test channel`;
}

export async function runSlack(config: SlackSmokeConfig, runId: string, deps: SmokeDeps): Promise<SourceResult> {
  const started = deps.now();
  const seconds = () => Math.round((deps.now() - started) / 1000);
  const token = secretOf(deps, config.userTokenEnv);
  const problem = await slackChannelProblem(config, token, deps);
  if (problem !== undefined) return failure("slack", problem, seconds());
  const text = `<@${config.botUserId}> [rovara-smoke ${runId}] ${config.message ?? "Add one line to the end of the README that says this is a smoke test."}`;
  const posted = await slackCall(deps, config, token, "chat.postMessage", { channel: config.channel, text }, true);
  const rootTs = typeof posted["ts"] === "string" ? posted["ts"] : undefined;
  if (posted["ok"] !== true || rootTs === undefined) return failure("slack", `the message could not be posted (${errorWords(posted["error"])})`, seconds());
  return pollSlackThread(config, token, rootTs, deps, started, ["chat.postMessage ok"]);
}

async function pollSlackThread(config: SlackSmokeConfig, token: string, rootTs: string, deps: SmokeDeps, started: number, evidence: string[]): Promise<SourceResult> {
  const seconds = () => Math.round((deps.now() - started) / 1000);
  const timeout = config.timeoutSeconds ?? 90;
  let acknowledged = false;
  while (deps.now() <= started + timeout * 1000) {
    await deps.sleep(2000);
    const thread = await slackCall(deps, config, token, "conversations.replies", { channel: config.channel, ts: rootTs });
    const messages = Array.isArray(thread["messages"]) ? (thread["messages"] as SlackReply[]) : [];
    const state = classifySlackReplies(messages, config.botUserId, rootTs, seconds());
    if (state.kind === "waiting") { acknowledged = acknowledged || state.acknowledged; continue; }
    evidence.push(`reply after ${seconds()} s`);
    return answered("slack", state, seconds(), evidence, state.kind === "pass" && state.firstAnswerSeconds > (config.slowSeconds ?? 10));
  }
  return failure("slack", acknowledged ? `Rovara said it was on it and then said nothing for ${timeout} s` : `no reply in the thread after ${timeout} s`, seconds(), evidence);
}

/** The result for a pass or a refusal a classifier found. */
function answered(source: SmokeSource, state: { kind: "pass" | "refused"; words: string }, seconds: number, evidence: string[], slow: boolean): SourceResult {
  return { source, verdict: state.kind, reason: state.words, seconds, ...(slow && state.kind === "pass" ? { slow: true as const } : {}), evidence };
}

async function linearCall(deps: SmokeDeps, config: LinearSmokeConfig, token: string, query: string, variables: Record<string, unknown>): Promise<{ data?: Record<string, unknown>; errors?: unknown[] }> {
  const response = await deps.fetch(config.apiUrl ?? `https://${VENDOR_HOSTS.linear}/graphql`, { method: "POST", headers: { authorization: token, "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  return ((await json(response)) as { data?: Record<string, unknown>; errors?: unknown[] } | undefined) ?? { errors: [`HTTP ${response.status}`] };
}

interface LinearTeam { teamId: string; viewerId: string }

/** Reads the team and refuses unless its name says test. */
async function linearTeam(config: LinearSmokeConfig, token: string, deps: SmokeDeps): Promise<LinearTeam | string> {
  const needle = (config.requireNameIncludes ?? "test").toLowerCase();
  const team = await linearCall(deps, config, token, "query($key: String!) { viewer { id } teams(filter: { key: { eq: $key } }) { nodes { id name } } }", { key: config.teamKey });
  const nodes = ((team.data?.["teams"] as { nodes?: Array<{ id: string; name: string }> } | undefined)?.nodes) ?? [];
  const viewerId = (team.data?.["viewer"] as { id?: string } | undefined)?.id;
  const only = nodes[0];
  if (team.errors !== undefined || nodes.length !== 1 || only === undefined || viewerId === undefined) return "could not read the test team";
  return only.name.toLowerCase().includes(needle) ? { teamId: only.id, viewerId } : `the team's name does not contain "${needle}", so it is not used as a test team`;
}

type LinearComment = { body?: string; user?: { id?: string }; botActor?: { id?: string } | null };
type LinearIssueRead = { comments?: { nodes?: LinearComment[] }; attachments?: { nodes?: Array<{ url?: string; title?: string }> } } | undefined;

/** What the app put on the issue: comments whose author is not the person who made it (the app's comments come from its own actor), and attachments. */
function linearSeenOf(found: LinearIssueRead, viewerId: string): LinearSeen {
  const appTexts = (found?.comments?.nodes ?? []).filter((comment) => comment.botActor != null || (comment.user?.id !== undefined && comment.user.id !== viewerId)).map((comment) => comment.body ?? "");
  const attachments = found?.attachments?.nodes ?? [];
  return { texts: [...appTexts, ...attachments.map((attachment) => attachment.title ?? "")], urls: attachments.map((attachment) => attachment.url ?? "").concat(appTexts) };
}

export async function runLinear(config: LinearSmokeConfig, runId: string, deps: SmokeDeps): Promise<SourceResult> {
  const started = deps.now();
  const seconds = () => Math.round((deps.now() - started) / 1000);
  const token = secretOf(deps, config.tokenEnv);
  const team = await linearTeam(config, token, deps);
  if (typeof team === "string") return failure("linear", team, seconds());
  const created = await linearCall(deps, config, token,
    "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier } } }",
    { input: { teamId: team.teamId, delegateId: config.delegateId, title: `[rovara-smoke ${runId}] ${config.title ?? "Add a smoke test line to the README"}`, description: config.description ?? "A smoke test of Rovara after a beta deploy. Safe to close." } });
  const issue = (created.data?.["issueCreate"] as { issue?: { id?: string; identifier?: string } } | undefined)?.issue;
  if (created.errors !== undefined || issue?.id === undefined) return failure("linear", "the test issue could not be created and handed to Rovara", seconds());
  const evidence = [`issue ${issue.identifier ?? "created"}`];
  const deadline = started + (config.timeoutSeconds ?? 120) * 1000;
  while (deps.now() <= deadline) {
    await deps.sleep(3000);
    const read = await linearCall(deps, config, token, "query($id: String!) { issue(id: $id) { comments(first: 50) { nodes { body user { id } botActor { id } } } attachments(first: 20) { nodes { url title } } } }", { id: issue.id });
    const state = classifyLinear(linearSeenOf(read.data?.["issue"] as LinearIssueRead, team.viewerId), config.taskLinkHost);
    if (state.kind === "waiting") continue;
    evidence.push(`answer after ${seconds()} s`);
    return answered("linear", state, seconds(), evidence, seconds() > (config.slowSeconds ?? 10));
  }
  return failure("linear", `nothing from Rovara on the issue after ${config.timeoutSeconds ?? 120} s`, seconds(), evidence);
}

// ---------- the run and the promote check ----------

const RUNNERS: Record<SmokeSource, (config: SmokeConfig, runId: string, deps: SmokeDeps) => Promise<SourceResult> | undefined> = {
  web: (config, runId, deps) => (config.web === undefined ? undefined : runWeb(config.web, runId, deps)),
  slack: (config, runId, deps) => (config.slack === undefined ? undefined : runSlack(config.slack, runId, deps)),
  linear: (config, runId, deps) => (config.linear === undefined ? undefined : runLinear(config.linear, runId, deps)),
};

/** Whether a source's result lets the promote go: a pass always; a refusal only when the run allowed it for that source. */
export const resultIsGreen = (result: SourceResult, allowRefusal: readonly SmokeSource[]): boolean => result.verdict === "pass" || (result.verdict === "refused" && allowRefusal.includes(result.source));

/**
 * Runs the sources (all of the config's, or `only`) one after another and returns the report. The config is checked first, and a refused config throws before any request. A source that throws becomes a fail with
 * its message (a thrown error never holds a token: only a variable's NAME is ever put in a message).
 */
export async function runSmoke(config: SmokeConfig, deps: SmokeDeps, options: { only?: readonly SmokeSource[]; allowRefusal?: readonly SmokeSource[]; deploySha?: string } = {}): Promise<SmokeReport> {
  const problems = guardProblems(config);
  if (problems.length > 0) throw new Error(`the smoke config is refused:\n- ${problems.join("\n- ")}`);
  const runId = deps.runId ?? randomUUID().slice(0, 8);
  const startedAt = new Date(deps.now()).toISOString();
  const sources = (options.only ?? SMOKE_SOURCES).filter((source) => config[source] !== undefined);
  const results: SourceResult[] = [];
  for (const source of options.only ?? SMOKE_SOURCES) {
    if (!sources.includes(source)) { results.push({ source, verdict: "skipped", reason: `the config has no ${source} section`, seconds: 0, evidence: [] }); continue; }
    const began = deps.now();
    try {
      results.push((await RUNNERS[source](config, runId, deps))!);
    } catch (error) {
      results.push(failure(source, error instanceof Error ? error.message : String(error), Math.round((deps.now() - began) / 1000)));
    }
  }
  const allowRefusal = [...(options.allowRefusal ?? [])];
  return {
    schemaVersion: 1, environment: "beta", runId, startedAt, finishedAt: new Date(deps.now()).toISOString(), ...(options.deploySha === undefined ? {} : { deploySha: options.deploySha }), allowRefusal, results,
    ok: results.length > 0 && results.every((result) => resultIsGreen(result, allowRefusal)),
  };
}

/** One line per source for a person, then the verdict line. */
export function formatSmoke(report: SmokeReport): string {
  const lines = report.results.map((result) => `${result.verdict.toUpperCase().padEnd(7)} ${result.source.padEnd(6)} ${String(result.seconds).padStart(4)} s${result.slow === true ? " SLOW" : ""}  ${result.reason}`);
  return `${lines.join("\n")}\nbeta smoke ${report.runId}: ${report.ok ? "GREEN, the promote may go on" : "RED, do not promote"}${report.deploySha === undefined ? "" : ` (deploy ${report.deploySha})`}`;
}

function ageProblem(finishedAt: string, now: number, maxAgeMinutes: number): string | undefined {
  const age = (now - Date.parse(finishedAt)) / 60_000;
  if (!Number.isFinite(age)) return "the result has no finish time";
  if (age > maxAgeMinutes) return `the result is ${Math.round(age)} minutes old (the most allowed is ${maxAgeMinutes})`;
  return age < -5 ? "the result's finish time is in the future" : undefined;
}

function sourceProblem(report: SmokeReport, source: SmokeSource): string | undefined {
  const result = report.results.find((candidate) => candidate.source === source);
  if (result === undefined) return `no ${source} result`;
  if (result.verdict === "skipped") return `${source} was skipped`;
  return resultIsGreen(result, report.allowRefusal ?? []) ? undefined : `${source} is ${result.verdict}: ${result.reason}`;
}

/**
 * The promote check: reads a result file and says whether it lets the prod promote go. It is green only for a beta run of THIS deploy (the sha matches), recent, with every required source present and green.
 * It calls nothing and needs no secret, so the approver (or the promote script) can run it anywhere.
 */
export function verifySmokeResult(text: string, input: { deploySha: string; now: number; maxAgeMinutes?: number; sources?: readonly SmokeSource[] }): string[] {
  let report: SmokeReport;
  try { report = JSON.parse(text) as SmokeReport; } catch { return ["the smoke result is not readable"]; }
  const problems = [
    report.environment === "beta" ? undefined : `the result is for "${String(report.environment)}", not beta`,
    report.deploySha === input.deploySha ? undefined : `the result is for deploy ${report.deploySha ?? "(none named)"}, not ${input.deploySha}`,
    ageProblem(report.finishedAt, input.now, input.maxAgeMinutes ?? 240),
    ...(input.sources ?? SMOKE_SOURCES).map((source) => sourceProblem(report, source)),
    report.ok === true ? undefined : "the run was not green",
  ];
  return problems.filter((problem): problem is string => problem !== undefined);
}

// ---------- the command line ----------

export const smokeRequested = (argv: readonly string[]): boolean => argv.includes("--smoke") || argv.includes("--smoke-verify");

const takes = ["--smoke-config", "--smoke-only", "--allow-refusal", "--smoke-out", "--deploy-sha", "--smoke-verify", "--max-age-minutes"];

export interface SmokeArgs { verify: boolean; configPath?: string; only?: SmokeSource[]; allowRefusal: SmokeSource[]; out: string; deploySha?: string; verifyPath?: string; maxAgeMinutes?: number }

function sourcesOf(value: string | undefined, option: string): SmokeSource[] | undefined {
  if (value === undefined) return undefined;
  const names = value.split(",").map((name) => name.trim()).filter((name) => name !== "");
  const unknown = names.filter((name) => !(SMOKE_SOURCES as readonly string[]).includes(name));
  if (unknown.length > 0 || names.length === 0) throw new Error(`${option} takes some of ${SMOKE_SOURCES.join(", ")}`);
  return names as SmokeSource[];
}

/** The option names and their values: each takes one value, none is given twice, and nothing else is accepted. */
function smokeOptionValues(argv: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  const rest = argv.filter((argument) => argument !== "--smoke");
  for (let index = 0; index < rest.length; index += 2) {
    const argument = rest[index] ?? "";
    const value = rest[index + 1];
    if (!takes.includes(argument)) throw new Error(`--smoke does not take "${argument}"`);
    if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
    if (values.has(argument)) throw new Error(`${argument} is given twice`);
    values.set(argument, value);
  }
  return values;
}

function checkSmokeMode(values: Map<string, string>): boolean {
  const verify = values.has("--smoke-verify");
  if (verify && values.has("--smoke-config")) throw new Error("--smoke-verify reads a result file; it does not take --smoke-config");
  if (verify && !values.has("--deploy-sha")) throw new Error("--smoke-verify needs --deploy-sha: the result must be for this deploy");
  if (!verify && !values.has("--smoke-config")) throw new Error("--smoke needs --smoke-config <file>");
  return verify;
}

export function parseSmokeArgs(argv: readonly string[]): SmokeArgs {
  const values = smokeOptionValues(argv);
  const verify = checkSmokeMode(values);
  const only = sourcesOf(values.get("--smoke-only"), "--smoke-only");
  const age = values.get("--max-age-minutes");
  const present = (name: string, key: "configPath" | "deploySha" | "verifyPath"): Partial<SmokeArgs> => (values.has(name) ? { [key]: values.get(name) } : {});
  return {
    verify, allowRefusal: sourcesOf(values.get("--allow-refusal"), "--allow-refusal") ?? [], out: values.get("--smoke-out") ?? "smoke-result.json",
    ...present("--smoke-config", "configPath"), ...present("--deploy-sha", "deploySha"), ...present("--smoke-verify", "verifyPath"),
    ...(only === undefined ? {} : { only }), ...(age === undefined ? {} : { maxAgeMinutes: Number(age) }),
  };
}

/** `--smoke` and `--smoke-verify`: exit 0 only when the run, or the result it checks, is green; 1 for red; 2 when it could not run (a refused config, a missing token). */
export async function smokeMain(argv: readonly string[], deps: SmokeDeps = { fetch, env: process.env, now: Date.now, sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) }): Promise<number> {
  const args = parseSmokeArgs(argv);
  if (args.verify) {
    const problems = verifySmokeResult(readFileSync(args.verifyPath!, "utf8"), { deploySha: args.deploySha!, now: deps.now(), ...(args.maxAgeMinutes === undefined ? {} : { maxAgeMinutes: args.maxAgeMinutes }), ...(args.only === undefined ? {} : { sources: args.only }) });
    process.stdout.write(problems.length === 0 ? "the beta smoke lets the promote go on\n" : `the beta smoke does NOT let the promote go on:\n- ${problems.join("\n- ")}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  const config = parseSmokeConfig(readFileSync(args.configPath!, "utf8"));
  const report = await runSmoke(config, deps, { ...(args.only === undefined ? {} : { only: args.only }), allowRefusal: args.allowRefusal, ...(args.deploySha === undefined ? {} : { deploySha: args.deploySha }) });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${formatSmoke(report)}\nresult written to ${args.out}\n`);
  return report.ok ? 0 : 1;
}

// Run directly (the same options; no AWS code is loaded): npx tsx scripts/test-deploy-smoke.ts --smoke --smoke-config <file>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  smokeMain(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
