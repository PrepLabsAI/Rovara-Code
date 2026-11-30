// NETWORK-B: a project's allowed addresses. What a person relies on: an address a company owner or admin allows (typed, or an ask they Allow) is on the project's list and in the effective list every reader uses; only
// an owner or admin changes it; the kinds that are never allowed are refused in fixed words for every door; a second writer loses; a full list, an archived project and a damaged record change nothing; the audit names
// the person and the host; another project (or company) sees nothing.
import { describe, expect, it } from "vitest";
import { projectMetaKey, type AuditEvent, type AuditSink } from "@agentx/contracts";
import { PROJECT_ADDRESSES_LIMIT, PROJECT_ADDRESSES_WORDS, ProjectAddressesViewSchema } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { addressesKey, effectiveProjectAddresses, readAddresses, readEffectiveAddresses } from "../../packages/broker/src/core/addresses/store.js";
import { addressesRoute } from "../../packages/broker/src/aws/addresses-routes.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const OTHER_ORG = "org_other0001" as typeof TEST_COMPANY;
const PROJECT = "shop";
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function world(status: "active" | "archived" = "active") {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status } });
  const staged: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { staged.push(event); return []; }, record: async () => undefined };
  const call = (action: "read" | "add" | "remove", body?: unknown, options: { mayChange?: boolean; fileDomains?: string[]; project?: string; orgId?: typeof ORG } = {}) => addressesRoute({
    action, store, audit, now: () => NOW, orgId: options.orgId ?? ORG, project: options.project ?? PROJECT, fileDomains: options.fileDomains ?? [], personId: "person-1", mayChange: async () => options.mayChange ?? true, ...(body === undefined ? {} : { body }),
  });
  return { store, staged, call };
}
const refusal = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "done", (error: Error) => error.message);
const view = async (w: Awaited<ReturnType<typeof world>>, fileDomains: string[] = []) => ProjectAddressesViewSchema.parse(await w.call("read", undefined, { fileDomains }));

