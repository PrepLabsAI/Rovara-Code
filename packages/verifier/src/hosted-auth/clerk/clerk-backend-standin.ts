import type { IncomingMessage, ServerResponse } from "node:http";
import { publicJwk } from "../rs256.js";
import { bearerOf, configText, notServed, sameText, sendAnswer, type StandInAnswer, type StandInHandler, type StandInLedgerLine } from "../standin-http.js";

// Package-free (node built-ins and sibling package-free files only): this file runs in the stand-in container.

/**
 * Rovara's stand-in for Clerk's Backend API inside the run's sandbox (lane R3-13). It serves what a server-side app calls to read a user or a session: `GET /v1/users/{id}`, `GET /v1/users`,
 * `GET /v1/users/count`, `GET /v1/sessions/{id}` and the key set `GET /v1/jwks`, all behind the run's secret key (`Authorization: Bearer sk_live_...`). It serves nothing that changes anything (no
 * create, update, delete, no sign-in, no organization calls) and none of the Frontend API: a browser's call for `/v1/environment`, `/v1/client` or the clerk-js script answers 404 and shows in the
 * ledger, which is how a client-gated page is told apart from a server-gated one ("couldn't check", see `clerkClientSideCouldntCheck`).
 */
export type ClerkAccount = Readonly<{ id: string; sessionId: string; email: string; firstName: string; role: string }>;
export type ClerkBackendConfig = Readonly<{
  secretKey: string;
  rsa: Readonly<{ publicKeyPem: string; kid: string }>;
  accounts: readonly ClerkAccount[];
  now?: () => number;
  record?: (line: StandInLedgerLine) => void;
}>;

const UNAUTHORIZED: StandInAnswer = { status: 401, body: { errors: [{ message: "Invalid authentication", long_message: "The provided secret key is not valid.", code: "authorization_invalid" }] } };
const NOT_FOUND: StandInAnswer = { status: 404, body: { errors: [{ message: "Resource not found", long_message: "Resource not found", code: "resource_not_found" }] } };

/** The user object of the Backend API (the fields `@clerk/backend` reads). The role is in `public_metadata.role`, where the session token template `{"metadata": "{{user.public_metadata}}"}` copies it from. */
export function clerkUserOf(account: ClerkAccount): Record<string, unknown> {
  const stamp = 0;
  return { object: "user", id: account.id, external_id: null, username: null, first_name: account.firstName, last_name: null, image_url: "", has_image: false, primary_email_address_id: `idn_${account.id.slice(5)}`, primary_phone_number_id: null,
    primary_web3_wallet_id: null, password_enabled: true, two_factor_enabled: false, totp_enabled: false, backup_code_enabled: false, email_addresses: [{ object: "email_address", id: `idn_${account.id.slice(5)}`, email_address: account.email, verification: { status: "verified", strategy: "email_code" }, linked_to: [] }],
    phone_numbers: [], web3_wallets: [], passkeys: [], external_accounts: [], saml_accounts: [], enterprise_accounts: [], public_metadata: { role: account.role }, private_metadata: {}, unsafe_metadata: {}, banned: false, locked: false, lockout_expires_in_seconds: null,
    verification_attempts_remaining: 100, created_at: stamp, updated_at: stamp, last_sign_in_at: null, last_active_at: null, delete_self_enabled: true, create_organization_enabled: true, legal_accepted_at: null };
}
export function clerkSessionOf(account: ClerkAccount, nowSeconds: number): Record<string, unknown> {
  return { object: "session", id: account.sessionId, user_id: account.id, client_id: `client_${account.id.slice(5)}`, status: "active", last_active_at: nowSeconds * 1000, expire_at: (nowSeconds + 86_400) * 1000, abandon_at: (nowSeconds + 86_400) * 1000, created_at: nowSeconds * 1000, updated_at: nowSeconds * 1000 };
}

export function createClerkBackendHandler(config: ClerkBackendConfig): StandInHandler {
  const now = config.now ?? (() => Date.now());
  const seconds = (): number => Math.floor(now() / 1000);

  function list(url: URL): StandInAnswer {
    const ids = url.searchParams.getAll("user_id"); const emails = url.searchParams.getAll("email_address");
    const found = config.accounts.filter((account) => (ids.length === 0 || ids.includes(account.id)) && (emails.length === 0 || emails.includes(account.email)));
    return { status: 200, body: { data: found.map(clerkUserOf), total_count: found.length } };
  }

  function route(request: IncomingMessage, url: URL): StandInAnswer {
    const endpoint = `${request.method ?? "GET"} ${url.pathname}`;
    if (endpoint === "GET /health") return { status: 200, body: { name: "Clerk", description: "Rovara sandbox stand-in" } };
    if (!url.pathname.startsWith("/v1/")) return notServed();
    // The Frontend API and clerk-js are not served: each such request is a 404 in the ledger, and nothing else about it is kept.
    const backend = /^\/v1\/(users|sessions|jwks)(\/|$)/.test(url.pathname);
    if (!backend) return notServed();
    if (!sameText(bearerOf(request), config.secretKey)) return UNAUTHORIZED;
    if (endpoint === "GET /v1/jwks") return { status: 200, body: { keys: [publicJwk(config.rsa.publicKeyPem, config.rsa.kid)] } };
    if (endpoint === "GET /v1/users") return list(url);
    if (endpoint === "GET /v1/users/count") return { status: 200, body: { object: "total_count", total_count: config.accounts.length } };
    const user = /^GET \/v1\/users\/([^/]+)$/.exec(endpoint);
    if (user !== null) { const account = config.accounts.find((item) => item.id === user[1]); return account === undefined ? NOT_FOUND : { status: 200, body: clerkUserOf(account) }; }
    const session = /^GET \/v1\/sessions\/([^/]+)$/.exec(endpoint);
    if (session !== null) { const account = config.accounts.find((item) => item.sessionId === session[1]); return account === undefined ? NOT_FOUND : { status: 200, body: clerkSessionOf(account, seconds()) }; }
    return notServed();
  }

  return async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://stand-in.invalid");
    let answer: StandInAnswer;
    if (request.method === "OPTIONS") answer = { status: 204, body: null };
    else { try { answer = route(request, url); } catch { answer = { status: 500, body: { errors: [{ message: "stand-in failure", code: "internal_error" }] } }; } }
    sendAnswer(request, response, url, answer, { now, ...(config.record === undefined ? {} : { record: config.record }) });
  };
}

export function parseClerkSection(value: unknown): Omit<ClerkBackendConfig, "record" | "now"> {
  const section = value as Record<string, unknown> | null;
  if (typeof section !== "object" || section === null) throw new Error("stand-in config: provider clerk has no clerk section");
  const rsa = section.rsa as Record<string, unknown> | null;
  if (typeof rsa !== "object" || rsa === null) throw new Error("stand-in config: clerk rsa key is missing");
  if (!Array.isArray(section.accounts) || section.accounts.length === 0) throw new Error("stand-in config: no accounts");
  const accounts = section.accounts.map((item: Record<string, unknown>) => ({ id: configText(item.id, "account id"), sessionId: configText(item.sessionId, "session id"), email: configText(item.email, "account email"), firstName: configText(item.firstName, "account name"), role: configText(item.role, "account role") }));
  return { secretKey: configText(section.secretKey, "secret key"), rsa: { publicKeyPem: configText(rsa.publicKeyPem, "rsa public key"), kid: configText(rsa.kid, "rsa kid") }, accounts };
}
