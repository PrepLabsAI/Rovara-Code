import { expect, it } from "vitest";
import * as notifier from "../../packages/broker/src/aws/developer-task-notifier.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
const A = { companyId: "org_aaaaaaaaaaaaaaaaaaaa", teamId: "T0AAAAAAA" };
const B = { companyId: "org_bbbbbbbbbbbbbbbbbbbb", teamId: "T0BBBBBBB" };
it("notifier Canvas creation, sharing, reads and deletion use the task's workspace token", async () => {
  const calls: string[] = [];
  const transport: typeof fetch = async (_url, init) => {
    calls.push(new Headers(init?.headers).get("authorization")!);
    return Response.json({ ok: true, canvas_id: "F12345678", file: { permalink: "https://example.slack.com/docs/F12345678" } });
  };
  expect(typeof notifier.createNotifierCanvasDelivery).toBe("function");
  const delivery = notifier.createNotifierCanvasDelivery({
    requireCompany: async (team) => team === A.teamId ? A.companyId : B.companyId,
    tokenForCompany: async (company) => slackTokens(company === A.companyId ? "a" : "b").bot,
  }, transport);
  for (const workspace of [A, B]) {
    await delivery.create({ workspace, channel: "C0SHARED01", taskId: "same-task", title: "Plan", version: 1, markdown: "A plan" });
    await delivery.delete(workspace, "F12345678");
  }
  expect(calls).toEqual([...(Array<string>(4).fill(`Bearer ${slackTokens("a").bot}`)), ...(Array<string>(4).fill(`Bearer ${slackTokens("b").bot}`))]);
  for (const scope of [undefined, { ...A, teamId: B.teamId }]) await expect(delivery.delete(scope, "F12345678")).rejects.toThrow("This Slack workspace is not available.");
  expect(calls).toHaveLength(8);
  // #1650: with no company workspaces there is no install-token fallback; every Canvas call is refused before Slack.
  const unwired = notifier.createNotifierCanvasDelivery(undefined, transport);
  await expect(unwired.create({ workspace: A, channel: "C0SHARED01", taskId: "same-task", title: "Plan", version: 1, markdown: "A plan" })).rejects.toThrow("This Slack workspace is not available.");
  await expect(unwired.delete(A, "F12345678")).rejects.toThrow("This Slack workspace is not available.");
  expect(calls).toHaveLength(8);
});
