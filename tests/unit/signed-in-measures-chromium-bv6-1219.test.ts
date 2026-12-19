// BV6: typed steps AFTER the sign-in, and the `state` and `focusTrap` kinds, read by the signed-in step program in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one). A small app of this file
// has a sign-in form, a signed-in marker and a settings page behind sign-in; its base code has a settings button that opens a dialog with no focus trap and no `aria-expanded`, its candidate code has both. What is real: the step
// program (`runSignedInStep`): the form sign-in, the marker, the role's page checks, then the measure visits made from the session (typed steps, BV2's reads, the canary, the focus trap), and the strict reading of its lines
// (`parseSignedInStepOutput`). Every verdict is BV1's judge recomputing it from the reads (`judgePageMeasureSide`), never the step's word.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, judgePageMeasureSide, type PageMeasureExpectation, type SignedInMeasureAssertion, type SignedInMeasureRead,
} from "@agentx/contracts";
import { axeCoreSource } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { SignedInStepPlanSchema, parseSignedInStepOutput, runSignedInStep, signedInStepAssertionsOf, signedInStepMeasuresOf, type SignedInStepPlan } from "../../packages/verifier/src/executor/signed-in-step.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const EMAIL = "admin@rovara.test";
const PASSWORD = "a-long-random-password-1";
const SECRET_WORD = "Quokkaplex";
type Code = "base" | "candidate" | "no_session" | "signs_out" | "bad_reload";

