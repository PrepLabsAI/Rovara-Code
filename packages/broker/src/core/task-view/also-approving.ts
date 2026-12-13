// JOURNEY-CODE (integration check 1213, issue 2): what approving a plan ALSO approves, as the plan card's `alsoApproving` groups. ONE builder: a lane that has something to approve with the plan adds ITS group here (one function per kind, in the fixed
// order of `ALSO_APPROVING_KINDS`); none adds a plan-card member of its own, and the decision card's `details` read the same groups. A group is plain, fixed-shape lines (never a model's markup), at most 8 lines of 240 characters.
//   setup_change   the plan's own "Setup change" section (an outside service, a command, a variable name, a dependency): approving the plan approves exactly these (`plan-setup-changes.ts`).
//   sign_up_setup  (#2106) the commands that create the test accounts the checks sign in with.   fakes (FAKES-PROD)   test_services (AUTO-SERVICES, informational)   prompt_checks (PROMPT-CHECKS)
// The three lanes' groups are added by those lanes, through `ALSO_APPROVING_BUILDERS`.
import { ALSO_APPROVING_KINDS, AlsoApprovingGroupSchema, promptChecksGroupOf, redactText, type AlsoApprovingGroup, type PlanSetupChangeItem, type PromptCheck, type WorkflowSnapshot } from "@agentx/contracts";

/** What a group builder reads: the plan the card is made from (its own stored document), and the workflow it belongs to. */
export interface AlsoApprovingInput { plan: { setupChanges?: readonly PlanSetupChangeItem[] | undefined; promptChecks?: readonly PromptCheck[] | undefined }; workflow?: WorkflowSnapshot | undefined }
export type AlsoApprovingBuilder = (input: AlsoApprovingInput) => AlsoApprovingGroup | undefined;

const line = (text: string, max = 240): string => redactText(text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, max);

function setupItemLine(item: PlanSetupChangeItem): string {
  switch (item.kind) {
    case "mock": return line(`A fake for ${item.service} (the code reads ${item.variable}): ${item.reason}`);
    case "command": return line(`A ${item.area} command in ${item.repo}: ${item.line}`);
    case "variable": return line(`A variable the code now reads: ${item.name}. A person sets its value in the project's secrets. ${item.reason}`);
    case "dependency": return line(`The tests now use ${item.service}: ${item.reason}`);
  }
}

/** The plan's Setup change section, item by item. */
export const setupChangeGroup: AlsoApprovingBuilder = ({ plan }) => {
  const items = plan.setupChanges ?? [];
  if (items.length === 0) return undefined;
  return {
    kind: "setup_change", title: "Setup changes in this plan", lines: items.slice(0, 8).map(setupItemLine).filter((text) => text !== ""),
    after: "Approving the plan approves exactly these. Rovara offers them as a setup update once the pull request merges.",
  };
};

/**
 * PROMPT-CHECKS: the plan's AI behaviour inputs (`promptChecksGroupOf`), each line the PLAN's approved text cut to the group's line bound. Approving the plan approves them and their caps; the edit, delete and add moves ride on the group for a
 * reader who may decide (plan-card.ts).
 */
export const promptChecksGroup: AlsoApprovingBuilder = ({ plan }) => {
  const group = promptChecksGroupOf(plan);
  if (group === undefined) return undefined;
  const cut = (text: string, max: number): string => { const flat = line(text, 10_000); return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`; };
  return { kind: "prompt_checks", title: group.title, lines: group.lines.slice(0, 8).map((text) => cut(text, 240)).filter((text) => text !== ""), ...(group.after === undefined ? {} : { after: cut(group.after, 200) }) };
};

/** Every lane's builder, in the order of `ALSO_APPROVING_KINDS` (a lane adds its builder here). */
export const ALSO_APPROVING_BUILDERS: readonly AlsoApprovingBuilder[] = [setupChangeGroup, promptChecksGroup];

/** The groups for a plan: each builder's, in the fixed order of kinds, a group that does not read left out. A builder that throws leaves its group out, never the card. */
export function alsoApprovingOf(input: AlsoApprovingInput): AlsoApprovingGroup[] {
  const groups = ALSO_APPROVING_BUILDERS.flatMap((build): AlsoApprovingGroup[] => {
    try {
      const group = build(input);
      const parsed = group === undefined ? undefined : AlsoApprovingGroupSchema.safeParse(group);
      return parsed?.success === true ? [parsed.data] : [];
    } catch { return []; }
  });
  return groups.sort((a, b) => ALSO_APPROVING_KINDS.indexOf(a.kind) - ALSO_APPROVING_KINDS.indexOf(b.kind));
}
