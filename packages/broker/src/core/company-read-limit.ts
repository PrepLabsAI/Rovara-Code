// The company read budget running out, kept apart from the AWS reads that raise it so core code can tell it from any other failure without importing the AWS SDK.
import { AgentXError } from "@agentx/contracts";

/** Internal pagination signal; other read routes retain the fixed refusal. */
export class CompanyReadItemLimit extends AgentXError {
  constructor() { super("CONFIG_INVALID", "company read limit exceeded", 400); }
}

/** Whether an error is the company read budget running out (the item signal, or the command / byte / time bounds): a list page ends there with a cursor; it never means "no". */
export const isCompanyReadLimit = (error: unknown): boolean => error instanceof CompanyReadItemLimit || (error instanceof AgentXError && error.code === "CONFIG_INVALID" && error.message.includes("company read limit exceeded"));
