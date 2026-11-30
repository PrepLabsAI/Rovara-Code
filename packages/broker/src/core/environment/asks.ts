// ASK slice 1: what a project's CURRENT Get ready run still needs from a person. An ask has no store of its own: it is read from the repository rows the run wrote (`REPO#<task>#<repo>`, session.ts), through
// the project's run pointer, so it is open exactly while that run is the project's run and its row names it. Run Get ready again and the new run's rows replace it. An address is not read here: the website
// card (`setup_host`, host-ask.ts) carries it until NETWORK-B moves it under the same kind. Names are read again with the rule that wrote them; one a redactor would change is dropped, never shown.
import { redactText, type DocumentStore, type OrgId } from "@agentx/contracts";
import { SESSION_ASK_NEEDS, type SessionAskNeed } from "@preplabsai/rovara-code-api";
import { setupAgentKey } from "../setup-agent/keys.js";
import { readRows } from "./session.js";

/** One thing Get ready needs for one repository. `at` is when the row was written (the card's age and its version). */
export interface OpenSetupAsk { project: string; repo: string; taskId: string; need: SessionAskNeed; name?: string | undefined; at: string }

const NAMED = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/u;
const NEEDS: readonly string[] = SESSION_ASK_NEEDS;

/** The asks one repository's row names, each need once per name. */
function asksOfRow(row: { repo: string; asks: readonly unknown[]; at: string }, project: string, taskId: string): OpenSetupAsk[] {
  const seen = new Set<string>();
  const out: OpenSetupAsk[] = [];
  for (const raw of row.asks) {
    const ask = raw as { kind?: unknown; name?: unknown } | null;
    if (ask === null || typeof ask !== "object" || typeof ask.kind !== "string" || !NEEDS.includes(ask.kind)) continue;
    const name = typeof ask.name === "string" && NAMED.test(ask.name) && redactText(ask.name) === ask.name ? ask.name : undefined;
    const key = `${ask.kind}\n${name ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ project, repo: row.repo, taskId, need: ask.kind as SessionAskNeed, ...(name === undefined ? {} : { name }), at: row.at });
  }
  return out;
}

/** The open asks of one project's current run, in repository order. A project with no run, or a run whose rows name no ask, has none. */
export async function openSetupAsks(deps: { store: Pick<DocumentStore, "get" | "query"> }, orgId: OrgId, project: string): Promise<OpenSetupAsk[]> {
  const pointer = await deps.store.get(setupAgentKey(orgId, project));
  const taskId = pointer?.["entityType"] === "SETUP_AGENT" && pointer["orgId"] === orgId && typeof pointer["taskId"] === "string" ? pointer["taskId"] : undefined;
  if (taskId === undefined) return [];
  const rows = await readRows(deps, { orgId, project, taskId });
  return [...rows.values()].sort((a, b) => a.repo.localeCompare(b.repo)).flatMap((row) => asksOfRow(row, project, taskId));
}
