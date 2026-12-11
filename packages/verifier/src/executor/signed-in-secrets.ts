// R3-2: the secrets of one signed-in run, made per run, and the register that keeps them out of every output.
//
// The host makes the run's material once (`createSignedInRunMaterial`): one random signing secret for the env the app signs its sessions with, and one synthetic account per role, with a random 24-byte password (the same
// shape as the host's `rovara-accounts-file/v1` accounts). The executor builds its register from that material (`createSignedInSecrets`): the accounts go to the credential redactor, the signing secret and every
// session value the run issues or mints go to the session-secret register (`registerOptionsFor`, `cookieTier`), so the existing scans (`redactor.contains`) refuse any output that carries one.
// Nothing here writes a file or reads the customer's repo. The values live in memory of the host and the executor, and in the read-only plan mount the host already makes.
import { randomBytes } from "node:crypto";
import type { E2EExecutorAccount, SignedInRecipe } from "@agentx/contracts";
import { createCredentialRedactor, type CredentialRedactor } from "./redact.js";
import { createSessionSecretRegistry, registerItem, registerStorageEntry, type SessionSecretRegistry } from "./session-secret-registry.js";
import { cookieTier } from "./visitor-cookie.js";

/** What `rovara-accounts-file/v1` puts in the run's accounts file: the credentials, for the app's seed to read. Same shape as the host's. */
export type SignedInAccountsFile = Readonly<{ schemaVersion: "rovara-accounts/v1"; accounts: ReadonlyArray<Readonly<{ profileId: string; email: string; password: string; tenantRef: string; roleRef: string }>> }>;

/** The material of one run. Secret: it lives in the host's memory, the plan mount and the app's env, and in nothing that is kept after the run. */
export type SignedInRunMaterial = Readonly<{
  /** The value of the recipe's `secretEnv`, picked per run. Absent for a recipe that signs nothing with a secret. */
  signingSecret: string | undefined;
  accounts: readonly E2EExecutorAccount[];
  accountsFile: SignedInAccountsFile;
}>;

const safeLabel = (profileId: string) => profileId.replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || "account";

/** The run's accounts and signing secret. `random` is injectable for a test; the default is the platform's CSPRNG. */
export function createSignedInRunMaterial(recipe: Pick<SignedInRecipe, "roles" | "secretEnv">, random: (bytes: number) => Buffer = randomBytes): SignedInRunMaterial {
  const accounts: E2EExecutorAccount[] = [];
  const file: SignedInAccountsFile["accounts"][number][] = [];
  for (const role of recipe.roles) {
    const email = `rovara-${safeLabel(role.profileId)}-${random(3).toString("hex")}@example.test`;
    const password = random(24).toString("base64url");
    accounts.push({ profileId: role.profileId, email, password });
    file.push({ profileId: role.profileId, email, password, tenantRef: role.tenantRef, roleRef: role.roleRef });
  }
  return { signingSecret: recipe.secretEnv === undefined ? undefined : random(32).toString("base64url"), accounts, accountsFile: { schemaVersion: "rovara-accounts/v1", accounts: file } };
}

/** A value a session path issued: a cookie the app set, a cookie Rovara minted, or a storage entry. */
export type SignedInIssuedValue =
  | Readonly<{ kind: "cookie"; name: string; value: string; httpOnly: boolean; minted: boolean }>
  | Readonly<{ kind: "storage"; name: string; value: string }>;

export type SignedInSecrets = Readonly<{
  /** Told every value an issued session holds, before the session is used. A minted cookie is always a strong secret; an app's own cookie or storage entry is classified as the executor's sign-in classifies it. */
  registerIssued(values: readonly SignedInIssuedValue[]): void;
  /** The text with every account and session value replaced (`<account:profileId>`, `<session>`). */
  redact(text: string): string;
  /** True when the bytes hold an account credential or any registered value, in any known spelling. */
  scan(bytes: Uint8Array): boolean;
  /** The register's own view, for the executor's other scans. */
  readonly registry: SessionSecretRegistry;
  readonly redactor: CredentialRedactor;
}>;

/** The register of one run, built from its material: the accounts and the signing secret are known before any session exists. */
export function createSignedInSecrets(material: Pick<SignedInRunMaterial, "signingSecret" | "accounts">): SignedInSecrets {
  const redactor = createCredentialRedactor(material.accounts);
  const registry = createSessionSecretRegistry({ redactor });
  if (material.signingSecret !== undefined) registry.register(material.signingSecret);
  return Object.freeze({
    registerIssued(values: readonly SignedInIssuedValue[]): void {
      for (const item of values) {
        if (item.kind === "storage") { registerStorageEntry(registry.register, { name: item.name, value: item.value }); continue; }
        if (item.minted) { registry.register(item.value); continue; }
        const tier = cookieTier({ name: item.name, value: item.value, httpOnly: item.httpOnly }, false);
        if (tier !== null) registerItem(registry.register, { value: item.value, tier });
      }
    },
    redact: (text: string) => redactor.text(text),
    scan: (bytes: Uint8Array) => redactor.contains(bytes, "all"),
    registry,
    redactor,
  });
}
