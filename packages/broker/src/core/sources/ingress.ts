// CONNECTORS F1 (design 3.5): the ONE inbound pipeline for a source that sends deliveries. A connector hands over its faces (verify, normalise); this file does the same steps for every source, in this order, and nothing is read before the step
// before it holds:
//   1 verify       the connector's own check (signature, window) over the raw bytes; a delivery it cannot verify is a 401 and nothing was read
//   2 handshake    a reply the tool needs at once, answered and stopped
//   3 claim        the tool's delivery id is taken once; a repeat is a 200 and nothing else
//   4 tenant       the company the tenant is bound to; an unknown tenant is the same 200 as a delivered one (no oracle), logged
//   5 normalise    the connector turns the delivery into intents (it reads only through the company's own connection)
//   6 intents      each goes to the handler for its type, in core: a lifecycle end, a ticket event to look at, a follow-up message, an unrouted ask
//   7 failure      a failure after the claim gives the claim back and answers 503, so the tool's retry is taken again; never a half-started task
// The answers are three fixed ones (200, 401, 503): no echo of the body, the cause or a company. Never throws.
import { errorBody, type ErrorEnvelope } from "@agentx/contracts";
import type { InboundContext, RawDelivery, SourceConnector, SourceIntent, VerifiedDelivery } from "./connector.js";

export type IngressAnswer = { status: 200; body: unknown } | { status: 401 | 503; body: ErrorEnvelope };

/** What the pipeline needs from the store: the claim, its release, and the tenant's company. */
export interface IngressStore {
  /** Takes the delivery once; false when it was already taken (a replay). */
  claim(connector: string, delivery: VerifiedDelivery): Promise<boolean>;
  release(connector: string, delivery: VerifiedDelivery): Promise<void>;
  /** The company this tenant is bound to, or undefined. */
  companyOfTenant(connector: string, tenant: string): Promise<string | undefined>;
}

/** What core does with each kind of intent. A handler that is not given logs the intent by type and does nothing else. */
export interface IngressHandlers {
  lifecycle?(input: { connector: string; context: InboundContext; intent: Extract<SourceIntent, { type: "lifecycle" }> }): Promise<void>;
  start?(input: { connector: string; context: InboundContext; intent: Extract<SourceIntent, { type: "start" }> }): Promise<void>;
  message?(input: { connector: string; context: InboundContext; intent: Extract<SourceIntent, { type: "message" }> }): Promise<void>;
  look?(input: { connector: string; context: InboundContext; intent: Extract<SourceIntent, { type: "look" }> }): Promise<void>;
  unrouted?(input: { connector: string; context: InboundContext; intent: Extract<SourceIntent, { type: "unrouted" }> }): Promise<void>;
}

export interface IngressDeps {
  connectors: readonly SourceConnector[];
  store: IngressStore;
  handlers: IngressHandlers;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

export const INGRESS_REFUSED = "the delivery is not a valid source delivery";
export const INGRESS_NOT_SET_UP = "this source is not set up";
const OK: IngressAnswer = { status: 200, body: { ok: true } };
const refused = (words?: string): IngressAnswer => ({ status: 401, body: errorBody({ code: "CALLBACK_FORBIDDEN", message: words ?? INGRESS_REFUSED }) });
const unavailable = (words?: string): IngressAnswer => ({ status: 503, body: errorBody({ code: "RUNTIME_UNAVAILABLE", message: words ?? INGRESS_NOT_SET_UP }) });

/** The pipeline over a set of connectors. `handle(id, delivery)` is one delivery, end to end. */
export function createSourceIngress(deps: IngressDeps): { handle(connectorId: string, delivery: RawDelivery): Promise<IngressAnswer> } {
  const byId = new Map(deps.connectors.map((connector) => [connector.manifest.id, connector]));
  return {
    async handle(connectorId, delivery) {
      const connector = byId.get(connectorId);
      if (connector?.inbound === undefined) return refused();
      let verified: Awaited<ReturnType<NonNullable<SourceConnector["inbound"]>["verify"]>>;
      const words = connector.inbound.words;
      try { verified = await connector.inbound.verify(delivery, deps.now()); } catch { return unavailable(words?.notSetUp); }
      if (!verified.ok) return verified.reason === "not_set_up" ? unavailable(words?.notSetUp) : refused(words?.refused);
      const received = verified.delivery;
      const shaken = connector.inbound.handshake?.(received);
      if (shaken !== undefined) return { status: 200, body: shaken.body };
      try { if (!await deps.store.claim(connectorId, received)) return OK; } catch { return unavailable(words?.notSetUp); }
      try {
        const companyId = await deps.store.companyOfTenant(connectorId, received.tenant);
        if (companyId === undefined) return OK;
        const context: InboundContext = { companyId, tenant: received.tenant };
        const intents = await connector.inbound.normalise(received, context);
        for (const intent of intents) await dispatch(deps, connectorId, context, intent);
        return OK;
      } catch {
        await deps.store.release(connectorId, received).catch(() => undefined);
        return unavailable(words?.notSetUp);
      }
    },
  };
}

async function dispatch(deps: IngressDeps, connector: string, context: InboundContext, intent: SourceIntent): Promise<void> {
  // One handler per kind of intent; a kind with no handler is logged by name and nothing else happens.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the handlers are plain functions of one object, called with no `this`
  const handler = deps.handlers[intent.type] as ((input: { connector: string; context: InboundContext; intent: SourceIntent }) => Promise<void>) | undefined;
  if (handler === undefined) { deps.log({ companyId: context.companyId, connector, intent: intent.type, event: "source.intent_unhandled" }); return; }
  await handler({ connector, context, intent });
}
