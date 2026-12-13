// An orders app that keeps its sessions in a database (an express-session store), for the R3 hosted worker tests. The "database" is the JSON file DATABASE_URL names (it refuses to start without one). At start it seeds the users from Rovara's
// accounts file, as an app's own seed would. A session is a signed cookie `s:<sid>.<hmac>` (keyed by SESSION_SECRET) whose sid is a row of the database. "Export CSV" follows features.json (cwd): none (base) or admin (candidate).
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const secret = process.env.SESSION_SECRET;
const databaseUrl = process.env.DATABASE_URL;
if (!secret || !databaseUrl) { console.error("SESSION_SECRET and DATABASE_URL are required"); process.exit(1); }
const file = new URL(databaseUrl).pathname;
const accounts = JSON.parse(readFileSync(process.env.ROVARA_ACCOUNTS_FILE, "utf8")).accounts;
const features = JSON.parse(readFileSync("features.json", "utf8"));
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { users: [], sessions: [] });
const seeded = load();
for (const [index, account] of accounts.entries()) if (!seeded.users.some((user) => user.email === account.email)) seeded.users.push({ id: index + 1, email: account.email, role: account.roleRef });
writeFileSync(file, JSON.stringify(seeded));

const shell = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title></head><body>${body}</body></html>`;
const cookieOf = (request) => (request.headers.cookie ?? "").split(/;\s*/u).map((part) => part.split("=")).find(([name]) => name === "connect.sid")?.slice(1).join("=");
function roleOf(request) {
  const value = decodeURIComponent(cookieOf(request) ?? "");
  const match = /^s:([^.]+)\.(.+)$/u.exec(value);
  if (!match || createHmac("sha256", secret).update(match[1]).digest("base64").replace(/=+$/u, "") !== match[2]) return null;
  const db = load();
  const session = db.sessions.find((row) => row.sid === match[1]);
  return db.users.find((user) => user.id === session?.sess?.passport?.user)?.role ?? null;
}
createServer((request, response) => {
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/health") return send(200, "ok");
  if (url.pathname === "/login") return send(200, shell("<h1>Sign in</h1>"));
  const role = roleOf(request);
  if (role === null) return send(302, "", { location: "/login" });
  if (url.pathname === "/") return send(200, shell(`<h1>Home</h1><p>Signed in as ${role}</p><a href="/logout">Sign out</a>`));
  if (url.pathname === "/orders") return send(200, shell(`<h1>Orders</h1><p>Signed in as ${role}</p>${features.exportCsvFor === "admin" && role === "admin" ? `<button type="button">Export CSV</button>` : ""}`));
  return send(404, shell("<h1>Not found</h1>"));
}).listen(Number(process.env.PORT), "127.0.0.1");
