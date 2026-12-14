import {
  Aws,
  CfnCondition,
  CfnOutput,
  CfnParameter,
  type CfnParameterProps,
  type CfnResource,
  CustomResource,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_apigatewayv2 as apigwv2,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwActions,
  aws_dynamodb as dynamodb,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_scheduler as scheduler,
  aws_secretsmanager as secretsmanager,
  aws_sns as sns,
  aws_ssm as ssm,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { KEYED_MODEL_PROVIDERS, modelGatewayCaCertParameterName, modelGatewayWorkerEntryParameterName, releaseSeedLists } from "@agentx/contracts";
import { METRICS_NAMESPACE_ROOT, PRODUCTION_SOURCE_KINDS_NAMED_REFUSAL, PRODUCTION_SOURCE_KINDS_REFUSAL, RESOURCE_PREFIX, environmentSettingsPrefix, parseSourceKindsSwitch, productionSourceKindsAllowed } from "./model-gateway-contracts.js";
import { applyCloudBoundary, byoCustomerAssumeConditions } from "./model-gateway-boundary.js";
import { GATEWAY_SERVICE_ARN_OUTPUT, addDeployedCodeSha } from "./model-gateway-deployed-sha.js";
import { grantProviderKeySecrets, providerKeyParameters } from "./model-keys.js";
import type { AgentXNaming } from "./naming.js";
import { maybeAddGatingTestSchedules, type RovaraAiGatingTestProps } from "./gating-test-schedule.js";

/**
 * The model gateway's infrastructure (migration plan v3.2, 7.4; packages/model-gateway). Every model call of every task
 * passes through it, so it follows the availability rule of 7.5: two copies always, a release that never cuts a call, alarms.
 *
 * #1685: ModelGatewayStack (at the end of this file) is the one gateway stack: an install's `agentx-<env>-gateway`, made by app.ts for
 * every named environment, in the foundation VPC with every route's tables. CloudModelGatewayStack, below, is the Cloud-only layout the
 * release pipeline still deploys for beta and production (`rovara-cloud-<env>-gateway`) until they move onto the one stack.
 *
 *   worker (Code) --TLS--> load balancer (HTTPS only) --> 2+ Fargate tasks (GATEWAY_MODE=serve) --> api.anthropic.com
 *                                                              |  task token checked against Code's pinned JWKS
 *                                                              |  DynamoDB: meter (spend, holds), ledger (per-call records, pending-correction indexes),
 *                                                              |            markers (in-flight marker, ended tasks; expire),
 *                                                              |            prices (last good snapshot)
 *                                                              |  Secrets Manager: provider keys, read at run time
 *   EventBridge rule (daily) --> one Fargate task (GATEWAY_MODE=price-fetch) --> prices table
 *
 * Fargate, not Lambda: the gateway's entry is a node:http handler (server.ts createGatewayHandler) that streams one call for up
 * to an hour (provider.ts CALL_HARD_CEILING_MS), past Lambda's 15 minutes.
 *
 * Made only with `-c rovaraModelGateway=<environment>` (app.ts), never by the Cloud release pipeline, which deploys
 * RovaraCloudApp and RovaraCloudWeb by name. Two stacks:
 *  - ModelGatewayImagesStack: the image repository, deployed first so an image can be pushed before the service needs it;
 *  - ModelGatewayStack: everything else. Its parameters: CodeUrl (the one Code install trusted), CodeTaskKeyIds (the task-token
 *    key IDs Code's JWKS publishes, purpose=task; STAGING-KEY-PURPOSE-ORDER applies), CertificateArn (an existing ACM
 *    certificate for the gateway's name: this stack makes no certificate or DNS record), ImageDigest (the image to run,
 *    by digest) and CompanyTableName (the Cloud company backend's Companies table, read-only for budgets; its AWS-managed
 *    encryption key needs no grant).
 *
 * The literals shared with the process (environment names, table keys, log events) are in
 * packages/model-gateway/src/deploy.ts; tests/contract/model-gateway-infra.test.ts holds the two to one truth.
 */

export const MODEL_GATEWAY_CONTEXT_KEY = "rovaraModelGateway";
/**
 * `-c rovaraModelGatewayProductAi=on`, with `-c rovaraModelGateway=<env>`: the product-AI route (B5), the combined company cap
 * (B6), the shared eval stage table (B8), the learning route (#57) and Vertex federation (#58). Absent, the gateway template is
 * byte for byte what it was before (tests/contract/model-gateway-product-infra.test.ts pins it).
 */
export const MODEL_GATEWAY_PRODUCT_CONTEXT_KEY = "rovaraModelGatewayProductAi";
/**
 * Rovara's AI for agents (DEC 240), only with MODEL_GATEWAY_PRODUCT_CONTEXT_KEY on (company-key mode):
 * `-c rovaraModelGatewayRovaraAi=<agent model>=<bedrock id>,...` is the allow-list (GATEWAY_ROVARA_AI_MODELS), and
 * `-c rovaraModelGatewayRovaraAiExempt=<org id>,...` the operator's explicit list of companies exempt from charges (the founders'
 * test company, DEC 240b). Production may carry the models (Rovara-cloud#247), never exempt companies. Absent: the template is exactly as without it.
 */
export const MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY = "rovaraModelGatewayRovaraAi";
export const MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY = "rovaraModelGatewayRovaraAiExempt";
/**
 * `-c rovaraModelGatewayRovaraAiDisabled=<model>,...`: models Rovara's AI lists but does not offer a company's agents yet
 * (GATEWAY_AGENT_MODELS_DISABLED; "" holds none back). Absent: none held back (the gateway has no typed default list; the release context
 * names production's hold, scripts/model-gateway-release/context.ts), and the template is exactly as without it.
 */
export const MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY = "rovaraModelGatewayRovaraAiDisabled";
/**
 * DEC 254zzz96 (2): `-c rovaraModelGatewayOfferedPrices=on` publishes each offered model's list price (GATEWAY_OFFERED_PRICES=on) for the company's
 * step models card. Turn it on only once the Code install's release accepts the optional price field. Absent: the template is exactly as without it.
 */
export const MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY = "rovaraModelGatewayOfferedPrices";
/**
 * How the provider key secrets are named. Absent (or "generated"): CloudFormation generates each secret's name, so a stack that
 * failed on create and was deleted can be made again (a deleted secret keeps its NAME reserved for its recovery window, which
 * blocks a re-create under a fixed name). `-c rovaraModelGatewayProviderSecretNames=fixed`: the original fixed name
 * rovara-cloud/<env>/model-gateway/provider/<provider>. An environment ALREADY deployed with the fixed names MUST keep passing
 * "fixed": changing a secret's name replaces it, and the replacement starts as a placeholder (the old secret, with the real
 * key, is retained but no longer read). See docs/rovara-cloud-install.md, "The gateway's provider keys".
 */
export const MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY = "rovaraModelGatewayProviderSecretNames";
/** Every customer role's name starts with this (packages/model-gateway bedrock-byo.ts BEDROCK_BYO_ROLE_PREFIX; a test pins them). */
export const BEDROCK_BYO_CUSTOMER_ROLE_PREFIX = "RovaraBedrockInvoke-";
/** The broker role's FIXED name: every customer's trust policy names it, so it must never change or be re-created. */
export const bedrockBrokerRoleName = (env: string) => `RovaraBedrockBroker-${env}`;
/** The external-id key's FIXED alias (the same reason: a replaced key would change every company's external id). */
export const bedrockExternalIdKeyAlias = (env: string) => `alias/rovara-bedrock-external-id-${env}`;
/**
 * The Regions a system inference profile of each geography sends calls to (bedrock get-inference-profile, staging us-west-2,
 * 2026-11-15: every us. Claude profile lists us-east-1, us-east-2 and us-west-2). Invoking through a profile needs the
 * foundation-model ARN in each of them; the grant allows those ONLY through the named profiles (bedrock:InferenceProfileArn).
 */
/**
 * DEC 243: `-c rovaraModelGatewayRovaraAi=on` (or `catalog`) offers these, and DEC 243c the other Bedrock coding models. Both lists are DERIVED from the model policy (packages/contracts/src/release-model-register.ts), the one file
 * that says which models Rovara AI names; the gateway process reads the same rows through a generated file (a contract test holds them equal). A model is one row there, never a line here.
 */
export const ROVARA_AI_US_MODELS: string = releaseSeedLists().claude;
export const ROVARA_AI_US_CONVERSE_MODELS: string = releaseSeedLists().converse;
export const ROVARA_AI_PROFILE_REGIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({ us: ["us-east-1", "us-east-2", "us-west-2"] });
/**
 * The Bedrock providers (the vendor word of a model id) Rovara AI's IAM may invoke, and HOW each is reached: through a `<geo>.` system inference profile ("profile") and/or its own model id in this
 * Region ("direct"). The grant is a pattern per provider and per way, never wider: a provider reached only through a profile gets no in-Region model grant, and one reached only directly gets no profile
 * grant (a wider grant would let a model the catalog never offers be invoked). Today's list: Claude and Amazon (Nova, Ergo) are profile-only (DEC 243); Moonshot's Kimi K3 is a profile and Kimi K2.5 is
 * direct; xAI (Grok) is profile-only; OpenAI (GPT-6 and 5.x on Bedrock are profile-only, gpt-oss is direct) and Z.ai (GLM 5.3 and 5.4 are profiles, GLM 4.7 and 5 are direct) are both (owner decision 2026-12-07; checked with
 * `aws bedrock list-foundation-models` and `list-inference-profiles` in us-east-1: every `us.` profile of these three routes only to us-east-1, us-east-2 and us-west-2); every other provider's models are direct. The live catalog (packages/model-gateway/src/model-catalog-discovery.ts ROVARA_AI_PROVIDER_ACCESS) discovers only a model reached the way the
 * grant allows, and a contract test holds the two maps equal: a model the catalog offers can always be called. Adding a provider or a way is a code change and a deploy, an owner-reviewed IAM widening.
 */
export type RovaraAiAccess = "profile" | "direct";
export const ROVARA_AI_PROVIDER_ACCESS: Readonly<Record<string, readonly RovaraAiAccess[]>> = Object.freeze({
  amazon: ["profile"], anthropic: ["profile"], deepseek: ["direct"], minimax: ["direct"], mistral: ["direct"], moonshot: ["direct"], moonshotai: ["profile", "direct"], openai: ["profile", "direct"], qwen: ["direct"], xai: ["profile"], zai: ["profile", "direct"],
});
export const ROVARA_AI_ALLOWED_PROVIDERS: readonly string[] = Object.freeze(Object.keys(ROVARA_AI_PROVIDER_ACCESS));
const providersReachedBy = (access: RovaraAiAccess): string[] => ROVARA_AI_ALLOWED_PROVIDERS.filter((provider) => ROVARA_AI_PROVIDER_ACCESS[provider]!.includes(access));
/**
 * The most `<agent model>=<bedrock id>` pairs the seed list may hold (packages/model-gateway/src/agent-ai.ts ROVARA_AI_MODELS_MAX; a test holds them equal) and the most any install may raise it to.
 * Not an IAM or size limit any more: the grant is a pattern per provider (below), and 64 pairs are under 5 KB of the task definition's 64 KB. The offered answer names at most 64 per source unless the install raises it.
 */
export const ROVARA_AI_MODELS_MAX = 64;
export const ROVARA_AI_MODELS_MAX_CEILING = 512;
/**
 * The most bytes the allow-list variable (GATEWAY_ROVARA_AI_MODELS) may hold. ECS takes a task definition of at most 64 KiB in all, and the variable shares it with the other settings (about 6 KiB), so a
 * synth stops at 40,000 bytes: the ceiling's 512 pairs fit at the built-in lists' length (about 60 bytes a pair, 31 KB) but not at the longest names the pair rule allows (about 260 bytes a pair), which
 * would fail at the deploy instead.
 */
export const ROVARA_AI_MODELS_ENV_MAX_BYTES = 40_000;
/** The price job's own catalog environment (empty without Rovara AI or without the catalog switch). */
const fetchCatalogEnvironment = (rovaraAi: { fetchEnvironment: Record<string, string> } | undefined): Record<string, string> => rovaraAi?.fetchEnvironment ?? {};
/** The Rovara AI settings a synth accepts: the size limit within the ceiling, every listed model from an allowed provider (a list the IAM would refuse at the first call stops here), the exempt companies and the disabled names well formed. */
function checkRovaraAiSettings(settings: RovaraAiProps, models: string, region: string): { max: number; exempt: string } {
  const max = settings.modelsMax ?? ROVARA_AI_MODELS_MAX;
  if (!Number.isInteger(max) || max < 1 || max > ROVARA_AI_MODELS_MAX_CEILING) throw new Error(`rovaraAi.modelsMax: give a whole number from 1 to ${ROVARA_AI_MODELS_MAX_CEILING}`);
  if (Buffer.byteLength(models) > ROVARA_AI_MODELS_ENV_MAX_BYTES) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: the list is over ${String(ROVARA_AI_MODELS_ENV_MAX_BYTES)} bytes, more than a task definition's environment holds`);
  const ids = rovaraAiModelIds(models, region, max);
  const refused = ids.find((m) => !(ROVARA_AI_PROVIDER_ACCESS[m.model.split(".", 1)[0]!] ?? []).includes(m.geography === undefined ? "direct" : "profile"));
  if (refused !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: ${refused.id} is not from an allowed provider, or not reached the way the grant allows (ROVARA_AI_PROVIDER_ACCESS)`);
  const exempt = settings.exempt ?? "";
  const exemptIds = exempt === "" ? [] : exempt.split(",");
  if (exemptIds.length > 10 || exemptIds.some((id) => !ROVARA_AI_COMPANY.test(id)) || new Set(exemptIds).size !== exemptIds.length) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY}: give company ids (org_...), comma-separated`);
  const disabled = settings.disabled;
  if (disabled !== undefined && disabled !== "" && (disabled.split(",").length > 64 || new Set(disabled.split(",").map((name) => name.trim())).size !== disabled.split(",").length || disabled.split(",").some((name) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(name.trim())))) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY}: give model names, comma-separated`);
  return { max, exempt };
}
/**
 * A profile whose routes differ from its geography's default list: its foundation model is granted in exactly the Regions the profile routes to, no more.
 * Amazon Ergo 1.0's US profile (`us.amazon.ergo-1.0`) routes to four US Regions, us-west-1 included, which the default list lacks: read from AWS itself,
 * `aws bedrock get-inference-profile --inference-profile-identifier us.amazon.ergo-1.0` in us-east-1 (beta account, 2026-12-05), `models[].modelArn`:
 * foundation-model/amazon.ergo-1.0 in us-east-1, us-east-2, us-west-1 and us-west-2. A Region left out fails a call that AWS routes there with AccessDenied. In the pattern grant below only the Regions
 * a route adds to the default list are granted for that ONE model (the provider's pattern covers the default Regions), so us-west-1 is granted for Ergo alone and no other Amazon model gains it.
 */
export const ROVARA_AI_PROFILE_ROUTES: Readonly<Record<string, readonly string[]>> = Object.freeze({ "us.amazon.ergo-1.0": ["us-east-1", "us-east-2", "us-west-1", "us-west-2"] });
/**
 * The most characters one Rovara's AI statement may take once its ARNs are written out (worst case: the longest partition name, a 12-digit account).
 * A statement cannot be split between policies, a managed policy holds 6,144 characters, and CloudFormation refuses a larger one only at deploy time,
 * so a grant that would not fit is refused at synth with a plain message. 5,000 leaves about a fifth of the 6,144 in hand.
 */
export const ROVARA_AI_STATEMENT_CHARS_MAX = 5000;
export function rovaraAiStatementChars(resources: readonly string[], conditionArns: readonly string[] = []): number {
  return JSON.stringify({ Sid: "RovaraAiProfileModels", Effect: "Allow", Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"], Resource: resources, ...(conditionArns.length === 0 ? {} : { Condition: { StringLike: { "bedrock:InferenceProfileArn": conditionArns } } }) }).length;
}
/** One invoke statement's content: the suffix of its Sid, its resources and (for the profile models) the profile ARN patterns it is conditioned on. */
interface InvokeGrant { suffix: "Profiles" | "ProfileModels" | "Models"; resources: string[]; conditionArns?: string[] }
/**
 * The invoke grants as patterns (no per-model ARN, so they never grow with the list): the two actions only, each provider only the way it is reached (ROVARA_AI_PROVIDER_ACCESS), the geography's
 * profiles and, through them only, their models (a route that adds a Region, ROVARA_AI_PROFILE_ROUTES, adds it for that one model).
 */
function rovaraAiInvokeGrants(input: { partition: string; region: string; account: string }): InvokeGrant[] {
  const geographies = Object.entries(ROVARA_AI_PROFILE_REGIONS).filter(([, regions]) => regions.includes(input.region)).map(([geography]) => geography);
  const profileArn = (pattern: string) => `arn:${input.partition}:bedrock:${input.region}:${input.account}:inference-profile/${pattern}`;
  const modelArn = (where: string, model: string) => `arn:${input.partition}:bedrock:${where}::foundation-model/${model}`;
  const viaProfile = providersReachedBy("profile");
  const grants: InvokeGrant[] = [];
  for (const geography of geographies) {
    const profiles = viaProfile.map((provider) => profileArn(`${geography}.${provider}.*`));
    const defaults = ROVARA_AI_PROFILE_REGIONS[geography]!;
    const routed = Object.entries(ROVARA_AI_PROFILE_ROUTES).filter(([id]) => id.startsWith(`${geography}.`) && viaProfile.includes(id.slice(geography.length + 1).split(".", 1)[0]!))
      .flatMap(([id, regions]) => regions.filter((where) => !defaults.includes(where)).map((where) => modelArn(where, id.slice(geography.length + 1))));
    grants.push({ suffix: "Profiles", resources: profiles });
    grants.push({ suffix: "ProfileModels", resources: [...viaProfile.flatMap((provider) => defaults.map((where) => modelArn(where, `${provider}.*`))), ...routed], conditionArns: profiles });
  }
  grants.push({ suffix: "Models", resources: providersReachedBy("direct").map((provider) => modelArn(input.region, `${provider}.*`)) });
  return grants;
}
/** Refuses, at synth, a grant whose statements would not fit once deployed (sized with the longest partition name and a 12-digit account). */
export function assertRovaraAiStatementsFit(region: string): void {
  const grants = rovaraAiInvokeGrants({ partition: "aws-us-gov", region, account: "123456789012" });
  if (grants.some((g) => rovaraAiStatementChars(g.resources, g.conditionArns) > ROVARA_AI_STATEMENT_CHARS_MAX)) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: the Bedrock grant would not fit one IAM statement`);
}
/** The Bedrock invoke grant as IAM statements (the serving role's, and the price job's probe). */
export function rovaraAiInvokeStatements(input: { partition: string; region: string; account: string; sidPrefix: string }): iam.PolicyStatement[] {
  assertRovaraAiStatementsFit(input.region);
  const actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"];
  return rovaraAiInvokeGrants(input).map((g) => new iam.PolicyStatement({ sid: `${input.sidPrefix}${g.suffix}`, actions, resources: g.resources, ...(g.conditionArns === undefined ? {} : { conditions: { StringLike: { "bedrock:InferenceProfileArn": g.conditionArns } } }) }));
}
const ROVARA_AI_AGENT_MODEL = /^claude-[a-z0-9-]{1,80}$/u;
const ROVARA_AI_BEDROCK_ID = /^([a-z]{2,4})\.(anthropic\.claude-[a-z0-9-]{1,80}(?::\d{1,3})?)$/u;
const ROVARA_AI_COMPANY = /^org_[0-9a-z]{20}$/u;
/**
 * The live model catalog on the daily price job (docs: model-catalog-job.ts): `-c rovaraModelGatewayRovaraAi=catalog` (no other context key; its settings are these props, with defaults in code). It gives the job Bedrock's two list actions and the same invoke patterns (probes), and sets
 * GATEWAY_CATALOG_SOURCES. Rovara's OWN discovery keys (never a company's) are three secrets at fixed names in the environment's own prefix, `rovara-cloud/<env>/catalog/{openai,anthropic,openrouter}-key`
 * (catalogKeySecretName): the job's role may read exactly those three (the name plus Secrets Manager's six-character suffix; no other secret), and its environment names them. The job runs all four providers
 * every day (Bedrock, OpenAI, Anthropic, OpenRouter): a provider whose secret does not exist is skipped and reported as `no_key` in the catalog_daily line, never an error, and OpenRouter (a public list) is listed and
 * priced with no key at all (its secret only turns its probes on). Every environment gets the same grant and names (no per-environment difference, owner pick 4, 2026-12-11). A secret is made by hand, once, under the default aws/secretsmanager key, in the environment's account.
 */
