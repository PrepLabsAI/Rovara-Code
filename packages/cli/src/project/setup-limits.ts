// #1700, #1701: a project's setup-run limits from the CLI, as the person signed in with `rovara login`:
//   rovara project setup-limits <project>                                 GET /v1/app/projects/{project}/setup-agent/limits (any live role on the project)
//   rovara project setup-limits set <project> [--commands N] ... [--yes]  PUT /v1/app/projects/{project}/setup-agent/limits (company owner/admin or project admin)
// Reads the current view first for revision, caps, maxima and stored values; values above the maximum or company cap, or that would raise any limit, are refused locally
// (raises are made on the Rovara website). A change prints before -> after on stderr and asks first unless --yes; a refusal prints the server's own words.
import { randomUUID } from "node:crypto";
import {
  SETUP_AGENT_LIMIT_NAMES, SetupAgentLimitSettingSchema, SetupAgentLimitsSchema, agentXError,
  type SetupAgentLimitName, type SetupAgentLimitSetting,
} from "@agentx/contracts";
import type { Command } from "commander";
import { z } from "zod";
import type { ChangeIo } from "../company/people.js";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { formatSuccess } from "../output.js";
import { appRequest, result, seg, terminalSafe, type AppResult, type Body } from "../session/app-request.js";

const SetupLimitsViewSchema = z.object({
  revision: z.number().int().min(0),
  limits: SetupAgentLimitSettingSchema,
  companyLock: SetupAgentLimitSettingSchema,
  effective: SetupAgentLimitsSchema,
  defaults: SetupAgentLimitsSchema,
  maxima: SetupAgentLimitsSchema,
}).strict();

export type SetupLimitsView = z.infer<typeof SetupLimitsViewSchema>;

export interface SetupLimitsSetFlags {
  commands?: string;
  sameStepTries?: string;
  wallClockMin?: string;
  budgetUsd?: string;
  hostAsks?: string;
}

export interface ProjectSetupLimitsContext {
  developerSession: () => DeveloperSessionDeps;
  developerEnv: (command: Command) => string | undefined;
  globalOptions: (command: Command) => { json: boolean };
  write: (text: string) => void;
  tell: (line: string) => void;
  confirmer: (yes: boolean) => (question: string) => Promise<boolean>;
}

const WHOLE_NUMBER = /^\d+$/u;
const USD_AMOUNT = /^(\d+)(?:\.(\d{1,2}))?$/u;
const UNEXPECTED = "Rovara answered the project's setup limits with something unexpected; try again, or upgrade the CLI";
const RUNNING_NOTE = "A run already going keeps the limits it started with.";
const NEXT_RUN_NOTE = "The next run uses the new limits; a run already going keeps the limits it started with.";

const limitsPath = (project: string): string => `/v1/app/projects/${seg(project)}/setup-agent/limits`;

function projectNameOf(raw: string): string {
  const name = raw.trim();
  if (name === "") throw agentXError("CONFIG_INVALID", "give the project's name");
  return name;
}

/** #1708: the broker adds its request's id to every answer; the view's schema is strict and holds only the route's own fields. */
function parsedView(body: Body): SetupLimitsView {
  const { requestId: _requestId, ...fields } = body;
  void _requestId;
  const parsed = SetupLimitsViewSchema.safeParse(fields);
  if (!parsed.success) throw agentXError("RUNTIME_UNAVAILABLE", UNEXPECTED);
  return parsed.data;
}

async function readView(deps: DeveloperSessionDeps, env: string | undefined, project: string): Promise<{ env: string; url: string; view: SetupLimitsView }> {
  const answer = await appRequest(deps, env, limitsPath(project));
  return { env: answer.env, url: answer.url, view: parsedView(answer.body) };
}

export function formatLimitValue(name: SetupAgentLimitName, value: number): string {
  if (name === "budgetCents") return `$${(value / 100).toFixed(2)}`;
  if (name === "wallClockMin") return `${value} min`;
  return String(value);
}

