import { generateKeyPairSync, randomBytes } from "node:crypto";
import { REAL_PROVIDER_HOSTS } from "../provider-origins.js";
import { createRunKeyMaker, type RunKeyMaker } from "../standin-secrets.js";
import { STANDIN_CONFIG_SCHEMA } from "../standin-server.js";
import { StandInPlanRefused, type BrowserCookie, type MintedSignIn, type StandInPlan, type StandInPlanInput, type StandInProvider } from "../standin-contract.js";
import type { FirebaseAccount } from "./firebase-standin.js";

/**
 * Lane R3-11: Firebase. The app is pointed at the OFFICIAL Firebase Auth emulator (`firebase-tools`, in the executor image under `/opt/firebase-tools`) with environment only: never a code or file change in
 * the customer's repo. Checked on 2026-12-10 against `firebase-tools` 15.39.0, `firebase-admin` 14.6.0 and `firebase` 13.5.0 (installed in scratch; the emulator run for real):
 *  - SERVER. `FIREBASE_AUTH_EMULATOR_HOST` makes the Admin SDK talk to the emulator and accept the emulator's unsigned (`alg: none`) tokens: `verifyIdToken` and `verifySessionCookie` then confirm the user
 *    in the emulator. The project id is a `demo-` one, which Firebase reserves for emulators. Where the app builds a credential from a service account (`cert(...)`), it is given a per-run one: a key pair
 *    made for the run, in no file of the repo. THE SWITCH IS DANGEROUS OUTSIDE THE SANDBOX: in a deployed environment it would make the app accept forged tokens. Only the e2e host sets it.
 *  - BROWSER. The web SDK does not read the environment. It calls `https://identitytoolkit.googleapis.com` and `https://securetoken.googleapis.com`, and the browser bridge answers those origins from the
 *    stand-in (the emulator serves the same REST paths behind a prefix, which the stand-in's front adds). An app that already calls `connectAuthEmulator` (path a) talks to `localhost:9099` or the
 *    value of its own emulator-host env: those origins are bridged too. Sign in through the app's own form: nothing is put in IndexedDB.
 *  - ROLES. The emulator keeps the account's custom claims and signs them into the ID token: `role` is the account's role and `<role>: true` is set, so a check on `claims.role === "admin"` or
 *    `claims.admin` both read it. A role kept in Firestore needs the Firestore emulator, which needs Java and is NOT in the image yet (see "Not here"); such an app reads "couldn't check".
 *
 * Not here, on purpose (follow-ups, noted for the plan):
 *  - FIRESTORE (about +6 h): a JRE and the Firestore emulator jar in the executor image (`firebase setup:emulators:firestore` at image build, the rules from the repo's `firestore.rules`), and a server and
 *    browser path for gRPC and WebChannel (the bridge buffers a response, which a streaming Listen channel cannot use). Until then a request to `firestore.googleapis.com` is blocked, recorded as a
 *    real provider's host, and the check reads "couldn't check".
 *  - `GOOGLE_APPLICATION_CREDENTIALS` as a FILE: the slot mounts no file into the app. In emulator mode the Admin SDK needs no credential for Auth, so the variable is left unset.
 *  - A hosted name written into the app's code and fetched by a SERVER SDK (not the Admin SDK): not served; the sandbox has no route and the attempt ends the check "couldn't check".
 */
export const FIREBASE_STANDIN_ALIAS = "standin-firebase";
/** The Auth emulator's own default port, so an app that hard-codes `localhost:9099` for `connectAuthEmulator` finds the same number. */
export const FIREBASE_STANDIN_PORT = 9099;
/** Where the emulator listens inside the container (loopback). */
export const FIREBASE_EMULATOR_INTERNAL_PORT = 9199;
const SESSION_TTL_SECONDS = 3600;
const CLIENT_PREFIX = "(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|PUBLIC_|GATSBY_)?";
const nameOf = (body: string): RegExp => new RegExp(`^${CLIENT_PREFIX}${body}$`);
const CLIENT_NAME = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|PUBLIC_|GATSBY_)/;
const PROJECT_ID_NAMES = nameOf("FIREBASE_(?:ADMIN_)?PROJECT_ID");
const SERVER_PROJECT_NAMES = /^(?:GCLOUD_PROJECT|GOOGLE_CLOUD_PROJECT)$/;
const API_KEY_NAMES = nameOf("FIREBASE_API_KEY");
const AUTH_DOMAIN_NAMES = nameOf("FIREBASE_AUTH_DOMAIN");
const APP_ID_NAMES = nameOf("FIREBASE_APP_ID");
const SENDER_ID_NAMES = nameOf("FIREBASE_MESSAGING_SENDER_ID");
const BUCKET_NAMES = nameOf("FIREBASE_STORAGE_BUCKET");
const EMULATOR_HOST_NAMES = nameOf("FIREBASE_AUTH_EMULATOR_HOST");
/** A flag the app's own code reads to call `connectAuthEmulator` (`NEXT_PUBLIC_USE_FIREBASE_EMULATOR`): turned on, so path (a) works with no code change. */
const EMULATOR_FLAG_NAMES = nameOf("(?:USE|ENABLE)_FIREBASE_(?:AUTH_)?EMULATORS?");
const SERVICE_ACCOUNT_JSON_NAMES = /^(?:FIREBASE_SERVICE_ACCOUNT(?:_KEY|_JSON)?|FIREBASE_ADMIN(?:_SDK)?_(?:CREDENTIALS?|KEY|JSON)|FIREBASE_CREDENTIALS?(?:_JSON)?|GOOGLE_SERVICE_ACCOUNT(?:_KEY|_JSON)?)(?:_BASE64|_B64)?$/;
const PRIVATE_KEY_NAMES = /^FIREBASE_(?:ADMIN_)?PRIVATE_KEY$/;
const PRIVATE_KEY_ID_NAMES = /^FIREBASE_(?:ADMIN_)?PRIVATE_KEY_ID$/;
const CLIENT_EMAIL_NAMES = /^FIREBASE_(?:ADMIN_)?CLIENT_EMAIL$/;
const ROLE_REF = /^[A-Za-z0-9_-]{1,40}$/;
const SAFE_ENV_VALUE = /^[^\r\n\0]{1,8192}$/;