export interface RovaraAiCatalogProps { readonly probeDailyCapMicros?: number; /** The gating test's weekly and new-model schedule (gating-test-schedule.ts). Absent: none. Never set from context, so absent on production. */ readonly gatingTest?: RovaraAiGatingTestProps }

/** The catalog discovery providers that have a key secret. */
export const CATALOG_KEY_PROVIDERS = ["openai", "anthropic", "openrouter"] as const;
/** The name of Rovara's own discovery key for a provider in a named test environment: inside that environment's `rovara-cloud/<env>/` prefix, the one its permissions boundary allows secrets to be read from. */
export const catalogKeySecretName = (env: string, provider: (typeof CATALOG_KEY_PROVIDERS)[number]): string => `${environmentSettingsPrefix(env).slice(1)}catalog/${provider}-key`;
export interface RovaraAiProps { readonly models: string; readonly exempt?: string; readonly disabled?: string; readonly modelsMax?: number; readonly catalog?: RovaraAiCatalogProps }
/** The allow-list's Bedrock ids, checked as the process checks them (agent-ai.ts parseRovaraAiModels; a contract test holds the two together). */
/** DEC 243c: any other model, called through Converse: `<provider>.<model>` in this Region, or its `<geo>.` profile (bedrock-converse.ts BEDROCK_CONVERSE_ID). */
const ROVARA_AI_CONVERSE_ID = /^(?!global\.)(?!(?:(?:us|eu|apac|jp|au|ca)\.)?anthropic\.)(?:(us|eu|apac|jp|au|ca)\.)?([a-z][a-z0-9-]{1,30}\.[a-z0-9][a-z0-9.:-]{0,100})$/u;
export function rovaraAiModelIds(models: string, region: string, max: number = ROVARA_AI_MODELS_MAX): Array<{ id: string; geography?: string; model: string }> {
  const pairs = models.split(",").map((pair) => pair.trim());
  const names = new Set<string>();
  if (models.trim() === "" || pairs.length > max) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: give <agent model>=<bedrock id> pairs`);
  return pairs.map((pair) => {
    const [name, id, extra] = pair.split("=");
    const converse = id === undefined || ROVARA_AI_BEDROCK_ID.test(id) ? null : ROVARA_AI_CONVERSE_ID.exec(id);
    if (converse !== null && name !== undefined && extra === undefined && !names.has(name) && name === id) {
      names.add(name);
      const geography = converse[1];
      if (geography !== undefined && (ROVARA_AI_PROFILE_REGIONS[geography] === undefined || !ROVARA_AI_PROFILE_REGIONS[geography].includes(region))) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: ${id} is not a profile of ${region}'s geography`);
      return { id, model: converse[2]!, ...(geography === undefined ? {} : { geography }) };
    }
    const match = id === undefined ? null : ROVARA_AI_BEDROCK_ID.exec(id);
    if (name === undefined || extra !== undefined || !ROVARA_AI_AGENT_MODEL.test(name) || names.has(name) || match === null) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: give <agent model>=<bedrock id> pairs`);
    names.add(name);
    // The pattern requires the geography prefix: profiles only (DEC 243).
    const geography = match[1]!;
    // Profiles only (DEC 243), of the gateway's own Region's geography (no global routing), and only a geography whose Regions are known.
    if (ROVARA_AI_PROFILE_REGIONS[geography] === undefined || !ROVARA_AI_PROFILE_REGIONS[geography].includes(region)) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}: ${id} is not a profile of ${region}'s geography`);
    return { id: id!, model: match[2]!, geography };
  });
}

/** Both validate the name first (the environment rules), so a bad name fails with that message, not CloudFormation's. */
export function modelGatewayStackName(env: string): string {
  environmentSettingsPrefix(env);
  return `${RESOURCE_PREFIX}-${env}-gateway`;
}
export function modelGatewayImagesStackName(env: string): string {
  environmentSettingsPrefix(env);
  return `${RESOURCE_PREFIX}-${env}-gateway-images`;
}

/** Repeated from packages/model-gateway/src/deploy.ts (infra does not depend on the gateway package); the contract test pins them. */
export const MODEL_GATEWAY_ENV = {
  mode: "GATEWAY_MODE",
  port: "GATEWAY_PORT",
  installIssuer: "GATEWAY_INSTALL_ISSUER",
  installJwksUrl: "GATEWAY_INSTALL_JWKS_URL",
  installTaskKids: "GATEWAY_INSTALL_TASK_KIDS",
  meterTable: "GATEWAY_METER_TABLE",
  ledgerTable: "GATEWAY_LEDGER_TABLE",
  markersTable: "GATEWAY_MARKERS_TABLE",
  pricesTable: "GATEWAY_PRICES_TABLE",
  anthropicKeySecret: "GATEWAY_ANTHROPIC_KEY_SECRET",
  companyTable: "GATEWAY_COMPANY_TABLE",
  companyRecordsTable: "GATEWAY_COMPANY_RECORDS_TABLE",
  productKeysTable: "GATEWAY_PRODUCT_KEYS_TABLE",
  productKeysKey: "GATEWAY_PRODUCT_KEYS_KEY",
  productMeterTable: "GATEWAY_PRODUCT_METER_TABLE",
  productLedgerTable: "GATEWAY_PRODUCT_LEDGER_TABLE",
  productMarkersTable: "GATEWAY_PRODUCT_MARKERS_TABLE",
  evalStagesTable: "GATEWAY_EVAL_STAGES_TABLE",
  vertexFederationRole: "GATEWAY_VERTEX_FEDERATION_ROLE",
  productMacKey: "GATEWAY_PRODUCT_MAC_KEY",
  learningMeterTable: "GATEWAY_LEARNING_METER_TABLE",
  learningLedgerTable: "GATEWAY_LEARNING_LEDGER_TABLE",
  learningMarkersTable: "GATEWAY_LEARNING_MARKERS_TABLE",
  answersMeterTable: "GATEWAY_ANSWERS_METER_TABLE",
  answersLedgerTable: "GATEWAY_ANSWERS_LEDGER_TABLE",
  answersMarkersTable: "GATEWAY_ANSWERS_MARKERS_TABLE",
  agentKeys: "GATEWAY_AGENT_KEYS",
  rovaraAiSourceId: "GATEWAY_ROVARA_AI_SOURCE_ID",
  rovaraAiModels: "GATEWAY_ROVARA_AI_MODELS",
  rovaraAiExempt: "GATEWAY_ROVARA_AI_EXEMPT",
  rovaraAllowanceSince: "GATEWAY_ROVARA_AI_ALLOWANCE_SINCE",
  rovaraAllowanceDefaultUsd: "GATEWAY_ROVARA_AI_ALLOWANCE_DEFAULT_USD",
  agentModelsDisabled: "GATEWAY_AGENT_MODELS_DISABLED",
  rovaraAiModelsMax: "GATEWAY_ROVARA_AI_MODELS_MAX",
  catalogSources: "GATEWAY_CATALOG_SOURCES",
  catalogProbeDailyCapMicros: "GATEWAY_CATALOG_PROBE_DAILY_CAP_MICROS",
  catalogOpenAiKeySecret: "GATEWAY_CATALOG_OPENAI_KEY_SECRET",
  catalogAnthropicKeySecret: "GATEWAY_CATALOG_ANTHROPIC_KEY_SECRET",
  catalogOpenRouterKeySecret: "GATEWAY_CATALOG_OPENROUTER_KEY_SECRET",
  bedrockBrokerRole: "GATEWAY_BEDROCK_BROKER_ROLE",
  bedrockExternalIdKey: "GATEWAY_BEDROCK_EXTERNAL_ID_KEY",
  aiSourceKinds: "GATEWAY_AI_SOURCE_KINDS",
  offeredPrices: "GATEWAY_OFFERED_PRICES",
} as const;
/** The eval stage table's due-stages index (deploy.ts GATEWAY_EVAL_STAGE_INDEXES). */
export const MODEL_GATEWAY_EVAL_STAGE_INDEXES = {
  dueStages: { name: "due-stages", partitionKey: "dueAll", sortKey: "dueAt" },
} as const;
/** The KMS encryption context a sealed product key is bound to (product-seal.ts productKeyContext), and its purpose. */
export const PRODUCT_KEY_PURPOSE = "rovara-product-ai-key";
export const PRODUCT_KEY_CONTEXT_KEYS = ["purpose", "install", "company", "owner", "source", "version"] as const;
export const MODEL_GATEWAY_PORT = 8080;
export const MODEL_GATEWAY_COMPANY_KEY_PREFIX = "CO#";
export const MODEL_GATEWAY_MARKERS_TTL_ATTRIBUTE = "expiresAt";
/** The ledger's pending-correction indexes (deploy.ts GATEWAY_LEDGER_INDEXES): sparse, string keys, every attribute projected. */
export const MODEL_GATEWAY_LEDGER_INDEXES = {
  pendingByKey: { name: "pending-by-key", partitionKey: "pendingAll", sortKey: "pendingKeyAt" },
  pendingByAge: { name: "pending-by-age", partitionKey: "pendingAll", sortKey: "pendingAt" },
} as const;
export const MODEL_GATEWAY_LOG_EVENTS = {
  refused: "refused",
  overrunBusy: "overrun_busy",
  openRouterOverReservation: "openrouter_over_reservation",
  settleFailed: "settle_failed",
  providerError: "provider_error",
  priceFetchFailed: "price_fetch_failed",
  priceFetched: "price_fetched",
  openRouterCatalogFetched: "openrouter_catalog_fetched",
  openRouterCatalogFetchFailed: "openrouter_catalog_fetch_failed",
} as const;
/** The meter's open-holds index (deploy.ts GATEWAY_METER_INDEXES), read by the sweep of holds whose settle failed. */
export const MODEL_GATEWAY_METER_INDEXES = {
  openHolds: { name: "open-holds", partitionKey: "openAll", sortKey: "openAt" },
} as const;
/** The Cloud company backend's Companies table keys (deploy.ts GATEWAY_COMPANY_SETTINGS). */
export const MODEL_GATEWAY_COMPANY_PARTITION_PREFIX = "COMPANY#";

/** The providers whose keys the gateway holds; one secret each. Only the Anthropic Messages route exists (R3a). */
export const MODEL_GATEWAY_PROVIDERS = ["anthropic"] as const;
/** Always at least this many copies serving (plan 7.5: two tasks). */
export const MODEL_GATEWAY_MIN_TASKS = 2;
/** Autoscaling (PLATFORM-SAFETY, finding 8), the same on every environment: never fewer than MODEL_GATEWAY_MIN_TASKS, at most this many (10 tasks of 0.5 vCPU = 5 Fargate vCPUs, inside a new account's default Fargate quota of 6). */
export const MODEL_GATEWAY_MAX_TASKS = 10;
/** Target tracking: add tasks when the average CPU passes this share, or when a task takes more than this many requests a minute. A long stream is one request, so the count is calls started, not calls open. */
export const MODEL_GATEWAY_TARGET_CPU_PERCENT = 55;
export const MODEL_GATEWAY_TARGET_REQUESTS_PER_TASK_MINUTE = 120;
/** One call may stream for up to an hour (provider.ts CALL_HARD_CEILING_MS): a release lets open calls finish, and the load
 * balancer does not cut a quiet stream before it. */
