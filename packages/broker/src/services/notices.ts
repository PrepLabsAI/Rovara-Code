// The notice service: what needs a person reaches them in their chat (or their email, where the host's email point can send), batched. A host composes it over its own adapters. What is told to a person is the one notifier's web
// sink (`core/notifier/web-sink.ts`); this service tells the admin notices (no task) through it and drains what is pending:
//
//   deliver  one sweep batches what is pending into at most one message per target every few minutes (`drainWebSink`), through the `channel` adapters and the `email` point the registry holds.
//
// Nothing here says who the person is or how to reach the page that shows a task: the host passes the words (`footer`, `link`) and the rules (`access`, `urgent`, `companyOf`, `address`). A host with no channel
// or email adapter that can send queues and delivers nothing (`canNotify` is false).
import { OrgIdSchema, type DocumentStore, type RegistryView } from "@agentx/contracts";
import { drainWebSink, tellAdminNotice, type AdminNoticeKind, type AttentionBudget, type AttentionOutcome, type WebDrainDeps } from "../core/notifier/index.js";

type DeliveryOptions = Pick<WebDrainDeps, "link" | "maxTargets" | "footer" | "companyOf" | "access" | "address" | "urgent" | "emailLinks" | "taskMoved" | "upkeep" | "adminNotice" | "e2e">;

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
  /** An admin notice (not about a task) for the people named, through the notifier's web sink. Nothing when nobody can be told. Never throws; answers how many people were told. */
  tellAdmins(notice: { orgId: string; developerIds: readonly string[]; noticeId: string; kind: AdminNoticeKind }): Promise<number>;
  /** One drain of what is pending (`drainWebSink`), stopping new work at the deadline. Nothing when nobody can be told. */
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
    async tellAdmins(notice) {
      const orgId = OrgIdSchema.safeParse(notice.orgId);
      return orgId.success ? tellAdminNotice({ store, orgId: orgId.data, now: () => clock().getTime(), canNotify, ...(options.log === undefined ? {} : { log: options.log }) }, notice) : 0;
    },
    async deliver(budget = {}) {
      if (!canNotify()) return undefined;
      const { store: _store, registry: _registry, now: _now, log, ...rest } = options; // eslint-disable-line @typescript-eslint/no-unused-vars -- the rest are the delivery's own options
      return drainWebSink({
        store, registry, now: () => clock().getTime(), ...rest, ...(log === undefined ? {} : { log }),
      }, budget);
    },
  };
}
