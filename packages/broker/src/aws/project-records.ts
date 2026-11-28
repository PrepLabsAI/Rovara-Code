// A registered project revision's record, read the same way by the broker and the plan evidence job.
import type { StateTable } from "./cancellation.js";
import type { RegisteredProjectRecord } from "./broker.js";
import { noCompanyRefusal } from "./company-layout.js";

export function projectKey(name: string, revision: number) {
  return { pk: `PROJECT#${name}`, sk: `REV#${String(revision).padStart(12, "0")}` };
}

/** #1650: a revision found by name alone is in no company, so it is refused (company-layout.ts NO_COMPANY_REFUSED); #1662 removes the routes that still ask. */
export async function requireProject(dependencies: StateTable, projectName: string, revision: number): Promise<RegisteredProjectRecord> {
  void dependencies; void projectName; void revision;
  throw noCompanyRefusal();
}
