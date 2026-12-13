// SIGNEDIN-SIGNUP: the approved plan's sign-up setup (`signUpSetup`, packages/contracts/src/signed-in-sign-up-setup.ts), as the facts path b runs on. Pure.
//   - `commands`: the role command and the create command of each role, as the one line of text the record keeps (placeholders unfilled), for `SignedInSignUpFacts`.
//   - `forms`: what the browser does for a role that signs up through the form: the page, the extra fields, and whether it follows a confirmation mail.
//   - `mailEnv`: the settings the app reads for its mail server, by name.
// A setup that cannot work (a role with none, two roles that cannot be told apart, a mail setting with no mail asked for, or the other way round) gives `undefined`: path b is then not available and the run reads "Couldn't check".
import { signUpCommandText, signUpSetupProblems, type SignUpMail, type SignUpSetup } from "@agentx/contracts";
import type { SignedInSignUpFacts } from "./signed-in-host-hooks.js";

export type SignUpForm = Readonly<{ path: string; fields: ReadonlyArray<Readonly<{ label: string; value: string }>>; confirmByEmail: boolean }>;
export type SignUpPlanFacts = Readonly<{
  commands: Pick<SignedInSignUpFacts, "roleCommands" | "createCommands">;
  forms: Readonly<Record<string, SignUpForm>>;
  mailEnv: SignUpMail | undefined;
}>;

/** The facts for the roles the unit uses (`roleRefs`), or undefined when the setup cannot serve them. */
export function signUpCommandsOf(setup: SignUpSetup | undefined, roleRefs: readonly string[]): SignUpPlanFacts | undefined {
  if (setup === undefined || signUpSetupProblems(setup, roleRefs).length > 0) return undefined;
  const roleCommands: Record<string, string> = {};
  const createCommands: Record<string, string> = {};
  const forms: Record<string, SignUpForm> = {};
  for (const entry of setup.roles) {
    if (!roleRefs.includes(entry.role)) continue;
    if (entry.how === "command") { createCommands[entry.role] = signUpCommandText(entry.command); continue; }
    forms[entry.role] = { path: entry.path, fields: entry.fields ?? [], confirmByEmail: entry.confirmByEmail };
    if (entry.setRole !== undefined) roleCommands[entry.role] = signUpCommandText(entry.setRole);
  }
  return { commands: { roleCommands, createCommands }, forms, mailEnv: setup.mail };
}
