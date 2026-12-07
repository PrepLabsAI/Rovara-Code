import { SetupOutcomeSchema, setupLeftOutLines } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { detectedInstallLineOf, stepsOfInstallLines } from "../../packages/broker/src/core/environment/detected-install.js";

const scan = (text: string, file: string, kind = "scan", detector = "node") => ({ text, source: { kind, detector, file } }) as never;

describe("the install line of a repository with no lockfile does not write one", () => {
  it("npm and pnpm lines read from package.json alone get the option that stops the lockfile", () => {
    expect(detectedInstallLineOf(scan("npm install", "package.json"))).toBe("npm install --no-package-lock");
    expect(detectedInstallLineOf(scan("cd web && npm install", "web/package.json"))).toBe("cd web && npm install --no-package-lock");
  });

  it("an npm workspace member keeps its plain install when the scan found a lockfile in the repository", () => {
    const root = scan("npm ci", "package-lock.json");
    const member = scan("cd packages/web && npm install", "packages/web/package.json");
    expect(detectedInstallLineOf(member, [root, member])).toBe("cd packages/web && npm install");
    expect(detectedInstallLineOf(member, [member])).toBe("cd packages/web && npm install --no-package-lock");
  });

  it("a frozen install (a repository with a lockfile), a CI line, a yarn line and a person's line are untouched", () => {
    expect(detectedInstallLineOf(scan("npm ci", "package-lock.json"))).toBe("npm ci");
    expect(detectedInstallLineOf(scan("pnpm install --frozen-lockfile", "pnpm-lock.yaml"))).toBe("pnpm install --frozen-lockfile");
    expect(detectedInstallLineOf(scan("yarn install", "package.json"))).toBe("yarn install");
    expect(detectedInstallLineOf(scan("npm install", ".github/workflows/ci.yml", "ci"))).toBe("npm install");
    expect(detectedInstallLineOf({ text: "npm install", source: { kind: "person" } } as never)).toBe("npm install");
  });

  it("the steps the preparation runs carry the option", () => {
    const steps = stepsOfInstallLines([detectedInstallLineOf(scan("npm install", "package.json"))], "repo/orders");
    expect(JSON.stringify(steps)).toContain("--no-package-lock");
  });

  it("the outcome carries what setup left, shows at most five names then a count, and an unreadable value is dropped, never an unreadable outcome", () => {
    const row = { repo: "orders", created: ["a.lock", "b.lock", "c.lock", "d.lock", "e.lock"], createdCount: 8, rewritten: 2, removed: 0, overflow: 3 };
    const lines = setupLeftOutLines([row]).join("\n");
    expect(lines).toContain("Setup in orders created a.lock, b.lock, c.lock, d.lock, e.lock and 3 more. A lockfile among them is left out of this change unless the task asks for it, even if the change edits it, and any other file is left out unless the change edits it, and checks ran with them present.");
    expect(lines).toContain("Setup changed 2 tracked files in orders; this pull request keeps the repository's own versions unless the change edits them.");
    expect(lines).toContain("3 of them may be in this pull request");
    expect(setupLeftOutLines([{ repo: "orders", created: ["generated/client.ts"], createdCount: 1, rewritten: 0, removed: 0 }]).join(" ")).toContain("It is left out of this change unless the change edits it");
    expect(SetupOutcomeSchema.parse({ setup: "ok", installLeftOut: [row] }).installLeftOut).toHaveLength(1);
    expect(SetupOutcomeSchema.parse({ setup: "ok", installLeftOut: [{ repo: "bad name\nwith newline" }] }).installLeftOut).toBeUndefined();
  });
});
