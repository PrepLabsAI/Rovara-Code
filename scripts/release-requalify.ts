import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requalifyStepsFunctionName } from "../packages/contracts/src/runtime-requalify.js";

// AUTOREQUALIFY release step. Right after the control plane deploy (the runtime deploy before it changes the worker and executor images the browser and API test machine was qualified on; the control plane
// deploy installs or updates the renewal itself) the release starts the SAME `due` check the daily schedule runs (infra/lib/runtime-requalify.ts, packages/broker/src/aws/runtime-requalify-steps.ts dueAction):
// it starts a renewal when a registration is near its end or the deployed images differ from the last renewal's, and does nothing otherwise. It runs after that deploy so a renewal never runs on while its own
// Lambda and state machine are replaced. It is safe to repeat (the execution is named by the hour, and the renewal holds a lock), and it NEVER fails a release: where the renewal is not installed, or the
// release role cannot invoke the function (AgentXReleasePipeline / the beta access stack not redeployed), it says so in the log and the daily check at 06:00 UTC does the same job.

export const REQUALIFY_NOT_STARTED = "REQUALIFY-NOT-STARTED";

export interface RequalifyAws {
  aws(args: readonly string[], allowFailure?: boolean): { status: number; stdout: string; stderr: string };
}

export type RequalifyDueResult =
  | { status: "started"; reason: string }
  | { status: "not-due" | "already-started"; reason: string }
  | { status: "not-installed" }
  | { status: "not-started"; reason: string };

export interface RequalifyDueInputs {
  runner: RequalifyAws;
  region: string;
  /** The install's resource prefix (`agentx-production` for the legacy install, beta's too): the renewal Lambda's fixed name comes from it. */
  resourcePrefix: string;
  log: (line: string) => void;
}

const short = (text: string): string => text.trim().split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 200) ?? "no error text";

/** What the release calls: one invoke of `{ action: "due" }`. Never throws. */
export function releaseRequalifyDueStep(inputs: RequalifyDueInputs): RequalifyDueResult {
  const directory = mkdtempSync(join(tmpdir(), "requalify-due-"));
  try {
    const out = join(directory, "response.json");
    const invoked = inputs.runner.aws([
      "lambda", "invoke", "--region", inputs.region, "--function-name", requalifyStepsFunctionName(inputs.resourcePrefix), "--cli-binary-format", "raw-in-base64-out",
      "--payload", JSON.stringify({ action: "due" }), "--query", "[StatusCode, FunctionError]", "--output", "json", out,
    ], true);
    if (invoked.status !== 0) {
      if (invoked.stderr.includes("ResourceNotFoundException")) {
        inputs.log("REQUALIFY-DUE: the automatic renewal is not installed on this stack; the control plane deploy installs it where the release data turns it on, and its daily check takes it from there.");
        return { status: "not-installed" };
      }
      return notStarted(inputs, `the due check could not be invoked: ${short(invoked.stderr)}`);
    }
    const [statusCode, functionError] = JSON.parse(invoked.stdout) as [number | null, string | null];
    if (statusCode !== 200 || (functionError !== null && functionError !== undefined)) return notStarted(inputs, `the due check failed (${functionError ?? `status ${String(statusCode)}`}); see the renewal Lambda's log`);
    const result = dueAnswer(readFileSync(out, "utf8"));
    inputs.log(`REQUALIFY-DUE: ${DUE_LINES[result.status](result.reason)}.`);
    return result;
  } catch (error) {
    return notStarted(inputs, error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const DUE_LINES: Readonly<Record<"started" | "not-due" | "already-started", (reason: string) => string>> = {
  started: (reason) => `a renewal of the browser and API test machine was started (${reason})`,
  "already-started": () => "today's renewal was already started",
  "not-due": () => "no renewal is due",
};

/** The due check's answer file: `{ started, reason }`; throws when it is not that shape. */
function dueAnswer(text: string): { status: "started" | "not-due" | "already-started"; reason: string } {
  const answer = JSON.parse(text) as { started?: unknown; reason?: unknown } | null;
  if (answer === null || typeof answer !== "object" || typeof answer.started !== "boolean") throw new Error("the due check's answer was not understood");
  const reason = typeof answer.reason === "string" ? answer.reason.slice(0, 40) : "unknown";
  return { status: answer.started ? "started" : reason === "already-started" ? "already-started" : "not-due", reason };
}

function notStarted(inputs: RequalifyDueInputs, reason: string): RequalifyDueResult {
  inputs.log(`${REQUALIFY_NOT_STARTED}: ${reason}. The daily check at 06:00 UTC renews it if it is due.`);
  return { status: "not-started", reason };
}