type KeyPair = Readonly<{ privateKeyPem: string }>;
/** Test seam: where the run's RSA key comes from. The key is made for the run and told to the register. */
export type FirebaseProviderOptions = Readonly<{ generateKeyPair?: () => KeyPair }>;

const defaultKeyPair = (): KeyPair => ({ privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() });

/** A Firebase user id: 28 characters of letters and digits, as the Auth service makes. */
const uidFrom = (bytes: Buffer): string => bytes.toString("hex").slice(0, 28);
const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/**
 * The unsigned token the emulator issues, shaped as the emulator shapes it (`alg: none`): claims first, then the Firebase block. `issuer` is `https://securetoken.google.com/<project>` for an ID token and
 * `https://session.firebase.google.com/<project>` for a session cookie. An Admin SDK outside emulator mode refuses it (no signature), which is what makes the emulator switch the one dangerous thing.
 */
export function emulatorToken(input: { issuer: string; projectId: string; account: FirebaseAccount; issuedAt: number; ttlSeconds: number }): string {
  const { account } = input;
  const claims = { ...account.claims, iss: input.issuer, aud: input.projectId, sub: account.localId, user_id: account.localId, auth_time: input.issuedAt, iat: input.issuedAt, exp: input.issuedAt + input.ttlSeconds,
    email: account.email, email_verified: true, firebase: { identities: { email: [account.email] }, sign_in_provider: "password" } };
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(claims)}.`;
}

type Credentials = Readonly<{ values: Readonly<Record<string, string>> }>;

/** The service-account values the app's own names ask for, made from one per-run key. Every form the key takes in an env value is registered, so none can reach an output. */
function serviceAccount(names: readonly string[], projectId: string, host: string, keys: RunKeyMaker, keyPair: () => KeyPair): Credentials {
  const wanted = names.filter((name) => SERVICE_ACCOUNT_JSON_NAMES.test(name) || PRIVATE_KEY_NAMES.test(name) || PRIVATE_KEY_ID_NAMES.test(name) || CLIENT_EMAIL_NAMES.test(name));
  if (wanted.length === 0) return { values: {} };
  const pem = keys.remember(keyPair().privateKeyPem);
  for (const line of pem.split("\n")) if (line.length >= 8 && !line.startsWith("-----")) keys.remember(line);
  const escaped = keys.remember(pem.trim().replaceAll("\n", "\\n"));
  const keyId = keys.secret(20);
  const clientEmail = `firebase-adminsdk-rovara@${projectId}.iam.gserviceaccount.com`;
  const json = keys.remember(JSON.stringify({ type: "service_account", project_id: projectId, private_key_id: keyId, private_key: pem, client_email: clientEmail, client_id: "0", token_uri: `http://${host}:${FIREBASE_STANDIN_PORT}/token` }));
  const base64 = keys.remember(Buffer.from(json, "utf8").toString("base64"));
  const values: Record<string, string> = {};
  for (const name of wanted) {
    if (SERVICE_ACCOUNT_JSON_NAMES.test(name)) values[name] = /(?:BASE64|B64)$/.test(name) ? base64 : json;
    else if (PRIVATE_KEY_NAMES.test(name)) values[name] = escaped;
    else if (PRIVATE_KEY_ID_NAMES.test(name)) values[name] = keyId;
    else values[name] = clientEmail;
  }
  return { values };
}

