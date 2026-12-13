// A tiny orders app for the R3-4 tests: open sign-up with an email confirmation, form sign-in, a session kept in memory, an Orders page, and an "Export CSV" button that depends on the side's features.json (cwd) and on the user's
// role. A new user is a "member"; `set-role.mjs` (the app's own admin command) writes DATA_DIR/roles.json. With CONFIRM=off a new account needs no confirmation. The dev mailer is MAILER: `console` (the mail is on stdout), `dir:<path>` (one file per mail, like :file or
// letter_opener) or `mailpit:<url>` (POSTed to a mail catcher) or `smtp` (a plain SMTP client to SMTP_HOST and SMTP_PORT). The confirmation link names `localhost`, as a dev mailer's default host does. No dependency, no outside call. PORT, DATA_DIR and MAILER come from the environment.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";

const port = Number(process.env.PORT);
const dataDir = process.env.DATA_DIR ?? process.env.ROVARA_DATA_DIR;
const mailer = process.env.MAILER ?? "console";
const features = JSON.parse(readFileSync("features.json", "utf8"));
const users = new Map();
const tokens = new Map();
const sessions = new Map();
const shell = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title></head><body>${body}</body></html>`;
const signUpForm = (note) => shell(`<h1>Create your account</h1>${note}<form method="post" action="/signup"><label for="email">Email address</label><input id="email" name="email" type="email"><label for="password">Password</label><input id="password" name="password" type="password"><label for="again">Confirm password</label><input id="again" name="again" type="password"><button type="submit">Sign up</button></form>`);
const loginForm = (note) => shell(`<h1>Sign in</h1>${note}<form method="post" action="/login"><label for="email">Email address</label><input id="email" name="email" type="email"><label for="password">Password</label><input id="password" name="password" type="password"><button type="submit">Sign in</button></form>`);
// Users a seed made (R3-5 tests): DATA_DIR/users.json, read at each sign-in. They are confirmed and have their role.
const seeded = () => { const file = join(dataDir, "users.json"); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []; };
const roleOf = (email) => { const seed = seeded().find((user) => user.email === email); if (seed) return seed.role; return roleOfSignedUp(email); };
const roleOfSignedUp = (email) => { const file = join(dataDir, "roles.json"); return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8"))[email] ?? "member") : "member"; };

// `MAILER=smtp`: a plain SMTP client to the mail server named by SMTP_HOST and SMTP_PORT (the settings a real app reads), one mail per call.
function sendSmtp(host, smtpPort, to, body) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: smtpPort });
    const script = ["EHLO app.test", "MAIL FROM:<noreply@app.test>", `RCPT TO:<${to}>`, "DATA", `${body.replace(/\n/gu, "\r\n")}\r\n.`, "QUIT"];
    let buffer = "";
    let greeted = false;
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("close", resolve);
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (/(?:^|\r\n)\d{3} [^\r\n]*\r\n/u.test(buffer)) {
        buffer = "";
        if (!greeted) { greeted = true; }
        const next = script.shift();
        if (next === undefined) return;
        socket.write(`${next}\r\n`);
      }
    });
  });
}

async function deliver(email, link) {
  const body = `To: ${email}\nSubject: Confirm your account\n\nWelcome. Confirm your account: ${link}\n`;
  if (mailer === "console") console.log(`---- mail ----\n${body}`);
  else if (mailer.startsWith("dir:")) { mkdirSync(mailer.slice(4), { recursive: true }); writeFileSync(join(mailer.slice(4), `${Date.now()}-${randomBytes(3).toString("hex")}.txt`), body); }
  else if (mailer === "smtp") await sendSmtp(process.env.SMTP_HOST, Number(process.env.SMTP_PORT), email, body);
  else if (mailer.startsWith("mailpit:")) await fetch(`${mailer.slice(8)}/deliver`, { method: "POST", body: JSON.stringify({ to: email, text: body }) });
}
const readBody = (request) => new Promise((resolve) => { let data = ""; request.on("data", (chunk) => { data += chunk; }); request.on("end", () => resolve(new URLSearchParams(data))); });
const cookieOf = (request) => (request.headers.cookie ?? "").split(/;\s*/u).map((part) => part.split("=")).find(([name]) => name === "sid")?.[1];

createServer(async (request, response) => {
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/health") return send(200, "ok");
  if (url.pathname === "/signup" && request.method === "GET") return send(200, signUpForm(""));
  if (url.pathname === "/signup" && request.method === "POST") {
    const form = await readBody(request);
    const email = form.get("email");
    if (!email || users.has(email) || form.get("password") !== form.get("again") || (form.get("password") ?? "").length < 8) return send(422, signUpForm(`<p role="alert">Could not sign up</p>`));
    users.set(email, { password: form.get("password"), confirmed: process.env.CONFIRM === "off" });
    const token = randomBytes(12).toString("hex");
    tokens.set(token, email);
    await deliver(email, `http://localhost:${port}/confirm?token=${token}`);
    return send(200, shell("<h1>Check your email</h1><p>We sent you a link to confirm your account.</p>"));
  }
  if (url.pathname === "/confirm") {
    const email = tokens.get(url.searchParams.get("token"));
    if (!email) return send(400, shell("<h1>Bad link</h1>"));
    users.get(email).confirmed = true;
    return send(200, shell("<h1>Account confirmed</h1>"));
  }
  if (url.pathname === "/login" && request.method === "GET") return send(200, loginForm(""));
  if (url.pathname === "/login" && request.method === "POST") {
    const form = await readBody(request);
    const user = users.get(form.get("email")) ?? seeded().find((item) => item.email === form.get("email"));
    if (!user || user.confirmed === false || user.password !== form.get("password")) return send(401, loginForm("<p>Wrong email or password, or the account is not confirmed</p>"));
    const sid = randomBytes(16).toString("hex");
    sessions.set(sid, form.get("email"));
    return send(302, "", { location: "/orders", "set-cookie": `sid=${sid}; HttpOnly; Path=/; SameSite=Lax` });
  }
  const email = sessions.get(cookieOf(request));
  if (!email) return send(302, "", { location: "/login" });
  // The home page of a signed-in person has a sign-out control (what a run looks for to know a sign-in worked).
  if (url.pathname === "/") return send(200, shell(`<h1>Home</h1><button type="button">Sign out</button>`));
  if (url.pathname === "/orders") {
    const role = roleOf(email);
    const exportButton = features.exportCsvFor === "all" || (features.exportCsvFor === "admin" && role === "admin") ? `<button type="button">Export CSV</button>` : "";
    return send(200, shell(`<h1>Orders</h1><p>Signed in as ${role}</p>${exportButton}`));
  }
  return send(404, shell("<h1>Not found</h1>"));
}).listen(port, "127.0.0.1");
