// SAVE: the project's saved machines ("builds") and Rebuild now. What a person relies on: the list is the saved-image registry's own record in fixed words (newest first, the one tasks start from marked);
// a project that cannot build says so (`enabled: false`, no made-up build); only a project administrator rebuilds, a press repeated is the same press, and "nothing to build from" is said, not hidden.
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { documentSavedEnvStore } from "../../packages/broker/src/core/test-env/saved-env-store.js";
import type { SavedEnvState } from "../../packages/broker/src/core/test-env/saved-env.js";
import { buildsOf } from "../../packages/broker/src/core/environment/builds.js";
import { routeHostedEnvironmentBuilds, type HostedBuildsWiring } from "../../packages/broker/src/core-host/environment-builds-routes.js";
import { DAY, T0, dig, imageOf, iso, savedEnvWorld } from "../support/saved-env-world.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "payments";
const REQ = "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e21";
const REQ_2 = "7f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e21";
const state = (change: Partial<SavedEnvState> = {}): SavedEnvState => ({ orgId: ORG, projectId: PROJECT, version: 1, enabled: true, images: [], health: "never_proved", ...change });

describe("the builds of a project", () => {
  it("lists the images newest first, marks the one tasks start from, and shows a rebuild that waits or runs", () => {
    const at = T0 + DAY;
    const view = buildsOf(state({ images: [imageOf(dig(1), { recordedAt: iso(T0) }), imageOf(dig(2), { recordedAt: iso(T0 - DAY), status: "stale" })], lastRebuildReason: "key_changed",
      job: { jobId: "j1", leaseToken: "t", reason: "stale", approved: { revision: 1, digest: "a".repeat(64) }, commits: {}, expectedKey: "k".repeat(64), createdAt: iso(at), leaseUntil: iso(at + DAY), dispatchedAt: iso(at) } as never }), at, true, true);
    expect(view.builds.map((build) => [build.result, build.inUse])).toEqual([["building", false], ["ready", true], ["stale", false]]);
    expect(view.builds[1]).toMatchObject({ reason: "key_changed", at: iso(T0) });
    expect(JSON.stringify(view)).not.toMatch(/sha256|leaseToken/u);
  });
  it("shows the last failure as a fixed word (a stored text never reaches the page), and a rebuild asked for but not started as queued", () => {
    const view = buildsOf(state({ lastFailureAt: iso(T0), lastFailure: "free text from a build log /secret/path", resetRequested: true, lastResetAt: iso(T0 + 1000) }), T0 + 2000, true, true);
    expect(view.builds.map((build) => [build.result, build.failure])).toEqual([["queued", undefined], ["failed", "failed"]]);
    expect(JSON.stringify(view)).not.toContain("secret");
  });
  it("a project nobody built for is an empty list; an archived project cannot be rebuilt", () => {
    expect(buildsOf(undefined, T0, true, true)).toEqual({ builds: [], canRebuild: true, enabled: true });
    expect(buildsOf(state({ archived: true }), T0, true, true).canRebuild).toBe(false);
  });
});

describe("the builds route", () => {
  async function setup(options: { enabled?: boolean; approved?: boolean } = {}) {
    const store = new MemoryDocumentStore();
    const audit = { stage: () => [], record: async () => undefined };
    const w = savedEnvWorld({ ids: { orgId: ORG, projectId: PROJECT }, enabled: true, ...(options.approved === false ? { approved: undefined } : {}) });
    const registryStore = documentSavedEnvStore({ store, audit });
    const standing = { access: "manage" as "manage" | "view" | "none" };
    const builds = (): HostedBuildsWiring => ({ enabled: options.enabled ?? true, deps: () => ({ ...w.deps, store: registryStore }) });
    const call = async (method: "GET" | "POST", body?: unknown) => {
      const answer = await routeHostedEnvironmentBuilds({
        request: { method, path: `/v1/dev/projects/${PROJECT}/environment/builds`, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, path: `/v1/dev/projects/${PROJECT}/environment/builds`,
        personId: "p1", companyId: ORG, store, audit, wiring: { standing: async () => ({ access: standing.access }) as never }, builds: builds(), now: () => w.clock.now,
      });
      return { status: answer.statusCode, body: JSON.parse(answer.body ?? "{}") as Record<string, unknown> & { error?: { message: string } } };
    };
    const seed = (change: Partial<SavedEnvState> = {}) => registryStore.commit(state(change), null, { action: "project_registered", orgId: ORG, projectId: PROJECT, at: iso(T0) });
    return { call, seed, standing, store, w };
  }

  it("a reader sees the builds and no Rebuild now; with the install's switch off the answer is `enabled: false` and no builds, even where a row exists", async () => {
    const h = await setup();
    await h.seed({ health: "healthy", images: [imageOf(dig(1), { recordedAt: iso(T0) })] });
    h.standing.access = "view";
    const read = await h.call("GET");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ canRebuild: false, enabled: true, builds: [{ result: "ready", inUse: true }] });
    const off = await setup({ enabled: false });
    await off.seed({ health: "healthy", images: [imageOf(dig(1))] });
    expect((await off.call("GET")).body).toEqual({ builds: [], canRebuild: false, enabled: false });
  });
  it("only a project administrator rebuilds; the same press repeated is the same press; a second press while one waits says so", async () => {
    const h = await setup();
    await h.seed();
    h.standing.access = "view";
    expect((await h.call("POST", { requestId: REQ })).status).toBe(403);
    h.standing.access = "manage";
    const first = await h.call("POST", { requestId: REQ });
    expect([first.status, first.body["status"]]).toEqual([200, "queued"]);
    expect((await h.call("POST", { requestId: REQ })).body["status"]).toBe("queued");
    expect((await h.call("POST", { requestId: REQ_2 })).body["status"]).toBe("in_flight");
    expect(((await h.call("GET")).body["builds"] as Array<{ result: string }>)[0]!.result).toBe("queued");
  });
  it("with nothing to build from, says `nothing_to_do` and builds nothing", async () => {
    const h = await setup({ approved: false });
    await h.seed();
    expect((await h.call("POST", { requestId: REQ })).body["status"]).toBe("nothing_to_do");
  });
  it("nothing to build from leaves nothing waiting: the read shows no queued row, and a second press says `nothing_to_do` again (never `in_flight`)", async () => {
    const h = await setup({ approved: false });
    await h.seed();
    expect((await h.call("POST", { requestId: REQ })).body["status"]).toBe("nothing_to_do");
    expect((await h.call("GET")).body["builds"]).toEqual([]);
    const again = await h.call("POST", { requestId: REQ_2 });
    expect(again.body["status"]).toBe("nothing_to_do");
    expect(again.body["builds"]).toMatchObject({ builds: [] });
  });
  it("another company's person and a malformed press get fixed refusals", async () => {
    const h = await setup();
    await h.seed();
    h.standing.access = "none";
    expect((await h.call("GET")).status).toBe(404);
    expect((await h.call("POST", { requestId: REQ })).status).toBe(404);
    h.standing.access = "manage";
    expect((await h.call("POST", { requestId: "not-a-uuid" })).status).toBe(400);
  });
  it("Rebuild now is not served where the install cannot build (no registry wiring)", async () => {
    const h = await setup({ enabled: false });
    expect((await h.call("POST", { requestId: REQ })).status).toBe(404);
  });
});