function limitRow(name: SetupAgentLimitName, view: SetupLimitsView): string {
  const own = view.limits[name];
  const cap = view.companyLock[name];
  const details = [
    own === undefined ? "project default" : `project ${formatLimitValue(name, own)}`,
    ...(cap === undefined ? [] : [`company cap ${formatLimitValue(name, cap)}`]),
    `default ${formatLimitValue(name, view.defaults[name])}`,
    `max ${formatLimitValue(name, view.maxima[name])}`,
  ];
  return `  ${name.padEnd(14)} effective ${formatLimitValue(name, view.effective[name])} (${details.join(", ")})`;
}

function viewText(project: string, view: SetupLimitsView, heading: string, note: string): string {
  return [
    `${heading} ${terminalSafe(project)} (revision ${view.revision}):`,
    ...SETUP_AGENT_LIMIT_NAMES.map((name) => limitRow(name, view)),
    note,
  ].join("\n") + "\n";
}

function parseWholePositive(flag: string, raw: string): number {
  const trimmed = raw.trim();
  if (!WHOLE_NUMBER.test(trimmed)) throw agentXError("CONFIG_INVALID", `${flag} must be a whole number of at least 1`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) throw agentXError("CONFIG_INVALID", `${flag} must be a whole number of at least 1`);
  return value;
}

export function parseBudgetUsdToCents(raw: string): number {
  const trimmed = raw.trim();
  const match = USD_AMOUNT.exec(trimmed);
  if (match === null) throw agentXError("CONFIG_INVALID", "--budget-usd must be a dollar amount in whole cents (up to 2 decimal places), such as 2.50");
  const cents = Number(match[1]) * 100 + (match[2] === undefined ? 0 : Number(match[2].padEnd(2, "0")));
  if (!Number.isSafeInteger(cents) || cents < 1) throw agentXError("CONFIG_INVALID", "--budget-usd must be at least $0.01");
  return cents;
}

export function parseLimitFlags(flags: SetupLimitsSetFlags): SetupAgentLimitSetting {
  const parsed: SetupAgentLimitSetting = {};
  if (flags.commands !== undefined) parsed.commands = parseWholePositive("--commands", flags.commands);
  if (flags.sameStepTries !== undefined) parsed.sameStepTries = parseWholePositive("--same-step-tries", flags.sameStepTries);
  if (flags.wallClockMin !== undefined) parsed.wallClockMin = parseWholePositive("--wall-clock-min", flags.wallClockMin);
  if (flags.budgetUsd !== undefined) parsed.budgetCents = parseBudgetUsdToCents(flags.budgetUsd);
  if (flags.hostAsks !== undefined) parsed.hostAsks = parseWholePositive("--host-asks", flags.hostAsks);
  if (Object.keys(parsed).length === 0) {
    throw agentXError("CONFIG_INVALID", "give at least one limit to set: --commands, --same-step-tries, --wall-clock-min, --budget-usd or --host-asks");
  }
  return parsed;
}

function validateRequested(requested: SetupAgentLimitSetting, view: SetupLimitsView): void {
  for (const name of SETUP_AGENT_LIMIT_NAMES) {
    const wanted = requested[name];
    if (wanted === undefined) continue;
    const max = view.maxima[name];
    if (wanted > max) throw agentXError("CONFIG_INVALID", `${name}: must be at most ${formatLimitValue(name, max)}`);
    const cap = view.companyLock[name];
    if (cap !== undefined && wanted > cap) throw agentXError("CONFIG_INVALID", `${name}: the company's cap is ${formatLimitValue(name, cap)}`);
    const current = view.limits[name] ?? view.defaults[name];
    if (wanted > current) {
      throw agentXError("FORBIDDEN", `${name}: cannot raise from ${formatLimitValue(name, current)} to ${formatLimitValue(name, wanted)}; raising a limit is made on the Rovara website`);
    }
  }
}

