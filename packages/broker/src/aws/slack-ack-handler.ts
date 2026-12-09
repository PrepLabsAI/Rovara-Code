// The Slack Lambda's entry (COLDSTART-1208). Slack wants its answer to an event within 3 s, and a cold start of the whole Slack ingress (slack-ingress.ts) took 1.7 to 2.2 s of init alone, about half of it the zod
// schemas of @agentx/contracts being built, before the first request was read; the memory bump of #1998 did not shorten it. So this module imports no contracts: for a Slack event it checks Slack's signature (the same check,
// from slack-signing.ts), answers the url_verification challenge, and for any other verified event hands the signed request, untouched, with the time of the ack, to an asynchronous invoke of this same Lambda and answers 200. The invoked copy loads the
// whole ingress (slack-ingress.ts, on its first use, not at init) and runs the event exactly as it was run before: it checks the signature again, against the ack time (slack-signing.ts `validSignatureAtAck`), so nothing is
// trusted on the hand-off alone and an event whose copy waited longer than Slack's five minutes is not lost (Slack does not send an event again once the entry answered 200).
//
// The same for two kinds of Slack interactivity request (the follow-up for buttons): a press of a task button that opens no form (Start, Approve, Retry, ... slack-ack-presses.ts), and a press of a Quick, Full or Just answer choice
// button (`agentx_workflow_path_*`, which records the choice in DynamoDB), is acknowledged here with an empty 200 once its
// signature verified, and the signed request goes to an asynchronous invoke of this Lambda with the time of the ack; the copy runs it as the whole ingress ran an early-handed press before (`earlyTaskHandOff`, then
// `runHandedOffTaskAction`: the person is looked up, the core is asked, the thread is told; a choice press goes through the interactivity handler's whole path in the copy: the person is looked up and held to the member class, the one
// conditional write of the choice store lets one choice win, a second press or a teammate is told privately through the press's response URL, and the card is replaced and updated), and checks the signature against the ack time, so a hand-off that waited longer than Slack's five minutes is not lost
// (slack-signing.ts `validSignatureAtAck`). A hand-off that Lambda did not take falls back to the whole ingress, which answers the press as before. Everything else (Slack's other interactivity requests and commands, which answer
// with their own words or open a form inside Slack's 3 s, the channel API's calls, the other hand-offs) goes to the whole ingress as before.
//
// A request the whole ingress could not take answers 5xx; Slack used to retry it, so the handed-off copy throws instead and Lambda runs it again (then the failure queue and its alarm, SlackHandOffFailures). A signed request that
// passed the check here but not the second time (Lambda ran it more than thirty minutes after the ack: a long queue delay or a late retry, or the signing secret changed in between) is a lost event, not a forgery: Slack's own
// retries were signed afresh and would have been taken. So it throws too, and after Lambda's retries it reaches the failure queue and its alarm; it is never dropped with only a log line.
//
// Keep this file's imports free of ./lambda.js (value imports), @agentx/contracts and slack-ingress.ts: tests/contract/slack-ack-handler.test.ts measures the module graph. slack-ingress.ts is imported with import(), which the
// bundle evaluates on its first use; test-deploy's load check loads it too (scripts/test-deploy.ts loadsLater).
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { HttpApiV2Event } from "./lambda.js";
import { isHandedOffSlackEvent, isHandedOffSlackPress, isNoFormPress, type HandedOffSlackEvent, type HandedOffSlackPress } from "./slack-ack-presses.js";
import { cachedSlackSecrets, validSignature, type SlackSecrets } from "./slack-signing.js";

/** Slack's Events API request URL path (infra/lib/control-plane.ts SlackEventsRoute). */
export const SLACK_EVENTS_PATH = "/v1/slack/events";
/** Slack's interactivity request URL path (infra/lib/control-plane.ts, the same path as slack-ingress.ts `SLACK_INTERACTIONS_PATH`). */
export const SLACK_INTERACTIONS_PATH = "/v1/slack/interactions";
/** A press's body is a few kilobytes; one larger than this is not looked into here and goes to the whole ingress. */
const PRESS_BODY_LIMIT = 262_144;

