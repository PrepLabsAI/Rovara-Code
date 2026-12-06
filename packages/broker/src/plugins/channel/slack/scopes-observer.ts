// Slack tells which scopes a token holds in the `x-oauth-scopes` header of every Web API answer. The broker's wiring registers ONE observer here; the two places Rovara calls Slack with a
// bot token (aws/slack-web.ts's transport and this plugin's web.ts) tell it the token and the header. The observer is best effort: it never changes a call's answer and never keeps the token.
export type SlackScopesObserver = (token: string, scopesHeader: string) => void;
let observer: SlackScopesObserver | undefined;

/** Registers the observer (`undefined` removes it). Returns what it replaced, so a test can put it back. */
export function setSlackScopesObserver(next: SlackScopesObserver | undefined): SlackScopesObserver | undefined {
  const before = observer;
  observer = next;
  return before;
}

/** Tells the observer the scopes header of a Web API answer, when there is one. */
export function observeSlackScopes(token: string, response: { headers?: { get?: (name: string) => string | null } }): void {
  if (observer === undefined) return;
  const header = response.headers?.get?.("x-oauth-scopes");
  if (typeof header !== "string" || header === "") return;
  try { observer(token, header); } catch { /* best effort */ }
}
