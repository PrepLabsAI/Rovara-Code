import { randomBytes } from "node:crypto";

/**
 * Per-run keys. Every secret of a stand-in is made here, for one run, and told to the executor's session-secret register (`register`, the same function the accounts' passwords and the cookies go
 * to) BEFORE anything that could print it starts, so the existing output scans refuse any output that holds one. Nothing is read from the environment or a file: a key never outlives its run.
 */
export type RandomBytes = (bytes: number) => Buffer;

export type RunKeyMaker = Readonly<{
  /** A fresh hex secret of `bytes` random bytes; also remembered for registration. */
  secret(bytes: number): string;
  /** Remembers a value made some other way (a signed key, a token, a PEM) so it is registered with the rest. */
  remember(value: string): string;
  readonly values: () => readonly string[];
}>;

/** `onRemember` is the register: every value is told to it the moment it is made, so none can be printed before it is known as a secret. */
export function createRunKeyMaker(random: RandomBytes = randomBytes, onRemember: (value: string) => void = () => undefined): RunKeyMaker {
  const values: string[] = [];
  const remember = (value: string): string => { if (!values.includes(value)) { values.push(value); onRemember(value); } return value; };
  return { secret: (bytes) => remember(random(bytes).toString("hex")), remember, values: () => values.slice() };
}

/** The shortest value the register keeps (`session-secret-registry.ts` ignores anything under 8 characters for the worker's list); a key shorter than this is a bug in the provider, not something to register. */
export const MIN_REGISTERABLE_SECRET_LENGTH = 8;

/** Registers every value with the executor's register as a credential (strong tier). Refuses a value too short to be a key, so a short value never gives a false sense that it is scrubbed. */
export function registerStandInSecrets(register: (value: string) => void, values: readonly string[]): void {
  for (const value of values) {
    if (value.length < MIN_REGISTERABLE_SECRET_LENGTH) throw new Error("a stand-in secret is too short to be registered as a session secret");
    register(value);
  }
}
