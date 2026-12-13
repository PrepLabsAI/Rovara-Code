// The control plane's protected-resource gate (PLATFORM-SAFETY, finding 10): before a release executes a deploy of the control plane, the runtime or the Slack orchestrator stack, the deploy is
// previewed as a CloudFormation change set (`cdk deploy --no-execute`) and the SAME judge the model gateway release uses (scripts/model-gateway-release/protected.ts, the list in protected.json) reads it.
// A change set that removes, replaces or rewrites the data of a stateful resource (the State table, the secrets that hold tokens and connections, the sign-in table and keys, buckets) refuses the
// release before anything of that stack changes. The preview is then discarded and the normal `cdk deploy` runs, from the same inputs, so what it executes is what was judged.
//
// A stack that does not exist yet has nothing to protect and is not previewed. A preview with no changes creates no change set (cdk says so and exits 0): that is a pass.
import { parseChangeRows } from "./model-gateway-release/change-rows.js";
import { checkProtected, parseProtected, PROTECTED_PATH } from "./model-gateway-release/protected.js";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stackExists, type Runner } from "./release-common.js";
/** The CDK default bootstrap qualifier (the same value as `model-gateway-release/context.ts`; not imported from there, because that file reaches `infra/` and `packages/`, which the release script must not load on a fresh checkout). */
const CDK_BOOTSTRAP_QUALIFIER = "hnb659fds";

type AwsResult = { status: number; stdout: string; stderr: string };
/** An `aws` call with the change set rights: the release roles hold only cloudformation:DescribeStacks, so the change set is read and deleted as the CDK deploy role (the role cdk itself deploys with). */
export type ChangeSetAws = (args: readonly string[]) => AwsResult;
type Spawn = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; encoding: "utf8"; stdio: ["ignore", "pipe", "pipe"] }) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error };

/**
 * The CDK deploy role of this account and region, assumed with the release's own credentials (the release roles may assume cdk-<qualifier>-*, like the model gateway release does: model-gateway-release/ports.ts).
 * Its calls carry the role's keys in the environment and no --profile, so the profile the release runs with cannot win over them.
 */
