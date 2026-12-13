// CONNECTORS F3 (design 3.9): the data of the company's Connections screen, one card per registered source, from the manifest and the live status. Each source's status comes from an adapter: the generic store for a new source (Jira), and a
// thin reader over its own rows for Linear and Slack (no data move). A status that cannot be read is `unavailable` with fixed words, never a guess; one source failing does not hide the others.
import { connectionCardOf, type ConnectionCard, type ConnectionReader, type ConnectionStatus } from "@agentx/contracts";
import type { SourceRegistry } from "./registry.js";

export const CONNECTION_STATUS_UNAVAILABLE = "This connection's status could not be read just now. Try again in a moment.";

export type ConnectionStatusReader = (companyId: string) => Promise<ConnectionStatus | undefined>;

export async function connectionCards(input: {
  registry: SourceRegistry; companyId: string; reader: ConnectionReader;
  /** By source id. A source with no reader is shown as not connected. */
  statusOf: Readonly<Record<string, ConnectionStatusReader | undefined>>;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}): Promise<ConnectionCard[]> {
  return Promise.all(input.registry.all().map(async ({ manifest }) => {
    const read = input.statusOf[manifest.id];
    if (read === undefined) return connectionCardOf(manifest, undefined, input.reader);
    try {
      return connectionCardOf(manifest, await read(input.companyId), input.reader);
    } catch {
      input.log?.({ event: "source.status_unreadable", companyId: input.companyId, connector: manifest.id });
      return connectionCardOf(manifest, { state: "unavailable", notice: CONNECTION_STATUS_UNAVAILABLE }, input.reader);
    }
  }));
}
