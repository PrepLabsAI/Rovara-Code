// EMULATOR 1213 (beta smoke, fx-aws-small): Get ready runs a repository's tests in the setup sandbox, which has no AWS account and, today, no Rovara local AWS (the emulator a task's checks run against). An AWS project's test therefore
// fails there with the SDK's "could not load credentials", and the Setup page read "Test: could not run: a check failed" and "works with limits", as if the code were at fault. This says what happened, in fixed words, so the row
// is not read as a problem with the code. It reads the check's own output only to recognize the SDK's credential refusal; none of that text is kept or shown.

/** The words the AWS SDKs (JavaScript, Python, Java, Go, Ruby) use when no credentials were found. */
const NO_CREDENTIALS = /Could not load credentials from any providers|CredentialsProviderError|NoCredentialProviders|NoCredentialsError|Unable to locate credentials|Unable to load credentials|Missing credentials in config|AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY|CredentialsNotFound/iu;

/**
 * The note for a check that failed and whose output shows the AWS SDK found no credentials, or undefined. One sentence, fixed words around the check's own label (already a plain line on the row).
 */
export function awsCredentialNoteOf(label: string, tail: string): string | undefined {
  if (!NO_CREDENTIALS.test(tail)) return undefined;
  const name = label.replace(/\s+/gu, " ").trim().slice(0, 80);
  return `${name === "" ? "A test" : name} needs AWS and found no credentials here. Get ready runs the tests without Rovara local AWS; a task's checks start it (a local copy of AWS, no AWS account), so this is not a problem with the code.`;
}