export const MODEL_GATEWAY_CALL_CEILING_SECONDS = 3600;
/** Daily, at 06:00 UTC (R3c REFRESH_INTERVAL_MS is 24 h). */
export const MODEL_GATEWAY_PRICE_FETCH_SCHEDULE = "cron(0 6 * * ? *)";
export const MODEL_GATEWAY_METRICS_NAMESPACE = `${METRICS_NAMESPACE_ROOT}/ModelGateway`;
/** Alarm thresholds (first guesses; tune from staging). Five-minute sums unless said. */
export const MODEL_GATEWAY_ALARMS = {
  target5xx: 10,
  loadBalancer5xx: 1,
  refusals: 50,
  busy: 20,
  settleFailed: 1,
  /** One hour. */
  priceFetchFailed: 1,
  /** No saved price fetch for this many days in a row (R3c STALE_ALARM_MS is three days). */
  priceStaleDays: 3,
} as const;

/** The version ID Secrets Manager puts in the context of its key-access check (Secrets Manager encryption guide). */
export const VALIDATE_KEY_ACCESS_VERSION = "RequestToValidateKeyAccess";

export function providerSecretName(env: string, provider: string): string {
  return `${RESOURCE_PREFIX}/${env}/model-gateway/provider/${provider}`;
}

/** Reads MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY: absent is "generated"; anything but "generated" or "fixed" is refused. */
export function providerSecretNamesMode(value: unknown): "generated" | "fixed" {
  if (value === undefined || value === "generated") return "generated";
  if (value === "fixed") return "fixed";
  throw new Error(`${MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY} must be "fixed" or "generated" (or absent, which is "generated")`);
}

export interface ModelGatewayImagesProps extends StackProps {
  readonly environmentName: string;
}

/** The gateway's image repository: immutable tags, scanned on push, kept. */
export class ModelGatewayImagesStack extends Stack {
  readonly repository: ecr.IRepository;

  constructor(scope: Construct, id: string, props: ModelGatewayImagesProps) {
    super(scope, id, props);
    environmentSettingsPrefix(props.environmentName);
    const repository = new ecr.Repository(this, "Images", {
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ description: "keep the last 50 images", maxImageCount: 50 }],
    });
    this.repository = repository;
    new CfnOutput(this, "RepositoryUri", { value: repository.repositoryUri, description: "Push the gateway image here; deploy the gateway stack with its digest" });
    // Last, so the template keeps its section order; the aspect puts it on every role at synth (model-gateway-boundary.ts).
    applyCloudBoundary(this, props.environmentName, "gateway-images");
  }
}

export interface CloudModelGatewayProps extends StackProps {
  /** The named cloud environment, for example "staging" (at most 14 characters, the environment rules). */
  readonly environmentName: string;
  readonly repository: ecr.IRepository;
  /** The product-AI, learning and Vertex additions (MODEL_GATEWAY_PRODUCT_CONTEXT_KEY). Default off. */
  readonly productAi?: boolean;
  /** Rovara's AI for agents (MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY). Needs productAi. Default off. */
  readonly rovaraAi?: RovaraAiProps;
  /** DEC 254t: the switched-on company AI source kinds (app.ts AI_SOURCE_KINDS_CONTEXT_KEY, checked there). Needs productAi. Absent: not set (none). */
  readonly aiSourceKinds?: string;
  /** DEC 254zzz96 (2): publish list prices on the offered-models answer. Absent: off. */
  readonly offeredPrices?: boolean;
  /**
   * "fixed" keeps the provider secrets at their original fixed names (an environment deployed that way must keep it); the default
   * lets CloudFormation generate them (MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY).
   */
  readonly providerSecretNames?: "fixed" | "generated";
}

/** Table defaults: on-demand, point-in-time recovery, deletion protection, kept if the stack goes. */
function table(scope: Construct, id: string, ttl: boolean, indexes: readonly dynamodb.GlobalSecondaryIndexPropsV2[] = []): dynamodb.TableV2 {
  return new dynamodb.TableV2(scope, id, {
    partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
    ...(ttl ? { timeToLiveAttribute: MODEL_GATEWAY_MARKERS_TTL_ATTRIBUTE } : {}),
    ...(indexes.length === 0 ? {} : { globalSecondaryIndexes: [...indexes] }),
    billing: dynamodb.Billing.onDemand(),
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    deletionProtection: true,
    removalPolicy: RemovalPolicy.RETAIN,
  });
}

/**
 * The Cloud-only gateway layout (`rovara-cloud-<env>-gateway`), deployed by the release pipeline for beta and production until they move onto
 * the one stack below (#1685). Its own VPC, public load balancer and certificate, and the product, learning, answers, Bedrock and Vertex parts.
 */
/** OpenRouter's public model list is fetched by the daily price job only where `openrouter` is switched on, so an install without it fetches nothing new. */
function openRouterFetchEnvironment(enabled: boolean, aiSourceKinds: string | undefined): Record<string, string> {
  return enabled && aiSourceKinds !== undefined ? { [MODEL_GATEWAY_ENV.aiSourceKinds]: aiSourceKinds } : {};
}

/**
 * OpenRouter's public model list (OPENROUTER-LIVE): the gateway serves the last good list until a new one is fetched, however old, so this alarm is the only sign the daily fetch is failing.
 * It fires after two days in a row with no saved list while the gateway is up (a fetch that has been failing for over a day). Only where OpenRouter is switched on.
 */
function addOpenRouterListAlarm(scope: Construct, input: { enabled: boolean; name: string; alive: cloudwatch.IMetric; fetched: () => cloudwatch.IMetric; period: Duration; action: cloudwatch.IAlarmAction }): void {
  if (!input.enabled) return;
  new cloudwatch.Alarm(scope, "OpenRouterListStale", {
    alarmName: input.name,
    metric: new cloudwatch.MathExpression({ expression: "IF(alive > 0, 1, 0) * IF(FILL(fetched, 0) < 1, 1, 0)", usingMetrics: { alive: input.alive, fetched: input.fetched() }, period: input.period, label: "Days without a saved OpenRouter model list" }),
    threshold: 1, evaluationPeriods: 2, datapointsToAlarm: 2,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    alarmDescription: "OpenRouter's model list has not been fetched for over a day: the last good list is still served, so new or retired models are not seen",
  }).addAlarmAction(input.action);
}

