// The real far side of the Slack service's seam (H-HARNESS, FABLE-FIX-DESIGN-1207 section 6 item 2). The Slack service reaches the broker through a thread client over a signed fetch; a test of the
// service that stubs that client with a success cannot see that the real broker refuses (the retired chat route did, on every legacy install, behind tests that "passed"). This builds the REAL
// thread client and hands each request to the REAL broker handler, as API Gateway does after IAM authorization, so a journey test exercises both sides and the refusal the broker really gives.
// scripts/settings-lints-harness.ts keeps new stubs of the seam's calls out of journey tests.
import { parseSlackThreadSubject } from "../../packages/contracts/src/slack.js";
import { createSignedServiceFetch } from "../../packages/slack-service/src/signing-fetch.js";
import { createThreadApi } from "../../packages/slack-service/src/thread-api.js";
import type { ThreadServiceApi } from "../../packages/slack-service/src/processor.js";
import { brokerFetch } from "./broker-fetch.js";
import { SLACK_CHANNEL, SLACK_TEAM, createBroker, seedCompanyProject, type Handler } from "./slack-broker.js";
import { slackCompanyFake } from "./slack-company-fake.js";

export const SEAM_THREAD = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
export const SEAM_USER = "U0123456789";

/** The Slack service's thread client, over the real broker handler. `sent` collects every request body the client sent. */
export function realThreadApi(handler: Handler, options: { thread?: string; userId?: string; sent?: unknown[] } = {}): ThreadServiceApi {
  const toBroker = brokerFetch(handler);
  const baseFetch: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") options.sent?.push(JSON.parse(init.body));
    return toBroker(input, init);
  };
  const signedFetch = createSignedServiceFetch({
    region: "us-east-1", credentials: { accessKeyId: "test-key", secretAccessKey: "test-secret" },
    thread: parseSlackThreadSubject(options.thread ?? SEAM_THREAD), userId: options.userId ?? SEAM_USER, baseFetch,
  });
  return createThreadApi({ controlPlaneUrl: "https://agentx.example.test", signedFetch });
}

/**
 * A company's project and its channel binding (in the company's partition), with the team bound to that company: #1650 makes every Slack caller its team's company's member or nobody, so what a
 * thread route refuses here is the route's own project lookup. `loadSlackBroker()` must have run (a beforeAll).
 */
export function brokerWithBoundChannel() {
  const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
  const broker = createBroker({ extra: { workspaces, companies } });
  seedCompanyProject(broker.db);
  return broker;
}
