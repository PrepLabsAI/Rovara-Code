// Who can join a company, and asking to join (auth and onboarding redesign 1209, sections C1, C4 S3/S7/S14, C6, C7, C11).
// One setting per company ("Who can join": invite only, request to join, auto-join), the "found for you" list a signed-in person with no company sees,
// the request a person makes, and what a company owner or admin does with it. This file holds the shapes and the words Cloud's Start, Request sent and
// People screens use; Code's broker (packages/broker/src/aws/company-join-routes.ts) answers them and the sign-in service (packages/broker/src/developer/company-join.ts) writes them.
// This package imports nothing of Code's: the words below are the ones Code and Cloud both say.
import { z } from "zod";

/** The three answers to "Who can join". Auto-join only ever makes a plain member. */
export const JOIN_POLICIES = ["invite_only", "request", "auto_join"] as const;
export const JoinPolicySchema = z.enum(JOIN_POLICIES);
export type JoinPolicy = z.infer<typeof JoinPolicySchema>;

/**
 * What a company has until an owner or admin chooses: people in its Slack workspace may ask to join once the Slack app is connected, and no one may before that (invite only).
 * Auto-join is never a default; an admin turns it on.
 */
export const defaultJoinPolicy = (slackConnected: boolean): JoinPolicy => (slackConnected ? "request" : "invite_only");

/**
 * How long a request waits for an answer: 14 days. Long enough to outlast a holiday week or an admin who is away for a while; short enough that a request from someone who has since left
 * the Slack workspace does not wait for months. The approval checks the person's Slack standing again at the moment of approval, so an old request is never trusted on its age.
 */
export const JOIN_REQUEST_DAYS = 14;
/** After a decline, the person may ask the same company again after this many days (design C6). */
export const JOIN_DECLINE_COOLDOWN_DAYS = 7;
/** After the person cancels their own request, they may ask the same company again after this many minutes (stops a loop of ask, cancel, ask). */
export const JOIN_CANCEL_COOLDOWN_MINUTES = 60;
/** The most requests one person may have waiting at once (design C6). */
export const JOIN_OPEN_REQUESTS_MAX = 3;
/** Asks (and cancels) one person may make in a clock hour, over every company; counted before anything else is read. */
export const JOIN_ASK_TRIES_PER_HOUR = 10;
/** Looks for "found for you" one person may make in a clock hour; each look asks Slack, so it is counted too. */
export const JOIN_FOUND_TRIES_PER_HOUR = 30;
/** At most this many owners and admins are told about one new request by Slack. */
export const JOIN_NOTIFY_ADMINS_MAX = 10;

const CompanyIdSchema = z.string().regex(/^org_[0-9a-z]{20}$/u);
const PersonIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const InstantSchema = z.string().max(40);

/** One company a person with no company may ask to join, or join. Only the company's name: no people, no counts, no workspace details. */
export const JoinFoundCompanySchema = z.object({
  companyId: CompanyIdSchema,
  companyName: z.string().min(1).max(80),
  /** `can_request`: "Ask to join". `can_join`: "Join" (the company turned auto-join on). `pending`: asked already. `wait`: asked before and may ask again at `askAgainAt`. */
  status: z.enum(["can_request", "can_join", "pending", "wait"]),
  askAgainAt: InstantSchema.optional(),
}).strict();
export type JoinFoundCompany = z.infer<typeof JoinFoundCompanySchema>;

/** `GET /v1/dev/join/found`: the companies this person's own Slack sign-in (a full member of a workspace a company connected) lets them see. Empty is an answer. */
export const JoinFoundSchema = z.object({ companies: z.array(JoinFoundCompanySchema).max(10) }).strict();
export type JoinFound = z.infer<typeof JoinFoundSchema>;

/** `POST /v1/dev/join`: the company the person chose. It is checked again against their own sign-in; nothing else in the body counts. */
export const JoinBodySchema = z.object({ companyId: CompanyIdSchema }).strict();
export type JoinBody = z.infer<typeof JoinBodySchema>;

/** A request, as its own person sees it (the "Request sent" screen). `adminCount` is how many owners and admins were asked: by role only, never by name. */
export const JoinOwnRequestSchema = z.object({
  companyId: CompanyIdSchema,
  companyName: z.string().min(1).max(80),
  status: z.enum(["pending", "approved", "declined", "cancelled", "expired"]),
  requestedAt: InstantSchema,
  expiresAt: InstantSchema,
  askAgainAt: InstantSchema.optional(),
  adminCount: z.number().int().min(0).max(1000),
}).strict();
export type JoinOwnRequest = z.infer<typeof JoinOwnRequestSchema>;

/** `GET /v1/dev/join/requests`: this person's requests, newest first (at most the last few, including a fresh answer). */
export const JoinOwnRequestsSchema = z.object({ requests: z.array(JoinOwnRequestSchema).max(10) }).strict();
export type JoinOwnRequests = z.infer<typeof JoinOwnRequestsSchema>;

