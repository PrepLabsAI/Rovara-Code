// A tiny orders app for the R3-2 tests: sign-in by form against the run's accounts file, an HMAC-signed session cookie keyed by SESSION_SECRET (it refuses to start without one), an Orders page, and an
// "Export CSV" button that depends on the side's features.json (cwd): none (base), admin (candidate) or all (the leak control). No dependency, no outside call. PORT comes from the environment.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { COOKIE_NAME, readSession, signSession } from "./session.mjs";

const secret = process.env.SESSION_SECRET;
if (!secret) { console.error("SESSION_SECRET is required"); process.exit(1); }
const accounts = JSON.parse(readFileSync(process.env.ROVARA_ACCOUNTS_FILE, "utf8")).accounts;
const features = JSON.parse(readFileSync("features.json", "utf8"));
const shell = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title></head><body>${body}</body></html>`;
const loginForm = (note) => shell(`<h1>Sign in</h1>${note}<form method="post" action="/login"><label for="email">Email address</label><input id="email" name="email" type="email"><label for="password">Password</label><input id="password" name="password" type="password"><button type="submit">Sign in</button></form>`);
const cookieOf = (request) => (request.headers.cookie ?? "").split(/;\s*/u).map((part) => part.split("=")).find(([name]) => name === COOKIE_NAME)?.slice(1).join("=");

createServer((request, response) => {
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/health") return send(200, "ok");
  if (url.pathname === "/login" && request.method === "GET") return send(200, loginForm(""));
  if (url.pathname === "/login" && request.method === "POST") {
    let data = "";
    request.on("data", (chunk) => { data += chunk; });
    request.on("end", () => {
      const form = new URLSearchParams(data);
      const account = accounts.find((item) => item.email === form.get("email") && item.password === form.get("password"));
      if (!account) return send(401, loginForm("<p>Wrong email or password</p>"));
      // FIXTURE_FAKE_LOGIN: the form "works" (it moves the person off /login) but issues no session: the person is still signed out.
      if (process.env.FIXTURE_FAKE_LOGIN) return send(302, "", { location: "/orders" });
      const cookie = signSession(secret, { email: account.email, role: account.roleRef });
      send(302, "", { location: "/orders", "set-cookie": `${COOKIE_NAME}=${cookie}; HttpOnly; Path=/; SameSite=Lax` });
    });
    return;
  }
  const session = readSession(secret, cookieOf(request));
  // FIXTURE_FAKE_LOGIN: the orders page is public here (a signed-out person sees it, without the admin's button).
  if (!session && process.env.FIXTURE_FAKE_LOGIN && url.pathname === "/orders") return send(200, shell(`<h1>Orders</h1><p>Order 1</p>`));
  if (!session) return send(302, "", { location: "/login" });
  if (url.pathname === "/") return send(200, shell(`<h1>Home</h1><p>Signed in as ${session.role}</p><a href="/logout">Sign out</a>`));
  if (url.pathname === "/orders") {
    const exportButton = features.exportCsvFor === "all" || (features.exportCsvFor === "admin" && session.role === "admin") ? `<button type="button">Export CSV</button>` : "";
    // The logo comes from another origin: a signed-in browser must not load it.
    return send(200, shell(`<h1>Orders</h1><img src="https://cdn.example.test/logo.png" alt=""><p>Signed in as ${session.role}</p>${exportButton}`));
  }
  return send(404, shell("<h1>Not found</h1>"));
}).listen(Number(process.env.PORT), "127.0.0.1");
