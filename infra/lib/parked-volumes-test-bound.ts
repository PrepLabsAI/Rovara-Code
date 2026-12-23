// infra/lib/parked-volumes-test-bound.ts
/**
 * FX4 item 3: the beta-only setting that lets the release of parked volumes be proven on beta without parking 26 tasks (FX3 item 7; broker core/task-flow/parked-volumes.ts `parkedVolumesTestBoundOf`).
 * The broker lowers the bound of parked workspace volumes to `<n>` for ONE named company, only for the exact form `beta:<company id>:<n>`. This file puts that value on the BROKER function alone, from the release's
 * context (like verification-results.ts: app.ts reads it from the merged context it already holds, no new tryGetContext).
 *
 * Three guards, all at synth, so a bad release stops before any deploy: (1) only a release that names itself beta may carry it (production, a self-hosted deploy and a release naming no environment are refused when they pass
 * it); (2) the company is a well-formed company id and never the install's implicit company (`org_00000000000000000000`); (3) n is a whole number from 1 to 24 (it only ever lowers the bound of 25).
 * scripts/release-data/control-plane.ts is the release data that says which environment passes it: production never does (tests/contract/release-data-parked-volumes-test-bound.test.ts).
 */
import type { aws_lambda as lambda } from "aws-cdk-lib";
import type { ReleaseEnvironmentName } from "./release-environment.js";

export const PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY = "agentxParkedVolumesTestBound";
/** The variable the broker reads (the same name as the broker's PARKED_VOLUMES_TEST_BOUND_VARIABLE; tests/contract keeps them in step). */
export const PARKED_VOLUMES_TEST_BOUND_VARIABLE = "AGENTX_PARKED_VOLUMES_TEST_BOUND";
/** The company id grammar (contracts OrgIdSchema; tests/contract keeps them in step) and the install's implicit company, which is never a test company. */
const COMPANY_ID = /^org_[0-9a-z]{20}$/u;
const IMPLICIT_COMPANY = "org_00000000000000000000";
/** The broker's bound (parked-volumes.ts PARKED_VOLUMES_MAX); the test bound must be below it. */
const BOUND_MAX = 25;

/** The exact value `beta:<company id>:<n>`, or undefined when the release passes none. Anything else, and any release that is not beta, is refused. */
export function parkedVolumesTestBoundFromContext(value: unknown, environment: ReleaseEnvironmentName | undefined): string | undefined {
  if (value === undefined) return undefined;
  const refuse = (why: string): never => { throw new Error(`${PARKED_VOLUMES_TEST_BOUND_CONTEXT_KEY} ${why}`); };
  if (typeof value !== "string") return refuse("must be beta:<company id>:<n>");
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== "beta") return refuse("must be beta:<company id>:<n>");
  if (!COMPANY_ID.test(parts[1]!) || parts[1] === IMPLICIT_COMPANY) return refuse("must name a real company id (not the install's implicit company)");
  if (!/^[1-9][0-9]?$/u.test(parts[2]!) || Number(parts[2]) >= BOUND_MAX) return refuse(`must end in a whole number from 1 to ${String(BOUND_MAX - 1)}`);
  if (environment !== "beta") return refuse("is for a beta release only");
  return value;
}

/** The control plane's prop: present only when a beta release names one, so every other template is unchanged. */
export function parkedVolumesTestBoundProps(contextValue: unknown, environment: ReleaseEnvironmentName | undefined): { parkedVolumesTestBound?: string } {
  const value = parkedVolumesTestBoundFromContext(contextValue, environment);
  return value === undefined ? {} : { parkedVolumesTestBound: value };
}

/** Puts the variable on the broker alone (nothing else reads it): nothing at all when absent. */
export function addParkedVolumesTestBound(value: string | undefined, ...functions: readonly lambda.Function[]): void {
  if (value === undefined) return;
  for (const fn of functions) fn.addEnvironment(PARKED_VOLUMES_TEST_BOUND_VARIABLE, value);
}
