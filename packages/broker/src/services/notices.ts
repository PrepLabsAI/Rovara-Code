// The notice service: what needs a person reaches them in their chat (or their email, where the host's email point can send), batched. A host composes it over its own adapters. What is queued for a person about a task is the one
// notifier's web sink (`core/notifier/web-sink.ts`); this service queues the admin notices (no task) and delivers what is pending:
//
//   deliver  one sweep batches what is pending into at most one message per target every few minutes (`deliverAttention`), through the `channel` adapters and the `email` point the registry holds.
//
// Nothing here says who the person is or how to reach the page that shows a task: the host passes the words (`footer`, `link`) and the rules (`access`, `urgent`, `companyOf`, `address`). A host with no channel
// or email adapter that can send queues and delivers nothing (`canNotify` is false).
import type { DocumentStore, RegistryView } from "@agentx/contracts";
import { deliverAttention, queueAdminNotice, type AdminNoticeKind, type AttentionBudget, type AttentionDeliveryDependencies, type AttentionOutcome } from "../core/notify/attention.js";

type DeliveryOptions = Pick<AttentionDeliveryDependencies, "link" | "maxTargets" | "footer" | "companyOf" | "access" | "address" | "urgent" | "emailLinks" | "taskMoved" | "upkeep" | "adminNotice" | "e2e">;

export interface NoticeServiceOptions extends DeliveryOptions {
  store: DocumentStore;
  /** Where the adapters are: the `channel` points, the `email` point and, for the open pages' hint, the `realtime` point. */
  registry: Pick<RegistryView, "get" | "names">;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
}

export interface NoticeService {
  /** Whether anything can be told at all: a chat adapter is registered, or an email point that can send. With neither, nothing is queued. */
  canNotify(): boolean;
  /** An admin notice (not about a task) for the people named. Nothing when nobody can be told. Never throws; answers how many rows were queued. */
  queueAdmin(notice: { orgId: string; developerIds: readonly string[]; noticeId: string; kind: AdminNoticeKind }): Promise<number>;
  /** One delivery sweep, stopping new work at the deadline. Nothing when nobody can be told. */
  deliver(budget?: AttentionBudget): Promise<AttentionOutcome | undefined>;
}

/** Whether anything can be told at all: a chat adapter is registered, or an email point that can send. */
export const canNotifyThrough = (registry: Pick<RegistryView, "get" | "names">): boolean => registry.names("channel").length > 0 || registry.names("email").some((name) => registry.get("email", name)?.capabilities.available === true);

export function createNoticeService(options: NoticeServiceOptions): NoticeService {
  const { store, registry } = options;
  const clock = options.now ?? (() => new Date());
  const canNotify = (): boolean => canNotifyThrough(registry);
  return {
    canNotify,
    queueAdmin: (notice) => queueAdminNotice({ store, now: clock, ...(options.log === undefined ? {} : { log: options.log }), pending: canNotify() }, notice),
    async deliver(budget = {}) {
      if (!canNotify()) return undefined;
      const { store: _store, registry: _registry, now: _now, log, ...rest } = options; // eslint-disable-line @typescript-eslint/no-unused-vars -- the rest are the delivery's own options
      return deliverAttention({
        store, registry, now: () => clock().getTime(), ...rest, ...(log === undefined ? {} : { log }),
      }, budget);
    },
  };
}
