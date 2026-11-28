// #1668: how the Slack request queue's messages are answered. Every one goes to the company's own services; none runs the chat agent. Every control-plane route the chat agent used (its thread
// workspace, conversations, connector tools, task and pull-request submits, operations, the project model) finds a project by name alone, in the old no-company layout, so on a company install each
// one is refused. Before, a "Just answer" press reached the chat agent, its first call was refused, SQS redelivered the message into the same refusal, and the thread heard nothing.
//
//   - routed (the ingress's "suggest" mark, a plain top-level request): small talk, the classifier, then the answer service, the automatic Quick start or the card (request-routing.ts);
//   - not routed ("Just answer", a `chat:` request, a plain reply in a thread): the answer service only, and the thread always hears something (answerSlackRequest);
//   - a task-thread question: only an old-engine task's thread sends one (the ingress answers a core task's mention itself), and nothing answers it now; its note is already saved, so the sender is told
//     so privately.
// Channel adapters and Slack through the channel API keep their own path (slack-channel.ts, channel-requests.ts) until they are rebuilt on the company's services.
import { TASK_NOTE_SAVED_TEXT, slackThreadSubject, type SlackRequestMessage, type SlackThread } from "@agentx/contracts";
import { errorFields } from "./error-fields.js";
import { answerSlackRequest, routeSlackRequest, type RequestRoutingDependencies } from "./request-routing.js";
import type { SlackRequestHandler } from "./slack-consumer.js";

/** What answering one queued Slack request needs: the routing's dependencies (with no chat agent), and a private post. */
export interface SlackQueueDependencies {
  routing(message: SlackRequestMessage): Omit<RequestRoutingDependencies, "answer">;
  /** Posts a message only the member sees. */
  postPrivate(thread: SlackThread, userId: string, text: string): Promise<void>;
}

export function slackQueueHandler(deps: SlackQueueDependencies): SlackRequestHandler {
  return async (message, context) => {
    const routing = deps.routing(message);
    if (context.taskQuestion !== undefined) {
      routing.log("task_question.unanswered", { eventId: message.eventId });
      await deps.postPrivate(message.thread, message.userId, TASK_NOTE_SAVED_TEXT)
        .catch((error: unknown) => routing.log("task_question.notice_failed", { eventId: message.eventId, ...errorFields(error) }));
      await routing.finish(slackThreadSubject(message.thread))
        .catch((error: unknown) => routing.log("route.finish_failed", { eventId: message.eventId, ...errorFields(error) }));
      return;
    }
    if (context.route === "suggest") {
      await routeSlackRequest(message, routing);
      return;
    }
    await answerSlackRequest(message, routing);
  };
}
