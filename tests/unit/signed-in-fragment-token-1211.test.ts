// R3R (prod follow-up from lane D): a sign-up confirmation link may carry its one-time token in the #fragment. The fragment is part of the link the browser opens, so it is kept when a loopback link is moved onto the app's
// origin, and every value in it is told to the register BEFORE the browser opens it, so nothing the run writes can carry it.
import { describe, expect, it } from "vitest";
import { confirmationLinkFor, linkSecrets } from "../../packages/verifier/src/executor/signed-in-signup.js";
import { createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";

const ORIGIN = "http://127.0.0.1:4317";
const EMAIL = "rovara-member-1a2b3c@example.test";
const TOKEN = Buffer.from("one-time-link-value-1").toString("base64url");
const mail = (url: string) => `Hello ${EMAIL}, confirm your account: ${url} Thanks`;

describe("a token in the #fragment of a confirmation link", () => {
  it("is kept when the app's own link, or a loopback link, is moved onto the app's origin", () => {
    expect(confirmationLinkFor([mail(`${ORIGIN}/confirm#token=${TOKEN}`)], EMAIL, ORIGIN)).toBe(`${ORIGIN}/confirm#token=${TOKEN}`);
    expect(confirmationLinkFor([mail(`http://localhost:3000/confirm?next=/orders#access_token=${TOKEN}&type=signup`)], EMAIL, ORIGIN)).toBe(`${ORIGIN}/confirm?next=/orders#access_token=${TOKEN}&type=signup`);
    // A link to any other host is still never opened, whatever its fragment.
    expect(confirmationLinkFor([mail(`https://evil.example.test/confirm#token=${TOKEN}`)], EMAIL, ORIGIN)).toBeUndefined();
  });

  it("is registered as a secret, in every spelling it may be written in: the fragment, each of its values, its last segment", () => {
    const values = (link: string) => linkSecrets(link).map((item) => item.value);
    expect(values(`${ORIGIN}/confirm#token=${TOKEN}`)).toEqual(expect.arrayContaining([`token=${TOKEN}`, TOKEN]));
    expect(values(`${ORIGIN}/confirm#access_token=${TOKEN}&refresh_token=${TOKEN}Zz&type=signup`)).toEqual(expect.arrayContaining([TOKEN, `${TOKEN}Zz`]));
    expect(values(`${ORIGIN}/confirm#/verify/${TOKEN}`)).toEqual(expect.arrayContaining([TOKEN]));
    expect(values(`${ORIGIN}/confirm#tok%3Den=a%20b-${TOKEN}`)).toEqual(expect.arrayContaining([`tok=en=a b-${TOKEN}`]));
  });

  it("makes every output scan refuse a line that carries the token", () => {
    const link = `${ORIGIN}/confirm#token=${TOKEN}`;
    const secrets = createSignedInSecrets({ signingSecret: undefined, accounts: [] });
    expect(secrets.scan(Buffer.from(`opened ${TOKEN}`))).toBe(false);
    secrets.registerIssued(linkSecrets(link));
    expect(secrets.scan(Buffer.from(`opened ${TOKEN}`))).toBe(true);
    expect(secrets.scan(Buffer.from(`opened ${link}`))).toBe(true);
    expect(secrets.redact(`the page said ${TOKEN}`)).not.toContain(TOKEN);
  });
});
