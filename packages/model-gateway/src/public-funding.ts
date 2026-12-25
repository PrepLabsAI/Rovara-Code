import { aiChoiceOf, type AgentAiSource } from "./agent-ai.js";
import { whole } from "./model-gateway-token.js";
import { companyPartition } from "./dynamo-meter.js";
import { ALLOWANCE_ROW_PARTS, type BillLine } from "./meter.js";
import type { Dynamo, Item } from "./dynamo.js";

// Identity allocates these namespaces. Classification cannot disappear if a later provisioning write is lost.
export const publicCompany = (cid: string): boolean => /^org_(?:plg1|inv1)[0-9a-z]{16}$/u.test(cid);
export const PUBLIC_ALLOWANCE = 50_000_000;
export interface PublicFunding {
  source(cid: string, signal?: AbortSignal): Promise<AgentAiSource | undefined>;
  ready(cid: string, issuer: string): Promise<boolean>;
}

const positive = (n: unknown): n is number => whole(n) && n > 0;
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function validReceipt(decision: Item | undefined, cid: string): decision is Item {
  return decision?.companyId === cid && decision.version === 1 && timestamp(decision.at) &&
    positive(decision.githubUserId) && positive(decision.installationId) &&
    (decision.state === "granted" || decision.state === "used" || (decision.state === "byok" && cid.startsWith("org_inv1")));
}

function validChoice(ai: Item | undefined) {
  return ai === undefined || (positive(ai.version) && timestamp(ai.updatedAt) &&
    typeof ai.updatedBy === "string" && /^[a-f0-9]{64}$/u.test(ai.updatedBy));
}

function available(row: Item | undefined, cid: string) {
  return row === undefined || (row.company === cid && row.item === "allowance" && whole(row.spentMicros) &&
    whole(row.reservedMicros) && whole(row.estimatedMicros) && row.overrun === false && whole(row.committed) &&
    row.committed === row.spentMicros + row.reservedMicros && row.committed < PUBLIC_ALLOWANCE);
}

/** COMPANY# keys only. The grant receipt, TRIAL and allowance are committed with the
 * one-use GitHub claim and both campaign counters by the granting service. */
export function publicFunding(db: Pick<Dynamo, "get">, table: string, meter: string): PublicFunding;
export function publicFunding(db: Pick<Dynamo, "get">, table: string | undefined, meter: string): PublicFunding | undefined;
export function publicFunding(db: Pick<Dynamo, "get">, table: string | undefined, meter: string): PublicFunding | undefined {
  if (!table) return undefined;
  const companies = table;
  async function source(cid: string, signal?: AbortSignal): Promise<AgentAiSource | undefined> {
    if (!publicCompany(cid)) return undefined;
    const options = { consistent: true, ...(signal === undefined ? {} : { signal }) };
    const read = (sk: string) => db.get(companies, { pk: `COMPANY#${cid}`, sk }, options);
    const [policy, decision, ai] = await Promise.all([
      db.get(companies, { pk: "COMPANY#PUBLIC_POLICY", sk: "V1" }, options),
      read("PUBLIC_ACCESS"), read("AGENT_AI"),
    ]);
    if (policy?.runs !== true || policy.version !== 1 || !validReceipt(decision, cid)) return undefined;
    // Never silently move a public workspace between the operator's funds and the customer's source.
    const choice = aiChoiceOf(ai, cid);
    if (!validChoice(ai)) return undefined;
    const own = choice?.source === "rovara" ? undefined : choice?.source;
    const [trial, allowance] = await Promise.all([read("TRIAL"), read("ROVARA_AI_ALLOWANCE")]);
    if (decision.state !== "granted") return trial || allowance ? undefined : own;
    if (trial?.companyId !== cid || trial.githubUserId !== decision.githubUserId || trial.unlockedAt !== decision.at ||
        allowance?.companyId !== cid || allowance.version !== 1 || allowance.allowanceUsdMicros !== PUBLIC_ALLOWANCE ||
        allowance.updatedBy !== "system:public-trial" || allowance.updatedAt !== decision.at) return undefined;
    return own ?? "rovara";
  }
  return {
    source,
    async ready(cid, issuer) {
      const payer = await source(cid);
      if (payer === undefined) return false;
      if (payer !== "rovara") return true;
      const key = { pk: companyPartition(issuer, cid), sk: "ROW#" + JSON.stringify(ALLOWANCE_ROW_PARTS) };
      return available(await db.get(meter, key, { consistent: true }), cid);
    },
  };
}

/** Check the resolved source before any hold. Never follow an implicit fallback to a different payer. */
export async function fundingAllows(funding: PublicFunding | undefined, cid: string, resolved: string | undefined, billing: BillLine | undefined,
  signal: AbortSignal, wait: <T>(operation: Promise<T>) => Promise<T>): Promise<boolean> {
  if (!publicCompany(cid)) return true;
  if (!funding) return false;
  const payer = await wait(funding.source(cid, signal));
  if (payer === undefined || payer !== resolved) return false;
  return payer === "rovara" ? billing?.charge === "customer" : billing === undefined;
}
