// Capture one REAL provider delivery as a redacted fixture (H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 1).
//
// Why: a hand-made Slack, Linear or GitHub body is the author's picture of the other side. The Linear intake schema refused `null` where the real delivery sends it, so every real event was
// dropped as "no session" while every hand-made test passed. A captured body keeps what the real one has: nulls, extra members, odd ids.
//
// How (a person, once per event type, on beta or from the provider's delivery log; never a pilot project):
//   1. Copy the raw JSON body of one delivery (Linear: the webhook's delivery log; Slack: the event as logged by the test app; GitHub: the delivery's "Payload" in the app's advanced tab).
//   2. pbpaste | npx tsx scripts/capture-fixture.ts --provider linear --id agent-session-created --source "beta webhook delivery log, 2026-12-07" [--reader-arg organizationId=...]
//      The body is redacted (see redactDelivery), written to tests/fixtures/captured/<provider>/<id>.json and listed in tests/fixtures/captured/manifest.json as kind "captured".
//   3. Read the printed free-text paths: text a person typed is kept (a mention's wording can decide behaviour) with its ids and addresses replaced; remove anything that is not test data.
//   4. Name the boundary that reads it, in the manifest's `boundaries` (the source file, one of tests/support/captured-readers.ts's readers, the fixture ids), and take the file out of `awaitingCapture`
//      in scripts/settings-lints-harness-baseline.json (node scripts/settings-lints-harness.ts shrink).
//
// What redaction keeps: the shape. A null stays null, an absent member stays absent, a number stays a number, an id keeps its length and its leading letter (Slack) or its UUID form, and the same
// original always becomes the same replacement, so two members that named one id still agree.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const SECRET_KEY = /token|secret|signature|signing|password|authorization|api[_-]?key|credential|verification|cookie/iu;
const NAME_KEY = /^(?:name|real_name|display_name|displayName|username|user_name|login|first_name|last_name|full_name|team_domain|enterprise_name|enterprise_domain|urlKey|url_key|workspace_name|organizationName)$/u;
const FREE_TEXT_KEY = /^(?:text|body|title|description|comment|message|prompt|bodyData|content)$/u;
const TOKEN_TEXT = /\b(?:xox[abeoprs](?:\.xox[bp])?-[A-Za-z0-9-]+|xapp-[A-Za-z0-9-]+|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lin_(?:api|oauth|wh)_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*)\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu;
/** A Linear issue identifier: the team's key and a number (ACME-12). The key names the customer's team; the number is kept. */
/** Well-known names that look like an identifier (UTF-8, SHA-256, ISO-8601): kept, since they name no team. */
const STANDARD_PREFIXES = new Set(["UTF", "ISO", "SHA", "MD", "GPT", "RFC", "HTTP", "TLS", "SSL", "AES", "RSA", "HS", "RS", "ES", "CVE", "IPV", "TCP", "UDP", "USB", "ASCII", "UCS", "SQL", "TS", "ECMA", "WCAG", "RGB"]);
const ISSUE_IDENTIFIER = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]{1,9})-(\d{1,6})(?![A-Za-z0-9_])/gu;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
/** A Slack id: a leading letter for what it names, then capitals and at least one digit (so a word in capitals is not an id). */
const SLACK_ID = /(?<![A-Za-z0-9_])([TUWCGDBAEFZ])(?=[A-Z0-9]{8,12}(?![A-Za-z0-9_]))(?=[A-Z0-9]*\d)([A-Z0-9]{8,12})/gu;
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')]+/giu;
/** The vendors' apex domains: the one part of a link kept. Every label before it (a workspace, an organization) and every path segment is replaced. */
const VENDOR_APEX = ["linear.app", "slack.com", "github.com", "githubusercontent.com", "openrouter.ai", "amazonaws.com", "anthropic.com", "openai.com"];

export interface RedactionNotes { redacted: number; freeTextPaths: string[] }

const digest = (value: string, salt: string): Buffer => createHash("sha256").update(`${salt}\0${value}`).digest();

/** The same shape with other letters: a stable pseudonym for an id of the given form. */
function pseudonym(original: string, salt: string, alphabet: string): string {
  const bytes = digest(original, salt);
  return [...original].map((_, index) => alphabet[bytes[index % bytes.length]! % alphabet.length]!).join("");
}

