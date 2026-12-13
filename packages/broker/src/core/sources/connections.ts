// CONNECTORS F3 (design 3.4 and 3.8): the ONE connection store for a source connector that signs in with a pasted credential (Jira first). Linear's and Slack's rows stay where they are (no data move, no behaviour change); they join the
// Connections screen through a status adapter (`cards.ts`), and this store is what every later source uses.
//
// One connection per company and source. Its tokens are KMS-sealed in the row (owner decision D6, Linear's way): the sealer binds each secret to its company, source, tenant and field, so a copied row opens as nothing. The adapter that
// speaks to the tool never holds a token; it asks `secret()` through a fetch the host builds (`ConnectionHandle.fetch`). A person's pasted token goes from the request into the sealed row and is never logged, echoed or returned.
//
// The tenant (the tool's workspace or site) is bound to the first company that connects it; another company's connect to the same tenant is `taken`, writing nothing. Only an owner's disconnect frees it.
import { randomBytes } from "node:crypto";
import { OrgIdSchema, change, orgScoped, when, type DocumentKey, type DocumentStore, type StoredDocument, type TransactItem } from "@agentx/contracts";
import type { ConnectionState, ConnectionStatus } from "@agentx/contracts";

/** KMS in production. `context` is the encryption context: it must be the same to open. */
export interface ConnectionSealer {
  seal(plain: string, context: Record<string, string>): Promise<string>;
  open(sealed: string, context: Record<string, string>): Promise<string>;
}

const CONNECTOR = /^[a-z][a-z0-9_-]{0,31}$/u;
const KEY_PART = /^[A-Za-z0-9_.:-]{1,100}$/u;
const FIELD = /^[a-z][a-zA-Z0-9]{0,31}$/u;
const PERSON = /^[A-Za-z0-9_.-]{1,100}$/u;

const connectionKey = (companyId: string, connector: string): DocumentKey => ({ pk: orgScoped(OrgIdSchema.parse(companyId), "SOURCE_CONNECTION"), sk: `CONN#${connector}` });
const tenantKey = (connector: string, tenant: string): DocumentKey => ({ pk: `SOURCE_TENANT#${connector}`, sk: `T#${tenant}` });
const contextOf = (companyId: string, connector: string, tenant: string, field: string): Record<string, string> => ({ purpose: "source-connection", company: companyId, connector, tenant, field });

export interface ConnectInput {
  companyId: string; connector: string; connectedBy: string;
  tenant: { id: string; label: string };
  /** The credential fields the manifest names as secret, and any other value that must be sealed (a refresh token). Sealed one by one. */
  secrets: Readonly<Record<string, string>>;
  /** The account Rovara acts as at the tool (from `whoami`): text for the status line, and the id the loop guard compares. */
  self: { accountId: string; display?: string | undefined };
  /** Makes the signing secret of the bell (a webhook the admin pastes an address and this secret into), sealed in the row. */
  webhookSecret?: boolean | undefined;
  /** A non-secret value the connector needs to speak to the tool (Jira's cloud id), kept in the row in the clear. */
  facts?: Readonly<Record<string, string>> | undefined;
}

export type ConnectOutcome =
  | { outcome: "connected" | "reconnected"; webhookSecret?: string }
  | { outcome: "taken" }
  | { outcome: "other_tenant" };

/** The row as the store reads it back, with no secret in it. */
export interface ConnectionRow {
  companyId: string; connector: string; tenantId: string; tenantLabel: string; state: ConnectionState; stateAt: string; connectedBy: string; connectedAt: string;
  checkedAt?: string; selfAccountId: string; selfDisplay?: string; facts: Record<string, string>; failures: number; version: number; hasWebhookSecret: boolean;
}