// The hand-off of an event is defined next to the press's (slack-ack-presses.ts), which the whole ingress imports too; re-exported here for existing callers.
export { isHandedOffSlackEvent, type HandedOffSlackEvent };

/** A hand-off from before events carried their ack time (a deploy leaves a few in flight): its signature is checked against now, as it always was. Recognised only without a `requestContext`, as the others are. */
function isHandedOffSlackEventWithoutAckTime(event: unknown): event is { source: "agentx.slack-ack"; kind: "event"; event: HttpApiV2Event } {
  const value = event as { source?: unknown; kind?: unknown; event?: unknown; ackedAt?: unknown; requestContext?: unknown } | null;
  return typeof value === "object" && value !== null && value.source === "agentx.slack-ack" && value.kind === "event" && value.requestContext === undefined
    && value.ackedAt === undefined && typeof value.event === "object" && value.event !== null;
}

interface AckResponse { statusCode: number; headers?: Record<string, string>; body?: string }
type FullHandler = (event: never, context?: unknown) => Promise<AckResponse>;

export interface SlackAckDependencies {
  secrets: () => Promise<Pick<SlackSecrets, "signingSecret">>;
  /** Hands the signed request to an asynchronous invoke of this Lambda; throws when Lambda did not take it (Slack then retries). */
  handOff: (event: HandedOffSlackEvent | HandedOffSlackPress) => Promise<void>;
  /** The whole Slack ingress, loaded on first use. */
  loadFull: () => Promise<FullHandler>;
  now?: () => number;
  log?: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;
}