export class CloudModelGatewayStack extends Stack {
  constructor(scope: Construct, id: string, props: CloudModelGatewayProps) {
    super(scope, id, props);
    const env = props.environmentName;
    environmentSettingsPrefix(env);

    const codeUrl = new CfnParameter(this, "CodeUrl", {
      type: "String",
      allowedPattern: "^https://[^/\\s]+$",
      constraintDescription: "the Rovara Code install's API address: https:// and a host, no path",
      description: "The one Rovara Code install whose task tokens the gateway accepts (its issuer is <CodeUrl>/v1/auth)",
    });
    const taskKeyIds = new CfnParameter(this, "CodeTaskKeyIds", {
      type: "String",
      allowedPattern: "^[A-Za-z0-9_-]{16}(,[A-Za-z0-9_-]{16})?$",
      constraintDescription: "one or two 16-character key IDs, comma-separated",
      description: "The kid of Code's task-token key (purpose=task) in its JWKS; a second during rotation. Never the sign-in key's kid",
    });
    const certificateArn = new CfnParameter(this, "CertificateArn", {
      type: "String",
      allowedPattern: "^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[0-9a-f-]{36}$",
      constraintDescription: "an ACM certificate ARN in this region",
      description: "An existing ACM certificate for the gateway's name (this stack makes no certificate or DNS record)",
    });
    const imageDigest = new CfnParameter(this, "ImageDigest", {
      type: "String",
      allowedPattern: "^sha256:[0-9a-f]{64}$",
      constraintDescription: "an image digest, sha256:<64 hex>",
      description: "The gateway image to run, by digest, from the gateway-images stack's repository",
    });
    const companyTableName = new CfnParameter(this, "CompanyTableName", {
      type: "String",
      allowedPattern: "^[A-Za-z0-9_.-]{3,255}$",
      constraintDescription: "a DynamoDB table name",
      description: "The Cloud company backend's Companies table (RovaraCloudWeb output CompanyTableName): the gateway reads each company's budgets from it",
    });
    const issuer = `${codeUrl.valueAsString}/v1/auth`;

    // Tables. Only markers expire (DEC 222: spend, holds and per-call records are kept).
    // The meter's open holds, as one sparse index: the sweep closes holds whose settle failed.
    const meter = table(this, "Meter", false, Object.values(MODEL_GATEWAY_METER_INDEXES).map((index) => ({
      indexName: index.name,
      partitionKey: { name: index.partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: index.sortKey, type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    })));
    // The ledger's estimated calls waiting for a real price (R3c's pending-correction index), as two sparse indexes.
    const ledger = table(this, "Ledger", false, Object.values(MODEL_GATEWAY_LEDGER_INDEXES).map((index) => ({
      indexName: index.name,
      partitionKey: { name: index.partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: index.sortKey, type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    })));
    const markers = table(this, "Markers", true);
    const prices = table(this, "Prices", false);
    // COMPANY-MOVE: the company's own records (limits, AI choice, lessons switch, the install pause). The gateway owns them; Code's broker writes them through the gateway's signed service route.
    const companyRecords = table(this, "CompanyRecords", false);

    // Provider keys: one secret each, encrypted with a key whose policy grants decrypt of a stored value to the serving task's
    // role only (through Secrets Manager). Not a boundary against an account principal holding kms:PutKeyPolicy or
    // iam:PassRole on that role: those stay administrator rights. The value starts as a placeholder; an operator stores the
    // real key with `aws secretsmanager put-secret-value` (a new version; the console's edit reads the value first and is
    // refused), naming the secret by the ARN in the ProviderKeySecrets output (or its fixed name; see
    // MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY).
    const serveRole = new iam.Role(this, "ServeTaskRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
        conditions: { ArnLike: { "aws:SourceArn": `arn:${this.partition}:ecs:${this.region}:${this.account}:*` }, StringEquals: { "aws:SourceAccount": this.account } },
      }),
      description: `Rovara Cloud ${env}: the model gateway's serving tasks`,
    });
    const executionRole = (id: string, what: string) => new iam.Role(this, id, {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
        conditions: { ArnLike: { "aws:SourceArn": `arn:${this.partition}:ecs:${this.region}:${this.account}:*` }, StringEquals: { "aws:SourceAccount": this.account } },
      }),
      description: `Rovara Cloud ${env}: pulls the model gateway image and writes the ${what} logs`,
    });
    const fetchRole = new iam.Role(this, "PriceFetchTaskRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
        conditions: { ArnLike: { "aws:SourceArn": `arn:${this.partition}:ecs:${this.region}:${this.account}:*` }, StringEquals: { "aws:SourceAccount": this.account } },
      }),
      description: `Rovara Cloud ${env}: the model gateway's daily price fetch`,
    });
    const viaSecretsManager = `secretsmanager.${this.region}.amazonaws.com`;
    const fixedSecretNames = (props.providerSecretNames ?? "generated") === "fixed";
    // Fixed names: the key policy names the secrets' prefix. Generated names are unknown until the secrets exist, and the secrets
    // name this key (a policy naming them would be circular), so the pattern is every secret in this account and Region. That
    // adds no read: decrypt of a stored value is still the serving role's alone (OnlyGatewayReads), and the serving role is
    // granted GetSecretValue on the provider secrets' ARNs only. It lets an operator store a value in another secret made with
    // this key, which they cannot read back.
    const secretArnPattern = fixedSecretNames
      ? `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${providerSecretName(env, "")}*`
      : `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:*`;
    const providerKeysKey = new kms.Key(this, "ProviderKeysKey", {
      description: `Rovara Cloud ${env}: encrypts the model gateway's provider keys; only the gateway's serving role decrypts`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            sid: "AccountManagesNotUses",
            principals: [new iam.AccountRootPrincipal()],
            actions: [
              // Not kms:CreateGrant (nor Create*): a grant would let the account give itself use of the key.
              "kms:CreateAlias", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:Delete*",
              "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion", "kms:RotateKeyOnDemand",
            ],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "OperatorsStoreNotRead",
            principals: [new iam.AccountRootPrincipal()],
            actions: ["kms:GenerateDataKey", "kms:Encrypt"],
            resources: ["*"],
            conditions: { StringEquals: { "kms:ViaService": viaSecretsManager }, StringLike: { "kms:EncryptionContext:SecretARN": secretArnPattern } },
          }),
          // Secrets Manager checks a new key with a GenerateDataKey + Decrypt whose context names the version
          // "RequestToValidateKeyAccess" (CreateSecret needs both, as the deploying principal). That Decrypt opens no real
          // version: every stored version is bound to its own version ID in the encryption context.
          new iam.PolicyStatement({
            sid: "ValidateKeyAccessOnly",
            principals: [new iam.AccountRootPrincipal()],
            actions: ["kms:Decrypt"],
            resources: ["*"],
            conditions: {
              StringEquals: { "kms:ViaService": viaSecretsManager, "kms:EncryptionContext:SecretVersionId": VALIDATE_KEY_ACCESS_VERSION },
              StringLike: { "kms:EncryptionContext:SecretARN": secretArnPattern },
            },
          }),
          // By the role's ARN as a condition, not as a principal: no wait on a just-made role, and a replaced role keeps access.
          new iam.PolicyStatement({
            sid: "OnlyGatewayReads",
            principals: [new iam.AccountRootPrincipal()],
            actions: ["kms:Decrypt"],
            resources: ["*"],
            conditions: {
              StringEquals: { "kms:ViaService": viaSecretsManager },
              StringLike: { "kms:EncryptionContext:SecretARN": secretArnPattern },
              ArnEquals: { "aws:PrincipalArn": serveRole.roleArn },
            },
          }),
        ],
      }),
    });
    // L1 on purpose: the L2 Secret adds kms:Decrypt for the whole account (through Secrets Manager) to the key's policy, which
    // would let any account principal with secretsmanager:GetSecretValue read the keys.
    const secrets = MODEL_GATEWAY_PROVIDERS.map((provider) => {
      const secret = new secretsmanager.CfnSecret(this, `ProviderKey-${provider}`, {
        // No name: CloudFormation generates one (the default; see MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY).
        ...(fixedSecretNames ? { name: providerSecretName(env, provider) } : {}),
        description: `Rovara Cloud ${env}: the model gateway's ${provider} key. Starts as a placeholder; put the real key here before switching the gateway on.`,
        kmsKeyId: providerKeysKey.keyArn,
        generateSecretString: { passwordLength: 32, excludePunctuation: true },
      });
      secret.applyRemovalPolicy(RemovalPolicy.RETAIN);
      // What the operator names to store the key: the fixed name, or (generated names) the secret's ARN, which Ref returns.
      return { secretArn: secret.ref, secretId: fixedSecretNames ? providerSecretName(env, provider) : secret.ref };
    });
    const anthropic = secrets[0]!;

    // The serving role: exactly these tables and secrets, company keys only on the company tables, no deletes of money rows.
    const companyKeysOnly = {
      "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${MODEL_GATEWAY_COMPANY_KEY_PREFIX}*`] },
      Null: { "dynamodb:LeadingKeys": "false" },
    };
    // Transactions are authorised per item action (Put/Update/ConditionCheck), so these cover TransactWriteItems too.
    const moneyActions = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"];
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "MeterAndLedgerCompanyKeys", actions: moneyActions, resources: [meter.tableArn, ledger.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "MarkersCompanyKeys", actions: [...moneyActions, "dynamodb:DeleteItem"], resources: [markers.tableArn], conditions: companyKeysOnly }));
    // The correction run (in the serving tasks) finds pending calls across companies through the ledger's two indexes:
    // Query only, those two indexes by name. Their partition is one constant, not a company key, so no LeadingKeys
    // condition; the rows they return are the ones the company-keys grant above already lets this role read.
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "QueryPendingCorrections", actions: ["dynamodb:Query"],
      resources: Object.values(MODEL_GATEWAY_LEDGER_INDEXES).map((index) => `${ledger.tableArn}/index/${index.name}`),
    }));
    // The hold sweep: Query only, the meter's open-holds index by name (same reasoning as the pending indexes).
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "QueryOpenHolds", actions: ["dynamodb:Query"],
      resources: Object.values(MODEL_GATEWAY_METER_INDEXES).map((index) => `${meter.tableArn}/index/${index.name}`),
    }));
    // Budgets: read only, one company's settings row at a time (the backend's COMPANY# keys), from its Companies table.
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReadCompanyBudgets", actions: ["dynamodb:GetItem"],
      resources: [`arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/${companyTableName.valueAsString}`],
      conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${MODEL_GATEWAY_COMPANY_PARTITION_PREFIX}*`] }, Null: { "dynamodb:LeadingKeys": "false" } },
    }));
    // DEC 328: a reserved single-record partition, not a company. No query, scan or write.
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReadInstallRovaraAi", actions: ["dynamodb:GetItem"],
      resources: [`arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/${companyTableName.valueAsString}`],
      conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["INSTALL#ROVARA_AI"] }, Null: { "dynamodb:LeadingKeys": "false" } },
    }));
    // The company's records: its own keys only, and no DeleteItem (a removed limit is kept as a removed item). The install pause is the one item of a reserved partition: read only, as it always was.
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "CompanyRecordsCompanyKeys", actions: moneyActions, resources: [companyRecords.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "ReadInstallRovaraAiRecord", actions: ["dynamodb:GetItem"], resources: [companyRecords.tableArn],
      conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["INSTALL#ROVARA_AI"] }, Null: { "dynamodb:LeadingKeys": "false" } },
    }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "ReadPrices", actions: ["dynamodb:GetItem", "dynamodb:Query"], resources: [prices.tableArn] }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "ReadProviderKeys", actions: ["secretsmanager:GetSecretValue"], resources: secrets.map((secret) => secret.secretArn) }));
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "DecryptProviderKeys", actions: ["kms:Decrypt"], resources: [providerKeysKey.keyArn],
      conditions: { StringEquals: { "kms:ViaService": viaSecretsManager } },
    }));
    // The price job: the prices table only (no meter, no ledger, no keys). Corrections run in the serving tasks.
    fetchRole.addToPolicy(new iam.PolicyStatement({ sid: "WritePrices", actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem"], resources: [prices.tableArn] }));

    // Production carries Rovara's AI (Rovara-cloud#247), but never the operator's exempt companies (charge-free use, a test-company setting).
    if (props.rovaraAi?.exempt !== undefined && env === "production") throw new Error("Rovara's AI exempt companies are for named test environments, never production");
    const product = props.productAi === true ? this.productAi(env, issuer, serveRole, moneyActions, companyKeysOnly) : undefined;
    const rovaraAi = props.rovaraAi === undefined ? undefined : this.rovaraAi(props.rovaraAi, product !== undefined, serveRole, fetchRole, env);
    // Bring your own Bedrock (DEC 238, DEC 254zzz520): no switch. With product AI (company-key mode) the gateway always carries the retained
    // broker role and the external-id key; a company's saved, sealed role is what turns it on for that company (none saved: 404 not_set_up).
    const bedrockByo = product === undefined ? undefined : this.bedrockByo(env, serveRole);
    // DEC 254t: company-key mode only (product AI). Rovara-cloud#308: production may switch on only PRODUCTION_SOURCE_KINDS (OpenAI, Bedrock, OpenRouter).
    if (props.aiSourceKinds !== undefined && product === undefined) throw new Error("company AI source kinds need the product AI additions (rovaraModelGatewayProductAi=on)");
    if (env === "production" && !productionSourceKindsAllowed(props.aiSourceKinds)) throw new Error(PRODUCTION_SOURCE_KINDS_REFUSAL);
    // DEC 254zzz520: an install that names NO kinds keeps own Bedrock for the AGENTS on (agent-ai.ts PRE_SWITCH_ONLY_WITHOUT_KINDS), and production carries the
    // broker role whenever product AI is on: so a production deploy must name its kinds (the release pipeline always does, with its switches.ts value).
    if (env === "production" && product !== undefined && parseSourceKindsSwitch(props.aiSourceKinds).length === 0) throw new Error(PRODUCTION_SOURCE_KINDS_NAMED_REFUSAL);
    const openRouterEnabled = parseSourceKindsSwitch(props.aiSourceKinds).includes("openrouter");

    // Network: two zones, public subnets and no NAT gateway. Tasks take only the load balancer's traffic; DynamoDB through a
    // gateway endpoint.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      gatewayEndpoints: { DynamoDb: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB } },
      // aws-cdk-lib's optional members don't satisfy exactOptionalPropertyTypes for IVpc / ICluster / ITaskDefinition (as cloud-web.ts).
    }) as ec2.IVpc;
    const albGroup = new ec2.SecurityGroup(this, "LoadBalancerGroup", { vpc, allowAllOutbound: false, description: "model gateway load balancer: HTTPS in, to the tasks out" });
    albGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "workers call the gateway over TLS");
    const taskGroup = new ec2.SecurityGroup(this, "TaskGroup", { vpc, allowAllOutbound: false, description: "model gateway tasks: the load balancer in, HTTPS out" });
    taskGroup.addIngressRule(albGroup, ec2.Port.tcp(MODEL_GATEWAY_PORT), "from the load balancer only");
    albGroup.addEgressRule(taskGroup, ec2.Port.tcp(MODEL_GATEWAY_PORT), "to the tasks");
    taskGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "providers, JWKS from Code, AWS APIs, the image registry");
    const fetchGroup = new ec2.SecurityGroup(this, "PriceFetchGroup", { vpc, allowAllOutbound: false, description: "model gateway price fetch: HTTPS out only" });
    fetchGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "price sources, AWS APIs, the image registry");

    const cluster = new ecs.Cluster(this, "Cluster", { vpc }) as ecs.ICluster;
    const image = ecs.ContainerImage.fromRegistry(props.repository.repositoryUriForDigest(imageDigest.valueAsString));
    const shared = { [MODEL_GATEWAY_ENV.pricesTable]: prices.tableName, NODE_OPTIONS: "--enable-source-maps" };

    const serveLogs = new logs.LogGroup(this, "ServeLogs", { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.RETAIN });
    const serveTask = new ecs.FargateTaskDefinition(this, "ServeTask", {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      taskRole: serveRole,
      executionRole: executionRole("ServeExecutionRole", "serving"),
    });
    serveTask.addContainer("gateway", {
      image,
      essential: true,
      readonlyRootFilesystem: true,
      user: "1000:1000",
      portMappings: [{ containerPort: MODEL_GATEWAY_PORT }],
      stopTimeout: Duration.seconds(120),
      logging: ecs.LogDrivers.awsLogs({ logGroup: serveLogs, streamPrefix: "serve" }),
      // Plain settings only: no `secrets` here (ECS would put the value in the environment). The process reads the key by ARN.
      environment: {
        ...shared,
        [MODEL_GATEWAY_ENV.mode]: "serve",
        [MODEL_GATEWAY_ENV.port]: String(MODEL_GATEWAY_PORT),
        [MODEL_GATEWAY_ENV.installIssuer]: issuer,
        // Pinned here, never taken from a token (TC-1: <iss>/.well-known/jwks.json).
        [MODEL_GATEWAY_ENV.installJwksUrl]: `${issuer}/.well-known/jwks.json`,
        [MODEL_GATEWAY_ENV.installTaskKids]: taskKeyIds.valueAsString,
        [MODEL_GATEWAY_ENV.meterTable]: meter.tableName,
        [MODEL_GATEWAY_ENV.ledgerTable]: ledger.tableName,
        [MODEL_GATEWAY_ENV.markersTable]: markers.tableName,
        [MODEL_GATEWAY_ENV.anthropicKeySecret]: anthropic.secretArn,
        [MODEL_GATEWAY_ENV.companyTable]: companyTableName.valueAsString,
        [MODEL_GATEWAY_ENV.companyRecordsTable]: companyRecords.tableName,
        ...(product === undefined ? {} : product.environment),
        ...(rovaraAi === undefined ? {} : rovaraAi.environment),
        ...(bedrockByo === undefined ? {} : bedrockByo.environment),
        ...(props.aiSourceKinds === undefined ? {} : { [MODEL_GATEWAY_ENV.aiSourceKinds]: props.aiSourceKinds }),
        ...(props.offeredPrices === true ? { [MODEL_GATEWAY_ENV.offeredPrices]: "on" } : {}),
      },
    });
    props.repository.grantPull(serveTask.obtainExecutionRole());

    const service = new ecs.FargateService(this, "Service", {
      cluster,
      taskDefinition: serveTask,
      // No desiredCount: the autoscaling below owns the count, so a release never resets a busy service back to two tasks (CloudFormation keeps the live count when the property is absent).
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [taskGroup],
      enableExecuteCommand: false,
      availabilityZoneRebalancing: ecs.AvailabilityZoneRebalancing.ENABLED,
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, "LoadBalancer", {
      vpc,
      internetFacing: true,
      securityGroup: albGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      idleTimeout: Duration.seconds(MODEL_GATEWAY_CALL_CEILING_SECONDS),
      dropInvalidHeaderFields: true,
    });
    const listener = alb.addListener("Https", {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      certificates: [elbv2.ListenerCertificate.fromArn(certificateArn.valueAsString)],
      open: false,
    });
    const targetGroup = listener.addTargets("Tasks", {
      port: MODEL_GATEWAY_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      // A release drains a task for as long as one call may last, so no open stream is cut.
      deregistrationDelay: Duration.seconds(MODEL_GATEWAY_CALL_CEILING_SECONDS),
      healthCheck: { path: "/healthz", healthyHttpCodes: "200", interval: Duration.seconds(15), healthyThresholdCount: 2, unhealthyThresholdCount: 3 },
    });

    // Finding 8: two fixed 0.5 vCPU tasks carried every model stream. Target tracking on CPU and on requests per task, min MODEL_GATEWAY_MIN_TASKS, max MODEL_GATEWAY_MAX_TASKS: scale out fast (a burst), scale in slowly (open streams
    // may last an hour; a scaled-in task drains for MODEL_GATEWAY_CALL_CEILING_SECONDS first).
    const scaling = service.autoScaleTaskCount({ minCapacity: MODEL_GATEWAY_MIN_TASKS, maxCapacity: MODEL_GATEWAY_MAX_TASKS });
    scaling.scaleOnCpuUtilization("Cpu", { targetUtilizationPercent: MODEL_GATEWAY_TARGET_CPU_PERCENT, scaleOutCooldown: Duration.minutes(1), scaleInCooldown: Duration.minutes(15) });
    scaling.scaleOnRequestCount("Requests", { requestsPerTarget: MODEL_GATEWAY_TARGET_REQUESTS_PER_TASK_MINUTE, targetGroup, scaleOutCooldown: Duration.minutes(1), scaleInCooldown: Duration.minutes(15) });

    // The daily price fetch: the same image in price-fetch mode (packages/model-gateway/src/process.ts runPriceFetch), its own role.
    const fetchLogs = new logs.LogGroup(this, "PriceFetchLogs", { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.RETAIN });
    const fetchTask = new ecs.FargateTaskDefinition(this, "PriceFetchTask", {
      cpu: 512,
      memoryLimitMiB: 2048,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      taskRole: fetchRole,
      executionRole: executionRole("PriceFetchExecutionRole", "price-fetch"),
    });
    fetchTask.addContainer("price-fetch", {
      image,
      essential: true,
      readonlyRootFilesystem: true,
      user: "1000:1000",
      logging: ecs.LogDrivers.awsLogs({ logGroup: fetchLogs, streamPrefix: "price-fetch" }),
      environment: { ...shared, [MODEL_GATEWAY_ENV.mode]: "price-fetch", ...openRouterFetchEnvironment(openRouterEnabled, props.aiSourceKinds), ...fetchCatalogEnvironment(rovaraAi) },
    });
    props.repository.grantPull(fetchTask.obtainExecutionRole());
    new events.Rule(this, "PriceFetchSchedule", {
      description: `Rovara Cloud ${env}: the model gateway's daily price fetch`,
      schedule: events.Schedule.expression(MODEL_GATEWAY_PRICE_FETCH_SCHEDULE),
      enabled: true,
      targets: [new targets.EcsTask({
        cluster,
        taskDefinition: fetchTask as ecs.ITaskDefinition,
        taskCount: 1,
        launchType: ecs.LaunchType.FARGATE,
        subnetSelection: { subnetType: ec2.SubnetType.PUBLIC },
        assignPublicIp: true,
        securityGroups: [fetchGroup],
      })],
    });

    // The gating test's two rules, only when the stack is given the property (never from context). Giving it fails synth until a gating-test task image is configured: the price-fetch task below is read-only
    // and its image has no scripts/gating-test or worker sources. See gating-test-schedule.ts for all three things turning it on needs (task image, payer token, store).
    maybeAddGatingTestSchedules(this, props.rovaraAi, { env, cluster, taskDefinition: fetchTask as ecs.ITaskDefinition, containerName: "price-fetch", securityGroup: fetchGroup });

    this.catalogRunNowOutputs(rovaraAi, { cluster, fetchTask, vpc, fetchGroup });

    // Alarms, to one topic (subscribe by hand). Gateway events are counted from its JSON log lines.
    const topic = new sns.Topic(this, "Alarms", { displayName: `Rovara Cloud ${env} model gateway alarms`, enforceSSL: true });
    // CloudWatch needs its own allow to publish here: enforceSSL adds only a Deny, and without an allow every alarm action
    // failed with "Failed to execute action" (staging, 2026-11-17). Scoped to this account and to this stack's alarms, whose
    // names are fixed below (stack name, then the alarm id) so the ARN pattern is exact.
    const alarmNamePrefix = `${this.stackName}-`;
    topic.addToResourcePolicy(new iam.PolicyStatement({
      sid: "AllowCloudWatchAlarms",
      effect: iam.Effect.ALLOW,
      principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
      actions: ["sns:Publish"],
      resources: [topic.topicArn],
      conditions: {
        StringEquals: { "aws:SourceAccount": this.account },
        ArnLike: { "aws:SourceArn": `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:${alarmNamePrefix}*` },
      },
    }));
    const notify = new cwActions.SnsAction(topic);
    const fiveMinutes = Duration.minutes(5);
    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, description: string, evaluationPeriods = 1, comparison = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD) => {
      new cloudwatch.Alarm(this, id, {
        alarmName: `${alarmNamePrefix}${id}`, metric, threshold, evaluationPeriods, comparisonOperator: comparison, alarmDescription: description,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(notify);
    };
    const fromLog = (id: string, group: logs.ILogGroup, event: string, period: Duration) => new logs.MetricFilter(this, `${id}Filter`, {
      logGroup: group,
      filterPattern: id === "SettleFailures"
        ? logs.FilterPattern.any(logs.FilterPattern.stringValue("$.event", "=", event), logs.FilterPattern.stringValue("$.event", "=", "customer_source_over_reservation"))
        : logs.FilterPattern.stringValue("$.event", "=", event),
      metricNamespace: MODEL_GATEWAY_METRICS_NAMESPACE,
      metricName: `${id}-${env}`,
      metricValue: "1",
      defaultValue: 0,
    }).metric({ statistic: "Sum", period });
    alarm("Target5xx", targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: fiveMinutes, statistic: "Sum" }), MODEL_GATEWAY_ALARMS.target5xx, "The gateway answered 5xx (provider errors, unavailable)");
    alarm("LoadBalancer5xx", alb.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: fiveMinutes, statistic: "Sum" }), MODEL_GATEWAY_ALARMS.loadBalancer5xx, "The load balancer answered 5xx itself (no healthy task, timeouts)");
    alarm("HealthyTasks", targetGroup.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: "Minimum" }), MODEL_GATEWAY_MIN_TASKS, "Fewer than two gateway tasks are healthy", 3, cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD);
    alarm("Refusals", fromLog("Refusals", serveLogs, MODEL_GATEWAY_LOG_EVENTS.refused, fiveMinutes), MODEL_GATEWAY_ALARMS.refusals, "Many calls refused (tokens, budgets, guard)");
    alarm("BusyAnswers", fromLog("BusyAnswers", serveLogs, MODEL_GATEWAY_LOG_EVENTS.overrunBusy, fiveMinutes), MODEL_GATEWAY_ALARMS.busy, "Many busy answers: calls waiting on another estimated-price call of the same company");
    if (openRouterEnabled) alarm("OpenRouterOverReservation", fromLog("OpenRouterOverReservation", serveLogs, MODEL_GATEWAY_LOG_EVENTS.openRouterOverReservation, fiveMinutes), 1, "OpenRouter settled above its hold; review the source before allowing more calls");
    alarm("SettleFailures", fromLog("SettleFailures", serveLogs, MODEL_GATEWAY_LOG_EVENTS.settleFailed, fiveMinutes), MODEL_GATEWAY_ALARMS.settleFailed, "A call could not settle, or customer-paid provider usage exceeded its hold (admission stopped)");
    alarm("PriceFetchFailures", fromLog("PriceFetchFailures", fetchLogs, MODEL_GATEWAY_LOG_EVENTS.priceFetchFailed, Duration.hours(1)), MODEL_GATEWAY_ALARMS.priceFetchFailed, "The daily price fetch failed (the last good prices stay)");
    // Staleness: no saved fetch on any of the last three days. A new stack has no fetch log yet, and missing data counted as
    // breaching made this alarm fire about 30 minutes after every create. So missing data does not breach; the alarm counts a
    // day only when the gateway itself reported that day (healthy-host samples exist from the day the stack is made) and no
    // fetch was saved. Silence from the fetch (rule off, task never starting) still counts as stale, after about two to three days (the oldest day counts once the gateway has reported in it).
    const oneDay = Duration.days(1);
    new cloudwatch.Alarm(this, "PricesStale", {
      alarmName: `${alarmNamePrefix}PricesStale`,
      metric: new cloudwatch.MathExpression({
        expression: "IF(alive > 0, 1, 0) * IF(FILL(fetched, 0) < 1, 1, 0)",
        usingMetrics: {
          alive: targetGroup.metrics.healthyHostCount({ period: oneDay, statistic: "SampleCount" }),
          fetched: fromLog("PricesFetched", fetchLogs, MODEL_GATEWAY_LOG_EVENTS.priceFetched, oneDay),
        },
        period: oneDay,
        label: "Days without a saved price fetch",
      }),
      threshold: 1, evaluationPeriods: MODEL_GATEWAY_ALARMS.priceStaleDays, datapointsToAlarm: MODEL_GATEWAY_ALARMS.priceStaleDays,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: "No price fetch has saved prices for three days: estimates use stale prices",
    }).addAlarmAction(notify);
    addOpenRouterListAlarm(this, { enabled: openRouterEnabled, name: `${alarmNamePrefix}OpenRouterListStale`, alive: targetGroup.metrics.healthyHostCount({ period: oneDay, statistic: "SampleCount" }),
      fetched: () => fromLog("OpenRouterListFetched", fetchLogs, MODEL_GATEWAY_LOG_EVENTS.openRouterCatalogFetched, oneDay), period: oneDay, action: notify });

    new CfnOutput(this, "GatewayAddress", { value: `https://${alb.loadBalancerDnsName}`, description: "Point the certificate's name at this (DNS is outside this stack); Code's model-access route answers that name" });
    new CfnOutput(this, "Issuer", { value: issuer, description: "The one Code install trusted" });
    new CfnOutput(this, "CompanyRecordsTableName", { value: companyRecords.tableName, description: "The gateway's own company records (limits, AI choice, lessons switch, install pause): the operator's company copy reads the name here, never types it" });
    new CfnOutput(this, "ProviderKeySecrets", {
      value: Fn.join(",", secrets.map((secret) => secret.secretId)),
      description: fixedSecretNames
        ? "Put each provider's key here (write only; only the gateway reads)"
        : "Put each provider's key here, by secret ARN, in the order of the providers (anthropic first): aws secretsmanager put-secret-value --secret-id <ARN> (write only; only the gateway reads)",
    });
    new CfnOutput(this, "AlarmTopic", { value: topic.topicArn });
    if (product !== undefined) {
      new CfnOutput(this, "ProductKeysTableName", { value: product.keysTable.tableName, description: "Cloud's settings routes write product keys, eval approvals and budgets here (RovaraCloudWeb parameter ProductKeysTableName)" });
      new CfnOutput(this, "ProductKeysKeyArn", { value: product.key.keyArn, description: "Seals product keys (RovaraCloudWeb parameter ProductKeysKeyArn): Cloud's settings role may only GenerateDataKey, only this gateway's role Decrypt" });
      new CfnOutput(this, "ProductKeysMacKeyArn", { value: product.macKey.keyArn, description: "Keyed fingerprints of product keys and change intents (RovaraCloudWeb parameter ProductKeysMacKeyArn)" });
      new CfnOutput(this, "VertexFederationRoleArn", { value: product.vertexRole.roleArn, description: "Customers name this role in their Google workload identity pool (attribute condition on the assumed-role ARN with their company id)" });
    }
    if (bedrockByo !== undefined) new CfnOutput(this, "BedrockBrokerRoleArn", { value: bedrockByo.broker.roleArn, description: "Customers' RovaraBedrockInvoke roles trust this role (with their external id): never delete or rename it" });
    // The release pipeline's own outputs, only when it names the commit (model-gateway-deployed-sha.ts): the deployed sha and the service its settled gate reads.
    if (addDeployedCodeSha(this)) new CfnOutput(this, GATEWAY_SERVICE_ARN_OUTPUT, { value: service.serviceArn, description: "The gateway's Fargate service (read by the release pipeline's settled gate)" });
    // Last, so the template keeps its section order; the aspect puts it on every role at synth (model-gateway-boundary.ts).
    applyCloudBoundary(this, env, "gateway");
  }

  /**
   * Bring your own Bedrock (DEC 238). Two pieces, both RETAINED and never replaced, because every customer's role names them:
   *   - the Bedrock broker role, at a FIXED name. If it were deleted and made again, IAM would have rewritten each customer's trust
   *     policy principal to the old role's unique id, and every connection would break silently. Only the serving role may
   *     assume it (with an org_* session name); its only right is sts:AssumeRole on customers' RovaraBedrockInvoke-* roles, with
   *     an external id of Rovara's form and an org_* session name. It has no Bedrock rights of its own.
   *   - the external-id HMAC key: each company's external id is an HMAC under it, so replacing it would change every id. Only the
   *     serving role may GenerateMac with it (Cloud asks the gateway: service-call.ts BEDROCK_SETUP_PATH).
   */
  private bedrockByo(env: string, serveRole: iam.Role) {
    const broker = new iam.Role(this, "BedrockBrokerRole", {
      roleName: bedrockBrokerRoleName(env),
      assumedBy: new iam.ArnPrincipal(serveRole.roleArn).withConditions({ StringLike: { "sts:RoleSessionName": "org_*" } }),
      description: `Rovara Cloud ${env}: assumes customers' invoke-only Bedrock roles with their external id (no Bedrock rights of its own)`,
      maxSessionDuration: Duration.hours(1),
      inlinePolicies: {
        AssumeCustomerBedrockRoles: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: "AssumeCustomerBedrockRoles", actions: ["sts:AssumeRole"],
            resources: [`arn:${this.partition}:iam::*:role/${BEDROCK_BYO_CUSTOMER_ROLE_PREFIX}*`],
            // Customers' accounts only: never a role of that name in Rovara's own account (made by mistake or by an insider).
            conditions: byoCustomerAssumeConditions(this.account),
          })],
        }),
      },
    });
    broker.applyRemovalPolicy(RemovalPolicy.RETAIN);
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "AssumeBedrockBroker", actions: ["sts:AssumeRole"], resources: [broker.roleArn], conditions: { StringLike: { "sts:RoleSessionName": "org_*" } } }));
    // A fixed alias: if this construct were ever moved or renamed, the new key's alias would clash with the old one's and the
    // deploy would FAIL, instead of silently changing every company's external id. A property change that replaces the key
    // would only re-point the alias: never change this key's properties (the contract test pins its logical id, spec and usage).
    const externalIdKey = new kms.Key(this, "BedrockExternalIdKey", {
      alias: bedrockExternalIdKeyAlias(env),
      description: `Rovara Cloud ${env}: makes each company's Bedrock external id (HMAC). Never delete or replace: customers' roles name its ids`,
      keySpec: kms.KeySpec.HMAC_256,
      keyUsage: kms.KeyUsage.GENERATE_VERIFY_MAC,
      removalPolicy: RemovalPolicy.RETAIN,
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            sid: "AccountManagesNotUses", principals: [new iam.AccountRootPrincipal()],
            actions: ["kms:CreateAlias", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:TagResource", "kms:UntagResource"],
            resources: ["*"],
          }),
          new iam.PolicyStatement({ sid: "OnlyGatewayMakesExternalIds", principals: [new iam.AccountRootPrincipal()], actions: ["kms:GenerateMac"], resources: ["*"], conditions: { ArnEquals: { "aws:PrincipalArn": serveRole.roleArn } } }),
        ],
      }),
    });
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "MakeBedrockExternalIds", actions: ["kms:GenerateMac"], resources: [externalIdKey.keyArn] }));
    return {
      broker, externalIdKey,
      environment: { [MODEL_GATEWAY_ENV.bedrockBrokerRole]: broker.roleArn, [MODEL_GATEWAY_ENV.bedrockExternalIdKey]: externalIdKey.keyArn },
    };
  }

  /**
   * Rovara's AI for agents (DEC 240): Bedrock in THIS account, on the serving role. Exactly two actions (Converse is not used),
   * on the allow-listed system inference profiles in this Region and, only through those profiles, their foundation models in
   * the profile's Regions (DEC 243: `us.` profiles only). No other Bedrock action, model or Region; no
   * Marketplace rights (model access is enabled once by an operator). Production is refused before this (the constructor).
   */
  private rovaraAi(settings: RovaraAiProps, productOn: boolean, serveRole: iam.Role, fetchRole: iam.Role, env: string) {
    if (!productOn) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY} needs ${MODEL_GATEWAY_PRODUCT_CONTEXT_KEY}=on (the company picks its agents' AI in company-key mode)`);
    const region = this.region;
    const models = settings.models === "on" ? `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}` : settings.models;
    const { max, exempt } = checkRovaraAiSettings(settings, models, region);
    // Patterns, not one ARN per model: a model the catalog discovers needs no deploy (and no policy growth). The same patterns serve the price job's probes when the catalog is on.
    const invoke = { partition: this.partition, region, account: this.account };
    for (const statement of rovaraAiInvokeStatements({ ...invoke, sidPrefix: "RovaraAi" })) serveRole.addToPolicy(statement);
    const catalog = settings.catalog === undefined ? undefined : this.rovaraAiCatalog(settings.catalog, fetchRole, invoke, env);
    const disabled = settings.disabled;
    return {
      environment: { [MODEL_GATEWAY_ENV.rovaraAiSourceId]: `${serveRole.roleArn}@${this.region}`, [MODEL_GATEWAY_ENV.rovaraAiModels]: models, ...(settings.modelsMax === undefined ? {} : { [MODEL_GATEWAY_ENV.rovaraAiModelsMax]: String(max) }), ...(exempt === "" ? {} : { [MODEL_GATEWAY_ENV.rovaraAiExempt]: exempt }), ...(disabled === undefined ? {} : { [MODEL_GATEWAY_ENV.agentModelsDisabled]: disabled }) },
      // The price job's own environment for the catalog: the seeds it must not re-offer, the size limit, the providers it runs for and the day's probe cap.
      fetchEnvironment: catalog === undefined ? {} : { [MODEL_GATEWAY_ENV.rovaraAiModels]: models, ...(settings.modelsMax === undefined ? {} : { [MODEL_GATEWAY_ENV.rovaraAiModelsMax]: String(max) }), ...catalog },
    };
  }

  /** The operator's "run the catalog now": the same task as the daily rule, started by hand (runbook in packages/model-gateway/src/model-catalog-operator.ts). The outputs name exactly what `aws ecs run-task` needs. */
  private catalogRunNowOutputs(rovaraAi: { fetchEnvironment: Record<string, string> } | undefined, task: { cluster: ecs.ICluster; fetchTask: ecs.FargateTaskDefinition; vpc: ec2.IVpc; fetchGroup: ec2.SecurityGroup }): void {
    if (rovaraAi === undefined || Object.keys(rovaraAi.fetchEnvironment).length === 0) return;
    new CfnOutput(this, "CatalogRunNowCluster", { value: task.cluster.clusterName, description: "run-task --cluster" });
    new CfnOutput(this, "CatalogRunNowTaskDefinition", { value: task.fetchTask.taskDefinitionArn, description: "run-task --task-definition (the daily price and catalog job)" });
    new CfnOutput(this, "CatalogRunNowNetwork", { value: `subnets=${task.vpc.publicSubnets.map((subnet) => subnet.subnetId).join(",")};securityGroup=${task.fetchGroup.securityGroupId}`, description: "run-task --network-configuration (assignPublicIp ENABLED)" });
  }

  /** The price job's side of the live catalog: list Bedrock (read-only, no resource scope exists), probe through the same invoke patterns, read Rovara's own OpenAI and Anthropic discovery keys. */
  private rovaraAiCatalog(catalog: RovaraAiCatalogProps, fetchRole: iam.Role, invoke: { partition: string; region: string; account: string }, env: string): Record<string, string> {
    if (catalog.probeDailyCapMicros !== undefined && (!Number.isSafeInteger(catalog.probeDailyCapMicros) || catalog.probeDailyCapMicros < 1 || catalog.probeDailyCapMicros > 100_000_000)) throw new Error(`rovaraAi.catalog: the probe cap is 1 to 100,000,000 micro-dollars`);
    fetchRole.addToPolicy(new iam.PolicyStatement({ sid: "CatalogListBedrock", actions: ["bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles"], resources: ["*"] }));
    // What this account may call (model-catalog-access.ts): one model's availability and the Bedrock quota list, read-only, no resource scope exists for either. A model it cannot call is not offered.
    fetchRole.addToPolicy(new iam.PolicyStatement({ sid: "CatalogReadAccess", actions: ["bedrock:GetFoundationModelAvailability", "servicequotas:ListServiceQuotas"], resources: ["*"] }));
    for (const statement of rovaraAiInvokeStatements({ ...invoke, sidPrefix: "CatalogProbe" })) fetchRole.addToPolicy(statement);
    // Rovara's own discovery keys: three fixed names in this environment's prefix, the same in every environment. The ARN ends in `-??????` (Secrets Manager's own suffix), so the grant is
    // exactly these three secrets; a secret that does not exist is a key that is skipped at run time.
    const keyNames = CATALOG_KEY_PROVIDERS.map((provider) => ({ provider, name: catalogKeySecretName(env, provider) }));
    if (keyNames.length > 0) fetchRole.addToPolicy(new iam.PolicyStatement({ sid: "CatalogReadDiscoveryKeys", actions: ["secretsmanager:GetSecretValue"], resources: keyNames.map(({ name }) => `arn:${invoke.partition}:secretsmanager:${invoke.region}:${invoke.account}:secret:${name}-??????`) }));
    const keyEnvironment: Record<string, string> = {};
    for (const { provider, name } of keyNames) keyEnvironment[provider === "openai" ? MODEL_GATEWAY_ENV.catalogOpenAiKeySecret : provider === "anthropic" ? MODEL_GATEWAY_ENV.catalogAnthropicKeySecret : MODEL_GATEWAY_ENV.catalogOpenRouterKeySecret] = name;
    return {
      [MODEL_GATEWAY_ENV.catalogSources]: ["rovara", "openai", "anthropic", "openrouter"].join(","),
      ...keyEnvironment,
      ...(catalog.probeDailyCapMicros === undefined ? {} : { [MODEL_GATEWAY_ENV.catalogProbeDailyCapMicros]: String(catalog.probeDailyCapMicros) }),
    };
  }

  /**
   * The product-AI route's resources (B5, B6, B8, #57, #58), made only when asked. Every table keeps the gateway's defaults
   * (on-demand, point-in-time recovery, deletion protection, retained) and company keys; every grant names exact tables, indexes
   * and keys, pinned statement by statement in tests/contract/model-gateway-product-infra.test.ts.
   */
  private productAi(env: string, issuer: string, serveRole: iam.Role, moneyActions: string[], companyKeysOnly: Record<string, unknown>) {
    const settingsRoleArn = new CfnParameter(this, "CloudSettingsRoleArn", {
      type: "String",
      allowedPattern: "^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]{1,512}$",
      constraintDescription: "an IAM role ARN, without wildcards",
      description: "The Rovara Cloud server's role (RovaraCloudWeb output ServerRoleArn): it seals product keys (GenerateDataKey and GenerateMac only, never Decrypt)",
    });
    const sparse = (indexes: Record<string, { name: string; partitionKey: string; sortKey: string }>) => Object.values(indexes).map((index) => ({
      indexName: index.name,
      partitionKey: { name: index.partitionKey, type: dynamodb.AttributeType.STRING },
      sortKey: { name: index.sortKey, type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    }));
    // The product key store: keys (sealed), eval approvals and budgets, receipts and audit rows. Key rows purge by TTL.
    const keysTable = table(this, "ProductKeys", true);
    // The product meter and the learning meter: each its own three tables (combined with the agent meter's company row in code).
    const productMeter = table(this, "ProductMeter", false, sparse(MODEL_GATEWAY_METER_INDEXES));
    const productLedger = table(this, "ProductLedger", false, sparse(MODEL_GATEWAY_LEDGER_INDEXES));
    const productMarkers = table(this, "ProductMarkers", true);
    const learningMeter = table(this, "LearningMeter", false, sparse(MODEL_GATEWAY_METER_INDEXES));
    const learningLedger = table(this, "LearningLedger", false, sparse(MODEL_GATEWAY_LEDGER_INDEXES));
    const learningMarkers = table(this, "LearningMarkers", true);
    // The answers meter (L4-E, hosted Ask and smart Just answer): its own three tables as well, combined with the agent meter's company row in code.
    const answersMeter = table(this, "AnswersMeter", false, sparse(MODEL_GATEWAY_METER_INDEXES));
    const answersLedger = table(this, "AnswersLedger", false, sparse(MODEL_GATEWAY_LEDGER_INDEXES));
    const answersMarkers = table(this, "AnswersMarkers", true);
    // Eval stages shared by every serving task (B8): conditional writes, rows expire after the stage plus the call ceiling.
    const stages = table(this, "EvalStages", true, sparse(MODEL_GATEWAY_EVAL_STAGE_INDEXES));

    const manage = new iam.PolicyStatement({
      sid: "AccountManagesNotUses",
      principals: [new iam.AccountRootPrincipal()],
      actions: [
        "kms:CreateAlias", "kms:Describe*", "kms:Enable*", "kms:List*", "kms:Put*", "kms:Update*", "kms:Revoke*", "kms:Disable*", "kms:Get*", "kms:Delete*",
        "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion", "kms:RotateKeyOnDemand",
      ],
      resources: ["*"],
    });
    // Bound to one install (this gateway's issuer), the product purpose, and exactly the six context keys a sealed row carries.
    const sealedRow = {
      StringEquals: { "kms:EncryptionContext:purpose": PRODUCT_KEY_PURPOSE, "kms:EncryptionContext:install": issuer },
      "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": [...PRODUCT_KEY_CONTEXT_KEYS] },
      Null: { "kms:EncryptionContext:company": "false", "kms:EncryptionContext:owner": "false", "kms:EncryptionContext:source": "false", "kms:EncryptionContext:version": "false" },
    };
    const key = new kms.Key(this, "ProductKeysKey", {
      description: `Rovara Cloud ${env}: seals customers' product AI keys; Cloud's settings role seals, only the gateway's serving role opens`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
      policy: new iam.PolicyDocument({
        statements: [
          manage,
          // By the role's ARN as a condition (as the provider-keys key): a replaced role keeps access, no wait on a new one.
          new iam.PolicyStatement({ sid: "OnlyGatewayOpens", principals: [new iam.AccountRootPrincipal()], actions: ["kms:Decrypt"], resources: ["*"], conditions: { ...sealedRow, ArnEquals: { "aws:PrincipalArn": serveRole.roleArn } } }),
          new iam.PolicyStatement({ sid: "OnlySettingsSeals", principals: [new iam.AccountRootPrincipal()], actions: ["kms:GenerateDataKey"], resources: ["*"], conditions: { ...sealedRow, ArnEquals: { "aws:PrincipalArn": settingsRoleArn.valueAsString } } }),
        ],
      }),
    });
    // Keyed fingerprints (F1-d L4) and Cloud's signed calls to this gateway (the Vertex connection test, service-call.ts, its own
    // purpose in every message): an HMAC key that never leaves KMS. Only the settings role makes MACs; only the serving role verifies.
    const macKey = new kms.Key(this, "ProductKeysMacKey", {
      description: `Rovara Cloud ${env}: keyed fingerprints of product AI keys and change intents, and Cloud's signed calls to the gateway`,
      keySpec: kms.KeySpec.HMAC_256,
      keyUsage: kms.KeyUsage.GENERATE_VERIFY_MAC,
      removalPolicy: RemovalPolicy.RETAIN,
      policy: new iam.PolicyDocument({
        statements: [
          manage,
          new iam.PolicyStatement({ sid: "OnlySettingsFingerprints", principals: [new iam.AccountRootPrincipal()], actions: ["kms:GenerateMac"], resources: ["*"], conditions: { ArnEquals: { "aws:PrincipalArn": settingsRoleArn.valueAsString } } }),
          new iam.PolicyStatement({ sid: "OnlyGatewayVerifiesCalls", principals: [new iam.AccountRootPrincipal()], actions: ["kms:VerifyMac"], resources: ["*"], conditions: { ArnEquals: { "aws:PrincipalArn": serveRole.roleArn } } }),
        ],
      }),
    });

    // The serving role: read keys (and record a refused-key warning on the document), the two product meters as the agent's,
    // the stage table's items and its one index, Decrypt of a sealed row of this install.
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "ProductKeysCompanyKeys", actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [keysTable.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "ProductAndLearningMeterCompanyKeys", actions: moneyActions, resources: [productMeter.tableArn, productLedger.tableArn, learningMeter.tableArn, learningLedger.tableArn, answersMeter.tableArn, answersLedger.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "ProductAndLearningMarkersCompanyKeys", actions: [...moneyActions, "dynamodb:DeleteItem"], resources: [productMarkers.tableArn, learningMarkers.tableArn, answersMarkers.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "EvalStagesCompanyKeys", actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [stages.tableArn], conditions: companyKeysOnly }));
    serveRole.addToPolicy(new iam.PolicyStatement({
      sid: "QueryProductIndexes", actions: ["dynamodb:Query"],
      resources: [
        ...[productLedger, learningLedger, answersLedger].flatMap((ledger) => Object.values(MODEL_GATEWAY_LEDGER_INDEXES).map((index) => `${ledger.tableArn}/index/${index.name}`)),
        ...[productMeter, learningMeter, answersMeter].flatMap((meter) => Object.values(MODEL_GATEWAY_METER_INDEXES).map((index) => `${meter.tableArn}/index/${index.name}`)),
        ...Object.values(MODEL_GATEWAY_EVAL_STAGE_INDEXES).map((index) => `${stages.tableArn}/index/${index.name}`),
      ],
    }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "VerifyCloudCalls", actions: ["kms:VerifyMac"], resources: [macKey.keyArn] }));
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "OpenProductKeys", actions: ["kms:Decrypt"], resources: [key.keyArn], conditions: { StringEquals: { "kms:EncryptionContext:purpose": PRODUCT_KEY_PURPOSE, "kms:EncryptionContext:install": issuer } } }));

    // Vertex federation (#58, DEC 229b): a role with NO permissions. Only this gateway's serving role may assume it, and only with
    // a company id as the session name; the customer's Google pool trusts the assumed-role ARN carrying their own company id.
    const vertexRole = new iam.Role(this, "VertexFederationRole", {
      assumedBy: new iam.ArnPrincipal(serveRole.roleArn).withConditions({ StringLike: { "sts:RoleSessionName": "org_*" } }),
      description: `Rovara Cloud ${env}: the model gateway's identity at Google for Vertex AI (no AWS permissions)`,
      maxSessionDuration: Duration.hours(1),
    });
    serveRole.addToPolicy(new iam.PolicyStatement({ sid: "AssumeVertexFederation", actions: ["sts:AssumeRole"], resources: [vertexRole.roleArn], conditions: { StringLike: { "sts:RoleSessionName": "org_*" } } }));

    return {
      keysTable, key, macKey, vertexRole,
      environment: {
        [MODEL_GATEWAY_ENV.productKeysTable]: keysTable.tableName,
        [MODEL_GATEWAY_ENV.productKeysKey]: key.keyArn,
        [MODEL_GATEWAY_ENV.productMeterTable]: productMeter.tableName,
        [MODEL_GATEWAY_ENV.productLedgerTable]: productLedger.tableName,
        [MODEL_GATEWAY_ENV.productMarkersTable]: productMarkers.tableName,
        [MODEL_GATEWAY_ENV.evalStagesTable]: stages.tableName,
        [MODEL_GATEWAY_ENV.vertexFederationRole]: vertexRole.roleArn,
        [MODEL_GATEWAY_ENV.productMacKey]: macKey.keyArn,
        [MODEL_GATEWAY_ENV.learningMeterTable]: learningMeter.tableName,
        [MODEL_GATEWAY_ENV.learningLedgerTable]: learningLedger.tableName,
        [MODEL_GATEWAY_ENV.learningMarkersTable]: learningMarkers.tableName,
        [MODEL_GATEWAY_ENV.answersMeterTable]: answersMeter.tableName,
        [MODEL_GATEWAY_ENV.answersLedgerTable]: answersLedger.tableName,
        [MODEL_GATEWAY_ENV.answersMarkersTable]: answersMarkers.tableName,
        // DEC 236: with the company key store deployed, agents call AI only on each company's own connected key.
        [MODEL_GATEWAY_ENV.agentKeys]: "company",
      },
    };
  }
}

