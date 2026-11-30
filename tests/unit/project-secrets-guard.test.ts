// SECRETS slice 1, source guards: a project secret's value has ONE reader and ONE door out. A new caller of either must be added here on purpose (and reviewed), not by accident.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sources = (): string[] => execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "packages"], { encoding: "utf8" }).split("\n").filter((file) => /^packages\/[^/]+\/src\/.*\.ts$/u.test(file) && !file.endsWith(".d.ts"));
const filesWith = (needle: RegExp): string[] => sources().filter((file) => needle.test(readFileSync(file, "utf8"))).sort();

describe("who touches a project secret's value", () => {
  it("builds the secret's store name in the contract, the store's reader, the control and the project's erase only", () => {
    expect(filesWith(/projectSecretStoreName/u)).toEqual([
      "packages/broker/src/core/project-secrets/control.ts", "packages/broker/src/core/project-secrets/erase.ts", "packages/broker/src/core/project-secrets/store.ts", "packages/contracts/src/project-secrets.ts",
    ]);
  });

  it("builds the reader in the store and hands it to the flow in the engine root only", () => {
    expect(filesWith(/projectSecretReader/u)).toEqual(["packages/broker/src/aws/core-engine-root.ts", "packages/broker/src/core/project-secrets/store.ts"]);
  });

  it("reads a value through the flow's `projectSecrets.read` in the worker exchange only", () => {
    expect(filesWith(/projectSecrets\??\.read|context\.read\(/u)).toEqual(["packages/broker/src/core/project-secrets/exchange.ts"]);
  });

  it("answers a value (the answer schema) from the exchange route alone, and the worker's provider alone parses it", () => {
    expect(filesWith(/ProjectSecretsAnswerSchema/u)).toEqual(["packages/contracts/src/project-secrets.ts", "packages/worker/src/project-secrets.ts"]);
  });

  it("puts a secret in a command's environment in the worker's injection wrapper only (the one place that also redacts)", () => {
    expect(filesWith(/\bcommand\.secretNames\b|secretNames: _names/u).filter((file) => file.startsWith("packages/worker/"))).toEqual(["packages/worker/src/project-secrets.ts"]);
  });

  it("has no route that reads one name's value (the route table holds no GET on a secret's name)", () => {
    const routes = readFileSync("packages/code-api/src/routes.ts", "utf8");
    expect(routes).not.toMatch(/method: "GET", path: "\/v1\/dev\/projects\/\{project\}\/secrets\/\{name\}"/u);
  });
});
