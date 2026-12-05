// Code API 1.30: the Slack, Linear and GitHub status reads share `reapprove`, `missing` and `reapproveUrl`; GitHub's come from one list of what the App needs, compared with what each installation holds.
import { describe, expect, it } from "vitest";
import { GITHUB_APP_PERMISSIONS, githubGrantedPermissions, githubInstallationSettingsUrl, githubPermissionGaps, githubReapproveNotice } from "@agentx/contracts";
import { COMPANY_GITHUB_EXAMPLE, COMPANY_LINEAR_EXAMPLE, COMPANY_SLACK_EXAMPLE, CompanyGithubReadSchema, CompanyLinearReadSchema, CompanySlackReadSchema, ROUTES } from "@preplabsai/rovara-code-api";
import { githubAppManifest } from "../../packages/cli/src/init/github-app.js";

const FULL = { contents: "write", pull_requests: "write", issues: "write", metadata: "read", checks: "write" };

describe("what GitHub's App needs", () => {
  it("is one list: the App's manifest asks for exactly it", () => {
    expect(githubAppManifest({ appName: "rovara-x", redirectUrl: "https://x.example/cb", webhookUrl: "https://x.example/hook" }).default_permissions).toEqual(GITHUB_APP_PERMISSIONS);
    expect(GITHUB_APP_PERMISSIONS).toEqual(FULL);
  });
  it("finds nothing missing when every permission is held at the level needed or higher", () => {
    expect(githubPermissionGaps(FULL)).toEqual({ missing: [], purposes: [] });
    expect(githubPermissionGaps({ ...FULL, contents: "admin", metadata: "write", extra: "read" })).toEqual({ missing: [], purposes: [] });
  });
  it("names each missing permission as 'Name: level' in the App's own order, a lower level and an absent one alike", () => {
    expect(githubPermissionGaps({ contents: "read", metadata: "read", issues: "write" })).toEqual({
      missing: ["Contents: Read and write", "Pull requests: Read and write", "Checks: Read and write"],
      purposes: ["read and change your code", "open and update pull requests", "report check results"] });
    expect(githubPermissionGaps({})?.missing).toEqual(["Contents: Read and write", "Pull requests: Read and write", "Issues: Read and write", "Metadata: Read-only", "Checks: Read and write"]);
  });
  it("says nothing when the installation's permissions were never recorded", () => {
    expect(githubPermissionGaps(undefined)).toBeUndefined();
  });
  it("reads GitHub's permissions tolerantly: only names and the three levels, none when nothing is readable", () => {
    expect(githubGrantedPermissions({ ...FULL, "Bad Name": "write", actions: "owner" })).toEqual(FULL);
    // An unreadable entry for a permission the App needs makes the whole answer unknown (it is never read as "missing").
    expect(githubGrantedPermissions({ ...FULL, checks: 3 })).toBeUndefined();
    for (const raw of [undefined, null, "write", ["contents"], {}, { contents: "owner" }]) expect(githubGrantedPermissions(raw)).toBeUndefined();
  });
  it("says it in one plain sentence, and points at the installation's own GitHub page", () => {
    const gaps = githubPermissionGaps({ ...FULL, issues: "read", pull_requests: "read", checks: "read" })!;
    expect(githubReapproveNotice(gaps, "Organization")).toBe("GitHub needs new permissions so Rovara can open and update pull requests, comment on issues and report check results. A GitHub org owner approves them in GitHub.");
    expect(githubReapproveNotice({ missing: ["Issues: Read and write"], purposes: ["comment on issues"] }, "User")).toBe("GitHub needs new permissions so Rovara can comment on issues. The owner of the GitHub account approves them in GitHub.");
    expect(githubInstallationSettingsUrl(101, "acme corp", "Organization")).toBe("https://github.com/organizations/acme%20corp/settings/installations/101");
    expect(githubInstallationSettingsUrl(7, "alice", "User")).toBe("https://github.com/settings/installations/7");
    expect(githubInstallationSettingsUrl(7, "alice", undefined)).toBe("https://github.com/settings/installations/7");
  });
});

describe("the three status reads' contract", () => {
  const row = (id: string) => ROUTES.find((route) => route.id === id);
  it("each read names itself, carries its schema and an example that reads", () => {
    for (const [id, path, schema, example] of [["company.github.read", "/v1/dev/company/github", CompanyGithubReadSchema, COMPANY_GITHUB_EXAMPLE], ["company.slack.read", "/v1/dev/company/slack", CompanySlackReadSchema, COMPANY_SLACK_EXAMPLE],
      ["company.linear.read", "/v1/dev/company/linear", CompanyLinearReadSchema, COMPANY_LINEAR_EXAMPLE]] as const) {
      expect(row(id)).toMatchObject({ method: "GET", path, requires: "full", response: schema, example: { response: example } });
      expect(schema.safeParse(example).success).toBe(true);
    }
  });
  it("GitHub's reapproveUrl is required whenever its reapprove is set, at the top and on each installation", () => {
    expect(CompanyGithubReadSchema.safeParse({ ...COMPANY_GITHUB_EXAMPLE, reapproveUrl: undefined }).success).toBe(false);
    expect(CompanyGithubReadSchema.safeParse({ ...COMPANY_GITHUB_EXAMPLE, installations: [{ ...COMPANY_GITHUB_EXAMPLE.installations[0]!, reapproveUrl: undefined }] }).success).toBe(false);
    expect(CompanyGithubReadSchema.safeParse({ installations: [{ accountLogin: "acme", status: "active" }] }).success).toBe(true);
  });
  it("Slack and Linear may say reapprove without a URL; every member is optional and read tolerantly", () => {
    expect(CompanySlackReadSchema.parse({ workspace: { teamId: "T0X", reapprove: "x", missing: ["a"], later: 1 } })).toMatchObject({ workspace: { reapprove: "x", missing: ["a"], later: 1 } });
    expect(CompanySlackReadSchema.parse({ workspace: null })).toEqual({ workspace: null });
    expect(CompanyLinearReadSchema.parse({ status: "connected", reapprove: 4, missing: "not a list", reapproveUrl: 4 })).toEqual({ status: "connected" });
    expect(CompanyGithubReadSchema.parse({ installations: [{ accountLogin: "acme", installationId: "no", missing: [1] }] }).installations[0]).toEqual({ accountLogin: "acme" });
  });
});
