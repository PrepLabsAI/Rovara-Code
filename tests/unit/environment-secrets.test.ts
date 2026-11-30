// SECRETS slice 1 and ENVREC: a setup line may name project secrets, but only a line a PERSON wrote. What is held: a declaration on a line that is not the person's is refused at save in fixed words; Code's word on
// the source decides (never the caller's); the digest of a record that names none is what it always was; and a task's setup commands carry the names (never a value) only for person-written lines.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, change, projectMetaKey, type JsonValue } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { environmentAtStart, secretNamesOfLine } from "../../packages/broker/src/core/environment/derive.js";
import { environmentDigest, environmentRevisionKey, readEnvironment, type EnvironmentRepository } from "../../packages/broker/src/core/environment/store.js";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY;
const PROJECT = "shop";
const API: EnvironmentRepository = { name: "api", url: "https://github.com/acme/api.git", path: "repo/api" };
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function world() {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectMetaKey(ORG, PROJECT), entityType: "PROJECT_META", companyId: ORG, project: PROJECT, incarnationRevision: 1, status: "active" } });
  const save = (body: unknown) => saveEnvironment({ store, now: () => NOW }, { orgId: ORG, project: PROJECT, repository: API, by: "person-1", body });
  return { store, save };
}
const refusal = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "saved", (error: Error) => error.message);

describe("saving a line that names secrets", () => {
  it("keeps the names on a line a person wrote, in order, and the line's source is the person's", async () => {
    const w = await world();
    await w.save({ expectedRevision: 0, install: [{ text: "npm ci" }, { text: "node seed.js", secrets: ["STRIPE_KEY", "DATABASE_URL"] }], checks: [] });
    const read = await readEnvironment(w.store, ORG, PROJECT, API);
    expect(read.revision?.install.map((line) => [line.text, line.source.kind, line.secrets])).toEqual([["npm ci", "person", undefined], ["node seed.js", "person", ["STRIPE_KEY", "DATABASE_URL"]]]);
  });

  // MUTANT L1: the declaration is accepted on a line the scan, the CI file or the Get ready session wrote: an AI-written script reaches a secret.
  it("refuses a declaration on a line that is not the person's, in fixed words that repeat nothing", async () => {
    const w = await world();
    const first = await w.save({ expectedRevision: 0, install: [{ text: "npm ci" }, { text: "make seed" }], checks: [] });
    // The earlier revision's second line was written by something else (the Get ready session, say).
    const key = environmentRevisionKey(ORG, PROJECT, "api", first.revision);
    await w.store.update({ key, ops: [change.set("install", [{ text: "npm ci", source: { kind: "person" } }, { text: "make seed", source: { kind: "agent" } }] as unknown as JsonValue)] });
    const message = await refusal(w.save({ expectedRevision: 1, install: [{ text: "npm ci" }, { text: "make seed", secrets: ["STRIPE_KEY"] }], checks: [] }));
    expect(message).toBe(`CONFIG_INVALID: install.1.secrets: ${PROJECT_SECRET_WORDS.lineNotYours}`);
    expect(message).not.toContain("make seed");
    // Editing the text makes it the person's, and then it may name one.
    await w.save({ expectedRevision: 1, install: [{ text: "npm ci" }, { text: "make seed-all", secrets: ["STRIPE_KEY"] }], checks: [] });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.install[1]).toMatchObject({ text: "make seed-all", source: { kind: "person" }, secrets: ["STRIPE_KEY"] });
  });

  // MUTANT L2: a caller's own `source` makes a line the person's.
  it("ignores a source the caller sends: Code's word on the source decides", async () => {
    const w = await world();
    await w.save({ expectedRevision: 0, install: [{ text: "make seed" }], checks: [] });
    const key = environmentRevisionKey(ORG, PROJECT, "api", 1);
    await w.store.update({ key, ops: [change.set("install", [{ text: "make seed", source: { kind: "ci", file: "ci.yml" } }] as unknown as JsonValue)] });
    const message = await refusal(w.save({ expectedRevision: 1, install: [{ text: "make seed", secrets: ["STRIPE_KEY"], source: { kind: "person" } }], checks: [] }));
    expect(message).toMatch(/^CONFIG_INVALID: /u);
  });

  it("refuses a name that is not a secret's name, a name twice, more than eight, and, for now, a secret on a check is not kept", async () => {
    const w = await world();
    for (const secrets of [["stripe_key"], ["STRIPE_KEY", "STRIPE_KEY"], Array.from({ length: 9 }, (_, index) => `KEY_${index}`), []]) {
      expect(await refusal(w.save({ expectedRevision: 0, install: [{ text: "make seed", secrets }], checks: [] })), JSON.stringify(secrets)).toMatch(/^CONFIG_INVALID: install\.0\.secrets/u);
    }
    // Slice 1 gives a secret to a setup line only: a check's declaration is not read, so it is not kept (a check is never handed one).
    await w.save({ expectedRevision: 0, install: [], checks: [{ id: "unit", label: "Unit", text: "npm test", secrets: ["STRIPE_KEY"] }] });
    expect((await readEnvironment(w.store, ORG, PROJECT, API)).revision?.checks[0]).not.toHaveProperty("secrets");
  });

  it("still refuses a line that holds a secret or sets a secret-looking variable: secrets are named, never typed", async () => {
    const w = await world();
    expect(await refusal(w.save({ expectedRevision: 0, install: [{ text: "STRIPE_TOKEN=abc123 node seed.js" }], checks: [] }))).toMatch(/^CONFIG_INVALID: install\.0\.text: /u);
  });
});

