// #1650: the built-in local owner and its placeholder company are gone. A test that needs a signed-in owner builds one here, in a named test company.
import type { AuthResult, ExternalAccountRef, IdentityProvider, PresentedCredential, Principal } from "@agentx/contracts";
import { LOCAL_OWNER_PROVIDER } from "../../packages/broker/src/ports/policy-defaults.js";
import { TEST_COMPANY } from "./slack-broker.js";

export { TEST_COMPANY };

/** The credential scheme `testOwnerIdentity` signs the owner in with. */
export const TEST_OWNER_SESSION_SCHEME = "local-session";

export interface TestOwnerOptions {
  companyId?: string;
  personId?: string;
  displayName?: string;
}

/** The company's owner, signed in through the `local-owner` provider. Default company: `TEST_COMPANY`. */
export function testOwnerPrincipal(options: TestOwnerOptions = {}): Principal {
  return {
    companyId: options.companyId ?? TEST_COMPANY,
    personId: options.personId ?? "local-owner",
    displayName: options.displayName ?? "Local owner",
    roles: ["owner"],
    provider: LOCAL_OWNER_PROVIDER,
  };
}

export interface TestOwnerIdentityOptions extends TestOwnerOptions {
  /** Checks a session credential. Absent: no session is accepted. */
  isValidSession?: (value: string, remoteAddress: string | undefined) => boolean | Promise<boolean>;
  /** The outside accounts linked to the owner. Anyone else is unlinked. */
  linkedAccounts?: readonly ExternalAccountRef[];
}

/** An identity with one member, the owner, and the outside accounts linked to them. */
export function testOwnerIdentity(options: TestOwnerIdentityOptions = {}): IdentityProvider {
  const owner = testOwnerPrincipal(options);
  const linked = options.linkedAccounts ?? [];
  const isOwner = (companyId: string, personId: string): boolean => companyId === owner.companyId && personId === owner.personId;
  return {
    capabilities: { interactiveSignIn: false, externalAccounts: linked.length > 0, members: true, companySignIn: false },
    async authenticate(credential: PresentedCredential): Promise<AuthResult> {
      if (credential.scheme !== TEST_OWNER_SESSION_SCHEME || options.isValidSession === undefined) return { ok: false, reason: "refused" };
      return (await options.isValidSession(credential.value, credential.remoteAddress)) ? { ok: true, principal: owner } : { ok: false, reason: "unknown" };
    },
    async resolveExternalAccount(companyId: string, account: ExternalAccountRef) {
      if (companyId !== owner.companyId) return undefined;
      return linked.some((entry) => entry.provider === account.provider && entry.tenant === account.tenant && entry.accountId === account.accountId) ? owner : undefined;
    },
    async getPrincipal(companyId: string, personId: string) {
      return isOwner(companyId, personId) ? owner : undefined;
    },
    async listMembers(companyId: string) {
      return { members: companyId === owner.companyId ? [owner] : [] };
    },
    async accountsOf(companyId: string, personId: string) {
      return isOwner(companyId, personId) ? linked.map((entry) => ({ ...entry })) : [];
    },
  };
}