export function deployRoleAws(runner: Pick<Runner, "aws">, region: string, spawn: Spawn = spawnSync): ChangeSetAws {
  const account = runner.aws(["sts", "get-caller-identity", "--query", "Account", "--output", "text"]).stdout.trim();
  const role = `arn:aws:iam::${account}:role/cdk-${CDK_BOOTSTRAP_QUALIFIER}-deploy-role-${account}-${region}`;
  const answer = JSON.parse(runner.aws(["sts", "assume-role", "--role-arn", role, "--role-session-name", "rovara-protected-gate", "--output", "json"]).stdout) as {
    Credentials?: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string };
  };
  if (answer.Credentials === undefined) throw new Error(`protected-resource gate: the CDK deploy role ${role} returned no credentials`);
  const env: NodeJS.ProcessEnv = { ...process.env, AWS_ACCESS_KEY_ID: answer.Credentials.AccessKeyId, AWS_SECRET_ACCESS_KEY: answer.Credentials.SecretAccessKey, AWS_SESSION_TOKEN: answer.Credentials.SessionToken };
  delete env.AWS_PROFILE;
  return (args) => {
    const done = spawn("aws", [...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (done.error) throw done.error;
    return { status: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
  };
}

/** The part of protected.json a stack is judged under. */
export type ProtectedPart = "controlPlane" | "runtime" | "slackOrchestrator";

export interface ProtectedGateInput {
  runner: Pick<Runner, "run" | "aws" | "capture">;
  region: string;
  stack: string;
  part: ProtectedPart;
  /** The `cdk deploy` arguments of the real deploy, without `--outputs-file`: the preview adds `--no-execute` and a change set name to them. */
  deployArguments: readonly string[];
  /** protected.json's text; the file next to the gateway's gate when absent (a test passes its own). */
  listText?: string;
  now?: () => number;
  /** How the change set's `aws` calls run (a test passes its own spawn); the CDK deploy role's keys either way. */
  spawn?: Spawn;
}

const NO_CHANGE_SET = /ChangeSetNotFound|does not exist|not found/iu;
const NO_CHANGES = /didn't contain changes|did not contain changes|no updates are to be performed/iu;

/** Throws, naming every refused row, when the stack's change set would remove, replace or rewrite a protected resource. Returns the number of rows judged (0: no changes, or a new stack). */
export function assertNoProtectedChange(input: ProtectedGateInput): number {
  const { runner, region, stack, part } = input;
  if (!stackExists(runner as Runner, region, stack)) {
    process.stdout.write(`\nProtected-resource gate: ${stack} does not exist yet, nothing to protect.\n`);
    return 0;
  }
  const list = parseProtected(input.listText ?? readFileSync(PROTECTED_PATH, "utf8"));
  const changeSetName = `rovara-protected-gate-${String((input.now ?? Date.now)())}`;
  const awsArgs = ["--region", region, "--stack-name", stack, "--change-set-name", changeSetName];
  const changeSetAws = deployRoleAws(runner, region, input.spawn);
  try {
    // --require-approval never is in deployArguments (no TTY: without it cdk deletes its own preview on an IAM row, see the cdk --no-execute note). Inside the try: a preview cdk created and then failed on is still deleted.
    runner.run("npx", [...input.deployArguments, "--no-execute", "--change-set-name", changeSetName]);
    const described = changeSetAws(["cloudformation", "describe-change-set", ...awsArgs, "--output", "json"]);
    if (described.status !== 0) {
      if (NO_CHANGE_SET.test(described.stderr)) {
        process.stdout.write(`\nProtected-resource gate: ${stack} has no changes.\n`);
        return 0;
      }
      throw new Error(`protected-resource gate: the change set of ${stack} could not be read: ${described.stderr.trim()}`);
    }
    const doc = JSON.parse(described.stdout) as { Status?: string; StatusReason?: string; Changes?: unknown };
    if (doc.Status === "FAILED" && NO_CHANGES.test(doc.StatusReason ?? "")) return 0;
    if (doc.Status !== "CREATE_COMPLETE") throw new Error(`protected-resource gate: the change set of ${stack} is ${String(doc.Status)} (${doc.StatusReason ?? "no reason given"}); the release stops`);
    const rows = parseChangeRows(doc.Changes);
    const verdict = checkProtected(list, { part, rows }, { imageOnly: false });
    if (verdict.failures.length > 0) {
      throw new Error(`protected-resource gate refused the ${stack} deploy; nothing was changed:\n  ${verdict.failures.join("\n  ")}`);
    }
    process.stdout.write(`\nProtected-resource gate: ${stack} change set judged (${String(verdict.checkedRows)} rows), no protected resource removed, replaced or rewritten.\n`);
    return verdict.checkedRows;
  } finally {
    changeSetAws(["cloudformation", "delete-change-set", ...awsArgs]);
  }
}

/** The gate, then the deploy itself (same arguments plus the outputs file). */
export function deployBehindProtectedGate(input: ProtectedGateInput & { outputsFile: string }): void {
  assertNoProtectedChange(input);
  input.runner.run("npx", [...input.deployArguments, "--outputs-file", input.outputsFile]);
}

/** EC2's "Running On-Demand Standard instances" vCPU quota (Service Quotas). */
const STANDARD_VCPU_QUOTA_CODE = "L-1216C47A";

/**
 * PLATFORM-SAFETY finding 7: the install vCPU cap the release sets (release data MACHINE_INSTALL_VCPU) must fit inside the account's live running-vCPU quota, or the cap protects nothing and EC2 refuses first.
 * Refuses, before anything is deployed, when the quota was read and is below the cap. A quota that cannot be read (the release role has no Service Quotas read) is a printed warning, never a stop: the cap is a floor of safety, not a gate on shipping.
 */
export function assertVcpuQuotaCoversCap(runner: Pick<Runner, "aws">, region: string, cap: number): void {
  const read = runner.aws(["service-quotas", "get-service-quota", "--service-code", "ec2", "--quota-code", STANDARD_VCPU_QUOTA_CODE, "--region", region, "--query", "Quota.Value", "--output", "text"], true);
  const quota = read.status === 0 ? Number(read.stdout.trim()) : Number.NaN;
  if (!Number.isFinite(quota)) {
    process.stdout.write(`\nvCPU quota check: the account's EC2 running-vCPU quota could not be read; the release sets an install cap of ${String(cap)} vCPUs and cannot compare it.\n`);
    return;
  }
  if (quota < cap) throw new Error(`the install vCPU cap in release data (${String(cap)}) is above this account's EC2 running-vCPU quota (${String(quota)}): raise the quota, or lower MACHINE_INSTALL_VCPU in scripts/release-data/control-plane.ts`);
  process.stdout.write(`\nvCPU quota check: install cap ${String(cap)} fits the account quota ${String(quota)}.\n`);
}
