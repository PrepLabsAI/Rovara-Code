// KEEP-GUARD (M1): the check that compares a later export with a stored one. Same world as the export test; each case changes the live data after the baseline was taken.
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { orgProjectCatalogKey, orgScoped, projectMemberKey, type StoredDocument } from "@agentx/contracts";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { slackBindingKey } from "@agentx/contracts";
import { companyKey } from "../../packages/broker/src/developer/company-membership.js";
import { linearConnectionKey } from "../../packages/broker/src/aws/linear-connections.js";
import { runCheck, render, loadExport, ATTRIBUTE_RULES } from "../../scripts/keep-guard/check.js";
import { runExport } from "../../scripts/keep-guard/export.js";
import { FILES, sameDirectory } from "../../scripts/keep-guard/rows.js";
import { A, DISPLAY, EMAIL, ISSUER, KMS_KEY, LINEAR_SECRET, P1, P2, SLACK_SECRET, world, type World } from "../support/keep-guard-world.js";

const out = () => mkdtempSync(join(tmpdir(), "keep-guard-check-"));
const GITHUB_BINDING = { pk: "GITHUB_INSTALLATION#4242", sk: "BINDING" };

/** A baseline export of the world, then `change` applied to the live data, then the check. */
async function checked(prepare: (w: World) => Promise<void> | void, change?: (w: World) => Promise<void> | void) {
  const w = await world();
  // with two steps, the first prepares the live data the baseline is taken from and the second changes it afterwards
  if (change !== undefined) await prepare(w);
  const baseline = out();
  await runExport(w.connections, { ...w.options, out: baseline });
  await (change ?? prepare)(w);
  w.recorder.commands.length = 0;
  const { result } = await runCheck(w.connections, { ...w.options, against: baseline });
  return { w, baseline, result, text: render(result).join("\n") };
}

