// #1643 (Rule D): the sign-in function's condition check gains one leading key, INSTALL_COMPANY, so a member's join into the install's own company (install-company.ts seat) is allowed.
// This asserts that exactly one statement in the template is that check, with exactly the keys it had before plus INSTALL_COMPANY, and takes the key out, so every pin recorded
// before holds. tests/contract/signin-company-grants.test.ts runs the join under the synthesized policy.
import { expect } from "vitest";

const BEFORE = ["COMPANY_MEMBER#*", "COMPANY_SELF_SERVE", "DEVELOPER#*", "SESSION#*"];
type Statement = { Action?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Template = { Resources: Record<string, { Type: string; Properties?: { PolicyDocument?: { Statement?: Statement[] } } }> };

export function withoutInstallCompanyJoinGrant<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const checks = Object.values(resources).filter((resource) => resource.Type === "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => statement.Action === "dynamodb:ConditionCheckItem" && JSON.stringify(statement.Condition ?? {}).includes("\"INSTALL_COMPANY\""));
  expect(checks, "exactly one condition check names the install company record").toHaveLength(1);
  const condition = checks[0]!.Condition!;
  expect(condition).toEqual({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...BEFORE, "INSTALL_COMPANY"] }, Null: { "dynamodb:LeadingKeys": "false" } });
  condition["ForAllValues:StringLike"]!["dynamodb:LeadingKeys"] = [...BEFORE];
  return input;
}

/** The key put back, where a later check asserts the sign-in policy exactly as it is now (tests/support/company-import-reads-template.ts). */
export function withInstallCompanyJoinGrant<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const checks = Object.values(resources).filter((resource) => resource.Type === "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => statement.Action === "dynamodb:ConditionCheckItem" && JSON.stringify(statement.Condition?.["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"]) === JSON.stringify(BEFORE));
  expect(checks, "exactly one condition check had the key taken out").toHaveLength(1);
  checks[0]!.Condition!["ForAllValues:StringLike"]!["dynamodb:LeadingKeys"] = [...BEFORE, "INSTALL_COMPANY"];
  return input;
}
