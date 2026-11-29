// #1704: `rovara project machine-size <project>`: reads a project's machine-size answer (the pick and why, what Rovara would pick without a choice, the choice, what was measured) from GET /v1/dev/projects/{project}/machine-size
// as the person signed in with `rovara login`. No `set` subcommand: the server only accepts a machine-size choice from the web page.
// When the install has machine-size suggestions switched off (NOT_AVAILABLE_HERE), the server's words are printed as an answer and exit 0.
// MEASURE: the server's `pick` names the size the next task starts on and says why in its own words (`reasonWords`); there is no card of lines any more.
import { AgentXNameSchema, agentXError, machineRowLabel } from "@agentx/contracts";
import type { Command } from "commander";
import { z } from "zod";
import { developerAccessToken, type DeveloperSessionDeps } from "../developer/session.js";
import { ReportedFailure, formatSuccess } from "../output.js";
import { appRequest, clean, result, seg, type AppResult, type Body } from "../session/app-request.js";

const MachineChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  costNote: z.string().optional(),
});

const MachinePickSchema = z.object({
  size: z.string(),
  reasonWords: z.string().optional(),
});

const MachineSizeResponseSchema = z.object({
  measuredPeakMemoryMiB: z.number().finite().nonnegative().nullable().optional(),
  testTimeMs: z.number().finite().nonnegative().nullable().optional(),
  suggestedSize: z.string().nullable().optional(),
  currentSize: z.string().nullable().optional(),
  suggestedRowId: z.string().nullable().optional(),
  chosenRowId: z.string().nullable().optional(),
  storedOnlyLine: z.string().optional(),
  choices: z.array(MachineChoiceSchema).optional(),
  pick: MachinePickSchema.optional(),
  measuredRuns: z.number().int().nonnegative().optional(),
}).refine(
  (data) => data.choices !== undefined || data.pick !== undefined || data.suggestedSize !== undefined
    || data.currentSize !== undefined || data.suggestedRowId !== undefined || data.chosenRowId !== undefined
    || data.storedOnlyLine !== undefined,
  "missing machine-size fields",
);

type MachineSizeView = z.infer<typeof MachineSizeResponseSchema>;
type MachineChoice = z.infer<typeof MachineChoiceSchema>;

function parseProjectName(name: string): string {
  const parsed = AgentXNameSchema.safeParse(name);
  if (!parsed.success) {
    throw agentXError("CONFIG_INVALID", "project must be a project name: a lowercase letter, then up to 62 lowercase letters, digits or hyphens");
  }
  return parsed.data;
}

function parseMachineSizeView(body: Body): MachineSizeView {
  const parsed = MachineSizeResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered machine size with something unexpected; try again, or upgrade the CLI");
  }
  return parsed.data;
}

function formatSize(id: string | null | undefined, choices: readonly MachineChoice[], fallback: string): string {
  if (id === null || id === undefined) return fallback;
  const label = choices.find((choice) => choice.id === id)?.label ?? machineRowLabel(id);
  return label === undefined ? clean(id) : `${clean(id)} (${clean(label)})`;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${String(Math.round(ms / 1000))} s`;
  return `${String(Math.ceil(ms / 60_000))} min`;
}

function choiceLine(choice: MachineChoice, chosen: string | null, suggested: string | null): string {
  const mark = choice.id === chosen ? "*" : " ";
  const suggestedTag = choice.id === suggested ? " (suggested)" : "";
  const cost = choice.costNote === undefined || choice.costNote.trim() === "" ? "" : ` — ${clean(choice.costNote)}`;
  return `  ${mark} ${clean(choice.id)}  ${clean(choice.label)}${cost}${suggestedTag}`;
}

function measuredLines(view: MachineSizeView): string[] {
  const lines: string[] = [];
  if (typeof view.measuredRuns === "number") lines.push(`  Measured runs: ${String(view.measuredRuns)}`);
  if (typeof view.measuredPeakMemoryMiB === "number") lines.push(`  Measured peak memory: ${String(view.measuredPeakMemoryMiB)} MiB`);
  if (typeof view.testTimeMs === "number") lines.push(`  Measured test time: ${formatDuration(view.testTimeMs)}`);
  return lines;
}

function machineSizeText(project: string, view: MachineSizeView): string {
  const out: string[] = [`Machine size for ${clean(project)}:`];
  const suggested = view.suggestedSize ?? view.suggestedRowId ?? null;
  const chosen = view.currentSize ?? view.chosenRowId ?? null;
  const choices = view.choices ?? [];
  if (view.pick !== undefined) {
    out.push(`  Next task starts on: ${formatSize(view.pick.size, choices, "unknown")}`);
    const why = view.pick.reasonWords === undefined ? "" : clean(view.pick.reasonWords).trim();
    if (why !== "") out.push(`  ${why}`);
  }
  out.push(`  Suggested size: ${formatSize(suggested, choices, "none (not measured)")}`);
  out.push(`  Chosen size: ${formatSize(chosen, choices, "none yet")}`);
  out.push(...measuredLines(view));
  const storedOnly = view.storedOnlyLine === undefined ? undefined : clean(view.storedOnlyLine).trim();
  if (storedOnly !== undefined && storedOnly !== "") {
    out.push(`  ${storedOnly}`);
  }
  if (choices.length > 0) {
    out.push("Offered sizes:");
    for (const choice of choices) out.push(choiceLine(choice, chosen, suggested));
  }
  out.push("Change the machine size on the Rovara web page.");
  return `${out.join("\n")}\n`;
}

export async function projectMachineSize(deps: DeveloperSessionDeps, env: string | undefined, project: string): Promise<AppResult> {
  const name = parseProjectName(project);
  const session = await developerAccessToken(deps, env);
  const signedIn = { env: session.env, url: session.entry.url };
  try {
    const answer = await appRequest(deps, env, `/v1/dev/projects/${seg(name)}/machine-size`);
    const view = parseMachineSizeView(answer.body);
    return result(answer, answer.body, machineSizeText(name, view));
  } catch (error) {
    if (error instanceof ReportedFailure && error.failureCode === "NOT_AVAILABLE_HERE") {
      return result(signedIn, { error: { code: "NOT_AVAILABLE_HERE", message: error.message } }, `${error.message}\n`);
    }
    throw error;
  }
}

export interface ProjectMachineSizeCommandContext {
  developerSession: () => DeveloperSessionDeps;
  developerEnv: (command: Command) => string | undefined;
  globalOptions: (command: Command) => { json: boolean };
  write: (text: string) => void;
}

export function registerProjectMachineSizeCommand(program: Command, context: ProjectMachineSizeCommandContext): void {
  const project = program.commands.find((candidate) => candidate.name() === "project")
    ?? program.command("project").description("AgentX projects");
  project
    .command("machine-size")
    .description("show a project's machine size: the pick and why, the suggested and chosen sizes (change it on the website)")
    .argument("<project>", "the project's name")
    .action(async (name: string, _options: unknown, command: Command) => {
      const answer = await projectMachineSize(context.developerSession(), context.developerEnv(command), name);
      context.write(context.globalOptions(command).json ? formatSuccess({ env: answer.env, url: answer.url, ...answer.data }, true) : answer.text);
    });
}