/** Standalone-only Model Gateway env var names (mirroring packages/model-gateway/src/deploy.ts). */
const STANDALONE_GATEWAY_ENV = {
  defaultCompanyCapMicros: "GATEWAY_DEFAULT_COMPANY_CAP_MICROS",
  openaiKeySecret: "GATEWAY_OPENAI_KEY_SECRET",
  openrouterKeySecret: "GATEWAY_OPENROUTER_KEY_SECRET",
  standaloneProvider: "GATEWAY_STANDALONE_PROVIDER",
  seedPricesOnStart: "GATEWAY_SEED_PRICES_ON_START",
} as const;

/**
 * Pure Node 22 inline CloudFormation custom resource (< 4 KB): generates a per-install ECDSA P-256
 * CA and server certificate for the internal ALB DNS name, imports the leaf + CA chain into ACM,
 * stores only the public CA cert PEM in SSM, and discards the CA private key immediately.
 */
export const GATEWAY_TLS_CERT_CODE = `const c=require("node:crypto"),h=require("node:https"),{ACMClient:A,ImportCertificateCommand:I,DeleteCertificateCommand:D}=require("@aws-sdk/client-acm"),{SSMClient:S,PutParameterCommand:P,DeleteParameterCommand:R}=require("@aws-sdk/client-ssm");
const B=Buffer,cat=(...p)=>B.concat(p),len=n=>n<128?B.of(n):n<256?B.of(129,n):B.of(130,n>>8,n&255),tlv=(t,...p)=>{const b=cat(...p);return cat(B.of(t),len(b.length),b)},seq=(...p)=>tlv(48,...p),set=(...p)=>tlv(49,...p),exp=(t,...p)=>tlv(160|t,...p),oct=b=>tlv(4,b),u8=s=>tlv(12,B.from(s)),bit=(b,u=0)=>tlv(3,B.of(u),b);
const int=b=>{let i=0;while(i<b.length-1&&b[i]===0)i++;const x=b.subarray(i);return tlv(2,x[0]>=128?cat(B.of(0),x):x)};
const oid=s=>{const n=s.split(".").map(Number),o=[n[0]*40+n[1]];for(const v of n.slice(2)){const g=[v&127];for(let r=v>>>7;r>0;r>>>=7)g.unshift((r&127)|128);o.push(...g)}return tlv(6,B.from(o))};
const ut=m=>{const d=new Date(m),p=v=>String(v).padStart(2,"0");return tlv(23,B.from(p(d.getUTCFullYear()%100)+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds())+"Z"))};
const alg=()=>seq(oid("1.2.840.10045.4.3.2")),nm=s=>seq(set(seq(oid("2.5.4.3"),u8(s)))),ext=(o,r,v)=>seq(oid(o),...(r?[tlv(1,B.of(255))]:[]),oct(v)),spki=k=>k.export({type:"spki",format:"der"}),ski=k=>c.createHash("sha256").update(spki(k)).digest().subarray(0,20);
const pem=(l,d)=>\`-----BEGIN \${l}-----\\n\${d.toString("base64").replace(/.{1,64}/g,"$&\\n").trimEnd()}\\n-----END \${l}-----\\n\`;
const mk=(sub,iss,pub,ik,nb,na,ex)=>{const s=c.randomBytes(16);s[0]=(s[0]&127)|1;const tbs=seq(exp(0,int(B.of(2))),int(s),alg(),nm(iss),seq(ut(nb),ut(na)),nm(sub),spki(pub),exp(3,seq(...ex)));return seq(tbs,alg(),bit(c.sign("sha256",tbs,ik)))};
const gen=dns=>{const nb=Date.now()-36e5,na=nb+31536e7,ca=c.generateKeyPairSync("ec",{namedCurve:"P-256"}),lf=c.generateKeyPairSync("ec",{namedCurve:"P-256"}),cn="rovara-gateway-ca",ck=ski(ca.publicKey),lk=ski(lf.publicKey);return{ca:pem("CERTIFICATE",mk(cn,cn,ca.publicKey,ca.privateKey,nb,na,[ext("2.5.29.19",1,seq(tlv(1,B.of(255)),int(B.of(0)))),ext("2.5.29.15",1,bit(B.of(6),1)),ext("2.5.29.14",0,oct(ck))])),lf:pem("CERTIFICATE",mk(dns.slice(0,64),cn,lf.publicKey,ca.privateKey,nb,na,[ext("2.5.29.19",1,seq()),ext("2.5.29.15",1,bit(B.of(128),7)),ext("2.5.29.37",0,seq(oid("1.3.6.1.5.5.7.3.1"))),ext("2.5.29.17",0,seq(tlv(130,B.from(dns)))),ext("2.5.29.14",0,oct(lk)),ext("2.5.29.35",0,seq(tlv(128,ck)))])),key:lf.privateKey.export({type:"pkcs8",format:"pem"}).toString()}};
const send=(e,st,id,d,r)=>new Promise(z=>{const b=JSON.stringify({Status:st,Reason:r,PhysicalResourceId:id,StackId:e.StackId,RequestId:e.RequestId,LogicalResourceId:e.LogicalResourceId,Data:d});const q=h.request(e.ResponseURL,{method:"PUT",headers:{"content-type":"","content-length":B.byteLength(b)}},s=>{s.resume();s.on("end",z)});q.on("error",z);q.end(b)});
exports.handler=async e=>{const acm=new A({}),ssm=new S({}),p=e.ResourceProperties||{},id=e.PhysicalResourceId||"gateway-tls-cert";try{if(e.RequestType==="Delete"){if(id.startsWith("arn:"))await acm.send(new D({CertificateArn:id})).catch(()=>{});if(p.CaCertParameter)await ssm.send(new R({Name:p.CaCertParameter})).catch(()=>{});return await send(e,"SUCCESS",id,{},"ok")}const g=gen(String(p.DnsName)),res=await acm.send(new I({...(id.startsWith("arn:")?{CertificateArn:id}:{}),Certificate:B.from(g.lf),PrivateKey:B.from(g.key),CertificateChain:B.from(g.ca)}));await ssm.send(new P({Name:p.CaCertParameter,Value:g.ca,Type:"String",Overwrite:true}));await send(e,"SUCCESS",res.CertificateArn,{CertificateArn:res.CertificateArn},"ok")}catch(x){await send(e,"FAILED",id,{},String(x&&x.message||x).slice(0,200))}};`;

