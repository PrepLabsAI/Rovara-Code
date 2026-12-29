// OP-RULES 1227 (owner C, E2): the screen rule (T4 and T5, `test-requirement-proof.ts` `visualVerdict`: a test must name what the requirement names, on a page, be about the change by importing a source file the change touched, and hold a
// positive expectation) is not applied to a requirement that is a CALL: "A caller of GET /api/echo?text=hello gets 200 with the text and its character count" counted as a screen because the plain word "text" and the path are in the screen
// word lists, and a test of a call never has a screen query. The lift is narrow, and every part must hold:
//   1. the sentence's SUBJECT is the call: "GET /path ...", "a caller / call / request of|to [GET] /path ...", or "Calling|Requesting GET /path ..." (the path starts the call; a status code or an endpoint word alone is no signal);
//   2. no page word in the requirement (a page, a screen, "shows", "sees", a button, a browser, a README ...); in the plan's sentence of how it is proved, a page word keeps the screen rule too, but "route" and "url" are allowed there
//      (a test "calls the echo route");
//   3. no changed test looks at a screen (a DOM or browser query or expectation: `UI_TEST_API`); and
//   4. some changed test contains the path the requirement names.
// What an API row no longer gets: the screen rule's own two checks, that a changed test NAMES the requirement's words (T4) and that the test imports a source file the change touched and holds a positive expectation (T5). It still gets every
// ordinary rule: the test failed on the unchanged code and passes now, nothing weakened, and the independent review (does it check what is asked, fail for the right reason, is it real). Anything not sure keeps the screen rule as today.
// Pure text; never a model.

import { UI_TEST_API, isVisualRequirement } from "@agentx/contracts";

/**
 * A word that names a screen, or says something is seen on one: the words of the screen rule's own lists (`PAGE_NAMED_TEXT` and `VISUAL_TEXT` in contracts `test-requirement-proof.ts`, but for the loose word "text"), and the words of a
 * browser and of a document (a README names an endpoint without being about the call). A test of this file holds the two lists to it word by word.
 */
const PAGE_WORD = /\b(?:pages?|screens?|routes?|urls?|dashboards?|buttons?|banners?|badges?|menus?|dialogs?|modals?|icons?|tooltips?|toolbars?|sidebars?|navbars?|ui|user interface|see|sees|seen|show|shows|shown|display|displays|displayed|visible|appear|appears|render|renders|labels?|links?|columns?|headings?|tabs?|html|css|dom|browsers?|forms?|inputs?|toasts?|popups?|click(?:s|ed|ing)?|tap(?:s|ped)?|hover|navigates?|scrolls?|screenshots?|pictures?|images?|readme|docs?|documentation|guide|changelog|comments?|docstrings?)\b|\.mdx?\b/iu;
/**
 * The requirement's own subject is the call: "GET /x ...", "a caller / call / request of|to [GET] /x (or /api/x) ...", or (OP-RULES2 1228, owner approved) an opening "Calling GET /x ..." / "Requesting GET /x ..." (there the method is required,
 * and no word stands before the opening). The path is the first group.
 */
const CALL_SUBJECT = /^\s*(?:(?:[Cc]alling|[Rr]equesting)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+|(?:(?:[Aa]n?|[Tt]he|[Aa]ny|[Ee]very|[Ee]ach)\s+)?(?:(?:[Cc]allers?|[Cc]lients?|[Cc]alls?|[Rr]equests?)\s+(?:of|to|for)\s+(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+))(\/[\w\-.~%/]*[\w-])/u;
/** In the plan's sentence of proof a route or a URL is what the test calls, not a page. */
const ROUTE_WORDS = /\b(?:routes?|urls?)\b/giu;

/** Whether the sentence is about a call and names no page (parts 1 and 2). `proofSentence` is the plan's own sentence of how it is proved, when it has one. False when unsure. */
export const isApiRequirement = (text: string, proofSentence?: string): boolean => CALL_SUBJECT.test(text) && !PAGE_WORD.test(text) && !PAGE_WORD.test((proofSentence ?? "").replace(ROUTE_WORDS, " "));

/** Parts 3 and 4: no changed test looks at a screen, and some changed test contains the path the requirement names (not as a part of a longer path). */
const testsNameTheCall = (text: string, tests: ReadonlyArray<{ source: string }>): boolean => {
  const path = CALL_SUBJECT.exec(text)?.[1];
  return path !== undefined && !tests.some((test) => UI_TEST_API.test(test.source)) && tests.some((test) => new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-])`, "u").test(test.source));
};

/** Whether the screen rule (T4 and T5) judges the requirement: it reads as visual, and is not a call that the changed tests call (parts 1 to 4). Read where the proof table builds the rule's claims. */
export const screenRuleApplies = (text: string, proofSentence: string | undefined, tests: ReadonlyArray<{ source: string }>): boolean => isVisualRequirement(text, proofSentence) && !(isApiRequirement(text, proofSentence) && testsNameTheCall(text, tests));
