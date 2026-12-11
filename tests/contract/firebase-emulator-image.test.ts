import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIREBASE_TOOLS_CLI } from "../../packages/verifier/src/hosted-auth/firebase/firebase-emulator-process.js";

// Lane R3-11: the executor image carries the official Firebase Auth emulator for the hosted-auth stand-in. Nothing is fetched when a run starts, so everything it needs is read from the Dockerfile and its own lockfile.
const dockerfile = readFileSync("environments/e2e-executor/Dockerfile", "utf8");
const manifest = JSON.parse(readFileSync("environments/e2e-executor/firebase-tools/package.json", "utf8")) as { dependencies: Record<string, string> };
const lock = JSON.parse(readFileSync("environments/e2e-executor/firebase-tools/package-lock.json", "utf8")) as { lockfileVersion: number; packages: Record<string, { version?: string; resolved?: string; integrity?: string; optional?: boolean; hasInstallScript?: boolean }> };
const stages = dockerfile.split(/^(?=FROM )/m).filter((stage) => stage.startsWith("FROM "));

describe("the Firebase Auth emulator in the executor image", () => {
  it("pins firebase-tools at one exact version, held equal by its manifest and its lockfile", () => {
    expect(manifest.dependencies).toEqual({ "firebase-tools": expect.stringMatching(/^\d+\.\d+\.\d+$/) as string });
    expect(lock.packages["node_modules/firebase-tools"]?.version).toBe(manifest.dependencies["firebase-tools"]);
    expect(lock.packages[""]).toMatchObject({ dependencies: { "firebase-tools": manifest.dependencies["firebase-tools"] } });
  });

  it("locks every package it installs to a registry address and an integrity hash", () => {
    const entries = Object.entries(lock.packages).filter(([path]) => path !== "");
    expect(entries.length).toBeGreaterThan(100);
    for (const [path, entry] of entries) {
      if (entry.resolved === undefined) continue; // a link or a bundled package has no address
      expect(entry.resolved.startsWith("https://registry.npmjs.org/"), path).toBe(true);
      expect(entry.integrity, path).toMatch(/^sha(256|512)-/);
    }
  });

  it("installs it in the build stage from its own lockfile with no install scripts, and copies it to the runtime stage", () => {
    expect(stages[0]).toContain("COPY environments/e2e-executor/firebase-tools/package.json environments/e2e-executor/firebase-tools/package-lock.json /opt/firebase-tools/");
    expect(stages[0]).toContain("RUN npm ci --prefix /opt/firebase-tools --ignore-scripts --omit=dev --no-audit --no-fund");
    expect(stages[1]).toContain("COPY --from=build /opt/firebase-tools /opt/firebase-tools");
    expect(dockerfile).not.toMatch(/npm (i|install) [^\n]*firebase/);
    expect(dockerfile).not.toMatch(/firebase[^\n]*\|\s*(ba)?sh/);
  });

  it("installs with no install scripts, so re2 (an optional native package that needs one) is never built: it stays optional in the lockfile and the emulator is proven to start without it", () => {
    // `--ignore-scripts` skips every package's install script, re2's among them. The Auth emulator must not need it: this holds while re2 is optional. The image CI (and `ROVARA_FIREBASE_TOOLS_DIR` in
    // `hosted-auth-firebase-real-emulator.test.ts`, which must point at an install made with `npm ci --ignore-scripts` from this lockfile) starts the emulator from that layout.
    const re2 = lock.packages["node_modules/re2"];
    if (re2 !== undefined) { expect(re2.hasInstallScript).toBe(true); expect(re2.optional).toBe(true); }
  });

  it("starts the tool from the path the image puts it at, the file its own package.json names as the command", () => {
    expect(FIREBASE_TOOLS_CLI).toBe("/opt/firebase-tools/node_modules/firebase-tools/lib/bin/firebase.js");
  });
});
