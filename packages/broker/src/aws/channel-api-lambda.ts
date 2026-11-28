// Spec 062 Phase 7c2: the channel API's Lambda: the neutral channel ingress, with the built-in Slack adapter's router
// (Phase 7c2) and press handlers (Phase 7c3) when the deployment routes Slack through the channel API. Phase 7c3b: a
// ChatGPT connection handed off by a submitted form finishes in an asynchronous invoke of this same Lambda.
// DEC 254y(3), L2-2 PR 18e, #1650: every Slack piece goes through the team's company (slack-company-wiring.ts); with no company wiring each piece refuses (fail closed).
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SLACK_CHANNEL, type OrgId } from "@agentx/contracts";
import { channelApiHandler, type BuiltInSpaceBinding, type ChannelActionSurface, type ChannelIngressEvent, type ChannelSurface } from "./channel-ingress.js";
import { isHandedOffChatGptFinish, type HandedOffChatGptFinish } from "./slack-chatgpt.js";
import { createAwsSlackChannelPresses, createAwsSlackChatGptFinish } from "./slack-channel-presses.js";
import { createAwsSlackChannelRouter } from "./slack-channel-router.js";
import { namedCompanySlackBinding } from "./slack-company-layout.js";
import { slackCompanyDependenciesFromEnvironment, type SlackCompanyWiring } from "./slack-company-wiring.js";
import { slackBindingCompany, type SlackCompanyDependencies } from "./slack-person.js";
import type { BrokerReply } from "./slack-workflow-choice.js";

type Finish = (event: HandedOffChatGptFinish) => Promise<"connected" | "refused">;
/** The Slack pieces as each is made: called with no argument, today's piece exactly. */
export interface ChannelApiSlackMakers {
  router: (company?: SlackCompanyDependencies) => ChannelSurface;
  presses: (company?: SlackCompanyDependencies) => ChannelActionSurface;
  finish: (company?: SlackCompanyDependencies) => Finish;
  /** The Slack channel's binding, read for the channel ingress; no company: none. */
  binding: (company?: SlackCompanyDependencies) => BuiltInSpaceBinding | undefined;
}

/** #1650: a Slack channel's binding comes only from the team's company's own partition (ORG#<company>#SLACK_BINDING#<team>); a team with no company is bound nowhere. */
export function companySlackSpaceBinding(company?: SlackCompanyDependencies): BuiltInSpaceBinding | undefined {
  if (company === undefined) return undefined;
  return async (ref, state) => {
    let named: OrgId;
    try { named = await slackBindingCompany(company, ref.tenant); } catch { return undefined; }
    const binding = await namedCompanySlackBinding(state.documentClient, state.tableName, named, ref.tenant, ref.space);
    return binding === undefined ? undefined : { channel: SLACK_CHANNEL, tenant: binding.teamId, space: binding.channelId, projectName: binding.projectName, updatedAt: binding.updatedAt };
  };
}
const AWS_MAKERS: ChannelApiSlackMakers = { router: createAwsSlackChannelRouter, presses: createAwsSlackChannelPresses, finish: createAwsSlackChatGptFinish, binding: companySlackSpaceBinding };

/** This Lambda's company wiring, or undefined (today's Lambda): link notices are issued by the broker through its existing invoke, as in the Slack Lambda. */
export function channelApiSlackCompany(env: NodeJS.ProcessEnv): SlackCompanyWiring | undefined {
  const functionName = env.BROKER_FUNCTION_NAME ?? "";
  if (functionName === "") return undefined;
  const clientConfiguration = env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION };
  const dynamo = new DynamoDBClient(clientConfiguration);
  const lambda = new LambdaClient(clientConfiguration);
  return slackCompanyDependenciesFromEnvironment(env, {
    documentClient: DynamoDBDocumentClient.from(dynamo), dynamo, secrets: new SecretsManagerClient(clientConfiguration),
    async linkNotice(teamId, userId) {
      const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify({ source: "agentx.slack-link-notice", teamId, userId })) }));
      if (response.FunctionError !== undefined || response.Payload === undefined) return undefined;
      const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as BrokerReply;
      if (reply.statusCode !== 200) return undefined;
      const text = (JSON.parse(reply.body ?? "{}") as { text?: unknown }).text;
      return typeof text === "string" && text.length <= 2_000 ? text : undefined;
    },
  });
}

/** Each Slack piece, made once, for every workspace through its company. #1650: no wiring, no company: each maker is called with no company and refuses. */
export function channelApiSlackPieces(makers: ChannelApiSlackMakers, wiring: SlackCompanyWiring | undefined) {
  if (wiring === undefined) return { router: () => makers.router(), presses: () => makers.presses(), finish: () => makers.finish(), binding: () => makers.binding() };
  const company: SlackCompanyDependencies = { workspaces: wiring.workspaces, ...(wiring.companies === undefined ? {} : { companies: wiring.companies }), onWorkspaceRemoved: (team) => wiring.forget(team) };
  return { router: () => makers.router(company), presses: () => makers.presses(company), finish: () => makers.finish(company), binding: () => makers.binding(company) };
}

export function createChannelApiLambda(env: NodeJS.ProcessEnv = process.env, makers: ChannelApiSlackMakers = AWS_MAKERS, companyOf: (env: NodeJS.ProcessEnv) => SlackCompanyWiring | undefined = channelApiSlackCompany) {
  const slackOn = () => env.BUILT_IN_ADAPTER === "enabled";
  let pieces: ReturnType<typeof channelApiSlackPieces> | undefined;
  const slack = () => (pieces ??= channelApiSlackPieces(makers, companyOf(env)));
  const api = channelApiHandler(
    () => (slackOn() ? { slack: slack().router() } : {}),
    () => (slackOn() ? { slack: slack().presses() } : {}),
    () => (slackOn() ? slack().binding() : undefined),
  );
  let finish: Finish | undefined;
  return async (event: ChannelIngressEvent | HandedOffChatGptFinish) => {
    if (isHandedOffChatGptFinish(event)) {
      if (!slackOn()) throw new Error("Slack does not go through the channel API here");
      finish ??= slack().finish();
      return { outcome: await finish(event) };
    }
    return api(event);
  };
}

export const handler = createChannelApiLambda();