function uuidLike(original: string): string {
  const hex = digest(original.toLowerCase(), "uuid").toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function slackIdLike(prefix: string, rest: string): string {
  const replaced = pseudonym(rest, prefix, "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789");
  return `${prefix}${/\d/u.test(replaced) ? replaced : `${replaced.slice(0, -1)}7`}`;
}

/** A link with only the vendor's apex domain kept: subdomains, path segments and query values are pseudonyms of the same length (a UUID stays a UUID), so a workspace, an organization or an issue slug is never kept. */
function urlOf(match: string, notes: RedactionNotes): string {
  let url: URL;
  try { url = new URL(match); } catch { return match; }
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  const apex = VENDOR_APEX.find((candidate) => host === candidate || host.endsWith(`.${candidate}`));
  const labels = apex === undefined ? [] : host.slice(0, host.length - apex.length).split(".").filter((label) => label !== "");
  const newHost = apex === undefined ? `${pseudonym(host, "host", "abcdefghijklmnopqrstuvwxyz")}.example.test` : [...labels.map((label) => pseudonym(label, "label", "abcdefghijklmnopqrstuvwxyz")), apex].join(".");
  if (newHost !== host) notes.redacted += 1;
  const path = url.pathname.split("/").map((segment) => (segment === "" ? segment : (UUID_ONLY.test(segment) ? uuidLike(segment) : pseudonym(segment, "segment", "abcdefghijklmnopqrstuvwxyz0123456789")))).join("/");
  if (path !== url.pathname) notes.redacted += 1;
  const query = [...url.searchParams.keys()].length === 0 ? "" : `?${[...url.searchParams.keys()].map((key) => `${key}=redacted`).join("&")}`;
  if (query !== "") notes.redacted += 1;
  return `${url.protocol}//${newHost}${path}${query}`;
}

/** Text with its tokens, addresses, ids and links replaced; what a person wrote is otherwise kept. */
export function redactText(text: string, notes: RedactionNotes): string {
  return text
    .replace(TOKEN_TEXT, () => { notes.redacted += 1; return "[redacted-token]"; })
    .replace(EMAIL, (address) => { notes.redacted += 1; return `person-${digest(address.toLowerCase(), "email").toString("hex").slice(0, 6)}@example.test`; })
    .replace(URL_IN_TEXT, (link) => urlOf(link, notes))
    .replace(UUID, (id) => { notes.redacted += 1; return uuidLike(id); })
    .replace(ISSUE_IDENTIFIER, (whole, key: string, number: string) => {
      if (STANDARD_PREFIXES.has(key)) return whole;
      notes.redacted += 1;
      return `${pseudonym(key, "team-key", "ABCDEFGHJKLMNPQRSTUVWXYZ")}-${number}`;
    })
    .replace(SLACK_ID, (_whole, prefix: string, rest: string) => { notes.redacted += 1; return slackIdLike(prefix, rest); });
}

/** A string member: a secret by its key is hidden, a name is pseudonymized, a person's words are kept with their ids and addresses replaced (and listed to be read). */
function redactString(node: string, at: string, name: string, notes: RedactionNotes): string {
  if (SECRET_KEY.test(name)) { notes.redacted += 1; return "[redacted]"; }
  if (/\.team\.key$/u.test(at) || name === "teamKey") { notes.redacted += 1; return pseudonym(node, "team-key", "ABCDEFGHJKLMNPQRSTUVWXYZ"); }
  if (NAME_KEY.test(name)) { notes.redacted += 1; return `person-${digest(node, "name").toString("hex").slice(0, 6)}`; }
  if (FREE_TEXT_KEY.test(name) && node.trim() !== "") notes.freeTextPaths.push(at);
  return redactText(node, notes);
}

/**
 * The delivery with its secrets, people, addresses and ids replaced and its shape kept. `notes.freeTextPaths` lists the places a person's own words remain, for the capturer to read.
 */
export function redactDelivery(value: unknown, path = "$", notes: RedactionNotes = { redacted: 0, freeTextPaths: [] }, key = ""): { body: Json; notes: RedactionNotes } {
  const visit = (node: unknown, at: string, name: string): Json => {
    if (node === null || typeof node === "boolean" || typeof node === "number") return node;
    if (typeof node === "string") return redactString(node, at, name, notes);
    if (Array.isArray(node)) return node.map((item, index) => visit(item, `${at}[${index}]`, name));
    if (typeof node === "object" && node !== undefined) {
      const out: { [key: string]: Json } = {};
      for (const [member, item] of Object.entries(node as Record<string, unknown>)) {
        if (item === undefined) continue;
        // A member NAMED by an id (a map keyed by user or team id) is pseudonymized the same way its value would be.
        out[redactText(member, { redacted: 0, freeTextPaths: [] })] = visit(item, `${at}.${member}`, member);
      }
      return out;
    }
    throw new Error(`${at}: a value that is not JSON`);
  };
  return { body: visit(value, path, key), notes };
}

export interface CaptureArgs { provider: string; id: string; source: string; readerArgs: Record<string, string> }

export function parseCaptureArgs(argv: readonly string[]): CaptureArgs {
  const values = new Map<string, string>();
  const readerArgs: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index] ?? "";
    const value = argv[index + 1];
    if (!["--provider", "--id", "--source", "--reader-arg"].includes(name) || value === undefined) throw new Error(`unknown or incomplete option "${name}"; options: --provider, --id, --source, --reader-arg name=value`);
    if (name !== "--reader-arg") { values.set(name, value); continue; }
    const split = value.indexOf("=");
    if (split < 1) throw new Error("--reader-arg takes name=value");
    readerArgs[value.slice(0, split)] = value.slice(split + 1);
  }
  const provider = values.get("--provider");
  const id = values.get("--id");
  const source = values.get("--source");
  if (provider === undefined || !/^[a-z]+$/u.test(provider)) throw new Error("--provider is required (one lowercase word: slack, linear, github, ...)");
  if (id === undefined || !/^[a-z0-9][a-z0-9-]{2,60}$/u.test(id)) throw new Error("--id is required (lowercase words joined by hyphens)");
  if (source === undefined || source.trim().length < 10) throw new Error("--source is required: say where the delivery came from (for example: beta webhook delivery log, 2026-12-07)");
  return { provider, id, source: source.trim(), readerArgs };
}

