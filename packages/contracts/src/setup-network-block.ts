// HO-03 (E2E-C alarm 4): a project's dependency restore that failed because the package registry could not be REACHED (the machines' DNS firewall answers a host that is not allowed with "no such host", or the registry is
// down) is the environment's failure, not the project's code. It stops the task at setup, before any coding round, in words that name the registry.
//
// One pure reader of the stored setup outcome (the failing step's command, summary and the scrubbed end of its output). The stop is decided only for a failure that
//   1. is a setup step that did not finish (a failed test command is not a registry problem), and
//   2. says the name could not be resolved or the host could not be connected to (never an HTTP answer: a registry that answers 401, 403 or 404 was reached), and
//   3. names a package registry on that same line: a known registry host, or the package manager's own command or output with the address it tried.
// A step that fails to reach `localhost`, a database or any other address that is not a package registry is not matched: the words would be wrong.
import type { SetupOutcome } from "./setup-outcome.js";

/** The registry a restore could not reach: its name as a person says it, and the host the manager tried when the text names one. */
export interface SetupNetworkBlock { registry: string; host?: string }

/**
 * E2E-C r2 alarm 3 (HO-01): hosts a restore may try that Rovara keeps closed ON PURPOSE (`default-allow-domains.ts`: GitHub's API and upload hosts are an exit for an injected agent). Composer's `dist` downloads are api.github.com
 * zipballs; Rovara's Composer line installs from source (`--prefer-source`) instead. A stop that names one of these never tells an admin to allow it, and never calls it the package registry.
 */
export const KEPT_CLOSED_HOSTS: readonly string[] = ["api.github.com"];
/** Whether a host a restore tried is one Rovara keeps closed on purpose (`KEPT_CLOSED_HOSTS`). */
export const isKeptClosedHost = (host: string | undefined): boolean => host !== undefined && KEPT_CLOSED_HOSTS.includes(host.toLowerCase());

/** What a package manager prints when it could not resolve a name or open a connection, in the words of each ecosystem's tools. Never matches an HTTP status. */
const UNREACHABLE = new RegExp([
  "Name or service not known", "Temporary failure in name resolution", "nodename nor servname provided", "No such host is known", "no such host", "Could not resolve host", "Could not resolve hostname",
  "\\bENOTFOUND\\b", "\\bEAI_AGAIN\\b", "\\bECONNREFUSED\\b", "\\bETIMEDOUT\\b", "\\bENETUNREACH\\b", "\\bEHOSTUNREACH\\b", "UnknownHostException", "Network is unreachable",
  "Failed to establish a new connection", "failed to lookup address", "dial tcp[^\\n]{0,80}(?:i/o timeout|connection refused)", "Connection timed out", "Connection refused",
].join("|"), "iu");

/** The subset that is the NAME failing to resolve or a connection that could not open: enough to name the registry from the manager's own command when the line names no host (pip's retry lines do not). */
const NAME_FAILURE = new RegExp([
  "Name or service not known", "Temporary failure in name resolution", "nodename nor servname provided", "No such host is known", "no such host", "Could not resolve host", "Could not resolve hostname",
  "\\bEAI_AGAIN\\b", "Failed to establish a new connection", "failed to lookup address",
].join("|"), "iu");
/** An address that is this machine or a bare IP: never a package registry. */
const LOCAL_ADDRESS = /\blocalhost\b|\[::1\]|\b\d{1,3}(?:\.\d{1,3}){3}\b/iu;

interface Ecosystem {
  /** The name a person says: "NuGet", "npm". */
  name: string;
  /** Hosts (a suffix match on a dot boundary) the ecosystem's tools restore from. */
  hosts: readonly string[];
  /** The manager's own output or command, for an address that is not a known host (a company's own mirror). */
  marks: readonly RegExp[];
}

// D3 review (combine): a mark is the manager's RESTORE or INSTALL (its verb, or output only a restore prints), never just its name or a build or test verb: a `dotnet test`, `go test` or `mvn verify` whose own test could not reach a
// database must not read as the registry. A known registry host on the line still decides first, whatever the command.
const ECOSYSTEMS: readonly Ecosystem[] = [
  { name: "NuGet", hosts: ["nuget.org"], marks: [/\bNU\d{4}\b/u, /\bdotnet\s+(?:restore|add\s+package|tool\s+(?:install|restore))\b/iu, /\bnuget(?:\.exe)?\s+(?:restore|install)\b/iu] },
  { name: "npm", hosts: ["registry.npmjs.org", "registry.yarnpkg.com", "npm.pkg.github.com"], marks: [/\bnpm\s+(?:ERR!|error)\b/iu, /\bERR_PNPM_\w+/u, /\bYN\d{4}\b/u, /\b(?:npm|pnpm|yarn)\s+(?:install|ci|add|i)\b/iu] },
  { name: "PyPI", hosts: ["pypi.org", "files.pythonhosted.org"], marks: [/\b(?:pip3?|uv|poetry|pipenv)\s+(?:install|sync|add|lock)\b/iu, /\bpip\._vendor\b/u] },
  { name: "Maven", hosts: ["repo.maven.apache.org", "repo1.maven.org", "plugins.gradle.org", "services.gradle.org"], marks: [/Could not transfer artifact/u, /Could not resolve dependencies for project/u, /\bmvnw?\b[^\n]{0,80}\bdependency:(?:resolve|go-offline|resolve-plugins)\b/iu, /\bgradlew?\b[^\n]{0,80}(?:\bdependencies\b|--refresh-dependencies)/iu] },
  { name: "Go", hosts: ["proxy.golang.org", "sum.golang.org"], marks: [/\bgo\s+(?:mod\s+(?:download|tidy|vendor)|get|install)\b/u] },
  { name: "crates.io", hosts: ["crates.io"], marks: [/\bcargo\s+(?:fetch|install|update|vendor|generate-lockfile)\b/u] },
  { name: "Packagist", hosts: ["packagist.org"], marks: [/\bcomposer\s+(?:install|update|require)\b/iu] },
  { name: "RubyGems", hosts: ["rubygems.org"], marks: [/\b(?:bundle|bundler)\s+(?:install|update)\b/iu, /Could not fetch specs from/u] },
];