export interface ModelGatewayStackProps extends StackProps {
  naming: AgentXNaming;
}

/**
 * The one model gateway stack (`agentx-<env>-gateway`, #1554, #1685): `packages/model-gateway` inside the account's foundation VPC (no VPC of
 * its own, no custom domain or ACM certificate needed), with every route's tables: the agent meter, ledger, markers and prices, and the
 * learning and answers routes' own meter, ledger and markers. A company with no key of its own is served by the install's model source
 * (StandaloneProvider) on every route; each route's spend counts against the same company cap.
 *
 * Dual-path zero-domain HTTPS:
 * - VPC-internal ALB (60m idle timeout) + per-install auto-imported ACM certificate (or operator's
 *   `CertificateArn`) for long-streaming in-VPC worker calls.
 * - API Gateway HTTP API + VPC Link fronting the internal ALB for AWS-trusted HTTPS from the
 *   out-of-VPC broker, `rovara init`, `rovara doctor`, and CodeBuild `InstallerJob` (hostname <= 56 chars).
 */
export class ModelGatewayStack extends Stack {
  constructor(scope: Construct, id: string, props: ModelGatewayStackProps) {
    super(scope, id, props);
    const { naming } = props;
    if (naming.env === undefined) {
      throw new Error("ModelGatewayStack requires a named environment");
    }
    const env = naming.env;
    const param = (name: string, definition: CfnParameterProps) => new CfnParameter(this, name, definition);

    const imageUri = param("GatewayImageUri", {
      type: "String",
      allowedPattern: "^.+@sha256:[a-f0-9]{64}$",
      description: "Immutable private ECR linux/amd64 Model Gateway image URI",
    });
    const imageRepositoryName = param("GatewayImageRepositoryName", {
      type: "String",
      allowedPattern: "^(?:\\{\\{output:access\\.PullThroughPrefix\\}\\}/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$",
      description: "ECR repository containing the selected Model Gateway image",
    });
    const vpcId = param("VpcId", {
      type: "AWS::EC2::VPC::Id",
      description: "Foundation VPC ID where the Model Gateway runs",
    });
    const privateSubnetIds = param("PrivateSubnetIds", {
      type: "List<AWS::EC2::Subnet::Id>",
      description: "Foundation private subnets with NAT egress",
    });
    const codeUrl = param("CodeUrl", {
      type: "String",
      allowedPattern: "^https://[^\\s/]+(?:/[^\\s]*)?$",
      description: "Control plane URL whose /v1/auth/.well-known/jwks.json the gateway trusts",
    });
    const codeTaskKeyIds = param("CodeTaskKeyIds", {
      type: "String",
      allowedPattern: "^[A-Za-z0-9_-]{16}(?:,[A-Za-z0-9_-]{16})?$",
      description: "Comma-separated task-token JWKS key IDs published by the control plane",
    });
    const alertsTopicArn = param("OperatorAlertsTopicArn", {
      type: "String",
      description: "Operator alerts SNS topic ARN output of the control plane stack",
    });
    const defaultCompanyCapMicros = param("DefaultCompanyCapMicros", {
      type: "String",
      default: "100000000",
      allowedPattern: "^[1-9][0-9]{0,11}$",
      description: "Default monthly spend cap in micro-dollars for standalone installs (default $100)",
    });
    const standaloneProvider = param("StandaloneProvider", {
      type: "String",
      default: "bedrock",
      allowedValues: ["bedrock", "anthropic", "openai", "openrouter"],
      description: "Primary AI provider for the self-hosted Model Gateway",
    });
    const certificateArn = param("CertificateArn", {
      type: "String",
      default: "",
      allowedPattern: "^$|^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[0-9a-f-]+$",
      description: "Optional ACM certificate ARN for the gateway ALB HTTPS listener; empty generates a per-install internal certificate",
    });
    const gatewayHost = param("GatewayHost", {
      type: "String",
      default: "",
      allowedPattern: "^$|^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$",
      description: "Optional custom gateway hostname; empty uses the gateway HTTP API hostname",
    });
    const providerKeys = providerKeyParameters(this);

    const hasCertificateArn = new CfnCondition(this, "HasCertificateArn", {
      expression: Fn.conditionNot(Fn.conditionEquals(certificateArn.valueAsString, "")),
    });
    const useAutoCert = new CfnCondition(this, "UseAutoCert", {
      expression: Fn.conditionEquals(certificateArn.valueAsString, ""),
    });
    const hasCustomHost = new CfnCondition(this, "HasCustomHost", {
      expression: Fn.conditionNot(Fn.conditionEquals(gatewayHost.valueAsString, "")),
    });

    // ---- DynamoDB tables: meters & ledgers retained (RetainExceptOnCreate via app aspect); markers & Prices destroy cleanly
    const tableProps = (policy: RemovalPolicy): dynamodb.TableProps => ({
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      removalPolicy: policy,
      ...(policy === RemovalPolicy.RETAIN ? { pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true } } : {}),
    });
    // One route's meter (with its open-holds index), ledger (with its two pending-correction indexes) and markers (expiring).
    const indexed = (id: string, indexes: ReadonlyArray<{ name: string; partitionKey: string; sortKey: string }>) => {
      const created = new dynamodb.Table(this, id, tableProps(RemovalPolicy.RETAIN));
      for (const idx of indexes) {
        created.addGlobalSecondaryIndex({
          indexName: idx.name,
          partitionKey: { name: idx.partitionKey, type: dynamodb.AttributeType.STRING },
          sortKey: { name: idx.sortKey, type: dynamodb.AttributeType.STRING },
          projectionType: dynamodb.ProjectionType.ALL,
        });
      }
      return created;
    };
    const routeTables = (prefix: string) => ({
      meter: indexed(`${prefix}Meter`, [MODEL_GATEWAY_METER_INDEXES.openHolds]),
      ledger: indexed(`${prefix}Ledger`, [MODEL_GATEWAY_LEDGER_INDEXES.pendingByKey, MODEL_GATEWAY_LEDGER_INDEXES.pendingByAge]),
      markers: new dynamodb.Table(this, `${prefix}Markers`, { ...tableProps(RemovalPolicy.DESTROY), timeToLiveAttribute: MODEL_GATEWAY_MARKERS_TTL_ATTRIBUTE }),
    });
    const { meter, ledger, markers } = routeTables("");
    const prices = new dynamodb.Table(this, "Prices", tableProps(RemovalPolicy.DESTROY));
    // #1685: the learning and answers routes, each on a meter of its own (combined in code with the agent meter's company row, so one
    // company cap covers every route). Their construct ids are the ones Cloud's gateway gives the same tables.
    const learning = routeTables("Learning");
    const answers = routeTables("Answers");
    const routeMeters = [learning, answers];

