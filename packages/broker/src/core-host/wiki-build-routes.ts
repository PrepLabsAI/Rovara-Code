// Wiki W4 (DEC 254zh, 254zi): the wiki build controls on the hosted core. The same route family as the setup run (`/v1/app/projects/{project}/...`), served AS the signed-in person:
//
//   GET  /v1/app/projects/{project}/wiki-build            where the build stands, what the controls show (AI key, agents switch, pages) and `canManage`
//   POST /v1/app/projects/{project}/wiki-build            Build the wiki ({ requestId, notes?, chipsOn? }); 202 started, 200 a repeat of the same request id
//   POST /v1/app/projects/{project}/wiki-build/continue   continue a stopped build ({ requestId })
//   POST /v1/app/projects/{project}/wiki-build/stop       stop the running build ({ requestId })
//   POST /v1/app/projects/{project}/wiki-build/refresh    Refresh now ({ requestId }): a new build run over the changed, the marked wrong and the not yet written pages
//   POST /v1/app/projects/{project}/wiki-build/agents     "Give the wiki to agents" ({ requestId, on })
//   POST /v1/app/projects/{project}/wiki-build/auto       "Build and keep this project's wiki up to date automatically" ({ requestId, on }); ON asks for the first build now
//   POST /v1/app/projects/{project}/wiki-build/delete     Delete wiki ({ requestId }): pages, notes, flags, build records, answers, the agents switch and the build's own rows
//
// Rules (the setup run's and the file map's, reused: `standing` is the one live read of a person's standing):
//   - The company is the caller's LIVE membership (the dev routes' `companyOf`), never a header, query, body or token claim; the project is read in that company only; a script token never reaches
//     these routes (the dev routes refuse it first). Every key is built from that company AND the project.
//   - Who: a live company owner or admin, or an administrator of the project, builds, continues, stops, refreshes, switches and deletes; any person with a role on the project reads the state. Anyone
//     else, another company's project, a project of this company the person has no role on, a missing one and a malformed name all answer the same 404 "project not found". A reader's change is 403 in fixed words.
//   - Money: the build is a task paid by the PROJECT with its own cap (run.ts). A start needs the company's new tasks on the core and a model gateway; no AI key is "Connect an AI key" and nothing is written.
//   - Every act (and every request for one) leaves an audit record naming the person and why they were allowed, written BEFORE the act: nothing is done when the record cannot be written.
//   - A repository removed from the project leaves nothing behind: its pages are pruned before the state is read (`pruneRepositories`), as on the wiki read routes.
//   - Refusals are fixed words; nothing a caller sent is echoed, and a store or host fault is a fixed 503.
import { createHash } from "node:crypto";
import { routeNotServed, errorBody,
  AgentXError, WIKI_CONTROLS_WORDS, WikiProjectSchema, agentXError, type AuditEvent, type AuditSink, type OrgId, type PluginKind, type WikiAiKeyState, type WikiFileMap,
} from "@agentx/contracts";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { TaskFlowDeps, TaskStartCaller } from "../core/task-flow/deps.js";
import { cancelTask } from "../core/task-flow/cancel.js";
import { createWikiStore } from "../core/wiki/store.js";
import type { FileMapRepository } from "../core/wiki/file-map.js";
import { repositoryKeyOf } from "../core/wiki/map-service.js";
import {
  agentsSwitchControl, autoSwitchControl, continueWikiControl, deleteWikiControl, refreshWikiControl, startWikiControl, stopWikiControl, wikiControlsView, type WikiControlAction, type WikiControlsDeps,
} from "../core/wiki-build/controls.js";
import type { WikiBuildStarter } from "../core/wiki-build/run.js";
import type { WikiBuildStarterInput } from "../core/wiki-build/starter.js";
import { ensureCoreInUse } from "./core-task-mark.js";
import { hostedWikiDriftDeps } from "./wiki-always.js";
import { runWikiDrift } from "../core/wiki/drift.js";
import { measuredOf } from "../core/wiki-build/measured.js";
import type { SetupRunBasis, SetupRunStanding } from "./standing.js";
import { hostOf, wikiMapServiceOf, type HostedWikiMapWiring } from "./wiki-map-routes.js";
import { standingMay } from "./setup-run-standing.js";

export type { WikiBuildStarterInput };

