import type { CapabilityId } from "@preplabsai/rovara-code-api";
import { roleMay } from "../developer/role-may.js";
import type { SetupRunStanding } from "./setup-run-routes.js";

/**
 * Whether a person's standing on a project (`SetupRunStanding`: read live by the wiring, `setupRunStandingFrom`) passes a row of the capability table. The standing says WHY the person manages the project
 * (`basis`); this reads that reason back as the facts it was made from: a company owner, a company admin, or a project administrator (a member holding the project's administrator grant). Anything else, a
 * `view` or `none` standing, an unknown basis or a missing standing, holds nothing, so a site never reads a standing it does not recognise as manage. The audit word itself stays the standing's. A standing that carries the live
 * company role and grant (`setupRunStandingFrom` always makes it so) is read from those; only a hand-built standing without them still goes through its basis (that branch goes with the test builders in the test-cut commit).
 */
export function standingMay(standing: SetupRunStanding | undefined, row: CapabilityId): boolean {
  if (standing?.access !== "manage") return false;
  // The live company role and grant the wiring read (Q5): the table decides from them; the basis word is not consulted.
  if (standing.companyRole !== undefined) return roleMay(standing.companyRole, row, { role: standing.grant });
  switch (standing.basis) {
    case "company-owner": return roleMay("owner", row);
    case "company-admin": return roleMay("admin", row);
    case "project-admin": return roleMay("member", row, { role: "administrator" });
    default: return false;
  }
}
