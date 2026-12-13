// SIGNEDIN-SIGNUP (path b): the plan's "Sign-up setup" for the signed-in browser checks. An app whose sign-in is its own sign-up form has no way for Rovara to tell an admin from a member unless the plan says how each test account is
// made. The CODING AGENT writes that setup during planning, the person approves it with the plan (it is part of the plan's stored document, so the plan's digest binds it), and the worker runs it ONLY in the task sandbox, ONLY after approval.
//
// What a role's setup can be (data only, all fixed-shape text; no secret, no outside address ever travels in a plan):
//   form     the app's own sign-up page (`path`) with any extra fields it asks for (a name, a company: `fields`), filled by label. The email and the password of the account are made per run by Rovara and are never in the plan. When the
//            app sends a confirmation mail, `confirmByEmail` is true and the plan names the settings the app reads for its mail server (`mail`), which Rovara points at a fake inbox in the sandbox. `setRole` is an optional command that
//            gives the new account its role (a fresh sign-up has the app's default role).
//   command  a short command of the app's own (a seed script) that makes the account, with its role, itself.
// A command is the shape of a check's command: a plain program name and its arguments, run directly with no shell, in the app's own folder. Its arguments may hold three placeholders that Rovara fills per run: {{email}}, {{password}} and
// {{role}}. A command with no {{email}} acts on no account of this run and is refused.
// Browser-safe and pure.
import { z } from "zod";
import { isBrowserEvidenceRoute } from "./browser-evidence.js";
import { shellCommandText } from "./check-command-text.js";
import { E2E_SIGNED_IN_ROLES } from "./e2e-node.js";
import { GeneralFakeServiceSchema } from "./general-fakes.js";
import { redactText } from "./redaction.js";
import { hasControlCharacter, hasHiddenCharacter, proposedCheckExecutableAllowed } from "./workflow-check-input.js";

export const SIGN_UP_SETUP_ROLES_MAX = E2E_SIGNED_IN_ROLES.length;
export const SIGN_UP_FIELDS_MAX = 4;
export const SIGN_UP_COMMAND_ARGS_MAX = 12;
/** The most a command may be as the one line the record keeps, and the most one run of it may take. */
export const SIGN_UP_COMMAND_TEXT_MAX = 1_000;
export const SIGN_UP_COMMAND_SECONDS = 60;
/** The placeholders a command may hold. Filled per run, never written in the plan. */
export const SIGN_UP_PLACEHOLDERS = ["{{email}}", "{{password}}", "{{role}}"] as const;
const PLACEHOLDER = /\{\{(?:email|password|role)\}\}/gu;
const HAS_PLACEHOLDER = /\{\{(?:email|password|role)\}\}/u;

/** Programs that reach the network or another machine: a sign-up setup has no use for one, and the sandbox's own network is limited by an allow-list, not closed. */
const NETWORK_PROGRAMS = /^(?:curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|ftp|rsync|socat|nmap|dig|nslookup)$/u;

const plain = (max: number) => z.string().min(1).max(max).refine((value) => !hasControlCharacter(value) && !hasHiddenCharacter(value), "plain text on one line");