function rowOf(item: StoredDocument | undefined, companyId: string, connector: string): ConnectionRow | undefined {
  if (item === undefined || item["entityType"] !== "SOURCE_CONNECTION" || item["companyId"] !== companyId || item["connector"] !== connector) return undefined;
  const state = item["state"];
  if (state !== "working" && state !== "needs_reconnect" && state !== "disconnected") return undefined;
  const text = (name: string): string | undefined => (typeof item[name] === "string" ? item[name] as string : undefined);
  const tenantId = text("tenantId"); const tenantLabel = text("tenantLabel"); const stateAt = text("stateAt"); const connectedBy = text("connectedBy"); const connectedAt = text("connectedAt"); const selfAccountId = text("selfAccountId");
  if (tenantId === undefined || tenantLabel === undefined || stateAt === undefined || connectedBy === undefined || connectedAt === undefined || selfAccountId === undefined || typeof item["version"] !== "number") return undefined;
  const facts = typeof item["facts"] === "object" && item["facts"] !== null ? Object.fromEntries(Object.entries(item["facts"] as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  return {
    companyId, connector, tenantId, tenantLabel, state, stateAt, connectedBy, connectedAt, selfAccountId, facts, version: item["version"] as number,
    failures: typeof item["failures"] === "number" ? item["failures"] as number : 0, hasWebhookSecret: typeof item["sealedWebhook"] === "string",
    ...(text("checkedAt") === undefined ? {} : { checkedAt: text("checkedAt")! }), ...(text("selfDisplay") === undefined ? {} : { selfDisplay: text("selfDisplay")! }),
  };
}

export class SourceConnections {
  constructor(private readonly store: DocumentStore, private readonly sealer: ConnectionSealer, private readonly now: () => number, private readonly log: (entry: Record<string, unknown>) => void = () => undefined) {}

  async connection(companyId: string, connector: string): Promise<ConnectionRow | undefined> {
    if (!CONNECTOR.test(connector)) return undefined;
    return rowOf(await this.store.get(connectionKey(companyId, connector)), companyId, connector);
  }

  /** What a screen shows: no secret, ever. */
  async status(companyId: string, connector: string): Promise<ConnectionStatus | undefined> {
    const row = await this.connection(companyId, connector);
    if (row === undefined) return undefined;
    return { state: row.state, tenant: { id: row.tenantId, label: row.tenantLabel }, connectedBy: row.connectedBy, connectedAt: row.connectedAt, ...(row.checkedAt === undefined ? {} : { checkedAt: row.checkedAt }) };
  }

  /** The company a tenant is bound to, or undefined. */
  async companyOfTenant(connector: string, tenant: string): Promise<string | undefined> {
    if (!CONNECTOR.test(connector) || !KEY_PART.test(tenant)) return undefined;
    const item = await this.store.get(tenantKey(connector, tenant));
    return item !== undefined && item["entityType"] === "SOURCE_TENANT_BINDING" && item["connector"] === connector && item["tenantId"] === tenant && typeof item["companyId"] === "string" ? item["companyId"] : undefined;
  }

  /** The sealed forms of what a connect stores: each secret under its own context, and the bell's signing secret when asked for (returned in the clear ONCE, to the caller). */
  private async sealAll(input: ConnectInput, company: string): Promise<{ sealed: Record<string, string>; webhookSecret?: string; sealedWebhook?: string }> {
    const sealed: Record<string, string> = {};
    for (const [field, value] of Object.entries(input.secrets)) sealed[field] = await this.sealer.seal(value, contextOf(company, input.connector, input.tenant.id, field));
    if (input.webhookSecret !== true) return { sealed };
    const webhookSecret = randomBytes(32).toString("base64url");
    return { sealed, webhookSecret, sealedWebhook: await this.sealer.seal(webhookSecret, contextOf(company, input.connector, input.tenant.id, "webhook")) };
  }

  /** The two steps of a connect: the tenant's binding (written once, or checked to be this company's) and the connection row (written once, or replaced from the version read). */
  private connectSteps(input: ConnectInput, company: string, bound: string | undefined, existing: ConnectionRow | undefined, sealed: { sealed: Record<string, string>; sealedWebhook?: string }): TransactItem[] {
    const at = new Date(this.now()).toISOString();
    const binding: TransactItem = bound === undefined
      ? { kind: "put", item: { ...tenantKey(input.connector, input.tenant.id), entityType: "SOURCE_TENANT_BINDING", connector: input.connector, tenantId: input.tenant.id, companyId: company, boundAt: at, boundBy: input.connectedBy }, condition: when.absent() }
      : { kind: "check", key: tenantKey(input.connector, input.tenant.id), condition: when.eq("companyId", company) };
    const row: StoredDocument = {
      ...connectionKey(company, input.connector), entityType: "SOURCE_CONNECTION", companyId: company, connector: input.connector, tenantId: input.tenant.id, tenantLabel: input.tenant.label.slice(0, 200),
      state: "working", stateAt: at, connectedBy: input.connectedBy, connectedAt: at, selfAccountId: input.self.accountId.slice(0, 128), ...(input.self.display === undefined ? {} : { selfDisplay: input.self.display.slice(0, 100) }),
      facts: { ...input.facts }, sealed: sealed.sealed, ...(sealed.sealedWebhook === undefined ? {} : { sealedWebhook: sealed.sealedWebhook }), failures: 0, version: (existing?.version ?? 0) + 1,
    };
    const condition = existing === undefined ? when.absent() : when.and(when.eq("tenantId", input.tenant.id), when.eq("version", existing.version));
    return [binding, { kind: "put", item: row, condition }];
  }

  /** One try of a connect: the outcome, or `retry` when another writer won the race between the reads and the write. */
  private async tryConnect(input: ConnectInput, company: string): Promise<ConnectOutcome | "retry"> {
    const [bound, existing] = await Promise.all([this.companyOfTenant(input.connector, input.tenant.id), this.connection(company, input.connector)]);
    if (bound !== undefined && bound !== company) return { outcome: "taken" };
    if (existing !== undefined && existing.tenantId !== input.tenant.id) return { outcome: "other_tenant" };
    const sealed = await this.sealAll(input, company);
    if (!(await this.store.transact(this.connectSteps(input, company, bound, existing, sealed))).applied) return "retry";
    this.log({ event: existing === undefined ? "source.connection_bound" : "source.connection_reconnected", companyId: company, connector: input.connector, actor: input.connectedBy });
    return { outcome: existing === undefined ? "connected" : "reconnected", ...(sealed.webhookSecret === undefined ? {} : { webhookSecret: sealed.webhookSecret }) };
  }

  /**
   * Binds the tenant to the company (first binder wins) and stores the sealed secrets, in ONE conditional transaction. A tenant bound to another company is `taken`; a company already connected to another tenant is
   * `other_tenant`; nothing is written for either. A reconnect to the same tenant replaces the secrets and makes the connection `working`.
   */
  async connect(input: ConnectInput): Promise<ConnectOutcome> {
    const company = OrgIdSchema.parse(input.companyId);
    if (!CONNECTOR.test(input.connector) || !KEY_PART.test(input.tenant.id) || !PERSON.test(input.connectedBy) || !Object.keys(input.secrets).every((field) => FIELD.test(field))) throw new Error("the connection is not valid");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await this.tryConnect(input, company);
      if (outcome !== "retry") return outcome;
    }
    // Lost twice: whatever is stored now decides; nothing was overwritten.
    const now = await this.companyOfTenant(input.connector, input.tenant.id);
    if (now !== undefined && now !== company) return { outcome: "taken" };
    throw new Error("the connection could not be saved");
  }

  /** One sealed value, opened for the company asking (a copied row or another company's context opens as nothing). The caller uses it and never logs it. */
  async secret(companyId: string, connector: string, field: string): Promise<string | undefined> {
    const company = OrgIdSchema.parse(companyId);
    const item = await this.store.get(connectionKey(company, connector));
    const row = rowOf(item, company, connector);
    if (row === undefined || item === undefined || row.state === "disconnected" || !FIELD.test(field)) return undefined;
    const sealedMap = item["sealed"];
    const sealed = field === "webhook" ? item["sealedWebhook"] : typeof sealedMap === "object" && sealedMap !== null ? (sealedMap as Record<string, unknown>)[field] : undefined;
    if (typeof sealed !== "string") return undefined;
    try { return await this.sealer.open(sealed, contextOf(company, connector, row.tenantId, field)); } catch { return undefined; }
  }

  /** A permanent refusal at the tool (a revoked or expired token, a deleted site): the connection needs reconnecting, its secrets stay until the admin reconnects or disconnects. Returns true when this call made the change (tell the admins once). */
  async markNeedsReconnect(companyId: string, connector: string): Promise<boolean> {
    const row = await this.connection(companyId, connector);
    if (row === undefined || row.state !== "working") return false;
    const result = await this.store.transact([{ kind: "update", key: connectionKey(companyId, connector), ops: [change.set("state", "needs_reconnect"), change.set("stateAt", new Date(this.now()).toISOString()), change.set("version", row.version + 1)],
      condition: when.and(when.eq("version", row.version), when.eq("state", "working")) }]);
    if (result.applied) this.log({ event: "source.connection_needs_reconnect", companyId, connector });
    return result.applied;
  }

  /** A live check passed: the time is kept and the failure count cleared. */
  async markChecked(companyId: string, connector: string): Promise<void> {
    const row = await this.connection(companyId, connector);
    if (row === undefined || row.state !== "working") return;
    await this.store.update({ key: connectionKey(companyId, connector), ops: [change.set("checkedAt", new Date(this.now()).toISOString()), change.set("failures", 0)] });
  }

  /** The connection and the tenant's binding are removed with their secrets (an owner's disconnect frees the tenant). The mappings and bindings of the source's projects are removed by the caller. Returns what it removed. */
  async disconnect(companyId: string, connector: string): Promise<{ tenantId: string } | undefined> {
    const row = await this.connection(companyId, connector);
    if (row === undefined) return undefined;
    const result = await this.store.transact([
      { kind: "delete", key: connectionKey(companyId, connector), condition: when.eq("version", row.version) },
      { kind: "delete", key: tenantKey(connector, row.tenantId), condition: when.eq("companyId", companyId) },
    ]);
    if (!result.applied) throw new Error("the connection could not be removed");
    this.log({ event: "source.connection_removed", companyId, connector });
    return { tenantId: row.tenantId };
  }
}
