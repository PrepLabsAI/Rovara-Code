import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { GoTrueHandler, GoTrueLedgerLine } from "../supabase/gotrue-standin.js";

// Package-free (node built-ins and sibling package-free files only): this file runs in the stand-in container, next to the official Firebase Auth emulator.

/**
 * Lane R3-11. The front of Rovara's Firebase stand-in. Behind it runs the OFFICIAL Auth emulator from `firebase-tools` (loopback only, started by `firebase-emulator-process.ts`); this file is the only
 * thing the run network can reach. It does three jobs the emulator does not do:
 *  - it gives the real Google names' paths (`/v1/accounts:signInWithPassword`, which is what the browser SDK asks `https://identitytoolkit.googleapis.com` for) the prefix the emulator routes by
 *    (`/identitytoolkit.googleapis.com/v1/...`), so the browser bridge can forward a request as it is;
 *  - it serves the paths of the two Google auth services (`identitytoolkit`, `securetoken`) and the emulator-style paths the Admin SDK and `connectAuthEmulator` use, and nothing else: the emulator's own
 *    control routes (`/emulator/v1/...`: reset, config) answer 404, so nothing in the sandboxed app can wipe the run's accounts or change its project. The service paths include the ADMIN API
 *    (`accounts:delete`, `accounts:update`, `accounts:batchGet` with `Authorization: Bearer owner`): they are reachable on purpose, because the app's Admin SDK needs them (`verifyIdToken(.., true)`,
 *    `revokeRefreshTokens`, `setCustomUserClaims`). An app can therefore change or delete this run's accounts inside the run; the run's accounts are the run's own and are dropped with it, and nothing leaves the run.
 *  - it writes the ledger (method, path without the query, status) the host reads at the end; a 404 there is a path the stand-in does not serve.
 */
export type FirebaseAccount = Readonly<{ localId: string; email: string; password: string; /** The custom claims the app reads (`role`, `admin`, ...). */ claims: Readonly<Record<string, unknown>> }>;
export type FirebaseStandInConfig = Readonly<{
  projectId: string;
  /** Where the emulator listens: loopback inside the container. */
  emulatorPort: number;
  /** The accounts of the run, created in the emulator before the stand-in is ready. */
  accounts: readonly FirebaseAccount[];
}>;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;
const FORWARDED_REQUEST_HEADERS = ["authorization", "content-type", "accept", "x-firebase-locale"];
const GOOGLE_SERVICE_PREFIXES = ["/identitytoolkit.googleapis.com/", "/securetoken.googleapis.com/", "/www.googleapis.com/identitytoolkit/"] as const;
const NOT_SERVED = JSON.stringify({ error: { code: 404, message: "not served by the Rovara stand-in", status: "NOT_FOUND" } });

/**
 * Where a request goes in the emulator, or null when the stand-in does not serve it. A path that already names a Google service is passed as it is; one that does not is a request the browser bridge
 * forwarded from the real service's own origin, where the host was the only thing that said which service it was: the token endpoint belongs to `securetoken.googleapis.com`, the old `/identitytoolkit/`
 * paths to `www.googleapis.com`, and the rest to `identitytoolkit.googleapis.com`.
 */
export function emulatorPathOf(pathname: string): string | null {
  if (pathname.includes("//") || pathname.includes("..") || pathname.includes("\\")) return null;
  if (GOOGLE_SERVICE_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return pathname;
  if (pathname === "/v1/token") return `/securetoken.googleapis.com${pathname}`;
  if (pathname.startsWith("/identitytoolkit/")) return `/www.googleapis.com${pathname}`;
  if (pathname.startsWith("/v1/") || pathname.startsWith("/v2/")) return `/identitytoolkit.googleapis.com${pathname}`;
  return null;
}

class BodyTooLarge extends Error {}
async function readBody(incoming: IncomingMessage): Promise<Buffer> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of incoming) {
    const piece = chunk as Buffer; size += piece.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge("request body is too large");
    chunks.push(piece);
  }
  return Buffer.concat(chunks);
}

