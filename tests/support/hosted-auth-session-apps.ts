import { createServer, type Server } from "node:http";
import { decryptSessionCookie } from "../../packages/verifier/src/hosted-auth/jwe-dir.js";
import { verifyRs256 } from "../../packages/verifier/src/hosted-auth/rs256.js";

/**
 * Customer-style apps for lanes R3-12 and R3-13: a server-rendered `/orders` page that reads the signed-in user's role from the session cookie the way the provider's own server SDK does, and shows
 * "Export CSV" to an admin on the candidate (to everyone on `leak`). They read only the environment the sandbox gives them. `readRole` is the SDK's job: it returns the role, or null when the
 * session is missing or does not check out (then the app redirects to its login page).
 */
export type SessionAppVariant = "base" | "candidate" | "leak";
export type SessionApp = { origin: string; close(): Promise<void> };

export async function startSessionApp(input: { variant: SessionAppVariant; readRole(cookies: Record<string, string>): string | null }): Promise<SessionApp> {
  const page = (body: string): string => `<!doctype html><html><body>${body}</body></html>`;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const cookies = Object.fromEntries((req.headers.cookie ?? "").split(";").map((item) => item.trim()).filter(Boolean).map((item) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
    if (path === "/orders") {
      const role = input.readRole(cookies);
      if (role === null) { res.writeHead(302, { location: "/login" }); res.end(); return; }
      const show = input.variant === "leak" || (input.variant === "candidate" && role === "admin");
      res.writeHead(200, { "content-type": "text/html" }); res.end(page(`<h1>Orders</h1>${show ? "<button>Export CSV</button>" : ""}`)); return;
    }
    res.writeHead(200, { "content-type": "text/html" }); res.end(page("<h1>Sign in</h1>"));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  return { origin: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}

/** What `express-openid-connect` and `nextjs-auth0` do with the cookie: join its chunks, open it with the key from `AUTH0_SECRET`, read the user's claims. */
export function readAuth0Role(secret: string, roleClaim: string, cookies: Readonly<Record<string, string>>): string | null {
  const whole = cookies.appSession ?? Object.entries(cookies).filter(([name]) => /^appSession\.\d+$/.test(name)).sort((a, b) => Number(a[0].split(".")[1]) - Number(b[0].split(".")[1])).map(([, value]) => value).join("");
  if (whole === "") return null;
  const opened = decryptSessionCookie(whole, secret);
  if (opened === null || typeof opened.header.exp !== "number" || opened.header.exp <= Date.now() / 1000) return null;
  const user = (JSON.parse(opened.plaintext) as { user?: Record<string, unknown> }).user;
  const claim = user?.[roleClaim];
  return Array.isArray(claim) ? String(claim[0]) : typeof claim === "string" ? claim : null;
}

/** What `@clerk/backend` does with `CLERK_JWT_KEY`: check the `__session` token's signature and time with the key, and read the role at the path the code reads. */
export function readClerkRole(jwtKey: string, rolePath: string, cookies: Readonly<Record<string, string>>): string | null {
  const token = cookies.__session;
  if (token === undefined || cookies.__client_uat === undefined) return null;
  const pem = `-----BEGIN PUBLIC KEY-----\n${jwtKey.replace(/(.{64})/g, "$1\n")}\n-----END PUBLIC KEY-----\n`;
  try {
    const claims = verifyRs256(token, pem, { nowSeconds: Math.floor(Date.now() / 1000) });
    const role = rolePath.split(".").reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined), claims);
    return typeof role === "string" ? role : null;
  } catch { return null; }
}
