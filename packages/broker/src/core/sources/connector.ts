// CONNECTORS F1 (design 3.3): what a source connector hands the one pipeline (`ingress.ts`). A connector VERIFIES, TRANSLATES and SENDS; it never decides who a person is, which project, whether they may, what the status is or what the words are.
// Everything a connector returns from a delivery is outsider text until core frames it.
import type { SourceManifest } from "@agentx/contracts";

/** What arrived on the wire, before anything is read: the raw bytes (never a re-serialised parse) and the headers. */
export interface RawDelivery { rawBody: string | undefined; headers: Readonly<Record<string, string | undefined>>; /** The address's query, for a source whose address names the connection (a signed bell). */ query?: Readonly<Record<string, string | undefined>> | undefined }

/** A delivery whose signature and freshness held. `parsed` is the body the connector read once; `id` is the tool's own id for it (the claim key) and `tenant` the workspace or site it is from. */
export interface VerifiedDelivery { id: string; tenant: string; parsed: unknown; raw: string }

/** Why a delivery was not taken: `refused` is a 401 (nothing read); `not_set_up` is the connector's own app secret missing (503). */
export type VerifyOutcome = { ok: true; delivery: VerifiedDelivery } | { ok: false; reason: "refused" | "not_set_up" };

/** Who did the act, as the tool says it. A person is only a `{provider, tenant, accountId}` the core resolves; an email or a name is never identity. */
export type SourceActor =
  | { kind: "person"; account: { provider: string; tenant: string; accountId: string }; display?: string | undefined }
  | { kind: "bot" } | { kind: "self" } | { kind: "unknown" };

/**
 * What a connector's `normalise` returns for one verified delivery. `start` is a ticket event the core re-reads through the company's own connection (`reread_required`): the delivery's word is only "look at this". `message` is a
 * follow-up on a task's place. `lifecycle` is the tool telling Rovara the connection ended. `unrouted` is an event for a container no project listens to.
 */
export type SourceIntent =
  | { type: "start"; container: string; project: string; attribution: "reread_required" | "tool_authenticated"; event: { kind: string; action: string; body: unknown } }
  | { type: "message"; container: string; project: string; actor: SourceActor; event: { kind: string; action: string; body: unknown } }
  | { type: "unrouted"; container: string; event: { kind: string; action: string; body: unknown } }
  /** A bell only: "look at this source now". It carries no ticket and no actor; the poll's own reads, caps and checks decide everything. */
  | { type: "look"; container?: string | undefined }
  | { type: "lifecycle"; event: "revoked" | "uninstalled" | "container_gone"; container?: string };

/** The company a delivery's tenant is bound to, and the facts the connector reads for routing. Built by the pipeline for each verified delivery. */
export interface InboundContext { companyId: string; tenant: string }

export interface InboundFace {
  /** The fixed words of a refused delivery (401) and of a source that is not set up (503), so each source keeps its own, as before. */
  words?: { refused: string; notSetUp: string };
  /** Verifies the delivery against the tool's secret. Throws nothing: a delivery it cannot verify is `{ok:false}` and nothing was read. */
  verify(delivery: RawDelivery, now: number): Promise<VerifyOutcome>;
  /** A reply the tool needs at once (Slack's url_verification). */
  handshake?(delivery: VerifiedDelivery): { status: number; body: unknown } | undefined;
  /** "Issue X changed, look again": the intents of one delivery for a company the tenant is bound to. Reads only through the company's own connection. */
  normalise(delivery: VerifiedDelivery, context: InboundContext): Promise<SourceIntent[]>;
}

/** One registered connector: its manifest, plus the faces it has. */
export interface SourceConnector { readonly manifest: SourceManifest; readonly inbound?: InboundFace }
