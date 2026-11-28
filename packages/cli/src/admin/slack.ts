import { AgentXNameSchema, SlackChannelIdSchema, SlackTeamIdSchema, agentXError } from "@agentx/contracts";
import { readJsonResponse, serverError } from "./http.js";

interface SlackChannelInput {
  controlPlaneUrl: string;
  accessToken: string;
  teamId: string;
  channelId: string;
}

/** #1649: `rovara channel add`'s bind, as the person signed in with `rovara login`, in their company (never the install admin sign-in). */
export async function bindCompanyChannel(
  input: SlackChannelInput & { projectName: string },
  fetchImplementation: typeof fetch = fetch,
): Promise<unknown> {
  const projectName = AgentXNameSchema.parse(input.projectName);
  return sendBindingRequest(input, `/v1/dev/company/slack/projects/${projectName}/bindings`, fetchImplementation);
}

async function sendBindingRequest(input: SlackChannelInput, base: string, fetchImplementation: typeof fetch): Promise<unknown> {
  const teamId = SlackTeamIdSchema.parse(input.teamId);
  const channelId = SlackChannelIdSchema.parse(input.channelId);
  const response = await fetchImplementation(`${input.controlPlaneUrl.replace(/\/$/, "")}${base}/${teamId}/${channelId}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${input.accessToken}` },
  });
  const { ok, status, body } = await readJsonResponse(response);
  if (!ok) {
    const message = body === undefined ? `HTTP ${status}` : (serverError(body).message ?? `HTTP ${status}`);
    throw agentXError("RUNTIME_UNAVAILABLE", `Slack channel binding failed: ${message}`);
  }
  if (body === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "control plane returned an invalid response");
  return body;
}
