import { aiChoiceOf, type AgentAiSource } from "./agent-ai.js";
import { whole } from "./model-gateway-token.js";
import type { Dynamo } from "./dynamo.js";

// Identity allocates these namespaces. Classification cannot disappear if a later provisioning write is lost.
export const publicCompany = (cid: string): boolean => /^org_(?:plg1|inv1)[0-9a-z]{16}$/u.test(cid);
export const PUBLIC_ALLOWANCE = 50_000_000;
export interface PublicFunding {
  source(cid: string, signal?: AbortSignal): Promise<AgentAiSource | undefined>;
  ready(cid: string, issuer: string): Promise<boolean>;
}

/** COMPANY# keys only. The grant receipt, TRIAL and allowance are committed with the
 * one-use GitHub claim and both campaign counters by the granting service. */
export function publicFunding(db: Pick<Dynamo, "get">, table: string, meter: string): PublicFunding {
  async function source(cid: string, signal?: AbortSignal): Promise<AgentAiSource | undefined> {
    if (!publicCompany(cid)) return undefined;
    const options = { consistent: true, ...(signal === undefined ? {} : { signal }) };
    const read = (sk: string) => db.get(table, { pk: `COMPANY#${cid}`, sk }, options);
    const [policy, decision, ai] = await Promise.all([
      db.get(table, { pk: "COMPANY#PUBLIC_POLICY", sk: "V1" }, options),
      read("PUBLIC_ACCESS"), read("AGENT_AI"),
    ]);
    if (policy?.runs !== true || policy.version !== 1 || decision?.companyId !== cid || decision.version !== 1 ||
        !whole(decision.githubUserId) || decision.githubUserId < 1 || !whole(decision.installationId) || decision.installationId < 1) return undefined;
    if (decision.state !== "granted" && decision.state !== "used" && !(decision.state === "byok" && cid.startsWith("org_inv1"))) return undefined;
    // Never silently move a public workspace between the operator's funds and the customer's source.
    const choice = aiChoiceOf(ai, cid);
    if (choice !== undefined && choice.source !== "rovara") return choice.source;
    if (decision.state !== "granted") return undefined;
    const [trial, allowance] = await Promise.all([read("TRIAL"), read("ROVARA_AI_ALLOWANCE")]);
    if (trial?.companyId !== cid || trial.githubUserId !== decision.githubUserId || trial.unlockedAt !== decision.at ||
        typeof decision.at !== "string" || !Number.isFinite(Date.parse(decision.at)) ||
        allowance?.companyId !== cid || allowance.version !== 1 || allowance.allowanceUsdMicros !== PUBLIC_ALLOWANCE ||
        allowance.updatedBy !== "system:public-trial" || allowance.updatedAt !== decision.at) return undefined;
    return "rovara";
  }
  return {
    source,
    async ready(cid, issuer) {
      const payer = await source(cid);
      if (payer === undefined) return false;
      if (payer !== "rovara") return true;
      const row = await db.get(meter, { pk: `CO#${JSON.stringify([issuer, cid])}`, sk: 'ROW#["allowance","rovara_ai"]' }, { consistent: true });
      return row === undefined || (row.company === cid && row.item === "allowance" && whole(row.spentMicros) &&
        whole(row.reservedMicros) && whole(row.estimatedMicros) && row.overrun === false && whole(row.committed) && row.committed < PUBLIC_ALLOWANCE &&
        row.spentMicros + row.reservedMicros < PUBLIC_ALLOWANCE);
    },
  };
}
