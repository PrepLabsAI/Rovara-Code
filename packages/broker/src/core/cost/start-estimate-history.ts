import { RunUsageSampleV1Schema, type RunUsageSampleV1, companyScoped, type DocumentStore, type OrgId } from "@agentx/contracts";
type Sample = RunUsageSampleV1;
export const previewOptionsVersion = (options: { designReview?: boolean; secondReview?: boolean; eval?: boolean } | undefined): string => `start-preview-v2:${options?.designReview === true ? 1 : 0}${options?.secondReview === true ? 1 : 0}${options?.eval === true ? 1 : 0}`;
/** A bounded lexical window, never claimed to be newest across the entire company's history. */
export async function startUsageHistory(store: Pick<DocumentStore, "query">, companyId: OrgId, project: string): Promise<Sample[]> {
 const page = await store.query({ pk: companyScoped(companyId, `RUN_USAGE#${project}`), limit: 200 });
 if (page.cursor !== undefined) throw new Error("usage history coverage is partial");
 const latest = new Map<string, Sample>();
 for (const row of page.items) {
  if (row["entityType"] !== "RUN_USAGE_SAMPLE" || row["companyId"] !== companyId || row["project"] !== project) continue;
  const parsed = RunUsageSampleV1Schema.safeParse(row["sample"]);
  if (!parsed.success || parsed.data.companyId !== companyId || parsed.data.project !== project) continue;
  const s = parsed.data, prior = latest.get(s.taskId);
  if (prior === undefined || s.revision > prior.revision) latest.set(s.taskId, s);
 }
 return [...latest.values()];
}