const html = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${SECRET_WORD}</title></head><body><main>${body}<p>${SECRET_WORD}</p></main></body></html>`;
/** The settings page. Base: the dialog opens, focus can leave it, Escape does nothing, and the button has no `aria-expanded`. Candidate: a WAI-ARIA dialog. */
function settingsPage(code: Code): string {
  const trap = code === "candidate"
    ? `o.setAttribute("aria-expanded","false");o.onclick=()=>{d.hidden=false;o.setAttribute("aria-expanded","true");a.focus()};
       d.addEventListener("keydown",(e)=>{if(e.key==="Escape"){d.hidden=true;o.setAttribute("aria-expanded","false");o.focus()}if(e.key==="Tab"){e.preventDefault();(document.activeElement===a?b:a).focus()}});`
    : `o.onclick=()=>{d.hidden=false;a.focus()};`;
  // `signs_out`: a "Leave" button ends the session and paints a signed-out page on the same path (no redirect to a sign-in page).
  const leave = code === "signs_out" ? `<button id="so">Leave</button>` : "";
  const leaveScript = code === "signs_out" ? `document.getElementById("so").onclick=async()=>{await fetch("/logout");document.querySelector("main").innerHTML="<p>Bye</p>"};` : "";
  return html(`<h1>Settings</h1>${leave}<button id="o">Open settings</button><div role="dialog" aria-label="Team settings" id="d" hidden><button id="a">Save</button><button id="b">Cancel</button></div><button>Outside</button>
    <script>const d=document.getElementById("d"),o=document.getElementById("o"),a=document.getElementById("a"),b=document.getElementById("b");${trap}${leaveScript}</script>`);
}

/** One side's app: `/login` (form), `/` (the signed-in marker), `/settings` behind sign-in. `no_session` is an app whose session does not hold on `/settings` (it sends the person back to the sign-in page). */
async function startApp(code: Code): Promise<{ port: number; server: Server }> {
  let settingsLoads = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://app.invalid");
    const signedIn = /(?:^|;\s*)sid=ok(?:;|$)/u.test(request.headers.cookie ?? "");
    const send = (status: number, body: string, headers: Record<string, string> = {}) => { response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(body); };
    if (url.pathname === "/login" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      request.on("end", () => {
        const form = new URLSearchParams(body);
        if (form.get("email") === EMAIL && form.get("password") === PASSWORD) send(303, "", { location: "/", "set-cookie": "sid=ok; Path=/; HttpOnly; SameSite=Lax" });
        else send(200, html("<p>Wrong password</p>"));
      });
      return;
    }
    if (url.pathname === "/logout") { send(200, "", { "set-cookie": "sid=; Path=/; Max-Age=0" }); return; }
    if (url.pathname === "/login") { send(200, html(`<form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`)); return; }
    if (!signedIn) { send(302, "", { location: "/login" }); return; }
    if (url.pathname === "/") { send(200, html(`<a href="/logout">Sign out</a>`)); return; }
    // `bad_reload`: the page check's load and the measure visit's load answer; every later load (a focus trap's reload) is a server error.
    if (url.pathname === "/settings" && code === "bad_reload" && (settingsLoads += 1) > 2) { send(500, html("<p>Oops</p>")); return; }
    if (url.pathname === "/settings" && code !== "no_session") { send(200, settingsPage(code)); return; }
    if (url.pathname === "/settings") { send(302, "", { location: "/login" }); return; }
    send(404, html("<p>Not found</p>"));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as AddressInfo).port, server };
}

const recipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" },
  roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }], network: "internal", egress: "none",
});
const opener = { role: "button", name: "Open settings" } as const;
const openIt = [{ do: "click" as const, target: opener }];
const MEASURES: SignedInMeasureAssertion[] = [
  { id: "sm1.1", route: "/settings", viewport: undefined, steps: openIt, expectation: { kind: "state", test: { op: "expanded", by: opener, value: true } } },
  { id: "sm1.2", route: "/settings", viewport: undefined, steps: openIt, expectation: { kind: "focusTrap", dialog: { role: "dialog", name: "Team settings" }, opener, tabs: 4 } },
  { id: "sm1.3", route: "/settings", viewport: { preset: "phone" }, steps: [], expectation: { kind: "visible", by: { role: "heading", name: "Settings" } } },
  { id: "sm1.4", route: "/missing", viewport: undefined, steps: [], expectation: { kind: "visible", by: { text: "Anything" } } },
];

let browser: Browser | undefined;
let axeSource: string | undefined;
const servers: Server[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); axeSource = await axeCoreSource(); });
afterAll(async () => { await browser?.close(); await Promise.all(servers.map((server) => new Promise((done) => server.close(done)))); });

/** One step of the role on one side's code: the program's lines, read back strictly. */
async function stepOn(code: Code, measures: readonly SignedInMeasureAssertion[] = MEASURES, side: "base" | "candidate" = code === "candidate" ? "candidate" : "base") {
  const { port, server } = await startApp(code);
  servers.push(server);
  const plan: SignedInStepPlan = SignedInStepPlanSchema.parse({
    schemaVersion: "signed-in-step/v1", side, port, readyPath: "/login", path: "a", recipe, roleProfileId: "admin", runMs: 90_000,
    assertions: [{ id: "pc1.1", route: "/settings", kind: "visible", by: { role: "heading", name: "Settings" } }], measures,
  });
  const lines = await runSignedInStep(plan, { account: { email: EMAIL, password: PASSWORD } }, { browser: browser!, waitReady: async () => "ready", axeSource: async () => axeSource });
  const stdout = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return { lines, stdout, output: parseSignedInStepOutput(stdout, signedInStepAssertionsOf(plan), signedInStepMeasuresOf(plan)) };
}

const verdictOf = (expectation: PageMeasureExpectation, read: SignedInMeasureRead | undefined): string => {
  if (read === undefined) return "missing";
  const judged = judgePageMeasureSide(expectation, read.side, policy);
  return judged.verdict === "could_not_check" ? `cnc:${judged.reason}` : judged.verdict;
};
const verdicts = (measures: ReadonlyMap<string, SignedInMeasureRead> | undefined) => Object.fromEntries(MEASURES.map((measure) => [measure.id, verdictOf(measure.expectation, measures?.get(measure.id))]));

describe.skipIf(skipWithoutChromium)("signed-in measure checks: typed steps after the sign-in, state and focus trap, in a real Chromium", () => {
  it("on the base code: signed in, the click is taken, and the state and the focus trap FAIL (measured, not guessed)", async () => {
    const { output } = await stepOn("base");
    expect(output?.signIn).toBe("ok");
    expect(output?.verdicts.get("pc1.1")).toBe("pass");
    expect(output?.measurePolicyId).toBe(policy.id);
    expect(verdicts(output?.measures)).toEqual({ "sm1.1": "fail", "sm1.2": "fail", "sm1.3": "pass", "sm1.4": "fail" });
    expect(output?.measures.get("sm1.3")?.viewport).toEqual({ width: 375, height: 812 });
    expect(output?.measures.get("sm1.4")?.side).toEqual({ result: "fail", reads: [{ type: "absent", what: "page" }, { type: "absent", what: "page" }] });
  }, 120_000);

  it("on the candidate code: the same steps signed in, and the state and the focus trap PASS", async () => {
    const { output } = await stepOn("candidate");
    expect(output?.signIn).toBe("ok");
    expect(verdicts(output?.measures)).toEqual({ "sm1.1": "pass", "sm1.2": "pass", "sm1.3": "pass", "sm1.4": "fail" });
    const trap = output?.measures.get("sm1.2")?.side;
    expect(trap?.result === "pass" ? trap.reads[0] : undefined).toEqual({ type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true });
  }, 120_000);

  it("a session that does not hold on the page is 'couldn't check: needs sign-in', never a failure of a positive", async () => {
    const { output } = await stepOn("no_session", MEASURES.slice(0, 2));
    expect(output?.signIn).toBe("ok");
    for (const id of ["sm1.1", "sm1.2"]) expect(output?.measures.get(id)?.side).toEqual({ result: "could_not_check", reason: "needs_sign_in" });
  }, 120_000);

  it("a session the visit's steps ended on the same path (no sign-in redirect) is 'needs sign-in': its 'does not see it' never passes for free", async () => {
    const hiddenAfterLeave: SignedInMeasureAssertion = { id: "sm2.1", route: "/settings", viewport: undefined, steps: [{ do: "click", target: { role: "button", name: "Leave" } }], expectation: { kind: "hidden", by: opener } };
    const { output } = await stepOn("signs_out", [hiddenAfterLeave]);
    expect(output?.signIn).toBe("ok");
    expect(output?.measures.get("sm2.1")?.side).toEqual({ result: "could_not_check", reason: "needs_sign_in" });
  }, 120_000);

  it("a focus trap's reload that answers a server error is 'couldn't check', never a measured base failure", async () => {
    const { output } = await stepOn("bad_reload", [MEASURES[1]!]);
    expect(output?.signIn).toBe("ok");
    expect(output?.measures.get("sm1.2")?.side).toEqual({ result: "could_not_check", reason: "page_not_painted" });
  }, 120_000);

  it("no page text leaves the step: no line carries the page's words, the account or the password", async () => {
    const { stdout } = await stepOn("candidate", MEASURES.slice(0, 1));
    const text = stdout.toString("utf8");
    for (const word of [SECRET_WORD, "Team settings", "Open settings", PASSWORD]) expect(text).not.toContain(word);
  }, 120_000);
});