/** What the deployment wires for the wiki build controls (aws/core-engine-root.ts). */
export interface HostedWikiBuildWiring {
  /** The person's standing on the project in THIS company, read live (the setup run's own read). Throws when it cannot be read: the route then refuses in fixed words. */
  standing(personId: string, companyId: OrgId, project: string): Promise<SetupRunStanding>;
  /** Whether the install's model gateway is configured (it meters and prices the run). False: a start is "Connect an AI key". */
  modelAccessConfigured(): boolean;
  /** Whether the company has an AI key connected, when the install can tell. Absent: `unknown` (the gateway says at the first call, and the run ends "needs an AI key"). */
  aiKey?: ((companyId: OrgId) => Promise<WikiAiKeyState>) | undefined;
  /** The file map's wiring: the SAME object the wiki-map route has, so a map made there is the one a build plans from, and the code host is the company's own. */
  map: HostedWikiMapWiring;
  /**
   * The task flow's wiki build starter (W3b's `createWikiBuildStarter`). Absent: building is "not set up in this deployment" (404) and every other control still works (state, the agents
   * switch, delete).
   */
  starter?: ((input: WikiBuildStarterInput) => WikiBuildStarter) | undefined;
  /** The project's own build-limit setting (any shape) and the company's lock. Absent: the defaults. */
  limitSetting?: ((project: string) => Promise<unknown>) | undefined;
  limitLock?: (() => Promise<unknown>) | undefined;
  /** A person's display name, for "stopped by". Absent or unknown: "Unknown". */
  displayName?: ((personId: string) => Promise<string | undefined>) | undefined;
  /** Batch WIKI-AUTO-SWITCH: asks the company's unattended door for the project's first automatic build now (`runWikiAuto` with `force`). Absent: the always-on pass starts it within minutes. */
  autoStart?: ((companyId: OrgId, project: string) => Promise<unknown>) | undefined;
  /** The company's code host for a repository record, with file reads and compare (the free freshness check that "Refresh now" runs first). Absent: Refresh now skips that check. */
  driftHostFor?: Parameters<typeof hostedWikiDriftDeps>[0]["hostFor"] | undefined;
}

export interface HostedWikiBuildInput {
  request: BrokerRequest;
  /** The request's path without its query. */
  path: string;
  principal: TaskStartCaller["principal"];
  client?: string | undefined;
  companyId: OrgId;
  flow: TaskFlowDeps;
  wiring: HostedWikiBuildWiring;
  /** The audit sink for this request (the dev routes' `auditFor`, else the runtime's). */
  audit: AuditSink;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

const WIKI_BUILD_PATH = /^\/v1\/app\/projects\/([^/]+)\/wiki-build(?:\/(continue|stop|refresh|agents|auto|delete))?$/u;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

/** Whether this method and path is one of the wiki build controls. */
export function isWikiBuildPath(path: string, method: string): boolean {
  const match = WIKI_BUILD_PATH.exec(path);
  if (match === null) return false;
  return match[2] === undefined ? method === "GET" || method === "POST" : method === "POST";
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));
const notFound = (): AgentXError => agentXError("NOT_FOUND", WIKI_CONTROLS_WORDS.projectNotFound);
const unavailable = (): AgentXError => agentXError("RUNTIME_UNAVAILABLE", WIKI_CONTROLS_WORDS.unreadable);

function bodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "the request is not valid"); }
}

const isManage = (standing: SetupRunStanding): standing is Extract<SetupRunStanding, { access: "manage" }> =>
  standingMay(standing, "project.manage");

/** The file map as the build plans from it: the kept one (what the person saw), or a new one; `fresh` makes a new one (Refresh now reads the branches again). */
function mapReader(input: HostedWikiBuildInput, repositories: ReadonlyArray<{ name: string; url: string; defaultBranch: string; host?: { kind: PluginKind } | undefined }>, fresh: () => boolean) {
  const service = wikiMapServiceOf(input.wiring.map, input.now, input.log);
  return async (project: string, options?: { remake?: boolean }): Promise<WikiFileMap | undefined> => {
    const remake = options?.remake === true;
    if (!fresh() && !remake) {
      const kept = service.read(input.companyId, project, repositories.map(repositoryKeyOf));
      if (kept !== undefined) return kept;
    }
    const targets: FileMapRepository[] = repositories.map((repository) => ({ name: repository.name, url: repository.url, defaultBranch: repository.defaultBranch, host: hostOf(input.wiring.map, repository) }));
    return await service.make(input.companyId, project, targets, { orgId: input.companyId }, remake ? { force: true } : undefined);
  };
}

/** One request on a hosted wiki build path (`isWikiBuildPath`), after the dev routes checked the company from membership. Always answers. */
/** "Refresh now" runs the free freshness check first, where the code host is wired (`driftHostFor`); otherwise nothing. */
function refreshDriftOf(hostFor: HostedWikiBuildWiring["driftHostFor"], base: Omit<Parameters<typeof hostedWikiDriftDeps>[0], "hostFor">): { drift?: (project: string) => Promise<unknown> } {
  return hostFor === undefined ? {} : { drift: (name: string) => runWikiDrift(hostedWikiDriftDeps({ ...base, hostFor }), name) };
}

