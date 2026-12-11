// The notices that are not about a task, told through the one notifier's web sink over a test's own store (`webTeller`). The product wires the teller per company (`core-engine-root.ts`, `core/upkeep/wiring.ts`,
// `services/notices.ts`); the tests only need the same call over their store.
import type { DocumentStore, OrgId, RealtimePublisher } from "@agentx/contracts";
import { tellSetupBroken } from "../../packages/broker/src/core/setup-agent/broken-notice.js";
import { tellUpkeepPaused } from "../../packages/broker/src/core/upkeep/pause-notice.js";
import { webTeller } from "../../packages/broker/src/core/notifier/index.js";

interface Deps { store: DocumentStore; now?: () => Date; log?: (entry: Record<string, unknown>) => void; realtime?: Pick<RealtimePublisher, "publish"> | undefined; recipients(orgId: OrgId, project: string): Promise<readonly string[]> }

const tellerOf = (deps: Deps, orgId: OrgId) => webTeller({ store: deps.store, orgId, now: () => (deps.now ?? (() => new Date()))().getTime(), canNotify: () => true, realtime: () => deps.realtime, ...(deps.log === undefined ? {} : { log: deps.log }) });

export const tellSetupBrokenIn = (deps: Deps, input: Parameters<typeof tellSetupBroken>[1]) => tellSetupBroken({ ...deps, tell: tellerOf(deps, input.orgId) }, input);
export const tellUpkeepPausedIn = (deps: Deps, input: Parameters<typeof tellUpkeepPaused>[1]) => tellUpkeepPaused({ ...deps, tell: tellerOf(deps, input.orgId) }, input);
