// Authenticated GitHub session proof. This digest is internal to the sign-in table.
// A profile email, linked method or old session alone cannot supply it.
import { z } from "zod";
import { SignInClientIdSchema, signInClientKey } from "@agentx/contracts";
import { ownerKeyForSubject } from "../aws/lambda.js";
import { GITHUB_ISSUER_URL } from "./github-profile.js";
import { verifiedEmailHash } from "./identity-email-index.js";
import { endedByAdmin, type DeveloperSignInStore, type SessionRecord } from "./store.js";
import type { Write } from "./company-membership.js";

const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Session = z.object({
  entityType: z.literal("SESSION"), sessionId: z.uuid(), developerId: Digest, clientId: SignInClientIdSchema,
  amr: z.literal("github"), githubPrimaryHash: Digest, startedAt: z.iso.datetime(), keptAt: z.iso.datetime().optional(), endsAt: z.number().int(),
  companyId: z.string().optional(), revokedAt: z.undefined().optional(), signedInId: z.undefined().optional(), joinedByInvite: z.undefined().optional(), reviewExpiresAt: z.undefined().optional(),
});
const Person = z.object({
  entityType: z.literal("DEVELOPER"), provider: z.literal("github"), issuer: z.literal(GITHUB_ISSUER_URL), subject: z.string().regex(/^[1-9][0-9]{0,15}$/),
  email: z.email().max(254), revoked: z.literal(false), sessionsEndedAt: z.iso.datetime().optional(),
  mergedInto: z.undefined().optional(), unlinkedFrom: z.undefined().optional(), unlinkedCompany: z.undefined().optional(), unlinkedAt: z.undefined().optional(), companyless: z.boolean().optional(), verifiedEmailHash: Digest.optional(),
});

export function githubPersonId(id: number): string | undefined {
  return Number.isSafeInteger(id) && id > 0 ? ownerKeyForSubject(GITHUB_ISSUER_URL, String(id)) : undefined;
}

export function directGithubSession(input: { personId: string; sessionId: string; session: unknown; developer: unknown; now: number }) {
  const session = Session.safeParse(input.session);
  const person = Person.safeParse(input.developer);
  if (!session.success || !person.success || session.data.sessionId !== input.sessionId || session.data.developerId !== input.personId
    || session.data.endsAt <= Math.floor(input.now / 1000) || endedByAdmin(session.data.keptAt ?? session.data.startedAt, person.data.sessionsEndedAt)
    || githubPersonId(Number(person.data.subject)) !== input.personId || verifiedEmailHash(person.data.email) !== session.data.githubPrimaryHash) return undefined;
  return { session: session.data, person: person.data };
}

export interface SignupChecks {
  clients: DeveloperSignInStore;
  methodLive(session: Pick<SessionRecord, "amr" | "startedAt">): boolean;
  noLinkOffer(personId: string, sessionId: string): Promise<boolean>;
}

/** Check the web registration and sign-in again at the identity service, then pin the checked facts to the owner transaction. */
export async function signupSession(checks: SignupChecks, personId: string, sessionId: string, now: number, read: (key: { pk: string; sk: string }) => Promise<unknown>) {
  const { clients } = checks;
  const [session, developer] = await Promise.all([read({ pk: `SESSION#${sessionId}`, sk: "META" }), read({ pk: `DEVELOPER#${personId}`, sk: "META" })]);
  const proof = directGithubSession({ personId, sessionId, session, developer, now });
  if (proof === undefined || !checks.methodLive(proof.session) || proof.person.verifiedEmailHash !== proof.session.githubPrimaryHash) return undefined;
  const client = await clients.getClient(proof.session.clientId, undefined, true);
  if (client?.installLevel !== true || client.webApp !== true || client.fullAccess !== true || client.secretHash === undefined
    || Date.parse(proof.session.startedAt) < Date.parse(client.createdAt)) return undefined;
  const { person } = proof;
  const TableName = clients.table().tableName;
  const fences = (seconds: number): Write[] => [
    { ConditionCheck: { TableName, Key: signInClientKey(client.clientId),
      ConditionExpression: "entityType = :type AND clientId = :client AND installLevel = :yes AND webApp = :yes AND fullAccess = :yes AND updatedAt = :updated AND createdAt = :created AND attribute_exists(secretHash)",
      ExpressionAttributeValues: { ":type": "SIGN_IN_CLIENT", ":client": client.clientId, ":yes": true, ":updated": client.updatedAt, ":created": client.createdAt } } },
    { ConditionCheck: { TableName, Key: { pk: `SESSION#${sessionId}`, sk: "META" },
      ConditionExpression: "entityType = :type AND sessionId = :sid AND developerId = :person AND clientId = :client AND amr = :github AND githubPrimaryHash = :hash AND startedAt = :start AND endsAt > :now AND attribute_not_exists(revokedAt) AND attribute_not_exists(signedInId) AND attribute_not_exists(companyId) AND attribute_not_exists(joinedByInvite) AND attribute_not_exists(reviewExpiresAt)"
        + (proof.session.keptAt === undefined ? " AND attribute_not_exists(keptAt)" : " AND keptAt = :kept"),
      ExpressionAttributeValues: { ":type": "SESSION", ":sid": sessionId, ":person": personId, ":client": client.clientId, ":github": "github", ":hash": proof.session.githubPrimaryHash,
        ":start": proof.session.startedAt, ":now": seconds, ...(proof.session.keptAt === undefined ? {} : { ":kept": proof.session.keptAt }) } } },
    { ConditionCheck: { TableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" },
      ConditionExpression: "entityType = :type AND companyless = :yes AND revoked = :no AND #provider = :github AND issuer = :issuer AND subject = :subject AND email = :email AND verifiedEmailHash = :hash AND attribute_not_exists(mergedInto) AND attribute_not_exists(unlinkedAt) AND attribute_not_exists(unlinkedCompany) AND attribute_not_exists(unlinkedFrom)"
        + (person.sessionsEndedAt === undefined ? " AND attribute_not_exists(sessionsEndedAt)" : " AND sessionsEndedAt = :ended"),
      ExpressionAttributeNames: { "#provider": "provider" },
      ExpressionAttributeValues: { ":type": "DEVELOPER", ":yes": true, ":no": false, ":github": "github", ":issuer": GITHUB_ISSUER_URL, ":subject": person.subject, ":email": person.email, ":hash": proof.session.githubPrimaryHash,
        ...(person.sessionsEndedAt === undefined ? {} : { ":ended": person.sessionsEndedAt }) } } },
  ];
  return { ...proof, fences };
}
