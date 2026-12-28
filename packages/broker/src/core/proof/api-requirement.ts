// OP-RULES 1227 (owner C, E2): the rule for SCREENS (a test must name what the requirement names, on a page: `test-requirement-proof.ts` `visualVerdict`) is not applied to a requirement about an API call. "A caller of GET /api/echo?text=hello
// gets 200 with the text" counted as a screen because the plain word "text" is in the screen word list and the path matched the screen path pattern; a test of an API never has a screen query, so it could never pass that rule.
//
// FIRM signals only, never one loose word. A requirement is about an API when it holds
//   - an HTTP method (upper case) with a path ("GET /api/echo", "POST /orders/{id}"), or
//   - a status code said as one ("answered with 400", "gets 200", "status 404", "HTTP 500"), or
//   - an endpoint word ("endpoint", "API", "REST", "GraphQL", "webhook", "response body", "request body", "JSON response"),
// AND it names no page: no screen word and no word that says something is seen ("page", "screen", "button", "banner", "dashboard", "UI", "visible", "shows", "renders", "click" ...). A requirement that names both a page and an API stays under
// the screen rule, and so does one that is not sure: the answer is "API" only when every signal says so. Pure text; never a model. The ordinary test rules (the test failed before, passes now, names the requirement's words,
// is about the change, and the independent review) apply to such a requirement in full: only the screen rule gives way.

import { isVisualRequirement } from "@agentx/contracts";

/** An HTTP method (upper case, as an API is written) followed by a path of at least one character after the slash. */
const HTTP_METHOD_PATH = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/[\w\-.~%{}:@!$&'()*+,;=?#/]*[\w\-}/]/u;
/** A status code said as one: after the words that give a status. A count of things ("returns 200 items") is not one. */
const STATUS_CODE = /\b(?:status(?:\s+code)?(?:\s+of|\s+is)?|http|(?:is\s+)?(?:responds?|responded|answers?|answered|replies|replied)\s+with|returns?|gets?|got|receives?)\s+(?:an?\s+)?(?:http\s+)?(?:200|201|202|204|301|302|304|400|401|403|404|405|409|410|415|422|429|500|502|503|504)\b(?!\s+[\p{L}]+s\b)/iu;
/** The words that name an API: an endpoint, an API, a REST or GraphQL call, a webhook, a body of a request or response. */
const ENDPOINT_WORD = /\b(?:endpoints?|REST|GraphQL|webhooks?|JSON\s+(?:body|response)|(?:response|request)\s+bod(?:y|ies))\b|\bAPIs?\b/u;
/**
 * A word that names a screen, or says something is seen on one: the words of the screen rule's own lists (`PAGE_NAMED_TEXT` and `VISUAL_TEXT` in contracts `test-requirement-proof.ts`, but for the loose word "text"), and the words of a
 * browser and of a document (a README names an endpoint without being about the call). Any of them in the requirement (or in the plan's sentence of how it is proved) leaves it under the screen rule. A test of this file holds the two lists to it word by word.
 */
const PAGE_WORD = /\b(?:pages?|screens?|routes?|urls?|dashboards?|buttons?|banners?|badges?|menus?|dialogs?|modals?|icons?|tooltips?|toolbars?|sidebars?|navbars?|ui|user interface|see|sees|seen|show|shows|shown|display|displays|displayed|visible|appear|appears|render|renders|labels?|links?|columns?|headings?|tabs?|html|css|dom|browsers?|forms?|inputs?|toasts?|popups?|click(?:s|ed|ing)?|tap(?:s|ped)?|hover|navigates?|scrolls?|screenshots?|pictures?|images?|readme|docs?|documentation|guide|changelog|comments?|docstrings?)\b|\.mdx?\b/iu;

/**
 * Whether the requirement is about an API call and names no page (see the top of the file). `proofSentence` is the plan's own sentence of how it is proved, when it has one: it may not name a page either. False when unsure.
 */
export function isApiRequirement(text: string, proofSentence?: string): boolean {
  return !PAGE_WORD.test(text) && !PAGE_WORD.test(proofSentence ?? "") && (HTTP_METHOD_PATH.test(text) || STATUS_CODE.test(text) || ENDPOINT_WORD.test(text));
}

/** Whether the screen rule (T4 and T5: a test must name what the requirement names, on a page) judges the requirement: it reads as visual, and is not an API requirement. Read where the proof table builds the rule's claims. */
export const screenRuleApplies = (text: string, proofSentence?: string): boolean => isVisualRequirement(text, proofSentence) && !isApiRequirement(text, proofSentence);
