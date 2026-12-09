// tests/contract/signin-environment-label.test.ts
// The sign-in page said "Environment: production" in beta: beta is deployed as the legacy deployment (no agentxEnv), whose environment is "production" to the API, the token claim and the
// secret paths, so the page printed AGENTX_ENV. The page now prints a label the release gives it (beta in the beta account, nothing elsewhere), while AGENTX_ENV is unchanged.
import { readFileSync } from "node:fs";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CONTEXT_ENV } from "aws-cdk-lib/cx-api";
import { beforeAll, describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { SIGNIN_ENV_LABEL_CONTEXT_KEY, signInEnvLabelFromContext } from "../../infra/lib/signin-env-label.js";
import { developerIdentityConfigFromEnvironment } from "../../packages/broker/src/aws/developer-identity.js";
import { createDeveloperIdentityHandler } from "../../packages/broker/src/developer/server.js";
import { SIGNIN_ENV_LABEL_CONTEXT_KEY as SCRIPT_CONTEXT_KEY, signInEnvLabelContext } from "../../scripts/release-production.js";
import { authorizeQuery, httpEvent, identityHarness } from "../support/developer-fakes.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Template_ = { Resources: Record<string, { Type: string; Properties: { Environment?: { Variables?: Record<string, unknown> } } }> };
const BETA_ACCOUNT = "111111111111";
const PRODUCTION_ACCOUNT = "222222222222";

/** The sign-in function's variables in a control plane synthesized with the given context. */
function signInVariables(context: Record<string, unknown>, stackName: string): { variables: Record<string, unknown>; template: Template_ } {
  const app = buildAgentXApp(context);
  const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === stackName)!;
  const template = Template.fromStack(stack).toJSON() as Template_;
  // The sign-in function by its construct path (the broker and others carry the issuer too); its logical id is the construct's, then a hash.
  const found = Object.entries(template.Resources).filter(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.startsWith("DeveloperSignInFunction")).map(([, resource]) => resource);
  expect(found).toHaveLength(1);
  return { variables: found[0]!.Properties.Environment!.Variables!, template };
}

describe("the page", () => {
  const withLabel = (envLabel?: string) => {
    const h = identityHarness({ oidc: {}, oidcUsers: [] });
    const config = { ...h.deps.config, env: "production", ...(envLabel === undefined ? {} : { envLabel }) };
    return createDeveloperIdentityHandler({ ...h.deps, config });
  };
  const pageText = async (handler: ReturnType<typeof withLabel>) => {
    const result = await handler(httpEvent("GET", authorizeQuery())) as { statusCode: number; body: string };
    expect(result.statusCode).toBe(200);
    expect(result.body).toContain("Sign in to Rovara");
    return result.body;
  };

  it("with no label says the environment's own name, as before (production's page is unchanged)", async () => {
    expect(await pageText(withLabel())).toContain("Environment: production");
  });

  it("with the beta label says beta and never production", async () => {
    const body = await pageText(withLabel("beta"));
    expect(body).toContain("Environment: beta");
    expect(body).not.toContain("production");
  });

  it("the review link's sign-in page (two methods, so a page and not a redirect) says the label too", async () => {
    const reviewPage = async (handler: ReturnType<typeof withLabel>) => {
      const result = await handler(httpEvent("GET", `/v1/auth/browser/authorize?return_to=${encodeURIComponent("/review/11111111-1111-4111-8111-111111111111/task")}`)) as { statusCode: number; body: string };
      expect(result.statusCode).toBe(200);
      expect(result.body).toContain("Sign in to Rovara");
      return result.body;
    };
    expect(await reviewPage(withLabel())).toContain("Environment: production");
    const body = await reviewPage(withLabel("beta"));
    expect(body).toContain("Environment: beta");
    expect(body).not.toContain("production");
  });
});

describe("the sign-in function's configuration", () => {
  it("reads the label from DEVELOPER_SIGNIN_ENV_LABEL and leaves AGENTX_ENV, the token claim, as it was; absent or empty is no label", () => {
    const base = { AGENTX_ENV: "production", DEVELOPER_TOKEN_ISSUER: "https://api.example.test/v1/auth" };
    expect(developerIdentityConfigFromEnvironment({ ...base, DEVELOPER_SIGNIN_ENV_LABEL: "beta" })).toMatchObject({ env: "production", envLabel: "beta" });
    expect(developerIdentityConfigFromEnvironment(base)).not.toHaveProperty("envLabel");
    expect(developerIdentityConfigFromEnvironment({ ...base, DEVELOPER_SIGNIN_ENV_LABEL: "" })).not.toHaveProperty("envLabel");
  });

  it("the context value is a short lowercase name or nothing; the page prints it, so anything else is refused", () => {
    expect(signInEnvLabelFromContext(undefined)).toBeUndefined();
    expect(signInEnvLabelFromContext("beta")).toBe("beta");
    for (const bad of ["", "Beta", "be ta", "<b>", "1beta", "a".repeat(33), 7, null, true]) expect(() => signInEnvLabelFromContext(bad), String(bad)).toThrow(/short lowercase name/u);
  });
});

