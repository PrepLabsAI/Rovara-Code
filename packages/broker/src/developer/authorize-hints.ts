// packages/broker/src/developer/authorize-hints.ts
// The display hints a sign-in start carries to its provider and back. None of them decides who is signed in.
import type { DeveloperSignInMethod } from "@agentx/contracts";

export interface AuthorizeHints { workspaceHint?: string | undefined; accountChooser?: boolean | undefined }

/** #27: GitHub's own parameter (`prompt=select_account`) forces its account picker; this is the only value Code accepts or passes on. */
export const ACCOUNT_CHOOSER_PROMPT = "select_account";
export const wantsAccountChooser = (prompt: string | null): boolean => prompt === ACCOUNT_CHOOSER_PROMPT;

/** What each provider is told: the Slack workspace the browser remembers (Slack only), the account chooser (GitHub only). */
export function providerHints(method: DeveloperSignInMethod, hints: AuthorizeHints): { workspaceHint?: string; accountChooser?: boolean } {
  if (method === "slack" && hints.workspaceHint !== undefined) return { workspaceHint: hints.workspaceHint };
  if (method === "github" && hints.accountChooser === true) return { accountChooser: true };
  return {};
}

/** The method page's link to one method, carrying the same hints on to the provider. */
export function methodPageHref(authorizeEndpoint: string, requestId: string, method: DeveloperSignInMethod, hints: AuthorizeHints): string {
  const base = `${authorizeEndpoint}?request=${encodeURIComponent(requestId)}&method=${method}`;
  const { workspaceHint, accountChooser } = providerHints(method, hints);
  if (workspaceHint !== undefined) return `${base}&slack_team=${workspaceHint}`;
  return accountChooser === true ? `${base}&prompt=${ACCOUNT_CHOOSER_PROMPT}` : base;
}

/** #5: `error_detail=cancelled` on the answer to the web app, only when the provider itself said the person denied (`error=access_denied`). Nothing else gets a detail. */
export const CANCELLED_AT_PROVIDER = "cancelled";
export const cancelDetail = (providerError: string | null): { error_detail?: string } => (providerError === "access_denied" ? { error_detail: CANCELLED_AT_PROVIDER } : {});
