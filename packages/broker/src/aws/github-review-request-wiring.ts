// ONE-PLAN 1210 (lane sources): the hosted wiring of a GitHub review comment as a request (core/sources/github-review-request.ts). Built from the core app: the company's own runtime (its flow, identity and code host), so a
// comment is judged in ITS company only, from live reads. The reply is Rovara's fixed text, posted in the comment's own thread through the code host (a review summary has no thread, so it is only acted on).
import type { CoreHostApp } from "../core-host/app.js";
import { codeHostForRecord } from "../plugins/routing.js";
import { deliverReviewRequest, type ReviewCommentEvent, type ReviewRequestResult } from "../core/sources/github-review-request.js";

export interface GithubReviewRequestInputs {
  app: Pick<CoreHostApp, "runtimeFor" | "registry">;
  /** The web app's task page for a task, when the install has an https address for it. */
  taskUrl?: ((taskId: string) => string | undefined) | undefined;
  log: (entry: Record<string, unknown>) => void;
  /** False where the core's settings are unreadable: nothing is wired then (a comment is only collected by the sweep). */
  enabled: boolean;
}

const GITHUB = { host: { kind: "github" as const } };

export function githubReviewRequestWiring(inputs: GithubReviewRequestInputs): ((companyId: string, event: ReviewCommentEvent) => Promise<ReviewRequestResult | undefined>) | undefined {
  if (!inputs.enabled) return undefined;
  return async (companyId, event) => {
    const runtime = await inputs.app.runtimeFor(companyId);
    const registry = await inputs.app.registry();
    const host = codeHostForRecord(registry, GITHUB);
    const identity = registry.require("identity");
    const scope = { orgId: companyId };
    const result = await deliverReviewRequest({
      flow: runtime.flow.deps,
      // The host's own word, read live; a person it cannot vouch for has no permission. Never the delivery's claim.
      permissionOf: async (repositoryUrl, login) => (await host.standing({ url: repositoryUrl }, { login }, scope)).permission,
      personOf: async (account) => await identity.resolveExternalAccount(companyId, account),
      ...(inputs.taskUrl === undefined ? {} : { taskUrl: inputs.taskUrl }),
    }, event);
    if (result.reply !== undefined && event.kind === "review_comment") {
      const ref = { repository: { url: event.repositoryUrl }, id: String(event.number), url: `${event.repositoryUrl}/pull/${String(event.number)}` };
      // A reply that cannot be posted (the thread is gone, the host is down) is a log line: the request itself is already saved.
      await host.reply(ref, `review_comment:${event.commentId}`, result.reply, scope).catch((error: unknown) => {
        inputs.log({ component: "sources", event: "review_reply_failed", error: error instanceof Error ? error.name : "unknown" });
      });
    }
    return result;
  };
}
