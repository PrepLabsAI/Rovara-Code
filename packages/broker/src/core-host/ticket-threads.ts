// CONNECTORS J5 (seams for the one action door): the door judges a chat press by three questions put to a chat seam: is this tenant the company's (`companyOf`), is there an adapter for the channel (`adapterFor`), and which member is this account
// (`personOf`). A ticket source (Linear, Jira) answers them from its own connection and the company's account links, so a press from a ticket comment is judged by exactly the rules a Slack press is. This wraps a chat seam for the DOOR ONLY: the
// notifier, the digests and every other reader keep the plain seam, so no notice is ever sent to a ticket as if it were a chat.
import type { ChannelAdapter, OrgId } from "@agentx/contracts";
import type { ChatThreads } from "./chat-threads.js";

export interface TicketChannelSeam {
  /** The company a tenant (a workspace, a site) is bound to. */
  companyOf(tenant: string): Promise<OrgId | undefined>;
  /** The member this account is in this company, read live, or undefined. A ticket account has no sign-in membership: `via` is always the account link. */
  personOf(companyId: OrgId, userId: string, tenant: string): Promise<{ personId: string } | undefined>;
}

/** What `adapterFor` answers for a ticket channel: a place that exists for the door's check and delivers nothing (the door never sends through it). */
const NO_DELIVERY: ChannelAdapter = new Proxy({} as ChannelAdapter, { get: () => { throw new Error("a ticket channel has no chat adapter to deliver through"); } });

export function withTicketChannels(threads: ChatThreads | undefined, tickets: Readonly<Record<string, TicketChannelSeam>> | undefined): ChatThreads | undefined {
  if (threads === undefined || tickets === undefined || Object.keys(tickets).length === 0) return threads;
  const seam = (channel: string): TicketChannelSeam | undefined => (Object.hasOwn(tickets, channel) ? tickets[channel] : undefined);
  return {
    ...threads,
    companyOf: async (where) => seam(where.channel)?.companyOf(where.tenant) ?? (seam(where.channel) === undefined ? threads.companyOf(where) : undefined),
    adapterFor: (companyId, channel) => (seam(channel) === undefined ? threads.adapterFor(companyId, channel) : NO_DELIVERY),
    personOf: async (companyId, actor) => {
      const own = seam(actor.channel);
      if (own === undefined) return threads.personOf?.(companyId, actor);
      const found = await own.personOf(companyId, actor.userId, actor.tenant);
      // `signin`: no link fence (the fence is Slack's own channel-link row); the link is read live at every press.
      return found === undefined ? undefined : { personId: found.personId, via: "signin" as const };
    },
  };
}