    // ---- Security groups inside foundation's existing VPC
    const albSg = new ec2.CfnSecurityGroup(this, "AlbSecurityGroup", {
      groupDescription: `AgentX ${env} self-hosted model gateway internal load balancer`,
      vpcId: vpcId.valueAsString,
      securityGroupIngress: [{
        ipProtocol: "tcp", fromPort: 443, toPort: 443, cidrIp: "10.42.0.0/16",
        description: "HTTPS from foundation VPC (workers and in-VPC callers)",
      }],
      tags: [{ key: "Application", value: "AgentX" }],
    });
    const vpcLinkSg = new ec2.CfnSecurityGroup(this, "VpcLinkSecurityGroup", {
      groupDescription: `AgentX ${env} model gateway HTTP API VPC Link`,
      vpcId: vpcId.valueAsString,
      tags: [{ key: "Application", value: "AgentX" }],
    });
    const taskSg = new ec2.CfnSecurityGroup(this, "TaskSecurityGroup", {
      groupDescription: `AgentX ${env} self-hosted model gateway tasks`,
      vpcId: vpcId.valueAsString,
      securityGroupEgress: [{
        ipProtocol: "tcp", fromPort: 443, toPort: 443, cidrIp: "0.0.0.0/0",
        description: "HTTPS to AWS APIs, model providers, Code JWKS, and price catalogs",
      }],
      tags: [{ key: "Application", value: "AgentX" }],
    });
    new ec2.CfnSecurityGroupEgress(this, "AlbToTaskEgress", {
      groupId: albSg.attrGroupId, ipProtocol: "tcp", fromPort: MODEL_GATEWAY_PORT, toPort: MODEL_GATEWAY_PORT,
      destinationSecurityGroupId: taskSg.attrGroupId, description: "ALB to gateway tasks",
    });
    new ec2.CfnSecurityGroupIngress(this, "TaskFromAlbIngress", {
      groupId: taskSg.attrGroupId, ipProtocol: "tcp", fromPort: MODEL_GATEWAY_PORT, toPort: MODEL_GATEWAY_PORT,
      sourceSecurityGroupId: albSg.attrGroupId, description: "Gateway tasks accept traffic only from the ALB",
    });
    new ec2.CfnSecurityGroupEgress(this, "VpcLinkToAlbEgress", {
      groupId: vpcLinkSg.attrGroupId, ipProtocol: "tcp", fromPort: 8081, toPort: 8081,
      destinationSecurityGroupId: albSg.attrGroupId, description: "HTTP API VPC Link to internal ALB listener",
    });
    new ec2.CfnSecurityGroupIngress(this, "AlbFromVpcLinkIngress", {
      groupId: albSg.attrGroupId, ipProtocol: "tcp", fromPort: 8081, toPort: 8081,
      sourceSecurityGroupId: vpcLinkSg.attrGroupId, description: "Internal ALB listener accepts traffic only from VPC Link",
    });

    // ---- Internal ALB + Target Group
    const alb = new elbv2.CfnLoadBalancer(this, "LoadBalancer", {
      scheme: "internal",
      type: "application",
      subnets: privateSubnetIds.valueAsList,
      securityGroups: [albSg.attrGroupId],
      loadBalancerAttributes: [
        { key: "idle_timeout.timeout_seconds", value: String(MODEL_GATEWAY_CALL_CEILING_SECONDS) },
        { key: "routing.http.drop_invalid_header_fields.enabled", value: "true" },
      ],
      tags: [{ key: "Application", value: "AgentX" }],
    });
    const targetGroup = new elbv2.CfnTargetGroup(this, "TargetGroup", {
      vpcId: vpcId.valueAsString,
      port: MODEL_GATEWAY_PORT,
      protocol: "HTTP",
      targetType: "ip",
      healthCheckPath: "/healthz",
      healthCheckIntervalSeconds: 30,
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
      targetGroupAttributes: [
        { key: "deregistration_delay.timeout_seconds", value: String(MODEL_GATEWAY_CALL_CEILING_SECONDS) },
        { key: "stickiness.enabled", value: "false" },
      ],
      tags: [{ key: "Application", value: "AgentX" }],
    });