describe("the digest", () => {
  const digestOf = (install: Array<{ text: string; secrets?: string[]; source: { kind: "person" } }>) => environmentDigest({ repo: "api", repoUrl: API.url, install, checks: [] });
  it("is what it always was for a record that names no secret, and changes when a line names one (what runs changed)", () => {
    const plain = [{ text: "npm ci", source: { kind: "person" as const } }];
    const old = createHash("sha256").update(canonicalJson({ repo: "api", repoUrl: API.url, install: ["npm ci"], checks: [] })).digest("hex");
    expect(digestOf(plain)).toBe(old);
    expect(digestOf([{ ...plain[0]!, secrets: [] }])).toBe(old);
    expect(digestOf([{ ...plain[0]!, secrets: ["STRIPE_KEY"] }])).not.toBe(old);
    expect(digestOf([{ ...plain[0]!, secrets: ["STRIPE_KEY"] }])).not.toBe(digestOf([{ ...plain[0]!, secrets: ["OTHER_KEY"] }]));
  });
});

describe("what a task's setup commands carry", () => {
  it("the names (never a value) on a person-written line, and nothing for a line that is not the person's", async () => {
    const w = await world();
    await w.save({ expectedRevision: 0, install: [{ text: "npm ci" }, { text: "node seed.js", secrets: ["STRIPE_KEY"] }, { text: "make other" }], checks: [] });
    const key = environmentRevisionKey(ORG, PROJECT, "api", 1);
    const use = await environmentAtStart(w.store, ORG, PROJECT, [API]);
    expect(use.setup.map((command) => command.secretNames)).toEqual([undefined, ["STRIPE_KEY"], undefined]);
    expect(use.readiness).toEqual([]);
    // A record that holds a declaration on a line that is not the person's (written some other way) carries none.
    await w.store.update({ key, ops: [change.set("install", [{ text: "npm ci", source: { kind: "person" } }, { text: "node seed.js", source: { kind: "agent" }, secrets: ["STRIPE_KEY"] }] as unknown as JsonValue)] });
    expect((await environmentAtStart(w.store, ORG, PROJECT, [API])).setup.map((command) => command.secretNames)).toEqual([undefined, undefined]);
    expect(JSON.stringify(use)).not.toMatch(/sk_test/u);
  });

  it("reads names tolerantly: only valid names, each once, at most eight", () => {
    const person = { kind: "person" } as const;
    expect(secretNamesOfLine({ source: person, secrets: ["A_KEY", "A_KEY", "bad", "PATH", "B_KEY"] as never })).toEqual(["A_KEY", "B_KEY"]);
    expect(secretNamesOfLine({ source: person, secrets: Array.from({ length: 12 }, (_, index) => `KEY_${index}`) })).toHaveLength(8);
    expect(secretNamesOfLine({ source: { kind: "learned" }, secrets: ["A_KEY"] })).toEqual([]);
    expect(secretNamesOfLine({ source: person })).toEqual([]);
    expect(secretNamesOfLine({ source: person, secrets: "A_KEY" as never })).toEqual([]);
  });
});
