// ASK slice 1: the decision cards of what Get ready still needs from a person (a package token, a secret, a tool version, a choice), drawn from each project's CURRENT run rows (core/environment/asks.ts). One card
// per (project, repository, need, name). Only the people who may answer one are shown it: a company owner or admin, or the project's administrator (`project.environment.save`, the rule that saves the Environment).
// The card opens the project's Environment tab and never carries a value. Nothing here decides anything and nothing is stored: when the run's rows change, the card goes.
import { createHash } from "node:crypto";
import { orgProjectCatalogKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { SessionAskNeed } from "@preplabsai/rovara-code-api";
import type { DecisionItem } from "../core/decisions/project.js";
import { openSetupAsks, type OpenSetupAsk } from "../core/environment/asks.js";
import type { ProjectSource } from "../core/task-flow/deps.js";

/** The most projects one listing reads (each costs a pointer read). A company with more is cut and the log says so. */
export const SETUP_ASK_PROJECTS_MAX = 50;
const PARALLEL = 10;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const NEED_TITLE: Record<SessionAskNeed, string> = { token: "a package token", secret: "a secret", version: "a tool version", choice: "a choice" };

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** One card's id: the same ask in a later run keeps its card id (the person's place on Home does not move). */
export const setupAskSubjectId = (orgId: string, ask: Pick<OpenSetupAsk, "project" | "repo" | "need" | "name">): string => sha(`setup-ask\n${orgId}\n${ask.project}\n${ask.repo}\n${ask.need}\n${ask.name ?? ""}`).slice(0, 32);

/** The card item of one open ask. */
export function setupAskItemOf(orgId: OrgId, ask: OpenSetupAsk): DecisionItem {
  return {
    kind: "setup_ask", subjectId: setupAskSubjectId(orgId, ask), ...(TASK_ID.test(ask.taskId) ? { taskId: ask.taskId } : {}), project: ask.project, title: `${ask.repo} needs ${NEED_TITLE[ask.need]}`, createdAt: ask.at,
    openPath: `/app/projects/${encodeURIComponent(ask.project)}?tab=environment`, contentVersion: sha(`${ask.taskId}\n${ask.repo}\n${ask.need}\n${ask.name ?? ""}\n${ask.at}`),
    need: ask.need, repo: ask.repo, ...(ask.name === undefined ? {} : { name: ask.name }),
  };
}

export interface SetupAskSources {
  store: DocumentStore;
  projects: ProjectSource;
  /** Whether the viewer may answer a setup ask of this project, read live (a company owner or admin always may; a member only as the project's administrator). */
  mayAnswer: (project: string) => Promise<boolean>;
  log: (entry: Record<string, unknown>) => void;
  /** The later kinds the listing keeps (`?also=`); without `setup_ask` in it nothing is read. Undefined: every kind is wanted. */
  wantedLater?: ReadonlySet<string> | undefined;
}

/** The cards for a company's open setup asks the viewer may answer, newest first. A project that cannot be read lists none and is logged; archived and deleted projects list none. */
export async function setupAskItems(deps: SetupAskSources, companyId: OrgId): Promise<DecisionItem[]> {
  if (deps.wantedLater?.has("setup_ask") === false) return [];
  // One bounded page of the company's project catalog (never every page): a company with more projects than the bound is cut, and the log says so.
  let names: string[];
  try {
    const page = await deps.store.query({ pk: orgProjectCatalogKey(companyId, "x").pk, sk: { op: "beginsWith", prefix: "PROJECT#" }, limit: SETUP_ASK_PROJECTS_MAX + 1 });
    names = page.items.flatMap((item) => (typeof item.sk === "string" && item.sk.startsWith("PROJECT#") && item.sk.length > "PROJECT#".length ? [item.sk.slice("PROJECT#".length)] : []));
  } catch { deps.log({ event: "core_engine.setup_ask_cards_unreadable", companyId }); return []; }
  if (names.length > SETUP_ASK_PROJECTS_MAX) deps.log({ event: "core_engine.setup_ask_cards_cut", companyId });
  const items: Array<{ at: string; item: DecisionItem }> = [];
  const one = async (project: string): Promise<void> => {
    try {
      const asks = await openSetupAsks(deps, companyId, project);
      if (asks.length === 0 || !(await deps.mayAnswer(project))) return;
      const latest = await deps.projects.latest(project);
      if (latest === undefined || latest.archived === true) return;
      for (const ask of asks) items.push({ at: ask.at, item: setupAskItemOf(companyId, ask) });
    } catch {
      deps.log({ event: "core_engine.setup_ask_cards_project_unreadable", companyId });
    }
  };
  const read = names.slice(0, SETUP_ASK_PROJECTS_MAX);
  for (let start = 0; start < read.length; start += PARALLEL) await Promise.all(read.slice(start, start + PARALLEL).map(one));
  return items.sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.item);
}