/** Writes the redacted body and its manifest entry under `root`; returns the free-text places to read. Refuses an id the manifest already has. */
export function captureFixture(root: string, args: CaptureArgs, raw: string, today: string): { path: string; freeTextPaths: string[]; redacted: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("the input is not one JSON body"); }
  const manifestPath = join(root, "tests/fixtures/captured/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { fixtures: Array<Record<string, unknown>> };
  if (manifest.fixtures.some((fixture) => fixture["id"] === args.id)) throw new Error(`a fixture "${args.id}" already exists; captures are never overwritten`);
  const { body, notes } = redactDelivery(parsed);
  const path = `tests/fixtures/captured/${args.provider}/${args.id}.json`;
  if (existsSync(join(root, path))) throw new Error(`${path} already exists; captures are never overwritten`);
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `${JSON.stringify(body, null, 2)}\n`);
  manifest.fixtures.push({
    id: args.id, path, provider: args.provider, kind: "captured", source: args.source, capturedAt: today, redaction: "scripts/capture-fixture.ts redactDelivery: secrets, people, addresses, ids and links replaced, shape kept",
    ...(Object.keys(args.readerArgs).length === 0 ? {} : { readerArgs: args.readerArgs }),
  });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { path, freeTextPaths: notes.freeTextPaths, redacted: notes.redacted };
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseCaptureArgs(argv);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const result = captureFixture(process.cwd(), args, Buffer.concat(chunks).toString("utf8"), new Date().toISOString().slice(0, 10));
  process.stdout.write(`wrote ${result.path} (${result.redacted} replacements)\nread these places, where a person's own words remain:\n${result.freeTextPaths.map((path) => `  ${path}`).join("\n") || "  (none)"}\nnext: name the boundary in tests/fixtures/captured/manifest.json (see the header of scripts/capture-fixture.ts, step 4)\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