type Live = (person: string, name: string) => Promise<{ access: "manage" | "view" | "none" }>;

/** The person's standing now, as the build's own access rule reads it: anything but manage or view is none. */
function liveStandingOf(wiring: HostedWikiBuildWiring, companyId: OrgId): Live {
  return async (person, name) => {
    let now: SetupRunStanding;
    try { now = await wiring.standing(person, companyId, name); } catch { return { access: "none" as const }; }
    return isManage(now) ? { access: "manage" as const } : now?.access === "view" ? { access: "view" as const } : { access: "none" as const };
  };
}

/** The core's start, with the wiki build's own access rule in place of the task rule (the setup run's way), read live again inside the start. */
function starterOf(input: HostedWikiBuildInput, live: Live): WikiBuildStarter | undefined {
  const { flow, companyId, wiring } = input;
  if (wiring.starter === undefined) return undefined;
  const flowForStart: TaskFlowDeps = {
    ...flow,
    access: {
      ...flow.access,
      async checkStart(principal, name) {
        if (principal.companyId !== companyId) return { allowed: false, code: "FORBIDDEN", message: WIKI_CONTROLS_WORDS.notAllowed };
        return (await live(principal.personId, name)).access === "manage" ? { allowed: true } : { allowed: false, code: "FORBIDDEN", message: WIKI_CONTROLS_WORDS.notAllowed };
      },
    },
  };
  const caller: TaskStartCaller = { principal: input.principal, client: input.client ?? "app", origin: "app" };
  const base = wiring.starter({ flow: flowForStart, caller, cancel: async (request) => { await cancelTask(flow, request.taskId); } });
  return { start: async (request) => { await ensureCoreInUse(flow.store, companyId); return await base.start(request); }, cancel: (request) => base.cancel(request) };
}

/** The build's own deps: money, access, the map it plans from and the pins it records. */
function buildDepsOf(input: HostedWikiBuildInput, project: string, wiki: ReturnType<typeof createWikiStore>, live: Live, readMap: ReturnType<typeof mapReader>): WikiControlsDeps["build"] {
  const { flow, companyId, wiring } = input;
  return {
    store: flow.store, companyId, now: input.now, limitSetting: wiring.limitSetting, limitLock: wiring.limitLock, displayName: wiring.displayName, taskSpendUsd: flow.taskSpendUsd,
    starter: starterOf(input, live), standing: (person, name) => live(person, name), modelAccessConfigured: wiring.modelAccessConfigured(),
    aiKey: async () => (wiring.aiKey === undefined ? "unknown" : await wiring.aiKey(companyId)),
    fileMap: readMap,
    // The commits a build pins are the ones the map was read at, so the plan and the pins describe the same tree.
    defaultBranchHeads: async (name) => (await readMap(name))?.repositories.flatMap((repository) => (repository.status === "unavailable" || repository.commit === undefined ? [] : [{ repo: repository.name, commit: repository.commit }])) ?? [],
    async requireNewWork(name) {
      const found = await flow.projects.latest(name);
      if (found?.archived === true) throw agentXError("PROJECT_ARCHIVED", "This project is archived. Restore it to start new work.");
    },
    recordBuild: (record) => wiki.writeBuild(project, record),
    // Cost per build, measured: the project's finished builds set the next cap and the settings estimate.
    measured: async () => measuredOf(await wiki.listBuilds(project, 30)),
  };
}

/** Every act's audit record, written BEFORE the act: nothing is done when the record cannot be written. */
function recorderOf(input: HostedWikiBuildInput, standing: SetupRunStanding): WikiControlsDeps["record"] {
  const { companyId } = input;
  const personId = input.principal.personId;
  return async (action: WikiControlAction, name, details) => {
    const basis: SetupRunBasis | undefined = isManage(standing) ? standing.basis : undefined;
    const event: AuditEvent = {
      eventId: `wiki_build.${action}:${companyId}:${name}:${personId}:${details.requestId}:${createHash("sha256").update(details.token).digest("hex").slice(0, 16)}`, companyId, at: new Date(input.now()).toISOString(), actor: { type: "person", id: personId },
      action: `wiki_build.${action}`, subject: { type: "project", id: name },
      details: { project: name, ...(basis === undefined ? {} : { basis }), requestId: details.requestId, ...(details.on === undefined ? {} : { on: details.on }) },
    };
    await input.audit.record(event);
  };
}

