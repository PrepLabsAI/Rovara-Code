// #1699: `rovara project settings <project>` — read a project's resolved settings via GET /v1/dev/projects/{project}/settings
// as the person signed in with `rovara login`. No `set` subcommand: cost and approval settings change only on the Rovara website.
import { POLICY_FIELDS, agentXError, type PolicyValue } from "@agentx/contracts";
import type { Command } from "commander";
import { z } from "zod";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { formatSuccess } from "../output.js";
import { appRequest, result, seg, terminalSafe, type AppResult, type Body } from "../session/app-request.js";

const PolicyValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const CompanyBoundSchema = z.object({ kind: z.enum(["minimum", "limit"]), value: PolicyValueSchema });
const SettingValueSchema = z.object({
  value: PolicyValueSchema,
  origin: z.string(),
  branch: z.string().optional(),
  rule: z.string().optional(),
  clampedBy: z.string().optional(),
  companyBound: CompanyBoundSchema.optional(),
  reason: z.string().optional(),
});
const ClampedSettingSchema = z.object({
  field: z.string(),
  bound: z.enum(["minimum", "limit"]),
  chosen: PolicyValueSchema,
  applied: PolicyValueSchema,
  notice: z.string(),
});
const ProjectSettingsViewSchema = z.object({
  preset: z.string().nullable(),
  overrides: z.record(z.string(), z.unknown()).optional(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  values: z.record(z.string(), SettingValueSchema),
  clamped: z.array(ClampedSettingSchema).optional().default([]),
});

type ProjectSettingsView = z.infer<typeof ProjectSettingsViewSchema>;
type SettingValue = z.infer<typeof SettingValueSchema>;
type ClampedSetting = z.infer<typeof ClampedSettingSchema>;

const ORIGIN_WORDS: Readonly<Record<string, string>> = {
  rovara_default: "Rovara default",
  "rovara default": "Rovara default",
  default: "default",
  preset: "preset",
  measured: "measured",
  changed_here: "changed here",
  "changed here": "changed here",
  changed_for_branch: "changed for branch",
  "changed for branch": "changed for branch",
  branch_rule: "branch rule",
  "branch rule": "branch rule",
  path_rule: "path rule",
  "path rule": "path rule",
  task_raise: "task raise",
  "task raise": "task raise",
  company_lock: "company lock",
  "company lock": "company lock",
  company_ceiling: "company ceiling",
  "company ceiling": "company ceiling",
  company_minimum: "company minimum",
  "company minimum": "company minimum",
  company_limit: "company limit",
  "company limit": "company limit",
  install_off: "install off",
  "install off": "install off",
};

const MINUTE_FIELDS = new Set(["round_time_minutes", "machine_budget_minutes"]);
export const PROJECT_SETTINGS_WEBSITE_NOTE = "To change project settings, use the Rovara website (cost and approval settings can only be changed on the website).";

function parseView(body: Body): ProjectSettingsView {
  const parsed = ProjectSettingsViewSchema.safeParse(body);
  if (!parsed.success) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the project settings with something unexpected; try again, or upgrade the CLI");
  return parsed.data;
}

function formatValue(field: string, value: PolicyValue): string {
  if (value === null) return "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") {
    if (field === "model_budget_usd") return `$${value.toFixed(2)}`;
    if (MINUTE_FIELDS.has(field)) return `${value} min`;
    return String(value);
  }
  return terminalSafe(value);
}

function formatOrigin(origin: string): string {
  return ORIGIN_WORDS[origin] ?? terminalSafe(origin.replaceAll("_", " "));
}

function boundNote(field: string, entry: SettingValue, clamped: ClampedSetting | undefined): string | undefined {
  if (clamped !== undefined) {
    return `${terminalSafe(clamped.notice)}, was ${formatValue(field, clamped.chosen)}`;
  }
  if (entry.clampedBy !== undefined) {
    const isLimit = entry.companyBound?.kind === "limit" || entry.clampedBy === "company_limit" || entry.clampedBy === "company_ceiling";
    return isLimit ? "lowered to your company's limit" : "raised to your company's minimum";
  }
  if (entry.companyBound !== undefined) {
    return `company ${entry.companyBound.kind} ${formatValue(field, entry.companyBound.value)}`;
  }
  return undefined;
}

function settingKeys(values: Readonly<Record<string, SettingValue>>): string[] {
  const known = POLICY_FIELDS.map((field) => field.id).filter((id) => Object.hasOwn(values, id));
  const knownSet = new Set(known);
  const extra = Object.keys(values).filter((id) => !knownSet.has(id)).sort();
  return [...known, ...extra];
}

function settingLine(field: string, width: number, entry: SettingValue, clamped: ClampedSetting | undefined): string {
  const notes = [formatOrigin(entry.origin)];
  if (entry.branch !== undefined) notes.push(`branch ${terminalSafe(entry.branch)}`);
  if (entry.rule !== undefined) notes.push(`rule ${terminalSafe(entry.rule)}`);
  const bound = boundNote(field, entry, clamped);
  if (bound !== undefined) notes.push(bound);
  return `  ${terminalSafe(field).padEnd(width)}  ${formatValue(field, entry.value)} (${notes.join("; ")})`;
}

function lastChangedWords(view: ProjectSettingsView): string {
  if (view.updatedAt !== null && view.updatedBy !== null) return `${terminalSafe(view.updatedAt)} by ${terminalSafe(view.updatedBy)}`;
  if (view.updatedAt !== null) return terminalSafe(view.updatedAt);
  if (view.updatedBy !== null) return `by ${terminalSafe(view.updatedBy)}`;
  return "never";
}

function settingsText(project: string, view: ProjectSettingsView): string {
  const clampedByField = new Map(view.clamped.map((entry) => [entry.field, entry]));
  const keys = settingKeys(view.values);
  const width = keys.reduce((max, key) => Math.max(max, terminalSafe(key).length), 0);
  const lines = [
    `Project settings for ${terminalSafe(project)} (revision ${view.revision})`,
    `  Preset: ${view.preset === null ? "none" : terminalSafe(view.preset)}`,
    `  Last changed: ${lastChangedWords(view)}`,
    "Settings:",
    ...(keys.length === 0 ? ["  (none)"] : keys.map((key) => settingLine(key, width, view.values[key]!, clampedByField.get(key)))),
    PROJECT_SETTINGS_WEBSITE_NOTE,
  ];
  return `${lines.join("\n")}\n`;
}

export async function projectSettings(deps: DeveloperSessionDeps, env: string | undefined, project: string): Promise<AppResult> {
  const name = project.trim();
  if (name === "") throw agentXError("CONFIG_INVALID", "give the project's name");
  const answer = await appRequest(deps, env, `/v1/dev/projects/${seg(name)}/settings`);
  const view = parseView(answer.body);
  return result(answer, answer.body, settingsText(name, view));
}

export interface ProjectSettingsCommandContext {
  developerSession: () => DeveloperSessionDeps;
  developerEnv: (command: Command) => string | undefined;
  globalOptions: (command: Command) => { json: boolean };
  write: (text: string) => void;
}

export function registerProjectSettingsCommand(program: Command, context: ProjectSettingsCommandContext): void {
  const project = program.commands.find((candidate) => candidate.name() === "project")
    ?? program.command("project").description("AgentX projects");
  project
    .command("settings")
    .description("show a project's settings, preset, where each value comes from, and whether a company bound changed it (changes are made on the website)")
    .argument("<project>", "the project's name")
    .action(async (projectName: string, _options: unknown, command: Command) => {
      const answer = await projectSettings(context.developerSession(), context.developerEnv(command), projectName);
      context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
    });
}