type EnvPair = Readonly<{ run: Record<string, string>; build: Record<string, string> }>;
/** The client-side names (a client prefix) go to the run's environment AND the sandbox build, whose bundle carries them; the server-only names go to the run only, never into a bundle. */
function projectEnvironment(names: readonly string[], values: { projectId: string; apiKey: string; emulatorHost: string; host: string }): EnvPair {
  const run: Record<string, string> = { FIREBASE_AUTH_EMULATOR_HOST: values.emulatorHost, GCLOUD_PROJECT: values.projectId };
  const build: Record<string, string> = {};
  const set = (name: string, value: string): void => { run[name] = value; if (CLIENT_NAME.test(name)) build[name] = value; };
  for (const name of names) {
    if (PROJECT_ID_NAMES.test(name) || SERVER_PROJECT_NAMES.test(name)) set(name, values.projectId);
    else if (API_KEY_NAMES.test(name)) set(name, values.apiKey);
    else if (AUTH_DOMAIN_NAMES.test(name)) set(name, values.host);
    else if (APP_ID_NAMES.test(name)) set(name, "1:000000000000:web:0000000000000000");
    else if (SENDER_ID_NAMES.test(name)) set(name, "000000000000");
    else if (BUCKET_NAMES.test(name)) set(name, values.projectId);
    else if (EMULATOR_HOST_NAMES.test(name)) set(name, values.emulatorHost);
    else if (EMULATOR_FLAG_NAMES.test(name)) set(name, "true");
  }
  return { run, build };
}

/** One account's cookies for path (c): the session cookie, under the name the app's own code gives it. Null when the app's cookie name is not known (the app's form is path b). */
function sessionCookie(name: string | undefined, account: FirebaseAccount | undefined, projectId: string, keys: RunKeyMaker): MintedSignIn | null {
  if (name === undefined || account === undefined) return null;
  const value = keys.remember(emulatorToken({ issuer: `https://session.firebase.google.com/${projectId}`, projectId, account, issuedAt: Math.floor(Date.now() / 1000), ttlSeconds: SESSION_TTL_SECONDS }));
  const cookie: BrowserCookie = { name, value, path: "/", httpOnly: true, secure: false, sameSite: "Lax" };
  return { cookies: [cookie], localStorage: [] };
}

const claimsOf = (roleRef: string): Record<string, unknown> => ({ role: roleRef, [roleRef]: true });

/** Every origin the browser may be told the stand-in answers: the two Google services, the emulator's own default address, and the address the app is given. */
const bridgeOriginsOf = (publicOrigin: string): string[] => ["https://identitytoolkit.googleapis.com", "https://securetoken.googleapis.com", "https://www.googleapis.com", "http://localhost:9099", "http://127.0.0.1:9099", publicOrigin];

export function createFirebaseProvider(options: FirebaseProviderOptions = {}): StandInProvider {
  return {
    id: "firebase",
    realHosts: REAL_PROVIDER_HOSTS.firebase,
    plan(input: StandInPlanInput): StandInPlan {
      if (input.accounts.length === 0) throw new StandInPlanRefused("no-accounts");
      if (input.accounts.some((account) => !ROLE_REF.test(account.roleRef))) throw new StandInPlanRefused("unknown-account-role");
      const keys = createRunKeyMaker(input.random, input.register);
      const random = input.random ?? randomBytes;
      const projectId = `demo-rovara-${random(3).toString("hex")}`;
      const host = input.host ?? FIREBASE_STANDIN_ALIAS;
      const publicOrigin = `http://${host}:${FIREBASE_STANDIN_PORT}`;
      const emulatorHost = `${host}:${FIREBASE_STANDIN_PORT}`;
      const accounts: FirebaseAccount[] = input.accounts.map((account) => ({ localId: uidFrom(random(14)), email: account.email, password: keys.remember(account.password), claims: claimsOf(account.roleRef) }));
      const apiKey = `demo-${keys.secret(16)}`;
      keys.remember(apiKey);
      const environment = projectEnvironment(input.envNames, { projectId, apiKey, emulatorHost, host });
      const credentials = serviceAccount(input.envNames, projectId, host, keys, options.generateKeyPair ?? defaultKeyPair);
      const runEnv = { ...environment.run, ...credentials.values };
      if (Object.values(runEnv).some((value) => !SAFE_ENV_VALUE.test(value))) throw new StandInPlanRefused("unsafe-env-value");
      return {
        provider: "firebase", alias: FIREBASE_STANDIN_ALIAS, port: FIREBASE_STANDIN_PORT, publicOrigin,
        serverConfig: { schema: STANDIN_CONFIG_SCHEMA, provider: "firebase", port: FIREBASE_STANDIN_PORT, publicOrigin, tls: null, firebase: { projectId, emulatorPort: FIREBASE_EMULATOR_INTERNAL_PORT, accounts } },
        runEnv, buildEnv: environment.build, secrets: keys.values(), bridgeOrigins: bridgeOriginsOf(publicOrigin), fixedHostnames: [],
        // An emulator and its front: about 200 MB, a few more processes than a mock, and a few seconds to start.
        runtime: { memoryMb: 384, pids: 128, cpus: 1, readyTimeoutMs: 60_000 },
        mintSignIn: (roleRef: string): MintedSignIn | null => sessionCookie(input.cookieName, accounts.find((account) => account.claims.role === roleRef), projectId, keys),
      };
    },
  };
}

export const firebaseProvider: StandInProvider = createFirebaseProvider();