type Upstream = Readonly<{ status: number; headers: Readonly<Record<string, string>>; body: Buffer }>;
/** One request to the emulator on loopback. Redirects are not followed and the answer is bounded. */
function callEmulator(port: number, input: { method: string; path: string; headers: Record<string, string>; body: Buffer }): Promise<Upstream> {
  return new Promise((done, fail) => {
    const upstream = httpRequest({ host: "127.0.0.1", port, method: input.method, path: input.path, headers: { ...input.headers, "content-length": String(input.body.length) }, timeout: UPSTREAM_TIMEOUT_MS }, (answer) => {
      const chunks: Buffer[] = []; let size = 0;
      answer.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_RESPONSE_BYTES) upstream.destroy(new Error("emulator answer is too large")); else chunks.push(chunk); });
      answer.on("end", () => done({ status: answer.statusCode ?? 502, headers: { "content-type": String(answer.headers["content-type"] ?? "application/json") }, body: Buffer.concat(chunks) }));
      answer.on("error", fail);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("emulator timed out")));
    upstream.on("error", fail);
    upstream.end(input.body);
  });
}

const forwardedHeaders = (incoming: IncomingMessage): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) { const value = incoming.headers[name]; if (typeof value === "string") headers[name] = value; }
  return headers;
};

function answer(response: ServerResponse, status: number, contentType: string, body: Buffer | string): void {
  response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
}

/**
 * The stand-in's request handler. `record` gets one line per request (never a body, a header or a token).
 */
export function createFirebaseProxyHandler(config: Pick<FirebaseStandInConfig, "emulatorPort">, record: (line: GoTrueLedgerLine) => void): GoTrueHandler {
  const note = (incoming: IncomingMessage, path: string, status: number): void => record({ method: incoming.method ?? "GET", path, status, at: new Date().toISOString() });
  return async (incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://stand-in");
    const method = incoming.method ?? "GET";
    // `connectAuthEmulator` asks the server's own address once; the emulator answers that it is ready.
    const target = method === "GET" && url.pathname === "/" ? "/" : emulatorPathOf(url.pathname);
    if (target === null || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) { note(incoming, url.pathname, 404); answer(response, 404, "application/json", NOT_SERVED); return; }
    try {
      const body = await readBody(incoming);
      const result = await callEmulator(config.emulatorPort, { method, path: `${target}${url.search}`, headers: forwardedHeaders(incoming), body });
      note(incoming, url.pathname, result.status);
      answer(response, result.status, result.headers["content-type"] ?? "application/json", result.body);
    } catch (error) {
      const status = error instanceof BodyTooLarge ? 413 : 502;
      note(incoming, url.pathname, status);
      answer(response, status, "application/json", JSON.stringify({ error: { code: status, message: "the Rovara stand-in could not serve this request" } }));
    }
  };
}

/**
 * Creates the run's accounts in the emulator with one `accounts:batchCreate`, as the Admin SDK's `importUsers` does: the id, the email, the password, a verified email and the custom claims. The call
 * is made on loopback with the emulator's owner credential, before the stand-in is ready.
 */
export async function seedFirebaseAccounts(config: FirebaseStandInConfig): Promise<void> {
  const users = config.accounts.map((account) => ({ localId: account.localId, email: account.email, emailVerified: true, rawPassword: account.password, customAttributes: JSON.stringify(account.claims) }));
  const body = Buffer.from(JSON.stringify({ users }), "utf8");
  const result = await callEmulator(config.emulatorPort, { method: "POST", path: `/identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/accounts:batchCreate`, headers: { authorization: "Bearer owner", "content-type": "application/json" }, body });
  const parsed = JSON.parse(result.body.toString("utf8")) as { error?: unknown };
  // The emulator answers `{"error": []}` when every user was created, and a list of the ones it refused otherwise.
  if (result.status !== 200 || (Array.isArray(parsed.error) && parsed.error.length > 0)) throw new Error("the Firebase emulator refused the run's accounts");
}