/** An address outside the sandbox: a URL scheme, a protocol-relative address, `www.`, or an `@` (a mail address or a user at a host) once the placeholders are taken out. */
export function namesOutsideAddress(value: string): boolean {
  const bare = value.replace(PLACEHOLDER, "");
  return bare.includes("://") || /(?:^|[\s"'=(])\/\//u.test(bare) || /(?:^|[\s"'=(])www\./iu.test(bare) || bare.includes("@");
}
/** A text that redaction would change holds something shaped like a secret (a key, a token, a password in a flag). The placeholders are taken out first: they are not secrets. */
export function looksLikeSecret(value: string): boolean {
  const bare = value.replace(PLACEHOLDER, "x");
  return redactText(bare) !== bare;
}
const noOutsideNoSecret = (value: string): boolean => !namesOutsideAddress(value) && !looksLikeSecret(value);

const ArgSchema = plain(200).refine(noOutsideNoSecret, "no outside address and nothing shaped like a secret");
/** A short command of the app's own, in the shape of a check's command: a program and its arguments, run directly, in the app's own folder. */
export const SignUpCommandSchema = z.object({
  executable: z.string().refine(proposedCheckExecutableAllowed, "a plain program name or a ./ path inside the repository").refine((value) => !NETWORK_PROGRAMS.test(value), "not a program that reaches the network"),
  args: z.array(ArgSchema).max(SIGN_UP_COMMAND_ARGS_MAX),
}).strict()
  .refine((command) => command.args.some((arg) => arg.includes("{{email}}")), { error: "a command holds {{email}} in an argument, so that it acts on this run's account" })
  .refine((command) => shellCommandText(command).length <= SIGN_UP_COMMAND_TEXT_MAX, { error: `a command is at most ${String(SIGN_UP_COMMAND_TEXT_MAX)} characters as one line` });
export type SignUpCommand = z.infer<typeof SignUpCommandSchema>;

/** The command as the one line a person reads and the record keeps: placeholders unfilled. */
export const signUpCommandText = (command: Pick<SignUpCommand, "executable" | "args">): string => shellCommandText(command);

const FieldSchema = z.object({
  label: plain(60).refine((value) => !namesOutsideAddress(value), "no outside address"),
  value: plain(80).refine((value) => noOutsideNoSecret(value) && !HAS_PLACEHOLDER.test(value), "a plain value: no outside address, no secret, no placeholder"),
}).strict();
export type SignUpField = z.infer<typeof FieldSchema>;

/** The settings the app reads for its mail server, by NAME: Rovara sets them to its fake inbox in the sandbox. Either a host (and a port) or one URL. */
export const SignUpMailSchema = z.object({
  hostEnv: GeneralFakeServiceSchema.shape.variable.optional(),
  portEnv: GeneralFakeServiceSchema.shape.variable.optional(),
  urlEnv: GeneralFakeServiceSchema.shape.variable.optional(),
}).strict().superRefine((mail, context) => {
  const host = mail.hostEnv !== undefined;
  const url = mail.urlEnv !== undefined;
  if (host === url) context.addIssue({ code: "custom", message: "name the host setting (and its port setting) or one URL setting, not both and not neither" });
  if (host && mail.portEnv === undefined) context.addIssue({ code: "custom", message: "a host setting goes with the port setting the app reads (the inbox is not on the usual mail port)" });
  if (mail.portEnv !== undefined && !host) context.addIssue({ code: "custom", message: "a port setting goes with a host setting" });
  const names = [mail.hostEnv, mail.portEnv, mail.urlEnv].filter((name): name is string => name !== undefined);
  if (new Set(names).size !== names.length) context.addIssue({ code: "custom", message: "each setting is named once" });
});
export type SignUpMail = z.infer<typeof SignUpMailSchema>;

const RoleSchema = z.enum(E2E_SIGNED_IN_ROLES);
const SignUpPathSchema = z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin").refine((value) => !value.includes("?") && !value.includes("#"), "a path with no query");

const FormRoleSchema = z.object({
  role: RoleSchema, how: z.literal("form"), path: SignUpPathSchema, fields: z.array(FieldSchema).max(SIGN_UP_FIELDS_MAX).optional(),
  /** True when the app sends a confirmation mail that the new account must follow before it can sign in. */
  confirmByEmail: z.boolean(), setRole: SignUpCommandSchema.optional(),
}).strict();
const CommandRoleSchema = z.object({ role: RoleSchema, how: z.literal("command"), command: SignUpCommandSchema }).strict();
export const SignUpRoleSetupSchema = z.discriminatedUnion("how", [FormRoleSchema, CommandRoleSchema]);
export type SignUpRoleSetup = z.infer<typeof SignUpRoleSetupSchema>;

/** Why a setup is not usable, as fixed codes (never the planner's text): what the plan check and the planner's revision prompt name. */
export const SIGN_UP_SETUP_PROBLEMS = ["role_missing", "roles_not_told_apart", "mail_missing", "mail_unused"] as const;
export type SignUpSetupProblem = (typeof SIGN_UP_SETUP_PROBLEMS)[number];

/** The plan's member: one setup per role, and the mail settings when an account must be confirmed by mail. */
export const SignUpSetupSchema = z.object({
  roles: z.array(SignUpRoleSetupSchema).min(1).max(SIGN_UP_SETUP_ROLES_MAX),
  mail: SignUpMailSchema.optional(),
}).strict().superRefine((setup, context) => {
  if (new Set(setup.roles.map((entry) => entry.role)).size !== setup.roles.length) context.addIssue({ code: "custom", path: ["roles"], message: "each role has one setup" });
});
export type SignUpSetup = z.infer<typeof SignUpSetupSchema>;

/**
 * What is missing or wrong in a setup that read, for the roles the plan's signed-in checks use. Fixed codes, in a fixed order. `roles_not_told_apart`: two roles that both sign up through the form and neither has a command that sets
 * its role (a fresh sign-up has the app's default role, so the admin and the member would be the same person); `mail_missing` and `mail_unused`: a confirmation by email and the mail settings do not go together. The worker runs none of these (a setup
 * with a problem is "couldn't check"), and the plan check sends the plan back once for them. Pure.
 */
export function signUpSetupProblems(setup: SignUpSetup | undefined, rolesUsed: readonly string[]): SignUpSetupProblem[] {
  const out: SignUpSetupProblem[] = [];
  const held = new Set((setup?.roles ?? []).map((entry) => entry.role));
  if (rolesUsed.some((role) => !held.has(role as SignUpRoleSetup["role"]))) out.push("role_missing");
  const defaults = (setup?.roles ?? []).filter((entry) => entry.how === "form" && entry.setRole === undefined);
  if (defaults.length > 1) out.push("roles_not_told_apart");
  const needsMail = (setup?.roles ?? []).some((entry) => entry.how === "form" && entry.confirmByEmail);
  if (needsMail && setup?.mail === undefined) out.push("mail_missing");
  if (!needsMail && setup?.mail !== undefined) out.push("mail_unused");
  return out;
}

/** The words after a role's name, for the card and the Markdown: fixed words around the planner's own short text (redacted, one line). */
const oneLine = (value: string): string => redactText(value).replace(/\s+/gu, " ").trim();
const mailWords = (mail: SignUpMail): string => (mail.urlEnv !== undefined ? `\`${mail.urlEnv}\`` : `\`${mail.hostEnv ?? ""}\`${mail.portEnv === undefined ? "" : ` and \`${mail.portEnv}\``}`);

/** One line per role. The same lines are the card's drawer and the plan's Markdown copy, which the coding agent and the reviewers read. */
export function signUpSetupLines(setup: SignUpSetup): string[] {
  const lines = setup.roles.map((entry) => {
    const who = `Test ${entry.role}:`;
    if (entry.how === "command") return `${who} made by the command \`${oneLine(signUpCommandText(entry.command))}\`.`;
    const fields = (entry.fields ?? []).length === 0 ? "" : ` with ${(entry.fields ?? []).map((field) => `${oneLine(field.label)} "${oneLine(field.value)}"`).join(", ")}`;
    const confirm = entry.confirmByEmail ? ", confirmed through the fake inbox" : "";
    const role = entry.setRole === undefined ? ", keeping the app's default role" : `, then given its role by the command \`${oneLine(signUpCommandText(entry.setRole))}\``;
    return `${who} signs up on \`${entry.path}\`${fields}${confirm}${role}.`;
  });
  return setup.mail === undefined ? lines : [...lines, `The app's mail settings ${mailWords(setup.mail)} are pointed at a fake inbox in the sandbox.`];
}

/** The words under the section on the plan card: what approving does and does not do. */
export const SIGN_UP_SETUP_CARD_WORDS = "Approving this plan lets Rovara make these test accounts and run these commands inside its own sandbox, for this task only. The email and password of each account are made fresh for every run and are never in the plan. Nothing runs against your live site.";
/** What the coding agent reads under the section in the plan's Markdown copy. */
export const SIGN_UP_SETUP_AGENT_WORDS = "Do not edit this setup. It is frozen with the plan, and a command or a sign-up page that is not listed here is never run.";
/** The title of the group the decision card's drawer shows. */
export const SIGN_UP_SETUP_TITLE = "Sign-up setup for the signed-in checks";
