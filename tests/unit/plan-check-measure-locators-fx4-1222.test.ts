// FX4 item 5 (BETA-FX3-CHECK-1222, item 4: BV-06). The planner's first measures named headings that exist on today's code; the plan check asked for "the sections themselves", which have no name on today's code, and the planner then
// switched to names only the change adds (the trap FX3 item 5 closed in the planner's own guidance). The plan check's rules now say: a measure on things as they exist today is acceptable; never ask for a locator only the change makes
// (LOC: with a way out the planner can carry out: a locator that reaches the thing today, or no measure and Not proven); and a measure that does not test the requirement is still blocking. The plan check is a model, so these tests pin the words it is given and the words the planner gets back.
import { describe, expect, it } from "vitest";
import { MEASURE_LOCATOR_RULE, PLAN_REVISION_REQUEST, planCriticBlock, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { PAGE_MEASURES_GUIDANCE } from "../../packages/broker/src/developer/plan-instructions.js";

const PLAN = "Plan: measure the Ingredients and Method headings on /recipes/7 at 375 px.";
const prompt = () => planCritiquePrompt({ plan: PLAN, request: "Put Ingredients above Method on a phone" });

describe("the plan check's rule for measure checks (guidance)", () => {
  // Kills: the rule missing from the prompt the plan check is given.
  it("is part of the prompt the plan check reads", () => {
    expect(prompt()).toContain(MEASURE_LOCATOR_RULE);
  });

  // Kills: a rule that only forbids (the heading-anchored measure of beta v1 was fair, and must not be blocking on its own).
  it("a measure that names things as they exist today is acceptable, even if it is smaller than the whole section", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("names things as they exist today");
    expect(MEASURE_LOCATOR_RULE).toContain("never report it as blocking only because it measures a heading");
    expect(MEASURE_LOCATOR_RULE).toContain("smaller element than the whole section or panel");
  });

  // Kills: the ask of beta v2 (a role or name that only the change adds). LOC: no longer with an escape no schema could express ("unless the plan says how the old layout is measured").
  it("never asks for a locator that only exists after the change", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("Never ask the plan to measure a section, panel, region or any other element by a role or accessible name that only the change adds");
    expect(MEASURE_LOCATOR_RULE).not.toContain("how the old layout is measured");
  });

  // Kills: the wish for a closer measure raised as a blocking point when nothing can reach the section on today's code (LOC: then it is a note, and the requirement reads Not proven).
  it("when no locator reaches the section today, the closer-measure wish is a note, not a blocking point", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("When no locator the plan can write reaches the section or panel on today's code");
    expect(MEASURE_LOCATOR_RULE).toContain("severity \"note\"");
    expect(MEASURE_LOCATOR_RULE).toContain("so it will read Not proven");
  });
});

describe("no loosening: a measure that does not test the requirement is still blocking", () => {
  // Kills: the new allowance read as "any measure is fine": each way a measure fails to test the requirement is still named as blocking.
  it("names what stays blocking", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("Still report as blocking, about that check, a measure that does not test what the requirement asks");
    for (const word of ["a different property or a looser test", "the wrong screen size for a phone or tablet requirement", "an element the requirement is not about", "would already pass on today's code"]) expect(MEASURE_LOCATOR_RULE).toContain(word);
  });
  // Review FX4. Kills: the smaller-element allowance read as covering a heading that fits while its panel overflows (a measure that passes while the requirement fails: a false Proven).
  it("a smaller element is acceptable only when it shows what the requirement asks; one that could pass while the section fails is a looser test, and blocking", () => {
    expect(MEASURE_LOCATOR_RULE).toContain("as long as that element shows what the requirement asks");
    expect(MEASURE_LOCATOR_RULE).toContain("It is a looser test, and blocking, when the smaller element could pass while the section or panel itself fails the requirement");
  });
  // Review FX4. Kills: the revision request read as "keep any measure on today's thing", past a blocking point that says the measure does not test the requirement.
  it("the revision request keeps a does-not-test-the-requirement point blocking", () => {
    expect(PLAN_REVISION_REQUEST).toContain("A point that says a measure does not test what its requirement asks is still blocking: change that measure so it does, or remove it.");
  });
  it("the plan check's older rules for checks that do not test their claim are unchanged", () => {
    expect(prompt()).toContain("when it does not test the claim it is listed under");
    expect(prompt()).toContain("A proposed check whose command is wrong, cannot run, or does not test what its label says leaves its claim untested: report it as blocking.");
  });
});

describe("a plan check ask that would bring in names only the change adds is reworded on the way back", () => {
  // The beta's p3, as the plan check wrote it: measure the sections themselves.
  const ask = [{ id: "p3", severity: "blocking" as const, text: "Add measurements on the #method and #ingredients sections themselves, not only on their headings.", claimId: "2" }];

  // Kills: the point reaching the planner with nothing that says the old layout must stay measurable. LOC: and with a way out it can carry out (a locator that reaches it today, or no measure and Not proven).
  it("the planner who gets that point is told to measure the thing as it exists today, or to remove that measure", () => {
    const given = `${PLAN_REVISION_REQUEST}\n\n${planCriticBlock(ask)}`;
    expect(given).toContain("sections themselves");
    expect(given).toContain("is answered by measuring the thing as it exists today, with a locator the measure guidance above offers; when none reaches it on today's code, remove that measure");
    expect(given.indexOf("measuring the thing as it exists today")).toBeLessThan(given.indexOf("sections themselves"));
  });

  // Kills: the planner's own guidance and the plan check's rule drifting apart (the planner may use a name the change adds only for a requirement that asks to add it).
  it("says the same thing as the planner's measure guidance", () => {
    expect(PAGE_MEASURES_GUIDANCE).toContain("a role or name that your change adds is a locator only for a requirement that asks to add it");
    expect(PAGE_MEASURES_GUIDANCE).toContain("write no measure check for that requirement: leave it to the pictures (it reads Not proven)");
    expect(MEASURE_LOCATOR_RULE).toContain("accept a plan that leaves that requirement without a measure");
  });

  // Kills: a revision request rewritten into a loosening: the check rules still lead it, and the blocking point is still given to the planner whole.
  it("still gives the planner the blocking point and the rule to rewrite the check", () => {
    expect(PLAN_REVISION_REQUEST).toContain("rewrite that check as a runnable command");
    expect(planCriticBlock(ask)).toContain("[blocking]");
  });
});
