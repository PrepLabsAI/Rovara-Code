// FF rung 3 (FABLE-E2E-REVIEW-1211 2.7): proof that a sign-in WORKED, by something a signed-in person sees.
//
// A form that moved the person off the sign-in path, a cookie that was set, a stand-in session that was added to the context: none of those says the app took the person for signed in. A member who is in fact signed out passes
// every "does not see it" assertion for free, and a signed-in check that proves "the admin sees it and the member does not" would then prove nothing about roles. So after every sign-in, whatever the session path, the run opens one
// page in the new session and requires a positive marker: the recipe's own marker, else a sign-out control (a link or button a person only gets once signed in). No marker shown is a sign-in that did not work, which the check
// reports as "couldn't check", never a pass.
import type { Page } from "playwright-core";
import { PAGE_CHECK_ROLES, type SignedInMarker } from "@agentx/contracts";

/** The name of the control a signed-in person gets: "Sign out", "Log out", "Logout", "Sign off". */
export const SIGN_OUT_NAME = /^\s*(?:sign|log)[\s-]?(?:out|off)\s*$/iu;
export const MARKER_PATH = "/";
const STEP_MS = 5_000;
const MARKER_WAIT_MS = 3_000;
const POLL_MS = 100;
/** The paths of a sign-in page: a session the app took for signed out is sent here. */
const SIGN_IN_PATH = /(?:^|\/)(?:log-?in|sign-?in|signin|sign-?up|auth)(?:\/|$)/iu;
const ROLES: ReadonlySet<string> = new Set(PAGE_CHECK_ROLES);

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

async function anyShown(page: Page, marker: SignedInMarker | undefined): Promise<boolean> {
  const locators = marker === undefined
    ? [page.getByRole("link", { name: SIGN_OUT_NAME }), page.getByRole("button", { name: SIGN_OUT_NAME })]
    : "role" in marker.by ? (ROLES.has(marker.by.role) ? [page.getByRole(marker.by.role, { name: marker.by.name })] : []) : [page.getByText(marker.by.text)];
  for (const locator of locators) if (await locator.first().isVisible().catch(() => false)) return true;
  return false;
}

/**
 * True only when the page the run opens for this session answered 2xx on the app's own origin, is not a sign-in page, and shows the marker within the wait. Never throws: a page that cannot be read is a marker that is not shown.
 * `page` is a fresh page of the session's context; the caller closes it.
 */
export async function signedInMarkerShown(page: Page, origin: string, marker?: SignedInMarker): Promise<boolean> {
  try {
    const response = await page.goto(new URL(marker?.path ?? MARKER_PATH, origin).href, { waitUntil: "load", timeout: STEP_MS });
    if (response === null || response.status() < 200 || response.status() > 299) return false;
    const here = new URL(page.url());
    if (here.origin !== origin || SIGN_IN_PATH.test(here.pathname)) return false;
    const until = Date.now() + MARKER_WAIT_MS;
    for (;;) {
      if (await anyShown(page, marker)) return true;
      if (Date.now() >= until) return false;
      await pause(POLL_MS);
    }
  } catch { return false; }
}