const HOSTNAME = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})\b/giu;
const URL_HOST = /\bhttps?:\/\/([a-z0-9](?:[a-z0-9.-]{0,120}[a-z0-9])?)(?::\d{1,5})?(?:[/\s'")>\]]|$)/iu;
const dotted = (host: string, base: string): boolean => host === base || host.endsWith(`.${base}`);
const isNumeric = (host: string): boolean => /^[\d.]+$/u.test(host);
const isLocal = (host: string): boolean => host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || isNumeric(host);

/**
 * The registry the failing step could not reach, or undefined when the failure is anything else (a step that exited for its own reasons, a registry that answered with a refusal, an address that is not a registry).
 * Reads the stored fields through the same scrubbers the task page reads them with; the host it returns is only letters, digits, dots and hyphens.
 */
export function setupNetworkBlockOf(outcome: SetupOutcome | undefined): SetupNetworkBlock | undefined {
  const failure = outcome?.setup === "failed" ? outcome.failed?.[0] : undefined;
  if (failure === undefined || failure.stage !== "setup") return undefined;
  return networkBlockOfText([failure.summary, failure.outputTail].filter((part): part is string => part !== undefined).join("\n"), failure.command);
}

/**
 * The same reader for the text of one failing step: its command and the end of its output. Each line that says the name or the connection failed is read ON ITS OWN, never with the lines around it (a build that printed a registry's
 * name and later failed to reach a database is not a registry failure):
 *   - a known registry host on that line decides it;
 *   - else the manager's own command (`dotnet restore`, `pip install`, `npm ci`) names the ecosystem, and the line is a name-resolution failure or names the address it tried, never an address of this machine;
 *   - else the manager's own output names the ecosystem and the line names the address it tried (a company's own mirror).
 * The host shown is only ever a name found in the text; for a line that names none, the lines beside it may.
 */
export function networkBlockOfText(text: string, command?: string): SetupNetworkBlock | undefined {
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!UNREACHABLE.test(line)) continue;
    const found = knownRegistryOn(line) ?? managerBlockOf(lines, index, text, command);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A known registry host on the failing line: it decides, whatever the command. */
function knownRegistryOn(line: string): SetupNetworkBlock | undefined {
  for (const match of line.matchAll(HOSTNAME)) {
    const host = match[1]!.toLowerCase();
    const known = ECOSYSTEMS.find((ecosystem) => ecosystem.hosts.some((base) => dotted(host, base)));
    if (known !== undefined) return { registry: known.name, host };
  }
  return undefined;
}

/** The address a line says the manager tried, when it is a name that is not this machine. */
const triedHostOf = (line: string): string | undefined => {
  const tried = URL_HOST.exec(line)?.[1]?.toLowerCase();
  return tried !== undefined && !isLocal(tried) && tried.includes(".") ? tried : undefined;
};

/** The ecosystem by the manager's own command, else (only for a line that names the address it tried) by the manager's own output. */
const managerOf = (text: string, command: string | undefined, named: string | undefined): Ecosystem | undefined =>
  (command === undefined ? undefined : ECOSYSTEMS.find((ecosystem) => ecosystem.marks.some((mark) => mark.test(command))))
  ?? (named === undefined ? undefined : ECOSYSTEMS.find((ecosystem) => ecosystem.marks.some((mark) => mark.test(text))));

/** A failing line with no known registry host: named by the manager, and only for a name failure or a line that names the address tried, never an address of this machine. */
function managerBlockOf(lines: readonly string[], index: number, text: string, command: string | undefined): SetupNetworkBlock | undefined {
  const line = lines[index]!;
  if (LOCAL_ADDRESS.test(line)) return undefined;
  const named = triedHostOf(line);
  const manager = managerOf(text, command, named);
  if (manager === undefined || (named === undefined && !NAME_FAILURE.test(line))) return undefined;
  const host = named ?? hostBeside(lines, index, manager);
  return { registry: manager.name, ...(host === undefined ? {} : { host }) };
}

/** For display only: a host of the ecosystem named on the lines beside the failing one. */
function hostBeside(lines: readonly string[], index: number, ecosystem: Ecosystem): string | undefined {
  for (const match of lines.slice(Math.max(0, index - 2), index + 3).join("\n").matchAll(HOSTNAME)) {
    const host = match[1]!.toLowerCase();
    if (ecosystem.hosts.some((base) => dotted(host, base))) return host;
  }
  return undefined;
}
