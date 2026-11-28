// #1648: a person's connected sign-ins from the CLI (the routes of broker/src/aws/sign-in-link-routes.ts; owner decision 2026-11-28):
//   rovara signins                          GET  /v1/dev/me/sign-ins            the ways you sign in: the first one, and each connected one
//   rovara signins link <slack|github>      POST /v1/dev/me/sign-ins/link       start: the provider's page, coming back to this computer's loopback callback
//                                           POST /v1/dev/me/sign-ins/link/finish  finish, in the same sign-in, with the browser's one-time code and this run's PKCE verifier
// The browser comes back to http://127.0.0.1:<port>/callback with `link_id` and `link_code` (or `link_error`) and this run's state; anything else is refused and
// waited past, so no other web page can finish or cancel it. Refusals are the server's fixed words.
import { createServer } from "node:http";
import { agentXError, type LinkableSignInMethod } from "@agentx/contracts";
import { createPkceParameters, openSystemBrowser } from "../auth.js";
import { appRequest, result, str, type AppResult } from "../session/app-request.js";
import type { DeveloperSessionDeps } from "./session.js";

const SIGN_INS_PATH = "/v1/dev/me/sign-ins";
const METHOD_WORDS: Record<string, string> = { slack: "Slack", oidc: "your company sign-in", github: "GitHub" };
export const LINKABLE = ["slack", "github"] as const satisfies readonly LinkableSignInMethod[];
const ENDED: Record<string, string> = {
  cancelled: "the sign-in was cancelled on the provider's page; nothing was connected",
  refused: "that sign-in can't be connected to your account",
  failed: "the provider's sign-in did not finish; nothing was connected, try again",
};

export async function signInsList(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const answer = await appRequest(deps, env, SIGN_INS_PATH);
  const rows = (Array.isArray(answer.body.signIns) ? answer.body.signIns : []).filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  const lines = rows.map((row) => `  ${METHOD_WORDS[str(row.method)] ?? str(row.method)}${row.primary === true ? " (the first way you signed in; it can't be removed)" : typeof row.linkedAt === "string" ? ` (connected ${row.linkedAt.slice(0, 10)})` : ""}`);
  const missing = LINKABLE.filter((method) => !rows.some((row) => row.method === method));
  return result(answer, { signIns: rows }, [
    `You sign in to AgentX environment ${answer.env} with:`, ...lines,
    ...(missing.length === 0 ? [] : [`To connect ${missing.map((method) => METHOD_WORDS[method]).join(" or ")} too: rovara signins link ${missing.join("|")}`]),
  ].join("\n") + "\n");
}

/** The loopback listener for the link's return: one run's state, `link_id` and `link_code`, or the provider's `link_error`. */
async function linkCallback(state: string, timeoutMs: number): Promise<{ redirectUri: string; answer: Promise<{ linkId: string; linkCode: string }>; close(): void }> {
  let settle!: { resolve(value: { linkId: string; linkCode: string }): void; reject(error: Error): void };
  const answer = new Promise<{ linkId: string; linkCode: string }>((resolve, reject) => { settle = { resolve, reject }; });
  answer.catch(() => undefined);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
      response.writeHead(400, { "content-type": "text/plain" }).end("Not a Rovara sign-in callback.");
      return;
    }
    const failure = url.searchParams.get("link_error");
    const linkId = url.searchParams.get("link_id"), linkCode = url.searchParams.get("link_code");
    if (failure !== null || linkId === null || linkCode === null) {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Nothing was connected. You can close this window.");
      settle.reject(agentXError("AUTH_REQUIRED", ENDED[failure ?? ""] ?? ENDED.failed!));
      return;
    }
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Rovara is connecting this sign-in. You can close this window.");
    settle.resolve({ linkId, linkCode });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") throw agentXError("RUNTIME_UNAVAILABLE", "could not listen on this computer for the sign-in to come back");
  const timer = setTimeout(() => settle.reject(agentXError("AUTH_REQUIRED", "the sign-in timed out; nothing was connected, run the command again")), timeoutMs);
  timer.unref();
  return { redirectUri: `http://127.0.0.1:${address.port}/callback`, answer, close: () => { clearTimeout(timer); server.close(); } };
}

export interface LinkOptions { browser: boolean; write(line: string): void; openBrowser?(url: string): Promise<void>; timeoutMs?: number }

export async function signInsLink(deps: DeveloperSessionDeps, env: string | undefined, method: string, options: LinkOptions): Promise<AppResult> {
  if (!(LINKABLE as readonly string[]).includes(method)) throw agentXError("CONFIG_INVALID", "you can connect slack or github");
  const pkce = createPkceParameters();
  const callback = await linkCallback(pkce.state, options.timeoutMs ?? 300_000);
  try {
    const started = await appRequest(deps, env, `${SIGN_INS_PATH}/link`, { method: "POST", body: { method, challenge: pkce.challenge, returnTo: callback.redirectUri, state: pkce.state } });
    // Read as sent (not cut for a terminal line): the provider's page address can be long, and the link id goes back to the server.
    const authorizeUrl = typeof started.body.authorizeUrl === "string" ? started.body.authorizeUrl : "";
    const linkId = typeof started.body.linkId === "string" ? started.body.linkId : "";
    if (!/^https:\/\/[^\s]+$/u.test(authorizeUrl) || !/^lnk_[A-Za-z0-9_-]{43}$/u.test(linkId)) throw agentXError("RUNTIME_UNAVAILABLE", "AgentX answered with something unexpected; try again");
    if (options.browser) {
      options.write(`Opening your browser to sign in with ${METHOD_WORDS[method]}. If it does not open, open this link: ${authorizeUrl}`);
      await (options.openBrowser ?? openSystemBrowser)(authorizeUrl).catch(() => undefined);
    } else {
      options.write(`Open this link in a browser on this computer and sign in with ${METHOD_WORDS[method]}: ${authorizeUrl}`);
    }
    const back = await callback.answer;
    if (back.linkId !== linkId) throw agentXError("AUTH_REQUIRED", ENDED.failed!);
    const finished = await appRequest(deps, env, `${SIGN_INS_PATH}/link/finish`, { method: "POST", body: { linkId, linkCode: back.linkCode, verifier: pkce.verifier } });
    return result(finished, { method }, `Connected ${METHOD_WORDS[method]} to your account. You can now sign in to AgentX environment ${finished.env} with it too.\n`);
  } finally {
    callback.close();
  }
}
