// A tiny web app for the page-check tests (rung 2): the "project's own start command" is `node ../server.mjs` run in before/ or after/ (the base code and the candidate).
// It serves ./page.html at /, /members (a redirect to /login), /moved (a redirect to /dashboard), /gated (a page that asks for a password where the page asked for is), ./<name>.html at /<name> (404 when the file is not there, as a page the change adds is on the base code), /health, and a page that paints its button after the load event. No dependency, no outside call.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";

createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/health") { response.writeHead(200).end("ok"); return; }
  // A page that needs sign-in: a signed-out visit is sent to the login page (a redirect), as an app with a login wall does.
  // A page the app moved: a same-origin redirect to a dashboard, which is not a login page.
  if (path === "/moved") { response.writeHead(302, { location: "/dashboard" }).end(); return; }
  if (path === "/members") { response.writeHead(302, { location: "/login" }).end(); return; }
  const name = path === "/" ? "page" : path.slice(1);
  if (!/^[a-z-]+$/u.test(name) || !existsSync(`${name}.html`)) { response.writeHead(404, { "content-type": "text/html" }).end("<!doctype html><title>Not found</title><h1>Not found</h1>"); return; }
  response.writeHead(200, { "content-type": "text/html" }).end(readFileSync(`${name}.html`, "utf8"));
}).listen(Number(process.env.PORT), "127.0.0.1");
