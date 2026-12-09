// packages/broker/src/developer/auth-page.ts
// The auth server's own pages (the method page, refusals, sign-out answers). They stay for the CLI and review links; web sign-in never shows them.
// One dark frame in the brand's colours, the environment pill and a way back. Everything printed is escaped; the page ships no script and no remote file.

export interface AuthPageLink { href: string; label: string }

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** Where "Back to Rovara" goes: the public site, the same for every environment (the app address is the service's, which these pages do not know). */
export const BACK_TO_ROVARA_URL = "https://rovara.dev";

/** The environment names that show no pill: production is the unmarked one. Anything else (beta, a named environment) is marked. */
const UNMARKED_ENVIRONMENTS: ReadonlySet<string> = new Set(["production", "prod"]);
export const environmentPillText = (label: string): string | undefined => (UNMARKED_ENVIRONMENTS.has(label.toLowerCase()) ? undefined : label);

const STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;background:#15181d;color:#eceef1;font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.5}",
  "main{width:100%;max-width:28rem;border:1px solid rgb(255 255 255/.12);border-radius:.75rem;background:rgb(255 255 255/.04);padding:1.5rem}",
  ".top{display:flex;align-items:center;justify-content:space-between;gap:.75rem;margin-bottom:1.25rem}",
  ".brand{display:inline-flex;align-items:center;gap:.5rem;font-weight:600;letter-spacing:.01em}",
  ".brand svg{width:1.5rem;height:1.5rem;color:#eceef1}",
  ".pill{display:inline-flex;align-items:center;gap:.4rem;border:1px solid rgb(255 255 255/.12);border-radius:999px;padding:.1rem .6rem;font-size:.8rem;color:#c9ced5}",
  ".pill:before{content:'';width:.45rem;height:.45rem;border-radius:50%;background:#e5b84d}",
  "h1{font-size:1.25rem;line-height:1.3;margin:0 0 .75rem}",
  "p{margin:.5rem 0;color:#c9ced5}",
  "a{color:#eceef1}",
  "a.method{display:block;margin:.75rem 0;padding:.75rem 1rem;border:1px solid rgb(255 255 255/.18);border-radius:.5rem;text-decoration:none;color:#eceef1;background:rgb(255 255 255/.04)}",
  "a.method:hover{background:rgb(255 255 255/.1)}",
  "a:focus-visible{outline:2px solid #eceef1;outline-offset:2px}",
  ".back{margin-top:1.5rem;font-size:.9rem}",
  ".back a{color:#c9ced5}",
].join("");

const MARK = `<svg viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true"><path d="M6 19V5h6.5a4 4 0 0 1 1.7 7.62L18 19h-4.4l-3.4-5.4V19H6Zm3.4-9.5v2.4h2.9a1.2 1.2 0 0 0 0-2.4H9.4Z" fill="currentColor"/></svg>`;

/** One page in the frame. `environment` is the sign-in environment label (envLabel, else env): shown as a pill unless it is production. */
export function renderAuthPage(environment: string, title: string, paragraphs: string[], links: AuthPageLink[] = []): string {
  const pill = environmentPillText(environment);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>${escapeHtml(title)}</title>`
    + `<style>${STYLE}</style></head>`
    + `<body><main><div class="top"><span class="brand">${MARK}Rovara</span>${pill === undefined ? "" : `<span class="pill">${escapeHtml(pill)}</span>`}</div>`
    + `<h1>${escapeHtml(title)}</h1>${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}`
    + `${links.map((link) => `<a class="method" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`).join("")}`
    + `<p class="back"><a href="${BACK_TO_ROVARA_URL}">Back to Rovara</a></p></main></body></html>`;
}

/** What the hosted email sign-in is called on screen. Deployments that predate the rename still store the old display name; it is shown as the new one. */
export const EMAIL_SIGN_IN_NAME = "Continue with email";
const LEGACY_EMAIL_SIGN_IN_NAME = /^rovara sign-in$/i;
export const shownMethodName = (displayName: string): string => (LEGACY_EMAIL_SIGN_IN_NAME.test(displayName.trim()) ? EMAIL_SIGN_IN_NAME : displayName);
/** The method page's button: "Sign in with Slack", but the email sign-in already says what to do. */
export const signInButtonLabel = (methodName: string): string => (methodName === EMAIL_SIGN_IN_NAME ? methodName : `Sign in with ${methodName}`);
