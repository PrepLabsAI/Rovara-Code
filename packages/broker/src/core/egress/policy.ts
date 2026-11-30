// NETWORK-B slice 2: which egress phase an invocation runs under, and the policy it is sent with.
//
// The phase comes from the KIND of invocation, here in the broker, and from nothing a repository, a worker or a sandbox can say:
//   open        only a Get ready session's own two invocations: the clone-only preparation that installs the company's packages (`prepareInstallsCompanyPackages`) and the setup-agent run that carries the session's `environmentRun`.
//               Everything on the public internet except cloud metadata and AI providers (contracts egress-policy.ts).
//   restricted  every other invocation, including the saved-image rebuild and the setup proof (they prove the environment under the rules a task runs by), tasks, checks, publications and pushes.
// The policy of every invocation that runs code carries the project's whole list (its file's addresses plus the ones allowed here), read at dispatch, so an Allow applies from the next invocation. A list that cannot be read is NOT "open" and not
// a reason to fail the invocation: the policy is restricted with no project addresses (the base list only), and that is logged.
import { effectiveEgress, isSandboxS3Name, type EgressPhase, type EgressPolicy } from "@agentx/contracts";
import { prepareInstallsCompanyPackages } from "../project-registries/prepare.js";

/** The invocation kinds whose worker sets the machine's egress policy (the ones that run code). */
export const EGRESS_POLICY_KINDS: ReadonlySet<string> = new Set(["prepare", "task", "publish", "maintain"]);

interface DispatchSpec { kind: string; payload: Record<string, unknown>; requires?: readonly string[] | undefined }

/** `open` for a Get ready session's own invocations, `restricted` for everything else. Pure. */
export function egressPhaseOf(spec: DispatchSpec): EgressPhase {
  if (spec.kind === "prepare") return prepareInstallsCompanyPackages({ payload: spec.payload, requires: spec.requires }) ? "open" : "restricted";
  if (spec.kind !== "task") return "restricted";
  const setup = spec.payload["setupAgent"];
  const environmentRun = typeof setup === "object" && setup !== null ? (setup as { environmentRun?: unknown }).environmentRun : undefined;
  return spec.payload["workflowMode"] === "SETUP_AGENT" && environmentRun !== undefined ? "open" : "restricted";
}

/**
 * The policy this invocation is sent with, or undefined for a kind that carries none (`companyGatewayHosts`: the company's own model gateway hosts, for the open phase). `projectHosts` is the project's whole list, or undefined when it could not be read (then restricted with no project addresses, never the phase's usual list;
 * an open phase stays open, because its policy needs no list).
 */
export function egressPolicyFor(spec: DispatchSpec, projectHosts: readonly string[] | undefined, companyGatewayHosts?: readonly string[] | undefined): EgressPolicy | undefined {
  if (!EGRESS_POLICY_KINDS.has(spec.kind)) return undefined;
  const phase = egressPhaseOf(spec);
  // The company's own model gateway hosts are blocked in the open phase (a script must not spend through them); restricted needs no extra block.
  return effectiveEgress({ phase, projectHosts: projectHosts ?? [], ...(phase === "open" ? { blockedHosts: companyGatewayHosts ?? [] } : {}) });
}

/**
 * The project's whole list without any S3 name that did not come from the project's FILE. An address a person typed or allowed is never an S3 name (host-rules.ts refuses them), so a record that holds one is stale or hand-made and lifts nothing;
 * the file is the project's own reviewed list.
 */
export function withoutRecordS3Names(effective: readonly string[], fileDomains: readonly string[] | undefined): string[] {
  const inFile = new Set((fileDomains ?? []).map((domain) => domain.toLowerCase()));
  return effective.filter((host) => inFile.has(host) || !isSandboxS3Name(host.startsWith("*.") ? `x.${host.slice(2)}` : host));
}
