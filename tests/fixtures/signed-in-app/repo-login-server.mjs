// An orders app whose test users come from the REPO's own login (the R3 hosted worker tests): the repo's seed (`seed.js`, run by `npm run db:seed`) writes users.json, and a Playwright setup project would save browser states.
// It signs in by form against users.json and keeps an HMAC-signed session cookie keyed by a constant of its own; it reads no Rovara file. "Export CSV" follows features.json (cwd): none (base) or admin (candidate). PORT comes from the environment.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { COOKIE_NAME, readSession, signSession } from "./session.mjs";

const SECRET = "repo-login-fixture-secret";
const features = JSON.parse(readFileSync("features.json", "utf8"));
const users = () => (existsSync("users.json") ? JSON.parse(readFileSync("users.json", "utf8")) : []);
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
      const user = users().find((item) => item.email === form.get("email") && item.password === form.get("password"));
      if (!user) return send(401, loginForm("<p>Wrong email or password</p>"));
      send(302, "", { location: "/orders", "set-cookie": `${COOKIE_NAME}=${signSession(SECRET, { email: user.email, role: user.role })}; HttpOnly; Path=/; SameSite=Lax` });
    });
    return;
  }
  const session = readSession(SECRET, cookieOf(request));
  if (!session) return send(302, "", { location: "/login" });
  if (url.pathname === "/") return send(200, shell(`<h1>Home</h1><p>Signed in as ${session.role}</p><a href="/logout">Sign out</a>`));
  if (url.pathname === "/orders") return send(200, shell(`<h1>Orders</h1><p>Signed in as ${session.role}</p>${features.exportCsvFor === "admin" && session.role === "admin" ? `<button type="button">Export CSV</button>` : ""}`));
  return send(404, shell("<h1>Not found</h1>"));
}).listen(Number(process.env.PORT), "127.0.0.1");