describe("the template, per stage", () => {
  let production: { variables: Record<string, unknown>; template: Template_ };
  let beta: { variables: Record<string, unknown>; template: Template_ };
  beforeAll(() => {
    production = signInVariables({}, "AgentXControlPlane");
    beta = signInVariables({ [SIGNIN_ENV_LABEL_CONTEXT_KEY]: "beta" }, "AgentXControlPlane");
  }, 120_000);

  it("production (no context, which is what the production release sends): AGENTX_ENV is production and there is no label variable", () => {
    expect(production.variables.AGENTX_ENV).toBe("production");
    expect(production.variables).not.toHaveProperty("DEVELOPER_SIGNIN_ENV_LABEL");
  });

  it("beta (the context the beta release sends): the page label is beta, and AGENTX_ENV stays production because the token claim and the secret paths are keyed by it", () => {
    expect(beta.variables.DEVELOPER_SIGNIN_ENV_LABEL).toBe("beta");
    expect(beta.variables.AGENTX_ENV).toBe("production");
  });

  it("the label is the only difference between the two templates", () => {
    const stripped = JSON.parse(JSON.stringify(beta.template).replace(/"DEVELOPER_SIGNIN_ENV_LABEL":"beta",/u, "")) as unknown;
    expect(JSON.stringify(stripped)).not.toContain("DEVELOPER_SIGNIN_ENV_LABEL");
    expect(stripped).toEqual(production.template);
  });

  it("a named environment says its own name already and ignores the label", () => {
    const named = signInVariables({ agentxEnv: "staging", [SIGNIN_ENV_LABEL_CONTEXT_KEY]: "beta" }, "agentx-staging-control-plane");
    expect(named.variables.AGENTX_ENV).toBe("staging");
    expect(named.variables).not.toHaveProperty("DEVELOPER_SIGNIN_ENV_LABEL");
  });

  it("the value reaches the template the way the cdk CLI's -c does (CDK_CONTEXT_JSON), not only through the function's argument", () => {
    const before = process.env[CONTEXT_ENV];
    process.env[CONTEXT_ENV] = JSON.stringify({ ...(before === undefined ? {} : JSON.parse(before) as Record<string, unknown>), [SIGNIN_ENV_LABEL_CONTEXT_KEY]: "beta" });
    try {
      expect(signInVariables({}, "AgentXControlPlane").variables.DEVELOPER_SIGNIN_ENV_LABEL).toBe("beta");
    } finally {
      if (before === undefined) delete process.env[CONTEXT_ENV]; else process.env[CONTEXT_ENV] = before;
    }
  });

  it("a bad context value fails the synth", () => {
    expect(() => buildAgentXApp({ [SIGNIN_ENV_LABEL_CONTEXT_KEY]: "Not A Name" })).toThrow(/short lowercase name/u);
  });
});

describe("the release script (the production and the beta pipeline both run it)", () => {
  it("sends the label in the beta account only, decided by account and never by profile name", () => {
    expect(signInEnvLabelContext(BETA_ACCOUNT, BETA_ACCOUNT)).toEqual(["-c", `${SIGNIN_ENV_LABEL_CONTEXT_KEY}=beta`]);
    expect(signInEnvLabelContext(PRODUCTION_ACCOUNT, BETA_ACCOUNT)).toEqual([]);
    expect(signInEnvLabelContext(PRODUCTION_ACCOUNT, undefined)).toEqual([]);
    expect(signInEnvLabelContext(BETA_ACCOUNT, undefined)).toEqual([]);
  });

  it("the script's key is the infra's, and the control plane deploy is given the context", () => {
    expect(SCRIPT_CONTEXT_KEY).toBe(SIGNIN_ENV_LABEL_CONTEXT_KEY);
    const source = readFileSync("scripts/release-production.ts", "utf8");
    expect(source).toContain('export const SIGNIN_ENV_LABEL_CONTEXT_KEY = "agentxSigninEnvLabel";');
    const deploy = source.slice(source.indexOf("function deployControlPlane("));
    expect(deploy.slice(0, deploy.indexOf("\n}\n"))).toContain("...signInEnvLabelContext(accountId, betaAccountFromEnvironment(process.env)),");
  });
});