const respond = (statusCode: number, body: unknown): AckResponse => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The handed-off copy: the whole ingress runs the carried request (a press, with its ack time and the copy's own start). A throw has Lambda run it again, then the failure queue and its alarm. */
async function takeHandedOff(full: FullHandler, carried: unknown, context: unknown): Promise<AckResponse> {
  const response = await full(carried as never, context);
  // Slack's own retry of a request answered 5xx is Lambda's retry of this one.
  if (response.statusCode >= 500) throw new Error(`the Slack event was not taken (${response.statusCode})`);
  // Verified when Slack sent it, refused now: lost, so it goes to the failure queue and its alarm (see the header).
  if (response.statusCode === 401) throw new Error("the handed-off Slack event no longer passed the signature check (401)");
  return response;
}

const bodyOf = (request: HttpApiV2Event): string => (request.body === undefined ? "" : request.isBase64Encoded ? Buffer.from(request.body, "base64").toString("utf8") : request.body);

export function createSlackAckHandler(dependencies: SlackAckDependencies): (event: unknown, context?: unknown) => Promise<AckResponse> {
  const now = dependencies.now ?? Date.now;
  const log = dependencies.log ?? (() => undefined);
  const wholeIngress = async (event: unknown, context: unknown): Promise<AckResponse> => (await dependencies.loadFull())(event as never, context);
  /** Slack's signature, against the reading of the clock the request was received at. */
  async function signed(request: HttpApiV2Event, rawBody: string, receivedAt: number): Promise<boolean> {
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    const secrets = await dependencies.secrets();
    if (validSignature(secrets.signingSecret, headers["x-slack-request-timestamp"], headers["x-slack-signature"], rawBody, receivedAt)) return true;
    log("request.rejected", { reason: "invalid_signature" });
    return false;
  }
  /** A press of a task button that opens no form, or of a Quick, Full or Just answer choice button, is answered here (an empty 200) and handed on with the time of the ack; every other interactivity request goes to the whole ingress, which checks it. */
  async function acknowledgePress(request: HttpApiV2Event, rawBody: string, receivedAt: number, context: unknown): Promise<AckResponse> {
    if (rawBody.length > PRESS_BODY_LIMIT || !isNoFormPress(rawBody)) return wholeIngress(request, context);
    if (!await signed(request, rawBody, receivedAt)) return respond(401, { error: "invalid Slack signature" });
    // The ack time is the reading the signature was checked at: the copy checks the signature against it (slack-signing.ts `validSignatureAtAck`) and counts Slack's trigger window from it.
    try { await dependencies.handOff({ source: "agentx.slack-ack", kind: "interaction", event: request, ackedAt: receivedAt }); } catch {
      // Lambda did not take it: the whole ingress answers the press as it did before, while Slack waits (Slack does not retry a press).
      log("press.hand_off_failed", {});
      return wholeIngress(request, context);
    }
    log("press.acknowledged", { handedOff: true });
    return { statusCode: 200, headers: {}, body: "" };
  }
  async function acknowledgeEvent(request: HttpApiV2Event, rawBody: string, receivedAt: number, context: unknown): Promise<AckResponse> {
    if (!await signed(request, rawBody, receivedAt)) return respond(401, { error: "invalid Slack signature" });
    let payload: unknown;
    try { payload = JSON.parse(rawBody); } catch { return respond(400, { error: "request body is not JSON" }); }
    const type = payload !== null && typeof payload === "object" ? (payload as { type?: unknown }).type : undefined;
    if (type === "url_verification") return respond(200, { challenge: typeof (payload as { challenge?: unknown }).challenge === "string" ? (payload as { challenge: string }).challenge : "" });
    // Not an event (Slack's rate-limit notice): the whole ingress answers it, as before.
    if (type !== "event_callback") return wholeIngress(request, context);
    // As for a press: the ack time is the reading the signature was checked at, and the copy checks the signature against it (slack-signing.ts `validSignatureAtAck`), so a copy that waited longer than Slack's five minutes is not lost.
    await dependencies.handOff({ source: "agentx.slack-ack", kind: "event", event: request, ackedAt: receivedAt });
    log("event.acknowledged", { handedOff: true });
    return respond(200, { ok: true });
  }
  return async (event, context) => {
    // The whole hand-off goes to the ingress (its ack time with it, as a press's does); a hand-off from before events carried one goes as the bare request, checked against now.
    if (isHandedOffSlackEvent(event)) return takeHandedOff(await dependencies.loadFull(), event, context);
    if (isHandedOffSlackEventWithoutAckTime(event)) return takeHandedOff(await dependencies.loadFull(), event.event, context);
    // The copy's own start is taken before the ingress is loaded: its deadline counts from here (the wait of the asynchronous invoke is not the Lambda's).
    if (isHandedOffSlackPress(event)) { const takenAt = now(); return takeHandedOff(await dependencies.loadFull(), { ...event, takenAt }, context); }
    const request = event as HttpApiV2Event;
    if (request.rawPath === SLACK_INTERACTIONS_PATH) return acknowledgePress(request, bodyOf(request), now(), context);
    return request.rawPath === SLACK_EVENTS_PATH ? acknowledgeEvent(request, bodyOf(request), now(), context) : wholeIngress(event, context);
  };
}

export function createAwsSlackAckHandler(env: Readonly<Record<string, string | undefined>>): ReturnType<typeof createSlackAckHandler> {
  const lambda = new LambdaClient(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION });
  let full: Promise<FullHandler> | undefined;
  return createSlackAckHandler({
    secrets: cachedSlackSecrets(env),
    async handOff(event) {
      const functionName = env.AWS_LAMBDA_FUNCTION_NAME;
      if (functionName === undefined) throw new Error("AWS_LAMBDA_FUNCTION_NAME is not set");
      const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "Event", Payload: Buffer.from(JSON.stringify(event)) }));
      if (response.StatusCode !== 202) throw Object.assign(new Error("the Slack event was not handed over"), { name: "HandOffRefused" });
    },
    // A load that failed half way is not run again in this process (a bundle's module init runs once): every later request gets the same refusal, as when Lambda's own init fails.
    loadFull: () => (full ??= import("./slack-ingress.js").then((loaded) => loaded.handler as unknown as FullHandler)),
    log: (event, fields) => console.log(JSON.stringify({ component: "slack-adapter", event, ...fields })),
  });
}

export const handler = createAwsSlackAckHandler(process.env);
