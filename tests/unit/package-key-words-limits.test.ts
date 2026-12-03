// PACKAGE-KEY-WIRING round 2 (M4): the words and members of a package-token ask can never trip the broker's limits (an older broker's `why` max is 300) or the redactor, whatever the host length or the scope names
// are. Every variant goes through the worker's ask builder, `redactText`, the broker's `RepoResultBodySchema` (the row as the new broker reads it) and a copy of the OLDER broker's ask schema (why <= 300, no package-token members).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { redactText } from "@agentx/contracts";
import { PACKAGE_KEY_WORDS_MAX, SESSION_PACKAGE_KEY_DETAILS, packageKeyWords, packageRegistryName, pendingTokenWords, storesPackageToken } from "@preplabsai/rovara-code-api";
import { RepoResultBodySchema, askOf } from "../../packages/broker/src/core/environment/session.js";
import { packageKeyAsk } from "../../packages/worker/src/package-key-files.js";

// The older broker's ask, as the worker's fallback ("without members") meets it.
const OldAsk = z.object({ kind: z.enum(["token", "secret", "address", "version", "choice"]), name: z.string().optional(), host: z.string().max(253).regex(/^[a-z0-9.-]+$/iu).optional(), why: z.string().max(300).refine((text) => redactText(text) === text).optional() }).strict();

const FAKE_KEY = ["sk", "-", "A".repeat(40)].join("");
const FAKE_GH = ["ghp", "_", "Z".repeat(36)].join("");
const hostOf = (length: number): string => { const label = "a".repeat(Math.min(length, 60)); const parts: string[] = []; while (parts.join(".").length < length) parts.push(label); return parts.join(".").slice(0, length).replace(/\.$/u, "a").replace(/^\./u, "a"); };
const SCOPE_SETS: string[][] = [
  [], ["@acme"], ["@a", "@b", "@c"], [`@${"x".repeat(63)}`, `@${"y".repeat(63)}`], Array.from({ length: 8 }, (_, index) => `@${"s".repeat(63 - 1)}${String(index)}`),
  [`@${FAKE_KEY}`], [`@${FAKE_GH.toLowerCase()}`, "@acme"], [`@${FAKE_KEY.toLowerCase()}`, `@${FAKE_GH.toLowerCase()}`, "@ok"], [`@${"0123456789abcdef".repeat(4)}`],
];

describe("a package-token ask never trips a broker limit or the redactor", () => {
  it("the words are at most 300 characters for every detail, every host length 1..253 and every scope set, and the redactor leaves them alone", () => {
    for (const detail of SESSION_PACKAGE_KEY_DETAILS) for (const scopes of SCOPE_SETS) for (let length = 1; length <= 253; length += 1) {
      const words = packageKeyWords(detail, packageRegistryName(hostOf(length)), scopes.filter((scope) => redactText(scope) === scope));
      expect(words.length, `${detail} ${String(length)} ${scopes.join(",")}`).toBeLessThanOrEqual(PACKAGE_KEY_WORDS_MAX);
    }
  });

  it("the row the worker builds (host 1..253 x scope sets x details) is read by the new broker's schema AND by the older broker's ask schema (without the new members), and the redactor changes nothing it carries", () => {
    for (const detail of SESSION_PACKAGE_KEY_DETAILS) for (const scopes of SCOPE_SETS) for (let length = 1; length <= 253; length += 1) {
      const host = hostOf(length);
      const ask = packageKeyAsk({ host, scopes, detail });
      expect(ask.why.length).toBeLessThanOrEqual(300);
      expect(redactText(ask.why)).toBe(ask.why);
      for (const scope of ask.scopes) expect(redactText(scope)).toBe(scope);
      if (ask.host !== undefined) { expect(redactText(ask.host)).toBe(ask.host); expect(ask.host.length).toBeLessThanOrEqual(253); }
      const row = { kind: "repo_result", repo: "web", commit: "a".repeat(40), startedFrom: "scan", outcome: "needs_you", reason: "needs_token", install: [], checks: [], verified: false, asks: [ask], aiCents: 0, notes: [] };
      const parsed = RepoResultBodySchema.safeParse(row);
      expect(parsed.error?.issues, `${detail} ${String(length)} ${scopes.join(",")}`).toBeUndefined();
      const { scopes: _scopes, detail: _detail, ...old } = ask;
      void _scopes; void _detail;
      expect(OldAsk.safeParse(old).success, `old ${detail} ${String(length)}`).toBe(true);
    }
  });

  it("token-shaped scope names are left out (never named, never sent) and the other scopes stay; a registry host too long to name is called \"a private registry\"", () => {
    const ask = packageKeyAsk({ host: "npm.pkg.github.com", scopes: [`@${FAKE_KEY.toLowerCase()}`, "@acme"], detail: "missing" });
    expect(ask.scopes).toEqual(["@acme"]);
    expect(ask.why).toContain("@acme (GitHub Packages)");
    expect(packageRegistryName(hostOf(200))).toBe("a private registry");
    expect(packageKeyAsk({ host: hostOf(200), scopes: ["@acme"], detail: "refused" }).why).not.toContain(hostOf(200));
  });

  it("the broker rewrites the words from its own members and drops a scope the redactor would change, so a worker that sent one still gets its row stored", () => {
    const stored = RepoResultBodySchema.parse({ kind: "repo_result", repo: "web", commit: "a".repeat(40), startedFrom: "scan", outcome: "needs_you", reason: "needs_token", install: [], checks: [], verified: false, aiCents: 0, notes: [],
      asks: [{ kind: "token", host: "npm.pkg.github.com", scopes: [`@${FAKE_KEY.toLowerCase()}`, "@acme"], detail: "missing", why: `a worker's own words with a ${FAKE_KEY} in them` }] });
    expect(stored.asks[0]!.detail).toBe("missing");
    const rewritten = askOf(stored.asks[0]!);
    expect(rewritten.scopes).toEqual(["@acme"]);
    expect(rewritten.why).toBe(packageKeyWords("missing", "GitHub Packages", ["@acme"]));
  });

  it("the three details say three different things, and a stored token that was never tried is not called refused", () => {
    const words = SESSION_PACKAGE_KEY_DETAILS.map((detail) => packageKeyWords(detail, "GitHub Packages", ["@acme"]));
    expect(new Set(words).size).toBe(3);
    expect(words[2]).not.toContain("not accepted");
    expect(words[2]).toContain("could not use the stored package token");
    expect(words[1]).toContain("not accepted");
  });

  it("the pending line and the one registry Rovara stores a token for", () => {
    expect(pendingTokenWords("npm.pkg.github.com")).toBe("Pending: package token (GitHub Packages)");
    expect(pendingTokenWords(undefined)).toBe("Pending: package token (a private registry)");
    expect([storesPackageToken("npm.pkg.github.com"), storesPackageToken("registry.npmjs.org"), storesPackageToken("npm.corp.example.com"), storesPackageToken(undefined)]).toEqual([true, true, false, false]);
    expect(pendingTokenWords("registry.npmjs.org")).toBe("Pending: package token (npmjs.com)");
    expect(packageRegistryName("registry.npmjs.org")).toBe("npmjs.com");
  });
});