/** The sign-in table holds the company record, the install-company setting, the member view, the memberships and the sign-in records; every other key is the State table's. */
const storeFor = (w: World, key: { pk: string; sk: string }) => (/^(COMPANY_MEMBER#|DEVELOPER#|INSTALL_COMPANY)/u.test(key.pk) && !key.sk.startsWith("TASK#") || /#(COMPANY|MEMBERS)$/u.test(key.pk) ? w.signIn : w.state);

const update = async (w: World, key: { pk: string; sk: string }, set: Record<string, unknown>) => {
  const store = storeFor(w, key);
  const row = (await store.get(key))!;
  await store.put({ item: { ...row, ...set } as StoredDocument });
};

describe("the keep-guard check", () => {
  it("passes when nothing changed, and issues no Scan or write while it checks", async () => {
    const { w, result, text } = await checked(() => undefined);
    expect(result.pass).toBe(true);
    expect(result).toMatchObject({ failures: [], changedByAPerson: [], moved: 0, newRows: 0 });
    expect(result.checked).toBeGreaterThan(40);
    expect(text.split("\n")[0]).toBe("PASS");
    expect(new Set(w.recorder.commands)).toEqual(new Set(["GetCommand", "QueryCommand"]));
    expect(w.scanned()).toBe(0);
    expect(new Set(w.secrets.commands)).toEqual(new Set(["DescribeSecretCommand"]));
  });

  it("fails when a row is deleted, naming its pk and sk and never a value", async () => {
    const { result, text } = await checked(async (w) => { await w.signIn.delete({ key: membershipKey(P1) }); });
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual([{ table: "signin", pk: `COMPANY_MEMBER#${P1}`, sk: "COMPANY", kind: "COMPANY_MEMBERSHIP", problem: "row deleted" }]);
    expect(text.split("\n")[0]).toBe("FAIL");
    expect(text).toContain(`FAIL signin COMPANY_MEMBER#${P1} COMPANY row deleted`);
    for (const value of [EMAIL, DISPLAY]) expect(text).not.toContain(value);
  });

  it("fails when a grant row (MEMBERSHIP) or a Cloud setting row is deleted", async () => {
    const grant = await checked(async (w) => { await w.state.delete({ key: projectMemberKey(A, P1, "api") }); });
    expect(grant.result.failures.map((item) => item.kind)).toEqual(["MEMBERSHIP"]);
    const cloud = await checked(async (w) => { await w.cloud.delete({ key: { pk: `COMPANY#${A}`, sk: "AGENT_AI" } }); });
    expect(cloud.result.failures).toMatchObject([{ table: "companies", kind: "CLOUD_AGENT_AI", problem: "row deleted" }]);
  });

  it("reports a role changed by a person and still passes", async () => {
    const { result, text } = await checked(async (w) => { await update(w, membershipKey(P1), { role: "admin" }); });
    expect(result.pass).toBe(true);
    expect(result.changedByAPerson).toEqual([{ table: "signin", pk: `COMPANY_MEMBER#${P1}`, sk: "COMPANY", kind: "COMPANY_MEMBERSHIP", problem: "attribute changed by a person", attr: "role" }]);
    expect(text).toContain(`CHANGED-BY-A-PERSON signin COMPANY_MEMBER#${P1} COMPANY attribute changed by a person (role)`);
    expect(text.split("\n")[0]).toBe("PASS");
  });

  it("passes with a new row beside the old ones and a new attribute on an old row", async () => {
    const { result } = await checked(async (w) => {
      await w.state.put({ item: { ...projectMemberKey(A, P1, "extra"), entityType: "PROJECT_MEMBER", companyId: A, role: "developer" } });
      await w.state.put({ item: { pk: orgScoped(A, "PROJECT_MEMBERS#extra"), sk: `DEVELOPER#${P1}`, entityType: "PROJECT_MEMBER", companyId: A } });
      await update(w, companyKey(A), { somethingNew: "a sibling attribute" });
    });
    expect(result.pass).toBe(true);
    expect(result.newRows).toBeGreaterThanOrEqual(1);
  });

  it("passes an allow-listed attribute that legitimately moves (an installation's state), and fails the same attribute on a record where it is not listed", async () => {
    const moved = await checked(async (w) => { await update(w, GITHUB_BINDING, { stateAt: "2026-11-02T00:00:00.000Z" }); });
    expect(moved.result).toMatchObject({ pass: true, moved: 1, changedByAPerson: [] });
    // an installation that GitHub says is no longer active is reported
    const suspended = await checked(async (w) => { await update(w, GITHUB_BINDING, { state: "suspended", stateAt: "2026-11-02T00:00:00.000Z" }); });
    expect(suspended.result).toMatchObject({ pass: true, moved: 1 });
    expect(suspended.result.changedByAPerson).toMatchObject([{ kind: "GITHUB_INSTALLATION_BINDING", attr: "state" }]);
    // `status` moves on a Linear connection and is a person's change on a project, but on the company record it is neither
    const status = await checked(async (w) => { await update(w, companyKey(A), { status: "closed" }); });
    expect(status.result.failures).toMatchObject([{ kind: "COMPANY", attr: "status" }]);
    const changed = await checked(async (w) => { await update(w, GITHUB_BINDING, { boundBy: "someone-else" }); });
    expect(changed.result.pass).toBe(false);
    expect(changed.result.failures).toMatchObject([{ kind: "GITHUB_INSTALLATION_BINDING", problem: "attribute changed", attr: "boundBy" }]);
    const unlisted = await checked(async (w) => { await update(w, companyKey(A), { createdBy: "self-serve" }); });
    expect(unlisted.result.failures).toMatchObject([{ kind: "COMPANY", attr: "createdBy" }]);
  });

  it("fails an old attribute that disappeared unless it is allow-listed", async () => {
    const lost = await checked(async (w) => {
      const row = { ...(await w.state.get(GITHUB_BINDING))! } as Record<string, unknown>;
      delete row["boundAt"];
      await w.state.put({ item: row as StoredDocument });
    });
    expect(lost.result.failures).toMatchObject([{ attr: "boundAt", problem: "attribute removed" }]);
    const allowed = await checked(async (w) => {
      const row = { ...(await w.state.get(GITHUB_BINDING))! } as Record<string, unknown>;
      delete row["stateAt"];
      await w.state.put({ item: row as StoredDocument });
    });
    expect(allowed.result.pass).toBe(true);
  });

  it("lets the Linear connection refresh its sealed tokens (a different hash passes) but not move to another Linear workspace", async () => {
    const refreshed = await checked(async (w) => { await update(w, linearConnectionKey(A), { sealedAccess: "ROTATED-ACCESS", sealedRefresh: "ROTATED-REFRESH", accessExpiresAt: 1_900_000_000, version: 4 }); });
    expect(refreshed.result).toMatchObject({ pass: true, moved: 4 });
    // a connection that stops being connected, or loses a token, fails
    const dropped = await checked(async (w) => {
      const row = { ...(await w.state.get(linearConnectionKey(A)))! } as Record<string, unknown>;
      row["status"] = "needs_reconnect"; delete row["sealedAccess"]; delete row["sealedRefresh"];
      await w.state.put({ item: row as StoredDocument });
    });
    expect(dropped.result.failures.map((item) => [item.attr, item.problem])).toEqual([["sealedAccess", "attribute removed"], ["sealedRefresh", "attribute removed"], ["status", "attribute changed"]]);
    const back = await checked(async (w) => { await update(w, linearConnectionKey(A), { status: "connected", statusAt: "2026-11-03T00:00:00.000Z" }); });
    expect(back.result.pass).toBe(true);
    const moved = await checked(async (w) => { await update(w, linearConnectionKey(A), { organizationId: "another-workspace" }); });
    // the workspace binding is looked up by the organization the connection names, so it reads as gone too
    expect(moved.result.pass).toBe(false);
    expect(moved.result.failures).toContainEqual(expect.objectContaining({ kind: "LINEAR_CONNECTION", attr: "organizationId", problem: "attribute changed" }));
  });

  it("reports what a sign-in rewrites on the sign-in record (email, Slack user, linked Slack user, name) and fails a revoked or merged record", async () => {
    const dev = { pk: `DEVELOPER#${P1}`, sk: "META" };
    const signIn = await checked(async (w) => {
      const row = { ...(await w.signIn.get(dev))! } as Record<string, unknown>;
      delete row["email"]; row["slackUserId"] = "U0123456789"; row["linkedSlackUserId"] = "U0123456789"; row["displayName"] = "Ada E."; row["lastSignInAt"] = "2026-11-05T00:00:00.000Z";
      await w.signIn.put({ item: row as StoredDocument });
    });
    expect(signIn.result).toMatchObject({ pass: true, moved: 1 });
    expect(signIn.result.changedByAPerson.map((item) => item.attr)).toEqual(["displayName", "email"]);
    const revoked = await checked(async (w) => { await update(w, dev, { revoked: true }); });
    expect(revoked.result.failures).toMatchObject([{ kind: "DEVELOPER", attr: "revoked" }]);
  });

  it("judges damage markers that arrive as NEW attributes: a merged or unlinked sign-in record, an installation GitHub no longer calls active, a Linear connection that is not connected", async () => {
    const dev = { pk: `DEVELOPER#${P1}`, sk: "META" };
    const merged = await checked(async (w) => { await update(w, dev, { mergedInto: P2 }); });
    expect(merged.result.failures).toMatchObject([{ kind: "DEVELOPER", attr: "mergedInto", problem: "attribute appeared" }]);
    const unlinked = await checked(async (w) => { await update(w, dev, { unlinkedAt: "2026-11-06T00:00:00.000Z", unlinkedFrom: P2, companyless: true }); });
    expect(unlinked.result.pass).toBe(true);
    expect(unlinked.result.changedByAPerson.map((item) => item.attr)).toEqual(["companyless", "unlinkedAt", "unlinkedFrom"]);
    // a binding written before GitHub's webhooks had no `state` (absent reads as active)
    const bare = async (w: World) => { const row = { ...(await w.state.get(GITHUB_BINDING))! } as Record<string, unknown>; delete row["state"]; delete row["stateAt"]; await w.state.put({ item: row as StoredDocument }); };
    const uninstalled = await checked(async (w) => { await bare(w); }, async (w) => { await update(w, GITHUB_BINDING, { state: "uninstalled", stateAt: "2026-11-06T00:00:00.000Z" }); });
    expect(uninstalled.result.pass).toBe(true);
    expect(uninstalled.result.changedByAPerson).toMatchObject([{ kind: "GITHUB_INSTALLATION_BINDING", attr: "state" }]);
    const active = await checked(async (w) => { await bare(w); }, async (w) => { await update(w, GITHUB_BINDING, { state: "active", stateAt: "2026-11-06T00:00:00.000Z" }); });
    expect(active.result).toMatchObject({ pass: true, changedByAPerson: [] });
    const notConnected = await checked(async (w) => { const row = { ...(await w.state.get(linearConnectionKey(A)))! } as Record<string, unknown>; delete row["status"]; await w.state.put({ item: row as StoredDocument }); },
      async (w) => { await update(w, linearConnectionKey(A), { status: "disconnected" }); });
    expect(notConnected.result.failures).toMatchObject([{ kind: "LINEAR_CONNECTION", attr: "status", problem: "attribute appeared" }]);
  });

  it("lets a Linear token refresh write refreshedAt, reports a reconnect (connectedAt, connectedBy), and passes a project re-registered without the older catalog attributes", async () => {
    const refresh = await checked(async (w) => { await update(w, linearConnectionKey(A), { refreshedAt: "2026-11-07T00:00:00.000Z" }); });
    expect(refresh.result).toMatchObject({ pass: true, changedByAPerson: [] });
    const withRefresh = await checked(async (w) => { await update(w, linearConnectionKey(A), { refreshedAt: "2026-11-07T00:00:00.000Z" }); }, async (w) => { await update(w, linearConnectionKey(A), { refreshedAt: "2026-11-08T00:00:00.000Z", sealedAccess: "NEW", version: 5 }); });
    expect(withRefresh.result).toMatchObject({ pass: true, moved: 3, changedByAPerson: [] });
    const reconnect = await checked(async (w) => { await update(w, linearConnectionKey(A), { connectedAt: "2026-11-08T00:00:00.000Z", connectedBy: P2 }); });
    expect(reconnect.result.pass).toBe(true);
    expect(reconnect.result.changedByAPerson.map((item) => item.attr)).toEqual(["connectedAt", "connectedBy"]);
    const reregistered = await checked(async (w) => {
      const key = orgProjectCatalogKey(A, "web");
      const row = { ...(await w.state.get(key))! } as Record<string, unknown>;
      for (const attr of ["name", "companyId", "firstRegisteredAt"]) delete row[attr];
      await w.state.put({ item: row as StoredDocument });
    });
    expect(reregistered.result).toMatchObject({ pass: true, moved: 3 });
    // only a removal passes: a changed value fails, a changed company above all
    const swapped = await checked(async (w) => { await update(w, orgProjectCatalogKey(A, "web"), { companyId: "org_cccccccccccccccccccc", name: "renamed", firstRegisteredAt: "2026-12-01T00:00:00.000Z" }); });
    expect(swapped.result.failures.map((item) => item.attr)).toEqual(["companyId", "firstRegisteredAt", "name"]);
  });

  it("reports a Slack reconnect (connectedAt, connectedBy, bot and team name) and fails a workspace that is no longer connected", async () => {
    const key = { pk: `ORG#${A}#SLACK_INSTALL`, sk: "WORKSPACE" };
    const reconnect = await checked(async (w) => { await update(w, key, { connectedAt: "2026-11-08T00:00:00.000Z", connectedBy: P2, botUserId: "U0BOT00002", installerSlackUserId: "U0123456789", teamName: "Renamed" }); });
    expect(reconnect.result.pass).toBe(true);
    expect(reconnect.result.changedByAPerson.map((item) => item.attr)).toEqual(["botUserId", "connectedAt", "connectedBy", "teamName"]);
    const gone = await checked(async (w) => { await update(w, key, { status: "disconnected", disconnectedAt: "2026-11-09T00:00:00.000Z", disconnectedBy: "slack" }); });
    expect(gone.result.failures).toMatchObject([{ kind: "SLACK_COMPANY_INSTALL", attr: "status", problem: "attribute changed" }]);
  });

  it("enforces the region the baseline was taken in, and never lets --out be the baseline's own directory", async () => {
    const w = await world();
    const baseline = out();
    await runExport(w.connections, { ...w.options, out: baseline });
    await expect(runCheck(w.connections, { ...w.options, region: "eu-west-1", against: baseline })).rejects.toThrow(/region us-east-1/);
    await expect(runCheck(w.connections, { ...w.options, against: baseline, out: baseline, force: true })).rejects.toThrow(/baseline's own directory/);
    await expect(runCheck(w.connections, { ...w.options, against: baseline, out: join(baseline, "."), force: true })).rejects.toThrow(/baseline's own directory/);
    // the same directory reached through a symbolic link, or through the same files' device and inode
    const link = join(out(), "link");
    symlinkSync(baseline, link);
    await expect(runCheck(w.connections, { ...w.options, against: baseline, out: link, force: true })).rejects.toThrow(/baseline's own directory/);
    expect(sameDirectory(baseline, link)).toBe(true);
    expect(sameDirectory(baseline, out())).toBe(false);
    expect(sameDirectory(baseline, join(baseline, "not-there"))).toBe(false);
    expect((await runCheck(w.connections, { ...w.options, against: baseline })).result.pass).toBe(true);
  });

  it("reports a removed member (revokedAt, revokedBy, updatedBy) and a project archived and restored, never silently", async () => {
    const removed = await checked(async (w) => { await update(w, membershipKey(P1), { revokedAt: "2026-11-06T00:00:00.000Z", revokedBy: P1, updatedBy: P1 }); });
    expect(removed.result.pass).toBe(true);
    expect(removed.result.moved).toBe(0);
    // a removal marks the row with attributes that did not exist before: they are judged when they appear
    expect(removed.result.changedByAPerson.map((item) => [item.attr, item.problem])).toEqual([["revokedAt", "attribute appeared (changed by a person)"], ["revokedBy", "attribute appeared (changed by a person)"]]);
    const again = await (async () => {
      const w = await world();
      await update(w, membershipKey(P1), { revokedAt: "2026-11-06T00:00:00.000Z", revokedBy: P1, updatedBy: P1 });
      const baseline = out();
      await runExport(w.connections, { ...w.options, out: baseline });
      await update(w, membershipKey(P1), { revokedAt: "2026-11-07T00:00:00.000Z", revokedBy: P2, updatedBy: P2 });
      return (await runCheck(w.connections, { ...w.options, against: baseline })).result;
    })();
    expect(again.pass).toBe(true);
    expect(again.changedByAPerson.map((item) => item.attr)).toEqual(["revokedAt", "revokedBy", "updatedBy"]);
    const meta = { pk: `ORG#${A}#PROJECT#web`, sk: "META" };
    const archived = await checked(async (w) => { await update(w, meta, { status: "archived", lifecycleRevision: 2, lifecycleChangedAt: "2026-11-06T00:00:00.000Z", lifecycleChangedBy: P1 }); });
    expect(archived.result.pass).toBe(true);
    expect(archived.result.changedByAPerson.map((item) => item.attr)).toEqual(["status"]);
  });

  it("lets a re-link of the same project by someone else change who updated a channel binding, silently", async () => {
    const key = slackBindingKey(A, "T0123456789", "C0123456789");
    const relink = await checked(async (w) => { await update(w, key, { updatedBy: P2 }); });
    expect(relink.result).toMatchObject({ pass: true, moved: 1, changedByAPerson: [] });
  });

  it("lets a setup candidate (candidate: true above the catalog's latest revision) vanish or change, and holds an approved revision fixed", async () => {
    const candidate = { pk: `ORG#${A}#PROJECT#web`, sk: "REV#000000000004" };
    const rejected = await checked(async (w) => { await w.state.delete({ key: candidate }); });
    expect(rejected.result).toMatchObject({ pass: true, failures: [], moved: 1 });
    const reproposed = await checked(async (w) => { await update(w, candidate, { definition: { name: "web", revision: 4, repos: ["example/web"], setup: "npm install" } }); });
    expect(reproposed.result).toMatchObject({ pass: true, moved: 1 });
    // after approval the catalog points at it and it is immutable (the flag stays on the row)
    const approved = await checked(async (w) => {
      await update(w, orgProjectCatalogKey(A, "web"), { latestRevision: 4 });
    });
    expect(approved.result.pass).toBe(true);
    const w = await world();
    await update(w, orgProjectCatalogKey(A, "web"), { latestRevision: 4 });
    const baseline = out();
    await runExport(w.connections, { ...w.options, out: baseline });
    await update(w, candidate, { definition: { name: "web", revision: 4, repos: ["example/other"] } });
    expect((await runCheck(w.connections, { ...w.options, against: baseline })).result.failures).toMatchObject([{ kind: "PROJECT", attr: "definition" }]);
    await w.state.delete({ key: candidate });
    expect((await runCheck(w.connections, { ...w.options, against: baseline })).result.failures).toMatchObject([{ kind: "PROJECT", problem: "row deleted" }]);
  });

  it("reports an edit of Cloud's settings, AI choice and spend limits, and fails when one of those rows is gone", async () => {
    const pk = `COMPANY#${A}`;
    const putCloud = async (w: World, sk: string, values: Record<string, unknown>) => { await w.cloud.put({ item: { ...(await w.cloud.get({ pk, sk }))!, ...values } as StoredDocument }); };
    const edited = await checked(async (w) => {
      await putCloud(w, "SETTINGS", { version: 3, updatedAt: "2026-11-09T00:00:00.000Z", settings: { budgets: { companyMonthlyUsdMicros: 200_000_000 }, rules: "be careful" } });
      await putCloud(w, "SPEND_LIMIT#PROJECT#web", { monthlyUsdMicros: 7_000_000, version: 2 });
      await putCloud(w, "AGENT_AI", { source: "own", version: 2 });
    });
    expect(edited.result.pass).toBe(true);
    expect(edited.result.changedByAPerson.length).toBeGreaterThanOrEqual(5);
    for (const sk of ["SETTINGS", "SPEND_LIMIT#PROJECT#web", "PROFILE"]) {
      const gone = await checked(async (w) => { await w.cloud.delete({ key: { pk, sk } }); });
      expect(gone.result.failures, sk).toMatchObject([{ table: "companies", problem: "row deleted" }]);
    }
  });

  it("fails when a product key record loses an attribute, though an edit of it is only reported", async () => {
    const doc = { pk: `CO#${JSON.stringify([ISSUER, A])}`, sk: "doc#company" };
    const lost = await checked(async (w) => {
      const row = { ...(await w.productKeys.get(doc))! } as Record<string, unknown>;
      delete row["f_sources"];
      await w.productKeys.put({ item: row as StoredDocument });
    });
    expect(lost.result.failures).toMatchObject([{ kind: "PRODUCT_KEY_DOC", attr: "f_sources", problem: "attribute removed" }]);
  });

  it("takes the options that decide what is exported from the baseline when the check run leaves them out, and refuses a baseline of another company", async () => {
    const w = await world();
    await w.state.put({ item: { pk: "WORKSPACE#w1", sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", companyId: A } });
    const baseline = out();
    await runExport(w.connections, { ...w.options, out: baseline, workspaceIds: ["w1"] });
    const bare = { company: A, profile: "p", region: "us-east-1", force: false, stack: "x", connectorPrefix: "agentx/connectors/", extraSecrets: [], workspaceIds: [], kmsKeyIds: [], against: baseline };
    expect((await runCheck(w.connections, bare)).result.pass).toBe(true);
    await w.state.delete({ key: { pk: "WORKSPACE#w1", sk: "META" } });
    expect((await runCheck(w.connections, bare)).result.failures).toMatchObject([{ kind: "WORKSPACE_COMPANY_POINTER", problem: "row deleted" }]);
    await expect(runCheck(w.connections, { ...bare, company: "org_cccccccccccccccccccc" })).rejects.toThrow(/another company/);
  });

  it("lets a project catalog move to a newer revision and fails one that goes back", async () => {
    const key = orgProjectCatalogKey(A, "web");
    expect((await checked(async (w) => { await update(w, key, { latestRevision: 4 }); })).result.pass).toBe(true);
    expect((await checked(async (w) => { await update(w, key, { latestRevision: 2 }); })).result.failures).toMatchObject([{ kind: "PROJECT_CATALOG", attr: "latestRevision" }]);
  });

  it("checks secrets by describe: a missing, deleted or re-keyed secret fails; a new version is reported", async () => {
    const gone = await checked((w) => { w.secrets.present.delete(SLACK_SECRET); });
    expect(gone.result.failures).toEqual([{ table: "secret", pk: SLACK_SECRET, sk: "", kind: "SECRET", problem: "secret missing" }]);
    const deleted = await checked((w) => { w.secrets.present.set(LINEAR_SECRET, { versions: { l1: ["AWSCURRENT"] }, kmsKeyId: "key-1", lastChangedDate: new Date("2026-10-02T00:00:00Z"), deletedDate: new Date("2026-11-20T00:00:00Z") }); });
    expect(deleted.result.failures).toMatchObject([{ problem: "secret scheduled for deletion" }]);
    const rekeyed = await checked((w) => { w.secrets.present.set(LINEAR_SECRET, { versions: { l1: ["AWSCURRENT"] }, kmsKeyId: "key-2", lastChangedDate: new Date("2026-10-02T00:00:00Z") }); });
    expect(rekeyed.result.failures).toMatchObject([{ problem: "secret key changed", attr: "kmsKeyId" }]);
    const newer = await checked((w) => { w.secrets.present.set(SLACK_SECRET, { versions: { v1: ["AWSPREVIOUS"], v2: ["AWSCURRENT"] }, kmsKeyId: "key-1", lastChangedDate: new Date("2026-11-05T00:00:00Z") }); });
    expect(newer.result.pass).toBe(true);
    expect(newer.result.changedByAPerson).toMatchObject([{ kind: "SECRET", problem: "secret has a new version" }]);
  });

  it("fails when a project's Slack channel link is deleted or points at another project", async () => {
    const team = "T0123456789";
    const deleted = await checked(async (w) => { await w.state.delete({ key: slackBindingKey(A, team, "C0123456789") }); });
    expect(deleted.result.failures).toMatchObject([{ kind: "SLACK_CHANNEL_BINDING", problem: "row deleted", sk: "CHANNEL#C0123456789" }]);
    const moved = await checked(async (w) => { await update(w, slackBindingKey(A, team, "C0123456789"), { projectName: "api" }); });
    expect(moved.result.failures).toMatchObject([{ kind: "SLACK_CHANNEL_BINDING", attr: "projectName" }]);
  });

  it("lets a project's setup check change (it is being cleaned out later) and nothing else on the project's own record", async () => {
    const meta = { pk: `ORG#${A}#PROJECT#web`, sk: "META" };
    const setup = await checked(async (w) => { await update(w, meta, { setupCheck: { state: "failed", workspaceId: "w2" } }); });
    expect(setup.result).toMatchObject({ pass: true, moved: 1 });
    const removed = await checked(async (w) => {
      const row = { ...(await w.state.get(meta))! } as Record<string, unknown>;
      delete row["setupCheck"];
      await w.state.put({ item: row as StoredDocument });
    });
    expect(removed.result.pass).toBe(true);
    const identity = await checked(async (w) => { await update(w, meta, { incarnationRevision: 2 }); });
    expect(identity.result.failures).toMatchObject([{ kind: "PROJECT_META", attr: "incarnationRevision" }]);
    const revision = await checked(async (w) => { await update(w, { pk: `ORG#${A}#PROJECT#web`, sk: "REV#000000000002" }, { candidate: true }); });
    expect(revision.result.pass).toBe(true); // a new attribute passes
    const changed = await checked(async (w) => { await update(w, { pk: `ORG#${A}#PROJECT#web`, sk: "REV#000000000002" }, { definition: { name: "web", repos: ["example/other"] } }); });
    expect(changed.result.failures).toMatchObject([{ kind: "PROJECT", attr: "definition" }]);
  });

  it("checks product keys: the company's key record and a current key row must stay; rotation and removal by a person are reported; the sealed key must not change", async () => {
    const pk = `CO#${JSON.stringify([ISSUER, A])}`;
    const doc = { pk, sk: "doc#company" }, current = { pk, sk: "key#company#src1#v1" }, previous = { pk, sk: "key#company#src1#v0" };
    const set = async (w: World, key: { pk: string; sk: string }, values: Record<string, unknown>) => { await w.productKeys.put({ item: { ...(await w.productKeys.get(key))!, ...values } as StoredDocument }); };
    expect((await checked(() => undefined)).result.checked).toBeGreaterThan(40);
    const noDoc = await checked(async (w) => { await w.productKeys.delete({ key: doc }); });
    expect(noDoc.result.failures).toMatchObject([{ table: "product-keys", kind: "PRODUCT_KEY_DOC", problem: "row deleted" }]);
    const edited = await checked(async (w) => { await set(w, doc, { v: 4, f_revision: 4 }); });
    expect(edited.result.pass).toBe(true);
    expect(edited.result.changedByAPerson.map((item) => item.attr)).toEqual(["f_revision", "v"]);
    const lost = await checked(async (w) => { await w.productKeys.delete({ key: current }); });
    expect(lost.result.failures).toMatchObject([{ kind: "PRODUCT_KEY", problem: "row deleted", sk: "key#company#src1#v1" }]);
    const purged = await checked(async (w) => { await w.productKeys.delete({ key: previous }); });
    expect(purged.result.pass).toBe(true); // an older version leaving by its time-to-live is normal
    const rotated = await checked(async (w) => { await set(w, current, { v: 2, f_stage: "AWSPREVIOUS", f_purgeAfter: 1_900_000_000, expiresAt: 1_900_000_000 }); });
    expect(rotated.result.pass).toBe(true);
    expect(rotated.result.changedByAPerson.length).toBeGreaterThan(0);
    const swapped = await checked(async (w) => { await set(w, current, { f_sealed: "A-DIFFERENT-SEALED-VALUE" }); });
    expect(swapped.result.failures).toMatchObject([{ kind: "PRODUCT_KEY", attr: "f_sealed" }]);
    const rest = await checked(async (w) => { await w.productKeys.put({ item: { pk, sk: "key#company#src2#v1", v: 1, f_stage: "AWSCURRENT", f_sealed: "X" } }); });
    expect(rest.result.pass).toBe(true);
  });

  it("checks the KMS key: it must stay enabled, keep rotation on and not be scheduled for deletion", async () => {
    const meta = (w: World) => w.kms.keys.get(KMS_KEY)!;
    expect((await checked(() => undefined)).result.pass).toBe(true);
    const gone = await checked((w) => { w.kms.keys.delete(KMS_KEY); });
    expect(gone.result.failures).toEqual([{ table: "kms", pk: KMS_KEY, sk: "", kind: "KMS_KEY", problem: "key missing" }]);
    const disabled = await checked((w) => { meta(w).KeyMetadata["KeyState"] = "Disabled"; meta(w).KeyMetadata["Enabled"] = false; });
    expect(disabled.result.failures).toMatchObject([{ problem: "key state changed", attr: "keyState" }, { problem: "key state changed", attr: "enabled" }]);
    const pending = await checked((w) => { meta(w).KeyMetadata["KeyState"] = "PendingDeletion"; meta(w).KeyMetadata["Enabled"] = false; meta(w).KeyMetadata["DeletionDate"] = 1_800_000_000; });
    expect(pending.result.pass).toBe(false);
    const rotation = await checked((w) => { meta(w).rotation = false; });
    expect(rotation.result.failures).toMatchObject([{ problem: "key rotation turned off", attr: "rotationEnabled" }]);
    const on = await checked(async (w) => { meta(w).rotation = true; });
    expect(on.result.pass).toBe(true);
  });

  it("refuses a stored export that no longer matches its manifest (an edited or cut file is not a baseline)", async () => {
    const w = await world();
    const baseline = out();
    await runExport(w.connections, { ...w.options, out: baseline });
    expect(() => loadExport(baseline)).not.toThrow();
    const file = join(baseline, FILES.state);
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, `${lines.slice(1).join("\n")}\n`);
    expect(() => loadExport(baseline)).toThrow(/does not match its manifest/);
    writeFileSync(file, `${lines.join("\n").replace(/"role":"owner"/u, '"role":"member"')}\n`);
    expect(() => loadExport(baseline)).toThrow(/does not match its manifest/);
  });

  it("can keep the new export (--out) and nothing is written without it", async () => {
    const w = await world();
    const baseline = out();
    await runExport(w.connections, { ...w.options, out: baseline });
    const next = out();
    const { result } = await runCheck(w.connections, { ...w.options, against: baseline, out: next });
    expect(result.pass).toBe(true);
    expect(readFileSync(join(next, FILES.manifest), "utf8")).toContain("exportSha256");
  });

  it("keeps every allow-listed attribute named with the record types it applies to", () => {
    // the review list: a rule with no record type applies to every type (updatedBy is listed again for the channel bindings, where it moves silently)
    expect(ATTRIBUTE_RULES.filter((rule) => rule.kinds === undefined).map((rule) => rule.attr).sort()).toEqual(["revokedAt", "revokedBy", "role", "updatedAt", "updatedBy"]);
  });
});
