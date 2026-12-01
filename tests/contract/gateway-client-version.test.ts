// The release guard compares gateway-client versions, so a version has to move with the package's source: packages/gateway-client/versions.json lists every version with the
// hash of the source it was cut from (scripts/gateway-client-version.ts), and this test fails when the source and the newest line disagree. Fix: bump "version" in the package
// manifest and add the printed line.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_PACKAGE, gatewayClientSourceHash, main, packageVersion, readLedger } from "../../scripts/gateway-client-version.js";
import { compareGatewayClientVersions } from "../../packages/gateway-client/src/release-guard.js";

const root = resolve(".");
const scratch = mkdtempSync(join(tmpdir(), "gateway-client-version-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A copy of the package folder (and nothing else) in a scratch tree, to change a byte of without touching the checkout. */
function copyOfPackage(name: string): string {
  const tree = join(scratch, name);
  mkdirSync(join(tree, "packages"), { recursive: true });
  cpSync(join(root, GATEWAY_CLIENT_PACKAGE), join(tree, GATEWAY_CLIENT_PACKAGE), { recursive: true, filter: (path) => !/(^|\/)(dist|node_modules|[^/]*\.tsbuildinfo)(\/|$)/u.test(path) });
  return tree;
}

describe("the gateway client version ledger", () => {
  const ledger = readLedger(root);
  const versions = Object.keys(ledger);

  it("names the package's version and the hash of its current source, so the source cannot change without a new version", () => {
    expect(versions.at(-1), "the newest ledger line is the package version").toBe(packageVersion(root));
    expect(ledger[packageVersion(root)], `the package source changed: bump "version" in ${GATEWAY_CLIENT_PACKAGE}/package.json and add "<new version>": "${gatewayClientSourceHash(root)}" to ${GATEWAY_CLIENT_PACKAGE}/versions.json`).toBe(gatewayClientSourceHash(root));
  });

  it("lists strictly increasing x.y.z versions, each cut from a different source", () => {
    for (const [index, version] of versions.entries()) {
      if (index > 0) expect(compareGatewayClientVersions(version, versions[index - 1]!), `${version} after ${versions[index - 1]}`).toBeGreaterThan(0);
    }
    for (const version of versions) expect(ledger[version]).toMatch(/^[0-9a-f]{64}$/u);
    expect(new Set(Object.values(ledger)).size).toBe(versions.length);
  });

  it("sees a changed byte in the source, the contract file, the manifest and the exports, but not a version bump alone", () => {
    const base = gatewayClientSourceHash(root);
    const tree = copyOfPackage("mutated");
    expect(gatewayClientSourceHash(tree)).toBe(base);
    const edits: Array<[string, (text: string) => string]> = [
      ["src/product-keys.ts", (text) => `${text}\n`],
      ["contracts/model-gateway-token.v1.json", (text) => text.replace('"required": true', '"required": false')],
      ["package.json", (text) => text.replace('"sideEffects": false', '"sideEffects": true')],
      ["tsconfig.json", (text) => text.replace('"src/**/*.ts"', '"src/*.ts"')],
    ];
    for (const [file, edit] of edits) {
      const path = join(tree, GATEWAY_CLIENT_PACKAGE, file);
      const original = readFileSync(path, "utf8");
      const changed = edit(original);
      expect(changed, file).not.toBe(original);
      writeFileSync(path, changed);
      expect(gatewayClientSourceHash(tree), file).not.toBe(base);
      writeFileSync(path, original);
    }
    const manifest = join(tree, GATEWAY_CLIENT_PACKAGE, "package.json");
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/"version": "[^"]+"/u, '"version": "9.9.9"'));
    expect(gatewayClientSourceHash(tree)).toBe(base);
  });

  it("has a command that prints the hash and the line to add", () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { expect(main(root)).toBe(0); } finally { console.log = log; }
    expect(lines.join("\n")).toContain(gatewayClientSourceHash(root));
  });
});
