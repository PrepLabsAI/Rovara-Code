// A customer-style orders app that signs in through a hosted service (the R3 hosted worker tests): Supabase (its own form, whose server side calls the provider's REST API) or Clerk (a `__session` token it checks with
// `CLERK_JWT_KEY`). It reads only its environment, calls only the address the environment gives it, and shows "Export CSV" by the side's features.json (cwd): none (base), admin (candidate) or, with `realProviderImage`, also
// a picture from a real provider's host (the control for a page that reaches outside). PORT comes from the environment.
import { createServer } from "node:http";
import { createPublicKey, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";

const features = JSON.parse(readFileSync("features.json", "utf8"));
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
const shell = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Orders</title></head><body>${body}</body></html>`;
const loginForm = (note) => shell(`<h1>Sign in</h1>${note}<form method="post" action="/login"><label for="email">Email address</label><input id="email" name="email" type="email"><label for="password">Password</label><input id="password" name="password" type="password"><button type="submit">Sign in</button></form>`);
const cookiesOf = (request) => Object.fromEntries((request.headers.cookie ?? "").split(/;\s*/u).filter(Boolean).map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));

/** The role of the signed-in person, or null: Supabase asks its own server, Clerk checks the token's signature with the public key it was given. */
async function roleOf(cookies) {
  if (supabaseUrl) {
    const token = cookies["sb-access-token"];
    if (!token) return null;
    const answer = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { apikey: supabaseKey, authorization: `Bearer ${token}` } }).catch(() => undefined);
    return answer?.status === 200 ? ((await answer.json()).app_metadata?.role ?? null) : null;
  }
  const token = cookies["__session"];
  if (!token || !process.env.CLERK_JWT_KEY) return null;
  const [head, body, signature] = token.split(".");
  const pem = createPublicKey(`-----BEGIN PUBLIC KEY-----\n${process.env.CLERK_JWT_KEY.replace(/(.{64})/gu, "$1\n")}\n-----END PUBLIC KEY-----\n`);
  const ok = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(pem, Buffer.from(signature ?? "", "base64url"));
  const claims = ok ? JSON.parse(Buffer.from(body, "base64url").toString("utf8")) : undefined;
  return claims !== undefined && claims.exp > Date.now() / 1000 ? (claims.metadata?.role ?? null) : null;
}

createServer((request, response) => {
  const send = (status, body, headers = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
  const url = new URL(request.url, "http://localhost");
  void (async () => {
    if (url.pathname === "/health") return send(200, "ok");
    if (url.pathname === "/login" && request.method === "GET") return send(200, loginForm(""));
    if (url.pathname === "/login" && request.method === "POST" && supabaseUrl) {
      let data = "";
      for await (const chunk of request) data += chunk;
      const form = new URLSearchParams(data);
      const answer = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: supabaseKey, "content-type": "application/json" }, body: JSON.stringify({ email: form.get("email"), password: form.get("password") }) }).catch(() => undefined);
      if (answer?.status !== 200) return send(401, loginForm("<p>Wrong email or password</p>"));
      return send(302, "", { location: "/orders", "set-cookie": `sb-access-token=${(await answer.json()).access_token}; HttpOnly; Path=/; SameSite=Lax` });
    }
    const role = await roleOf(cookiesOf(request));
    if (role === null) return send(302, "", { location: "/login" });
    if (url.pathname === "/") return send(200, shell(`<h1>Home</h1><p>Signed in as ${role}</p><a href="/logout">Sign out</a>`));
    if (url.pathname === "/orders") {
      const exportButton = features.exportCsvFor === "admin" && role === "admin" ? `<button type="button">Export CSV</button>` : "";
      const outside = features.realProviderImage ? `<img src="https://project.supabase.co/storage/v1/object/public/logo.png" alt="">` : "";
      return send(200, shell(`<h1>Orders</h1>${outside}<p>Signed in as ${role}</p>${exportButton}`));
    }
    return send(404, shell("<h1>Not found</h1>"));
  })();
}).listen(Number(process.env.PORT), "127.0.0.1");