describe("a project's allowed addresses: the route", () => {
  it("an owner or admin adds an address: it is listed with who and when, the revision moves, and the audit names the person and the host", async () => {
    const w = await world();
    expect(await w.call("add", { host: "Packages.Example.com", expectedRevision: 0 })).toEqual({ host: "packages.example.com", revision: 1, changed: true });
    const read = await view(w);
    expect(read).toMatchObject({ revision: 1, limit: PROJECT_ADDRESSES_LIMIT, addresses: [{ host: "packages.example.com", source: "allowed", via: "person", by: "person-1", at: new Date(NOW).toISOString() }] });
    expect(w.staged.map((event) => [event.action, event.actor, event.details])).toEqual([["address.allowed", { type: "person", id: "person-1" }, { host: "packages.example.com", via: "person" }]]);
  });

  it("only someone who may change the list (`mayChange`: a company owner or admin, or the project's administrator, read live by the caller) does; a refused person changes nothing and nothing is audited (reading is open)", async () => {
    const w = await world();
    expect(await refusal(w.call("add", { host: "packages.example.com", expectedRevision: 0 }, { mayChange: false }))).toBe(`FORBIDDEN: ${PROJECT_ADDRESSES_WORDS.onlyAdmins}`);
    expect(await refusal(w.call("remove", { host: "packages.example.com", expectedRevision: 0 }, { mayChange: false }))).toMatch(/^FORBIDDEN: /u);
    expect((await readAddresses(w.store, ORG, PROJECT)).addresses).toEqual([]);
    expect(w.staged).toEqual([]);
    expect((await view(w)).addresses).toEqual([]);
  });

  it("an address that is never allowed is refused in fixed words, whoever asks, and a port or a link is refused too", async () => {
    const w = await world();
    for (const host of ["pastebin.com", "abc.ngrok.io", "10.0.0.5", "bucket.blob.core.windows.net", "webhook.site", "x.localhost", "example.com:8080", "https://example.com/x"]) {
      expect(await refusal(w.call("add", { host, expectedRevision: 0 })), host).toMatch(/^CONFIG_INVALID: /u);
    }
    expect(await refusal(w.call("add", { host: "pastebin.com", expectedRevision: 0 }))).toBe("CONFIG_INVALID: A paste or file-drop address.");
    expect((await readAddresses(w.store, ORG, PROJECT)).addresses).toEqual([]);
  });

  it("two changes from the same revision: one wins, the other is stale and the list holds exactly the winner", async () => {
    const w = await world();
    const [a, b] = await Promise.allSettled([w.call("add", { host: "a.example.com", expectedRevision: 0 }), w.call("add", { host: "b.example.com", expectedRevision: 0 })]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await refusal(w.call("add", { host: "c.example.com", expectedRevision: 0 }))).toBe(`CHANGE_STALE: ${PROJECT_ADDRESSES_WORDS.stale}`);
    expect((await readAddresses(w.store, ORG, PROJECT)).addresses).toHaveLength(1);
  });

  it("adding an address twice, or one the project's own file already names, changes nothing and writes no audit", async () => {
    const w = await world();
    await w.call("add", { host: "a.example.com", expectedRevision: 0 });
    expect(await w.call("add", { host: "a.example.com", expectedRevision: 1 })).toEqual({ host: "a.example.com", revision: 1, changed: false });
    expect(await w.call("add", { host: "f.example.com", expectedRevision: 1 }, { fileDomains: ["F.example.com"] })).toEqual({ host: "f.example.com", revision: 1, changed: false });
    expect(w.staged).toHaveLength(1);
  });

  it("removing an address takes it off the list; one that is not there is not found; one only the project's file names is changed there", async () => {
    const w = await world();
    await w.call("add", { host: "a.example.com", expectedRevision: 0 });
    expect(await w.call("remove", { host: "a.example.com", expectedRevision: 1 })).toEqual({ host: "a.example.com", revision: 2, changed: true });
    expect((await view(w)).addresses).toEqual([]);
    expect(w.staged.map((event) => event.action)).toEqual(["address.allowed", "address.removed"]);
    expect(await refusal(w.call("remove", { host: "a.example.com", expectedRevision: 2 }))).toBe(`NOT_FOUND: ${PROJECT_ADDRESSES_WORDS.notThere}`);
    expect(await refusal(w.call("remove", { host: "f.example.com", expectedRevision: 2 }, { fileDomains: ["f.example.com"] }))).toBe(`CONFIG_INVALID: ${PROJECT_ADDRESSES_WORDS.notFromHere}`);
    expect(await refusal(w.call("remove", { host: "a.example.com", expectedRevision: 0 }))).toMatch(/^CHANGE_STALE: /u);
  });

  it("a full list refuses one more; an archived project takes no change; a damaged record is not overwritten", async () => {
    const w = await world();
    for (let i = 0; i < PROJECT_ADDRESSES_LIMIT; i += 1) await w.call("add", { host: `h${String(i)}.example.com`, expectedRevision: i });
    expect(await refusal(w.call("add", { host: "one-more.example.com", expectedRevision: PROJECT_ADDRESSES_LIMIT }))).toBe(`CONFIG_INVALID: ${PROJECT_ADDRESSES_WORDS.full}`);
    const gone = await world("archived");
    expect(await refusal(gone.call("add", { host: "a.example.com", expectedRevision: 0 }))).toBe(`PROJECT_NOT_FOUND: ${PROJECT_ADDRESSES_WORDS.projectGone}`);
    const damaged = await world();
    await damaged.store.put({ item: { ...addressesKey(ORG, PROJECT), entityType: "PROJECT_ADDRESSES", revision: "two", addresses: "nope" } });
    expect(await refusal(damaged.call("add", { host: "a.example.com", expectedRevision: 0 }))).toBe(`RUNTIME_UNAVAILABLE: ${PROJECT_ADDRESSES_WORDS.unreadable}`);
    expect(await view(damaged, ["f.example.com"])).toMatchObject({ unreadable: true, addresses: [{ host: "f.example.com", source: "project_file" }] });
  });

  it("another project, another company and a bad body see or change nothing; the view lists the project's file addresses first, read only", async () => {
    const w = await world();
    await w.call("add", { host: "a.example.com", expectedRevision: 0 });
    expect((await w.call("read", undefined, { project: "other" }) as { addresses: unknown[] }).addresses).toEqual([]);
    expect((await w.call("read", undefined, { orgId: OTHER_ORG }) as { addresses: unknown[] }).addresses).toEqual([]);
    expect(await refusal(w.call("add", { host: "b.example.com" }))).toMatch(/^CONFIG_INVALID: /u);
    expect(await refusal(w.call("add", { host: "b.example.com", expectedRevision: 1, extra: true }))).toMatch(/^CONFIG_INVALID: /u);
    expect((await view(w, ["Z.example.com"])).addresses.map((entry) => [entry.host, entry.source])).toEqual([["z.example.com", "project_file"], ["a.example.com", "allowed"]]);
  });
});

describe("the effective list every reader uses", () => {
  it("is the project's file plus what was allowed, lower-cased, without duplicates, sorted; a damaged record leaves only the file's addresses", async () => {
    const w = await world();
    await w.call("add", { host: "b.example.com", expectedRevision: 0 });
    await w.call("add", { host: "a.example.com", expectedRevision: 1 });
    expect(await readEffectiveAddresses(w.store, ORG, PROJECT, ["B.example.com", "*.cdn.example.net"])).toEqual(["*.cdn.example.net", "a.example.com", "b.example.com"]);
    expect(effectiveProjectAddresses(undefined, undefined)).toEqual([]);
    await w.store.put({ item: { ...addressesKey(ORG, PROJECT), entityType: "PROJECT_ADDRESSES", revision: 0, addresses: [{ host: 5 }] } });
    expect(await readEffectiveAddresses(w.store, ORG, PROJECT, ["f.example.com"])).toEqual(["f.example.com"]);
  });
});
