// The host names of a project's own AI addresses are read from the model gateway, signed with the task key, which only the BROKER's role may use; the dispatcher has no such right. So the dispatcher ASKS the helper
// function (BrokerModelAccess, which runs as the broker's role) with one small event naming the company and the project, and the helper answers with the host names it read. The egress policy refuses these names to every sandbox
// of the project (core/task-flow/dispatch.ts `egressPolicyForStep`).
//
// FAIL CLOSED: the dispatcher's reader THROWS (fixed words) on anything but a clear answer, and the flow already answers a throwing reader by sending the invocation RESTRICTED with the base list only (never the
// phase's open list; the AI providers stay blocked by the fixed list). So a host list that cannot be had never leaves egress open to the project's own AI addresses. (Before this, with no task key in the dispatcher, no
// reader was built and the host list was left out without a word: the refusal never ran.)
import { OrgIdSchema, type OrgId } from "@agentx/contracts";
import { z } from "zod";
import { askModelAccessHelper, logUnknown, type ModelAccessClient } from "./model-access-ask.js";
import { ENDPOINT_HOSTS_SOURCE } from "./model-check-refresh.js";
import { ENDPOINT_HOSTS_READ_FAILED, ENDPOINT_HOST_NAME, ENDPOINT_HOSTS_MAX, ENDPOINT_PROJECT_NAME } from "../core-host/endpoint-hosts-http.js";

export { ENDPOINT_HOSTS_SOURCE };
const Event = z.object({ source: z.literal(ENDPOINT_HOSTS_SOURCE), companyId: OrgIdSchema, project: z.string().regex(ENDPOINT_PROJECT_NAME) }).strict();

/** Why the host list is unknown (fixed words). */
export const ENDPOINT_HOSTS_UNKNOWN_REASONS = ["bad_event", "no_reader", "read_failed"] as const;
export type EndpointHostsUnknownReason = (typeof ENDPOINT_HOSTS_UNKNOWN_REASONS)[number];
/** What the helper answers: the host names, or that they cannot be had (and why). */
export type EndpointHostsAnswer = { state: "known"; hosts: string[] } | { state: "unknown"; reason: EndpointHostsUnknownReason };
const Answer = z.union([
  z.object({ state: z.literal("known"), hosts: z.array(z.string().regex(ENDPOINT_HOST_NAME)).max(ENDPOINT_HOSTS_MAX) }).strict(),
  z.object({ state: z.literal("unknown"), reason: z.enum(ENDPOINT_HOSTS_UNKNOWN_REASONS) }).strict(),
]);

/** The company and project an event names, or undefined when the event is anything else (including a malformed one). */
export function endpointHostsEventOf(event: unknown): { companyId: OrgId; project: string } | undefined {
  const parsed = Event.safeParse(event);
  return parsed.success ? { companyId: parsed.data.companyId, project: parsed.data.project } : undefined;
}

/** What the helper needs to answer: the gateway reader for one company (undefined where the install has no gateway or no task key: unknown). */
export interface EndpointHostsDeps { reader: (companyId: OrgId) => ((project: string) => Promise<readonly string[]>) | undefined }

/** The helper's side. Never throws: a read that fails is unknown. */
export async function answerEndpointHosts(event: unknown, deps: EndpointHostsDeps): Promise<EndpointHostsAnswer> {
  const asked = endpointHostsEventOf(event);
  if (asked === undefined) return { state: "unknown", reason: "bad_event" };
  try {
    const read = deps.reader(asked.companyId);
    if (read === undefined) return { state: "unknown", reason: "no_reader" };
    const hosts = await read(asked.project);
    return Answer.safeParse({ state: "known", hosts: [...hosts] }).success ? { state: "known", hosts: [...hosts] } : { state: "unknown", reason: "read_failed" };
  } catch {
    return { state: "unknown", reason: "read_failed" };
  }
}

/**
 * The dispatcher's side: the project's host reader for one company, built over the helper. The reader THROWS (fixed words) when the helper cannot be asked, does not answer in 15 seconds, answers anything but the exact
 * known shape, or says unknown; each such failure writes one fixed-words line (`dispatch.endpoint_hosts_unknown`: the company, the stage and the reason; nothing else).
 */
export function endpointHostsReaderFromBroker(env: NodeJS.ProcessEnv, clientConfiguration: { region?: string }, log: (entry: Record<string, unknown>) => void, client?: ModelAccessClient): (companyId: OrgId) => (project: string) => Promise<readonly string[]> {
  const holder = { current: client };
  return (companyId) => async (project) => {
    const asked = await askModelAccessHelper({ env, clientConfiguration, client: holder, payload: { source: ENDPOINT_HOSTS_SOURCE, companyId, project }, answerShape: Answer });
    if (asked.ok && asked.answer.state === "known") return asked.answer.hosts;
    const [stage, reason] = asked.ok ? ["broker", asked.answer.state === "unknown" ? asked.answer.reason : "unknown"] : [asked.stage, asked.reason];
    logUnknown(log, { event: "dispatch.endpoint_hosts_unknown", companyId, stage, reason });
    throw new Error(ENDPOINT_HOSTS_READ_FAILED);
  };
}
