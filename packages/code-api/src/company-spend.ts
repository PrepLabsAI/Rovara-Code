// What a company spent in one month, split by AI source and by step, and the tasks it started per project: `GET /v1/app/org/report/spend?month=YYYY-MM` (core-host/report-routes.ts), for the admin Spending page.
// A live company owner or admin only (the cost and time report's own rule). Readers are tolerant (unknown members pass through).
//
//   bySource  the month's spend by who paid the provider: `<kind>:<provider>` with kind `rovara_ai` (Rovara's AI, billed by Rovara) or `company_key` (the company's own key), e.g. `rovara_ai:anthropic`.
//   byStep    the month's spend by the step of the task that made the call: plan, plan_check, build, review, pr, or the step's own name for any other.
//   `other`   what the split did not record (a month before the split existed, or a call that names no coding step): `estimated: true` with a `note`, never a made-up figure. The entries of each list add up to `spentUsd`.
//   byProject the tasks that started in the month, per project; money by project is the page's existing per-project figure.
import { z } from "zod";

export const COMPANY_SPEND_OTHER = "other";
const Usd = z.number().nonnegative();
const Part = { spentUsd: Usd, estimated: z.boolean().optional(), note: z.string().optional() };

export const CompanySpendSplitSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u),
  spentUsd: Usd,
  bySource: z.array(z.object({ source: z.string(), ...Part }).passthrough()),
  byStep: z.array(z.object({ step: z.string(), ...Part }).passthrough()),
  byProject: z.array(z.object({ project: z.string(), taskCount: z.number().int().nonnegative() }).passthrough()),
}).passthrough();
export type CompanySpendSplit = z.infer<typeof CompanySpendSplitSchema>;

export const COMPANY_SPEND_EXAMPLE: CompanySpendSplit = {
  month: "2026-12", spentUsd: 12.5,
  bySource: [{ source: "rovara_ai:anthropic", spentUsd: 10 }, { source: "company_key:openrouter", spentUsd: 2 }, { source: COMPANY_SPEND_OTHER, spentUsd: 0.5, estimated: true, note: "Calls that recorded no source." }],
  byStep: [{ step: "build", spentUsd: 8 }, { step: "plan", spentUsd: 2.5 }, { step: "review", spentUsd: 1.5 }, { step: COMPANY_SPEND_OTHER, spentUsd: 0.5, estimated: true, note: "Calls that recorded no step." }],
  byProject: [{ project: "web", taskCount: 14 }],
};