/**
 * What `POST /v1/dev/join` answers. `requested`: the request is waiting (the "Request sent" screen). `joined`: the company has auto-join on and the person is now a plain member; the web app
 * signs them in again so the session names the company.
 */
export const JoinOutcomeSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("requested"), request: JoinOwnRequestSchema }).strict(),
  z.object({ outcome: z.literal("joined"), companyId: CompanyIdSchema, companyName: z.string().min(1).max(80), role: z.literal("member") }).strict(),
]);
export type JoinOutcome = z.infer<typeof JoinOutcomeSchema>;

/** One request, as a company owner or admin sees it. The signal says why this person may ask; the email is shown only when the sign-in provider verified it. */
export const JoinAdminRequestSchema = z.object({
  personId: PersonIdSchema,
  name: z.string().min(1).max(200),
  email: z.string().max(320).optional(),
  method: z.literal("Slack"),
  signal: z.literal("In your Slack workspace"),
  requestedAt: InstantSchema,
  expiresAt: InstantSchema,
}).strict();
export type JoinAdminRequest = z.infer<typeof JoinAdminRequestSchema>;

/** `GET /v1/dev/company/join` (a live company owner or admin only): the setting, whether the Slack app is connected, and the requests waiting. `pendingCount` is the number for the People badge. */
export const JoinAdminViewSchema = z.object({
  policy: JoinPolicySchema,
  /** True while the company has never chosen: `policy` is then the default for its Slack connection. */
  policyIsDefault: z.boolean(),
  /** False: "Don't suggest us to people in our Slack workspace". Default true. */
  discoverable: z.boolean(),
  slackConnected: z.boolean(),
  pendingCount: z.number().int().min(0).max(1000),
  requests: z.array(JoinAdminRequestSchema).max(100),
}).strict();
export type JoinAdminView = z.infer<typeof JoinAdminViewSchema>;

/** `PUT /v1/dev/company/join/policy`: change either or both. There is no role anywhere in it: a request or auto-join never makes an admin. */
export const JoinPolicySaveSchema = z.object({ policy: JoinPolicySchema.optional(), discoverable: z.boolean().optional() }).strict()
  .refine((body) => body.policy !== undefined || body.discoverable !== undefined);
export type JoinPolicySave = z.infer<typeof JoinPolicySaveSchema>;

/** The answer to an approve or decline. */
export const JoinDecisionSchema = z.object({ decided: z.enum(["approved", "declined"]) }).strict();
export type JoinDecision = z.infer<typeof JoinDecisionSchema>;

/** The words of the screens (design S3, S7, S14) and the fixed refusals of the routes. Nothing a caller sent is echoed. */
export const JOIN_WORDS = {
  found: (company: string) => `${company} uses Rovara in your Slack workspace.`,
  policyLabels: {
    invite_only: "Invite only",
    request: "People in our Slack workspace can ask to join",
    auto_join: "People in our Slack workspace join as members",
  },
  discoverableLabel: "Suggest us to people in our Slack workspace",
  autoJoinNote: "People who join this way are always plain members. Only an owner or admin can make someone an admin.",
  webOnly: "Asking to join is done in the Rovara web app.",
  notAllowed: "Only a company owner or admin can see or decide who may join.",
  notFound: "We couldn't find that company for you.",
  notFoundRequest: "That request isn't there any more.",
  alreadyInCompany: "You're already in a company. For now a person can be in one company. Ask an admin to remove you before joining another.",
  endedMembership: "Your access to a company was ended by an admin. For now a person can be in one company, so this account can't join another. Ask Rovara to help.",
  tooManyOpen: "You already have 3 requests waiting. Cancel one, or wait for an answer, before you ask again.",
  tooFast: "You're asking too quickly. Try again in a little while.",
  askAgainLater: "You asked this company recently. You can ask again later.",
  invalid: "The request wasn't in the shape Rovara expects.",
  ownRequest: "You can't approve or decline your own request.",
  alreadyDecided: "Someone already answered this request.",
  requesterGone: "This person's Rovara sign-in is no longer active, so they can't be added. The request has been closed.",
  expired: "This request has expired. Ask the person to ask again.",
  noLongerInSlack: "This person is no longer a full member of your Slack workspace, so they can't be added this way. Invite them by email instead.",
  slackUnreachable: "Rovara couldn't check this person's Slack membership just now. Nothing was changed. Try again in a moment.",
  joinOff: "This company isn't taking requests to join right now.",
  unavailable: "Rovara couldn't read or save that just now. Nothing was changed. Try again in a moment.",
  adminDm: (person: string, company: string, link: string | undefined) => `${person} asked to join ${company} on Rovara.${link === undefined ? " Open People in the Rovara web app to approve or decline." : ` Approve or decline in People: ${link}`}`,
  approvedDm: (company: string) => `You're in. ${company} accepted your request to join on Rovara. Open Rovara and sign in again to start.`,
  declinedDm: (company: string) => `${company} didn't approve your request to join on Rovara. You can ask again after 7 days, or ask an admin for an invite.`,
} as const;
