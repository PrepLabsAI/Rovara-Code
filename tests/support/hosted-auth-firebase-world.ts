import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { seedFirebaseAccounts } from "../../packages/verifier/src/hosted-auth/firebase/firebase-standin.js";
import { parseStandInServerConfig, startStandInServer, type FirebaseServerConfig, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import type { StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import type { GoTrueLedgerLine } from "../../packages/verifier/src/hosted-auth/supabase/gotrue-standin.js";
import type { CustomerVariant } from "./hosted-auth-world.js";

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
export const decodeUnsignedToken = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

type StoredUser = { localId: string; email: string; password: string; claims: Record<string, unknown> };
export type FakeEmulator = { port: number; users: StoredUser[]; requests: string[]; close(): Promise<void> };

/**
 * A stand-in for the OFFICIAL Auth emulator, answering the few routes the stand-in's front and a customer app use, in the shapes the real emulator was observed to answer on 2026-12-10 (firebase-tools 15.39.0): paths are
 * prefixed with the Google service's name, `batchCreate` needs the owner credential, an ID token is an unsigned (`alg: none`) JWT that carries the account's custom claims. The control route
 * `DELETE /emulator/v1/projects/<id>/accounts` clears every account, as the real one does, so a test can show the front never lets a request reach it.
 */
export async function startFakeFirebaseEmulator(projectId: string): Promise<FakeEmulator> {
  const users: StoredUser[] = [];
  const requests: string[] = [];
  const send = (response: ServerResponse, status: number, body: unknown): void => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const idToken = (user: StoredUser): string => {
    const now = Math.floor(Date.now() / 1000);
    return `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...user.claims, iss: `https://securetoken.google.com/${projectId}`, aud: projectId, sub: user.localId, user_id: user.localId, auth_time: now, iat: now, exp: now + 3600, email: user.email, email_verified: true, firebase: { sign_in_provider: "password" } })}.`;
  };
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = new URL(request.url ?? "/", "http://emulator").pathname;
    requests.push(`${request.method} ${path}`);
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = String(request.headers["content-type"]).includes("json") && raw !== "" ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (path === "/") return send(response, 200, { authEmulator: { ready: true } });
    if (path.startsWith("/emulator/") && request.method === "DELETE") { users.length = 0; return send(response, 200, {}); }
    if (path === `/identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:batchCreate`) {
      if (request.headers.authorization !== "Bearer owner") return send(response, 401, { error: { code: 401, message: "Request is missing required authentication credential." } });
      for (const user of body.users as { localId: string; email: string; rawPassword: string; customAttributes: string }[]) users.push({ localId: user.localId, email: user.email, password: user.rawPassword, claims: JSON.parse(user.customAttributes) as Record<string, unknown> });
      return send(response, 200, { kind: "identitytoolkit#UploadAccountResponse", error: [] });
    }
    if (path === "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword") {
      const user = users.find((item) => item.email === body.email);
      if (user === undefined) return send(response, 400, { error: { code: 400, message: "EMAIL_NOT_FOUND" } });
      if (user.password !== body.password) return send(response, 400, { error: { code: 400, message: "INVALID_PASSWORD" } });
      return send(response, 200, { kind: "identitytoolkit#VerifyPasswordResponse", registered: true, localId: user.localId, email: user.email, idToken: idToken(user), refreshToken: `refresh-${user.localId}`, expiresIn: "3600" });
    }
    if (path === `/identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:lookup`) {
      const found = users.filter((user) => (body.localId as string[] | undefined)?.includes(user.localId) === true);
      return send(response, 200, { kind: "identitytoolkit#GetAccountInfoResponse", ...(found.length === 0 ? {} : { users: found.map((user) => ({ localId: user.localId, email: user.email, customAttributes: JSON.stringify(user.claims) })) }) });
    }
    if (path === "/securetoken.googleapis.com/v1/token") {
      const user = users.find((item) => `refresh-${item.localId}` === new URLSearchParams(raw).get("refresh_token"));
      return user === undefined ? send(response, 400, { error: { code: 400, message: "INVALID_REFRESH_TOKEN" } }) : send(response, 200, { id_token: idToken(user), user_id: user.localId });
    }
    send(response, 404, { error: { code: 404, message: "no such route" } });
  };
  const server: Server = createServer((request, response) => { void handle(request, response); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  return { port: typeof address === "object" && address !== null ? address.port : 0, users, requests, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}

/** The Firebase stand-in as the container runs it, minus the emulator process: the front on a free loopback port, the run's accounts created in a fake emulator, the plan's own config round-tripped through the container's parser. */
export async function startFirebasePlanStandIn(plan: StandInPlan): Promise<{ running: RunningStandIn; ledger: GoTrueLedgerLine[]; target: string; emulator: FakeEmulator; config: FirebaseServerConfig }> {
  const parsed = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
  if (parsed.provider !== "firebase") throw new Error("not a Firebase plan");
  const emulator = await startFakeFirebaseEmulator(parsed.firebase.projectId);
  const config: FirebaseServerConfig = { ...parsed, firebase: { ...parsed.firebase, emulatorPort: emulator.port } };
  await seedFirebaseAccounts(config.firebase);
  const ledger: GoTrueLedgerLine[] = [];
  const running = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: (line) => ledger.push(line) });
  return { running, ledger, target: `http://127.0.0.1:${running.port}`, emulator, config };
}

const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
export type FirebaseCustomerApp = { origin: string; close(): Promise<void> };

/**
 * A customer-style server-rendered app on Firebase Auth with the Admin SDK's emulator behaviour: the login form signs in through the Auth REST API at `FIREBASE_AUTH_EMULATOR_HOST` and keeps the ID token in a cookie; every page
 * verifies it as `verifyIdToken` does in emulator mode (unsigned token, `aud` is the project, the user exists in the emulator). The candidate shows "Export CSV" to `claims.role === "admin"`; `leak` shows it to everyone. It
 * reads only its env (`FIREBASE_AUTH_EMULATOR_HOST`, `GCLOUD_PROJECT`, `FIREBASE_API_KEY`), and `session` makes it read a session cookie Rovara minted (path c) instead of the form's.
 */
export async function startFirebaseCustomerApp(input: { variant: CustomerVariant; env: Readonly<Record<string, string>>; fetchImpl: typeof fetch; sessionCookie?: string; /** Where the app sends a call to a real Google name, when it makes one (a server-side web SDK with no emulator set). */ realCallName?: string }): Promise<FirebaseCustomerApp> {
  const host = input.env.FIREBASE_AUTH_EMULATOR_HOST ?? "";
  const project = input.env.GCLOUD_PROJECT ?? "";
  const key = input.env.FIREBASE_API_KEY ?? "k";
  const cookieName = input.sessionCookie ?? "token";
  const emulator = (path: string, init: RequestInit) => input.fetchImpl(`http://${host}/identitytoolkit.googleapis.com${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });
  const send = (res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(html); };
  const verify = async (token: string | undefined): Promise<Record<string, unknown> | null> => {
    if (token === undefined) return null;
    const claims = decodeUnsignedToken(token);
    const issuer = `https://${input.sessionCookie === undefined ? "securetoken.google.com" : "session.firebase.google.com"}/${project}`;
    if ((JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")) as { alg?: unknown }).alg !== "none" || claims.aud !== project || claims.iss !== issuer || (claims.exp as number) < Date.now() / 1000) return null;
    const lookup = await emulator(`/v1/projects/${project}/accounts:lookup`, { method: "POST", headers: { authorization: "Bearer owner" }, body: JSON.stringify({ localId: [claims.sub] }) });
    const answer = (await lookup.json()) as { users?: unknown[] };
    return lookup.status === 200 && (answer.users?.length ?? 0) > 0 ? claims : null;
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim()).filter(Boolean).map((item) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
      if (path === "/health") return send(res, 200, "ok");
      if (path === "/login" && req.method === "GET") return send(res, 200, page("Sign in", `<form method=post><input name=email><input name=password type=password><button>Sign in</button></form>`));
      if (path === "/login") {
        let raw = ""; for await (const chunk of req) raw += chunk;
        const form = Object.fromEntries(new URLSearchParams(raw));
        try {
          const answer = await emulator(`/v1/accounts:signInWithPassword?key=${key}`, { method: "POST", body: JSON.stringify({ email: form.email, password: form.password, returnSecureToken: true }) });
          if (answer.status !== 200) return send(res, 401, page("Sign in", "<p role=alert>Wrong email or password</p>"));
          const session = (await answer.json()) as { idToken: string };
          return send(res, 303, "", { location: "/orders", "set-cookie": `token=${session.idToken}; HttpOnly; Path=/` });
        } catch { return send(res, 502, page("Sign in", "<p role=alert>Sign-in is unavailable</p>")); }
      }
      if (path === "/orders") {
        if (input.realCallName !== undefined) await input.fetchImpl(`https://${input.realCallName}/v1/accounts:lookup`, { method: "POST" }).catch(() => undefined);
        try {
          const claims = await verify(cookies[cookieName]);
          if (claims === null) return send(res, 302, "", { location: "/login" });
          const showExport = input.variant === "leak" || (input.variant === "candidate" && claims.role === "admin");
          return send(res, 200, page("Orders", `<table><tr><td>Order 1</td></tr></table>${showExport ? "<button>Export CSV</button>" : ""}`));
        } catch { return send(res, 302, "", { location: "/login" }); }
      }
      send(res, 404, page("Not found", ""));
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  return { origin: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}
