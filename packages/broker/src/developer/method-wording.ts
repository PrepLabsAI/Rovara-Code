// packages/broker/src/developer/method-wording.ts
// Sentences that name a sign-in method. The method's name is a button label ("Slack", "Okta", "Continue with email"); the email sign-in's label is a verb phrase,
// so inside a sentence it is "email sign-in" instead. Every other name is printed exactly as before.
import { EMAIL_SIGN_IN_NAME } from "./auth-page.js";

const isEmail = (label: string): boolean => label === EMAIL_SIGN_IN_NAME;

export const methodWording = {
  /** Thrown when the method's provider is not configured. */
  notSetUp: (label: string): string => (isEmail(label) ? "Email sign-in is not set up in this environment" : `${label} sign-in is not set up in this environment`),
  unreachable: (label: string): string => (isEmail(label) ? "Email sign-in could not be reached; try signing in again in a minute" : `${label} could not be reached; try signing in again in a minute`),
  notFinished: (label: string): string => (isEmail(label) ? "Email sign-in is not finished. Ask a Rovara administrator to check the sign-in settings." : `${label} sign-in is not finished. Ask a Rovara administrator to check the sign-in settings.`),
  cancelled: (label: string): string => (isEmail(label) ? "the email sign-in was cancelled" : `the sign-in was cancelled at ${label}`),
  notAccepted: (label: string): string => (isEmail(label) ? "Email sign-in did not accept that sign-in" : `${label} did not accept that sign-in`),
  wrongAccountHint: (label: string): string => `. If you signed in with the wrong account, sign out of ${isEmail(label) ? "the email sign-in" : label} or use a private window, then try again.`,
  turnedOff: (label: string): string => (isEmail(label) ? "Email sign-in was turned off in this environment" : `${label} sign-in was turned off in this environment`),
  endedWhenOff: (label: string): string => `your sign-in ended when ${isEmail(label) ? "email sign-in" : label} was turned off`,
};