    // ---- Zero-domain per-install TLS certificate custom resource (only when CertificateArn is empty)
    const caCertParameter = modelGatewayCaCertParameterName(env);
    const tlsCertFn = new lambda.Function(this, "GatewayTlsCertFn", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      timeout: Duration.seconds(60),
      code: lambda.Code.fromInline(GATEWAY_TLS_CERT_CODE),
      description: `Generates per-install internal TLS certificate for agentx-${env}-gateway`,
    });
    tlsCertFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["acm:ImportCertificate", "acm:DeleteCertificate"],
      resources: [Fn.sub("arn:${AWS::Partition}:acm:${AWS::Region}:${AWS::AccountId}:certificate/*")],
    }));
    tlsCertFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["ssm:PutParameter", "ssm:DeleteParameter"],
      resources: [Fn.sub(`arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${caCertParameter}`)],
    }));
    const tlsCert = new CustomResource(this, "GatewayTlsCert", {
      serviceToken: tlsCertFn.functionArn,
      properties: { DnsName: alb.attrDnsName, CaCertParameter: caCertParameter },
    });
    (tlsCert.node.defaultChild as CustomResource["node"]["defaultChild"] & { cfnOptions: { condition?: CfnCondition } }).cfnOptions.condition = useAutoCert;

    new elbv2.CfnListener(this, "HttpsListener", {
      loadBalancerArn: alb.ref,
      port: 443,
      protocol: "HTTPS",
      sslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
      certificates: [{
        certificateArn: Fn.conditionIf(hasCertificateArn.logicalId, certificateArn.valueAsString, tlsCert.getAttString("CertificateArn")).toString(),
      }],
      defaultActions: [{ type: "forward", targetGroupArn: targetGroup.ref }],
    });
    const vpcLinkListener = new elbv2.CfnListener(this, "VpcLinkListener", {
      loadBalancerArn: alb.ref,
      port: 8081,
      protocol: "HTTP",
      defaultActions: [{ type: "forward", targetGroupArn: targetGroup.ref }],
    });

    // ---- API Gateway HTTP API + VPC Link for AWS-trusted HTTPS without a custom domain
    const vpcLink = new apigwv2.CfnVpcLink(this, "VpcLink", {
      name: `${naming.resourcePrefix}-gateway`,
      subnetIds: privateSubnetIds.valueAsList,
      securityGroupIds: [vpcLinkSg.attrGroupId],
    });
    const httpApi = new apigwv2.CfnApi(this, "HttpApi", {
      name: `${naming.resourcePrefix}-gateway`,
      protocolType: "HTTP",
      description: `HTTPS entry point for agentx-${env}-gateway`,
    });
    const integration = new apigwv2.CfnIntegration(this, "HttpApiIntegration", {
      apiId: httpApi.ref,
      integrationType: "HTTP_PROXY",
      integrationMethod: "ANY",
      integrationUri: vpcLinkListener.ref,
      connectionType: "VPC_LINK",
      connectionId: vpcLink.ref,
      payloadFormatVersion: "1.0",
      timeoutInMillis: 30_000,
    });
    new apigwv2.CfnRoute(this, "HttpApiRoute", {
      apiId: httpApi.ref,
      routeKey: "$default",
      target: Fn.join("/", ["integrations", integration.ref]),
    });
    new apigwv2.CfnStage(this, "HttpApiStage", {
      apiId: httpApi.ref,
      stageName: "$default",
      autoDeploy: true,
    });

    // ---- ECS Cluster, Logs, Roles, Task Definitions & Service
    const cluster = new ecs.CfnCluster(this, "Cluster", {
      clusterSettings: [{ name: "containerInsights", value: "disabled" }],
      tags: [{ key: "Application", value: "AgentX" }],
    });
    const serveLogs = new logs.LogGroup(this, "ServeLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const fetchLogs = new logs.LogGroup(this, "PriceFetchLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const ecsPrincipal = () => new iam.ServicePrincipal("ecs-tasks.amazonaws.com", {
      conditions: { StringEquals: { "aws:SourceAccount": this.account } },
    });
    const executionRole = new iam.Role(this, "ServeExecutionRole", {
      assumedBy: ecsPrincipal(),
      description: `Pulls the agentx-${env}-gateway image and writes logs`,
    });
    executionRole.addToPolicy(new iam.PolicyStatement({ actions: ["ecr:GetAuthorizationToken"], resources: ["*"] }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: "EcrSelectedImage",
      actions: ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      resources: [Fn.sub("arn:${AWS::Partition}:ecr:${AWS::Region}:${AWS::AccountId}:repository/${RepositoryName}", { RepositoryName: imageRepositoryName.valueAsString })],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      sid: "EcrPullThroughCache",
      actions: [
        "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer",
        "ecr:BatchImportUpstreamImage", "ecr:CreateRepository",
      ],
      resources: [Fn.join("", ["arn:", Aws.PARTITION, ":ecr:", Aws.REGION, ":", Aws.ACCOUNT_ID, ":repository/", naming.pullThroughPrefix, "/*"])],
    }));
    executionRole.addToPolicy(new iam.PolicyStatement({
      actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
      resources: [Fn.join("", [serveLogs.logGroupArn, ":*"]), Fn.join("", [fetchLogs.logGroupArn, ":*"])],
    }));

    const serveTaskRole = new iam.Role(this, "ServeTaskRole", {
      assumedBy: ecsPrincipal(),
      description: `Runtime role for agentx-${env}-gateway tasks`,
    });
    serveTaskRole.addToPolicy(new iam.PolicyStatement({
      sid: "CompanyMeterTables",
      actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"],
      resources: [meter, ledger, markers, ...routeMeters.flatMap((route) => [route.meter, route.ledger, route.markers])].map((created) => created.tableArn),
      conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${MODEL_GATEWAY_COMPANY_KEY_PREFIX}*`] } },
    }));
    serveTaskRole.addToPolicy(new iam.PolicyStatement({
      sid: "CompanyMeterIndexes",
      actions: ["dynamodb:Query"],
      resources: [{ meter, ledger }, ...routeMeters].flatMap((route) => [
        Fn.join("/", [route.meter.tableArn, "index", MODEL_GATEWAY_METER_INDEXES.openHolds.name]),
        Fn.join("/", [route.ledger.tableArn, "index", MODEL_GATEWAY_LEDGER_INDEXES.pendingByKey.name]),
        Fn.join("/", [route.ledger.tableArn, "index", MODEL_GATEWAY_LEDGER_INDEXES.pendingByAge.name]),
      ]),
    }));
    serveTaskRole.addToPolicy(new iam.PolicyStatement({
      sid: "PricesTableSeedAndRead",
      actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"],
      resources: [prices.tableArn],
    }));
    serveTaskRole.addToPolicy(new iam.PolicyStatement({
      sid: "BedrockInvoke",
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources: [
        Fn.sub("arn:${AWS::Partition}:bedrock:*::foundation-model/*"),
        Fn.sub("arn:${AWS::Partition}:bedrock:${AWS::Region}:${AWS::AccountId}:inference-profile/*"),
      ],
    }));
    grantProviderKeySecrets(this, [serveTaskRole.roleName]);
    const providerConditionId = (provider: keyof typeof KEYED_MODEL_PROVIDERS) =>
      (this.node.findChild(`${KEYED_MODEL_PROVIDERS[provider].constructPrefix}Enabled`) as CfnCondition).logicalId;

    const issuer = Fn.join("", [codeUrl.valueAsString, "/v1/auth"]);
    const serveTask = new ecs.CfnTaskDefinition(this, "ServeTask", {
      family: `${naming.resourcePrefix}-gateway`,
      cpu: "512",
      memory: "1024",
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
      executionRoleArn: executionRole.roleArn,
      taskRoleArn: serveTaskRole.roleArn,
      containerDefinitions: [{
        name: "gateway",
        image: imageUri.valueAsString,
        essential: true,
        readonlyRootFilesystem: true,
        user: "1000:1000",
        stopTimeout: 120,
        portMappings: [{ containerPort: MODEL_GATEWAY_PORT, protocol: "tcp" }],
        environment: [
          { name: MODEL_GATEWAY_ENV.mode, value: "serve" },
          { name: MODEL_GATEWAY_ENV.port, value: String(MODEL_GATEWAY_PORT) },
          { name: MODEL_GATEWAY_ENV.installIssuer, value: issuer },
          { name: MODEL_GATEWAY_ENV.installJwksUrl, value: Fn.join("", [issuer, "/.well-known/jwks.json"]) },
          { name: MODEL_GATEWAY_ENV.installTaskKids, value: codeTaskKeyIds.valueAsString },
          { name: MODEL_GATEWAY_ENV.meterTable, value: meter.tableName },
          { name: MODEL_GATEWAY_ENV.ledgerTable, value: ledger.tableName },
          { name: MODEL_GATEWAY_ENV.markersTable, value: markers.tableName },
          { name: MODEL_GATEWAY_ENV.pricesTable, value: prices.tableName },
          { name: MODEL_GATEWAY_ENV.learningMeterTable, value: learning.meter.tableName },
          { name: MODEL_GATEWAY_ENV.learningLedgerTable, value: learning.ledger.tableName },
          { name: MODEL_GATEWAY_ENV.learningMarkersTable, value: learning.markers.tableName },
          { name: MODEL_GATEWAY_ENV.answersMeterTable, value: answers.meter.tableName },
          { name: MODEL_GATEWAY_ENV.answersLedgerTable, value: answers.ledger.tableName },
          { name: MODEL_GATEWAY_ENV.answersMarkersTable, value: answers.markers.tableName },
          { name: STANDALONE_GATEWAY_ENV.defaultCompanyCapMicros, value: defaultCompanyCapMicros.valueAsString },
          { name: STANDALONE_GATEWAY_ENV.standaloneProvider, value: standaloneProvider.valueAsString },
          { name: MODEL_GATEWAY_ENV.rovaraAiModels, value: "on" },
          { name: STANDALONE_GATEWAY_ENV.seedPricesOnStart, value: "on" },
          // #1713: each offered model carries its list price, as on beta and production (`rovara company models` shows it; display only).
          { name: MODEL_GATEWAY_ENV.offeredPrices, value: "on" },
          Fn.conditionIf(providerConditionId("anthropic"), { Name: MODEL_GATEWAY_ENV.anthropicKeySecret, Value: providerKeys.anthropic.valueAsString }, Aws.NO_VALUE),
          Fn.conditionIf(providerConditionId("openai"), { Name: STANDALONE_GATEWAY_ENV.openaiKeySecret, Value: providerKeys.openai.valueAsString }, Aws.NO_VALUE),
          Fn.conditionIf(providerConditionId("openrouter"), { Name: STANDALONE_GATEWAY_ENV.openrouterKeySecret, Value: providerKeys.openrouter.valueAsString }, Aws.NO_VALUE),
        ],
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": serveLogs.logGroupName,
            "awslogs-region": Aws.REGION,
            "awslogs-stream-prefix": "gateway",
          },
        },
      }],
    });

    const service = new ecs.CfnService(this, "Service", {
      cluster: cluster.ref,
      taskDefinition: serveTask.ref,
      desiredCount: MODEL_GATEWAY_MIN_TASKS,
      launchType: "FARGATE",
      enableExecuteCommand: false,
      healthCheckGracePeriodSeconds: 60,
      deploymentConfiguration: {
        minimumHealthyPercent: 100,
        maximumPercent: 200,
        deploymentCircuitBreaker: { enable: true, rollback: true },
      },
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: privateSubnetIds.valueAsList,
          securityGroups: [taskSg.attrGroupId],
          assignPublicIp: "DISABLED",
        },
      },
      loadBalancers: [{
        containerName: "gateway",
        containerPort: MODEL_GATEWAY_PORT,
        targetGroupArn: targetGroup.ref,
      }],
    });
    service.addResourceDependency(vpcLinkListener);

    // ---- Daily scheduled price refresh task (uses EventBridge Scheduler, already in SERVICE_ROLE_SERVICES)
    const fetchTaskRole = new iam.Role(this, "PriceFetchTaskRole", {
      assumedBy: ecsPrincipal(),
      description: `Refreshes price snapshots for agentx-${env}-gateway`,
    });
    fetchTaskRole.addToPolicy(new iam.PolicyStatement({
      actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"],
      resources: [prices.tableArn],
    }));
    const priceFetchTask = new ecs.CfnTaskDefinition(this, "PriceFetchTask", {
      family: `${naming.resourcePrefix}-gateway-price-fetch`,
      cpu: "256",
      memory: "512",
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
      executionRoleArn: executionRole.roleArn,
      taskRoleArn: fetchTaskRole.roleArn,
      containerDefinitions: [{
        name: "price-fetch",
        image: imageUri.valueAsString,
        essential: true,
        readonlyRootFilesystem: true,
        user: "1000:1000",
        environment: [
          { name: MODEL_GATEWAY_ENV.mode, value: "price-fetch" },
          { name: MODEL_GATEWAY_ENV.pricesTable, value: prices.tableName },
        ],
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": fetchLogs.logGroupName,
            "awslogs-region": Aws.REGION,
            "awslogs-stream-prefix": "price-fetch",
          },
        },
      }],
    });
    const scheduleRole = new iam.Role(this, "PriceFetchScheduleRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": this.account } },
      }),
      description: `Runs the daily price-fetch task for agentx-${env}-gateway`,
    });
    scheduleRole.addToPolicy(new iam.PolicyStatement({
      actions: ["ecs:RunTask"],
      resources: [priceFetchTask.ref],
      conditions: { ArnEquals: { "ecs:cluster": cluster.attrArn } },
    }));
    scheduleRole.addToPolicy(new iam.PolicyStatement({
      actions: ["iam:PassRole"],
      resources: [fetchTaskRole.roleArn, executionRole.roleArn],
      conditions: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } },
    }));
    new scheduler.CfnSchedule(this, "DailyPriceFetchSchedule", {
      description: `Daily price snapshot refresh for agentx-${env}-gateway`,
      flexibleTimeWindow: { mode: "OFF" },
      scheduleExpression: "cron(0 6 * * ? *)",
      target: {
        arn: cluster.attrArn,
        roleArn: scheduleRole.roleArn,
        ecsParameters: {
          taskDefinitionArn: priceFetchTask.ref,
          launchType: "FARGATE",
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: privateSubnetIds.valueAsList,
              securityGroups: [taskSg.attrGroupId],
              assignPublicIp: "DISABLED",
            },
          },
        },
      },
    });

    // ---- Alarms (all registered in HEALTH_ALARM_SUFFIXES)
    const notify = new cwActions.SnsAction(sns.Topic.fromTopicArn(this, "OperatorAlerts", alertsTopicArn.valueAsString));
    serveLogs.addMetricFilter("GatewaySettleFailedMetric", {
      filterPattern: logs.FilterPattern.stringValue("$.event", "=", MODEL_GATEWAY_LOG_EVENTS.settleFailed),
      metricNamespace: naming.metricsNamespace,
      metricName: "GatewaySettleFailures",
      metricValue: "1",
    });
    const target5xx = new cloudwatch.Alarm(this, "GatewayTarget5xxAlarm", {
      alarmName: naming.alarmName("GatewayTarget5xx"),
      alarmDescription: "Self-hosted Model Gateway returned 5xx errors.",
      metric: new cloudwatch.Metric({
        namespace: "AWS/ApplicationELB",
        metricName: "HTTPCode_Target_5XX_Count",
        dimensionsMap: { LoadBalancer: alb.attrLoadBalancerFullName, TargetGroup: targetGroup.attrTargetGroupFullName },
        statistic: "Sum",
        period: Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    target5xx.addAlarmAction(notify);
    const healthyTasks = new cloudwatch.Alarm(this, "GatewayHealthyTasksAlarm", {
      alarmName: naming.alarmName("GatewayHealthyTasks"),
      alarmDescription: "Self-hosted Model Gateway has fewer than 1 healthy task.",
      metric: new cloudwatch.Metric({
        namespace: "AWS/ApplicationELB",
        metricName: "HealthyHostCount",
        dimensionsMap: { LoadBalancer: alb.attrLoadBalancerFullName, TargetGroup: targetGroup.attrTargetGroupFullName },
        statistic: "Minimum",
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    healthyTasks.addAlarmAction(notify);
    const settleFailures = new cloudwatch.Alarm(this, "GatewaySettleFailuresAlarm", {
      alarmName: naming.alarmName("GatewaySettleFailures"),
      alarmDescription: "Self-hosted Model Gateway failed to settle a call hold.",
      metric: new cloudwatch.Metric({
        namespace: naming.metricsNamespace,
        metricName: "GatewaySettleFailures",
        statistic: "Sum",
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    settleFailures.addAlarmAction(notify);

    // ---- Outputs
    const effectiveGatewayHost = Fn.conditionIf(
      hasCustomHost.logicalId,
      gatewayHost.valueAsString,
      Fn.join("", [httpApi.ref, ".execute-api.", Aws.REGION, ".", Aws.URL_SUFFIX]),
    ).toString();
    // #1690: the worker entrance. A worker's model call streams for minutes, past the HTTP API's 30 seconds, so the broker gives workers this internal load balancer and the
    // authority above (in the model-access answer) and keeps the HTTP API for its own calls. Only with the certificate this stack made: an operator's certificate names their
    // host, not the load balancer's. `gatewayHost` ties the entrance to the gateway the control plane is set up with (the broker checks it), and it is written once the
    // certificate is in place.
    const workerEntry = new ssm.StringParameter(this, "GatewayWorkerEntry", {
      parameterName: modelGatewayWorkerEntryParameterName(env),
      stringValue: Fn.join("", ['{"gatewayHost":"', effectiveGatewayHost, '","url":"https://', alb.attrDnsName, '"}']),
      description: "The Model Gateway's worker entrance: the internal load balancer workers call models through (its certificate authority is GatewayCaCertParameter)",
    });
    const workerEntryResource = workerEntry.node.defaultChild as CfnResource;
    workerEntryResource.cfnOptions.condition = useAutoCert;
    workerEntryResource.addDependency(tlsCert.node.defaultChild as CfnResource);
    const gatewayHostOutput = new CfnOutput(this, "GatewayHostOutput", { value: effectiveGatewayHost, description: "HTTPS hostname for the Model Gateway (used as CoreModelGatewayHost)" });
    gatewayHostOutput.overrideLogicalId("GatewayHost");
    new CfnOutput(this, "GatewayUrl", { value: Fn.join("", ["https://", effectiveGatewayHost]), description: "HTTPS URL for the Model Gateway" });
    new CfnOutput(this, "InternalGatewayUrl", { value: Fn.join("", ["https://", alb.attrDnsName]), description: "VPC-internal ALB HTTPS URL for long-streaming worker calls" });
    new CfnOutput(this, "GatewayCaCertParameter", { value: caCertParameter, description: "SSM parameter holding the public CA certificate PEM for InternalGatewayUrl" });
    new CfnOutput(this, "Issuer", { value: issuer, description: "Control plane issuer trusted by this Model Gateway" });
    new CfnOutput(this, "ClusterArn", { value: cluster.attrArn });
    new CfnOutput(this, "ServiceArn", { value: service.attrServiceArn });
  }
}