type ControlAnswer = { status: number; view: unknown };
type ControlRun = (controls: WikiControlsDeps, personId: string, project: string, raw: unknown) => Promise<ControlAnswer>;

/** Each control that answers its view as it is (a start is the path with no tail). */
const VIEW_CONTROLS: Readonly<Record<string, ControlRun>> = {
  start: startWikiControl, continue: continueWikiControl, stop: stopWikiControl, refresh: refreshWikiControl, agents: agentsSwitchControl, auto: autoSwitchControl,
};

/** Runs the control the path names (no tail: a start; `delete` answers its message too). */
async function changeOf(controls: WikiControlsDeps, input: HostedWikiBuildInput, project: string, tail: string | undefined, raw: unknown): Promise<BrokerResponse> {
  const personId = input.principal.personId;
  const run = VIEW_CONTROLS[tail ?? "start"];
  if (run !== undefined) { const done = await run(controls, personId, project, raw); return json(done.status, done.view); }
  const done = await deleteWikiControl(controls, personId, project, raw, { store: input.flow.store, now: input.now });
  return json(done.status, { deleted: true, message: done.message, view: done.view });
}

/** The project's name from the path, and the project in the caller's company: a malformed, unseen or missing one is the same 404. */
async function projectOf(input: HostedWikiBuildInput, name: string | undefined): Promise<{ project: string; repositories: ReadonlyArray<{ name: string; url: string; defaultBranch: string; host?: { kind: PluginKind } | undefined }>; standing: SetupRunStanding }> {
  let project: string;
  try { project = decodeURIComponent(name!); } catch { throw notFound(); }
  if (!PROJECT_NAME.test(project) || !WikiProjectSchema.safeParse(project).success) throw notFound();
  const { flow, companyId, wiring } = input;
  let standing: SetupRunStanding;
  try { standing = await wiring.standing(input.principal.personId, companyId, project); } catch { throw unavailable(); }
  // Anything but the two answers is no answer: read as none (never as manage).
  if (!isManage(standing) && standing?.access !== "view") throw notFound();
  // The project is read in the caller's company only.
  let latest;
  try { latest = await flow.projects.latest(project); } catch { throw unavailable(); }
  if (latest === undefined) throw notFound();
  return { project, repositories: latest.definition.repositories, standing };
}

/** A repository removed from the project leaves nothing behind: its pages go on the next ACT on the wiki (a read of the state deletes nothing). */
async function pruneOf(wiki: ReturnType<typeof createWikiStore>, project: string, repositories: ReadonlyArray<{ name: string }>): Promise<void> {
  try { await wiki.pruneRepositories(project, repositories.map((repository) => repository.name)); } catch { throw unavailable(); }
}

export async function routeHostedWikiBuild(input: HostedWikiBuildInput): Promise<BrokerResponse> {
  try {
    const match = WIKI_BUILD_PATH.exec(input.path);
    if (match === null) throw routeNotServed();
    const tail = match[2];
    const { flow, companyId, wiring } = input;
    const { project, repositories, standing } = await projectOf(input, match[1]);
    const personId = input.principal.personId;
    const wiki = createWikiStore({ store: flow.store, companyId, now: input.now });
    if (input.request.method !== "GET") await pruneOf(wiki, project, repositories);

    let freshMap = false;
    const readMap = mapReader(input, repositories, () => freshMap);
    const controls: WikiControlsDeps = {
      build: buildDepsOf(input, project, wiki, liveStandingOf(wiring, companyId), readMap),
      ...refreshDriftOf(wiring.driftHostFor, { flow, companyId, now: input.now }),
      wiki,
      agents: { store: flow.store, companyId, now: input.now },
      ...(wiring.autoStart === undefined ? {} : { autoStart: (name: string) => wiring.autoStart!(companyId, name) }),
      record: recorderOf(input, standing),
    };

    if (input.request.method === "GET" && tail === undefined) return json(200, await wikiControlsView(controls, personId, project));
    if (input.request.method !== "POST") throw routeNotServed();
    // Every change: only a person who manages the project's wiki (the control re-reads the standing too).
    if (!isManage(standing)) throw agentXError("FORBIDDEN", WIKI_CONTROLS_WORDS.notAllowed);
    const raw = bodyOf(input.request);
    if (tail === "refresh") freshMap = true;
    return await changeOf(controls, input, project, tail, raw);
  } catch (error) {
    if (error instanceof AgentXError) {
      // The core names a missing project with its name; here every missing or unseen project reads the same.
      if (error.code === "PROJECT_NOT_FOUND") return errorAnswer(notFound());
      return errorAnswer(error);
    }
    return errorAnswer(unavailable());
  }
}
