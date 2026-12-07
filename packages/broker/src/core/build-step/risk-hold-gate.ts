// Whether Rovara may write a risk hold into a workflow yet. The hold (`workflow.riskHold`, with a pull request stage whose reviews nobody accepted) is a state an OLDER strict reader of the workflow refuses: an older broker or dispatcher
// instance during a rolling deploy, or a client that checks the whole workflow strictly. Reading a held workflow ships first (the readers in `@agentx/contracts`); writing one is switched on only after every broker and dispatcher
// runs a build that reads it and the website draws the risk Ask. Until then a review that ends with a risk asks the owner the way it did before. The switch is one line: set `RISK_HOLD_WRITTEN` to true in a release of its own.
import type { TaskFlowDeps } from "../task-flow/deps.js";

export const RISK_HOLD_WRITTEN = false;

/** Whether a risk hold may be written now: the deps' own answer (a test, or a host that knows its fleet), else the release's switch. */
export const riskHoldOn = (deps: Pick<TaskFlowDeps, "riskHoldOn">): boolean => (deps.riskHoldOn ?? (() => RISK_HOLD_WRITTEN))();