function changeLines(project: string, view: SetupLimitsView, next: SetupAgentLimitSetting): string[] {
  const lines: string[] = [];
  for (const name of SETUP_AGENT_LIMIT_NAMES) {
    const after = next[name];
    if (after === undefined || view.limits[name] === after) continue;
    const own = view.limits[name];
    const before = own === undefined
      ? `default (${formatLimitValue(name, view.defaults[name])})`
      : formatLimitValue(name, own);
    lines.push(`  ${name}: ${before} -> ${formatLimitValue(name, after)}`);
  }
  return lines.length === 0 ? [] : [`This changes setup limits for ${terminalSafe(project)} (revision ${view.revision}):`, ...lines];
}

export async function projectSetupLimitsShow(deps: DeveloperSessionDeps, env: string | undefined, project: string): Promise<AppResult> {
  const name = projectNameOf(project);
  const read = await readView(deps, env, name);
  return result(read, read.view, viewText(name, read.view, "Setup limits for", RUNNING_NOTE));
}

export async function projectSetupLimitsSet(
  deps: DeveloperSessionDeps, env: string | undefined, project: string, requested: SetupAgentLimitSetting, io: ChangeIo,
): Promise<AppResult> {
  const name = projectNameOf(project);
  const read = await readView(deps, env, name);
  validateRequested(requested, read.view);
  const nextLimits: SetupAgentLimitSetting = { ...read.view.limits, ...requested };
  const diff = changeLines(name, read.view, nextLimits);
  if (diff.length === 0) {
    return result(read, { applied: false, ...read.view }, `Setup limits for ${terminalSafe(name)} are already set to those values; nothing changed.\n`);
  }
  for (const line of diff) io.tell(line);
  if (!await io.confirm("Apply this change?")) return result(read, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, limitsPath(name), {
    method: "PUT",
    body: { requestId: randomUUID(), expectedRevision: read.view.revision, limits: nextLimits },
  });
  const updated = parsedView(answer.body);
  return result(answer, { applied: true, ...updated }, viewText(name, updated, "Updated setup limits for", NEXT_RUN_NOTE));
}

export function registerProjectSetupLimitsCommands(program: Command, context: ProjectSetupLimitsContext): void {
  const print = (command: Command, answer: AppResult) => {
    context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
  };
  const project = program.commands.find((command) => command.name() === "project")
    ?? program.command("project").description("AgentX projects");
  const setupLimits = project
    .command("setup-limits")
    .description("show or lower a project's setup-run limits (commands, same-step tries, wall clock, budget and host asks)")
    .argument("<project>", "the project's name")
    .action(async (projectName: string, _options: unknown, command: Command) => {
      print(command, await projectSetupLimitsShow(context.developerSession(), context.developerEnv(command), projectName));
    });
  setupLimits
    .command("set")
    .description("lower one or more of a project's setup-run limits (company owner/admin or project admin; raises are made on the website); shows the change and asks first")
    .argument("<project>", "the project's name")
    .option("--commands <n>", "maximum commands a setup run may run (whole number, 1 up to the maximum)")
    .option("--same-step-tries <n>", "maximum tries of one failing step (whole number, 1 up to the maximum)")
    .option("--wall-clock-min <n>", "maximum wall-clock minutes for a setup run (whole number, 1 up to the maximum)")
    .option("--budget-usd <usd>", "maximum model spend in US dollars, e.g. 2.50 (converted to whole cents)")
    .option("--host-asks <n>", "maximum host approval asks per setup run (whole number, 1 up to the maximum)")
    .option("--yes", "apply without asking; the change is still printed", false)
    .action(async (projectName: string, options: SetupLimitsSetFlags & { yes: boolean }, command: Command) => {
      const requested = parseLimitFlags(options);
      const io: ChangeIo = { tell: context.tell, confirm: context.confirmer(options.yes) };
      print(command, await projectSetupLimitsSet(context.developerSession(), context.developerEnv(command), projectName, requested, io));
    });
}
