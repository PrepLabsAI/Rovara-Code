// A chat space's link to a project, as the channel link writes it (`ORG#<company>#...` binding row): what a message to an existing task thread reads before it is sent.
import { channelBindingAttributes, orgChannelBindingKey, type ChannelSpaceRef, type DocumentStore, type OrgId } from "@agentx/contracts";

export async function linkSpace(store: Pick<DocumentStore, "put">, orgId: OrgId, ref: ChannelSpaceRef, extra: Record<string, unknown> = {}, projectName = "payments"): Promise<void> {
  await store.put({ item: { ...orgChannelBindingKey(orgId, ref), ...channelBindingAttributes({ channel: ref.channel, tenant: ref.tenant, space: ref.space, projectName, updatedAt: "2026-12-03T12:00:00.000Z" }), ...extra } });
}
