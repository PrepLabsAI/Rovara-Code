// The reachable-models service as the serving process mounts it (C-DISCOVER): the store, the per-company adapters, the signed-token verifier and the route in one place, and the notice a refused call sends (model-denied.ts).
// Only where the install holds company keys and the records table is configured; the credentials used are the company's own, opened only for the company in the signed token.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ByoBedrock } from "./agent-ai.js";
import type { Dynamo } from "./dynamo.js";
import type { LearningKeySource } from "./learning-route.js";
import type { ModelDenied } from "./model-denied.js";
import type { SnapshotPriceSource } from "./price-index.js";
import { markDenied, type RefreshOptions } from "./reachable-models-refresh.js";
import { createReachableModelsHandler, REACHABLE_MODELS_TOKEN_KIND } from "./reachable-models-route.js";
import { DynamoReachableStore } from "./reachable-models-store.js";
import { reachableAdapters } from "./reachable-models-wiring.js";
import { createJwksReader, StaticInstallRegistry, type Install } from "./installs.js";
import { createSignedTokenVerifier } from "./token.js";

export interface ReachableServiceInput {
  keys: LearningKeySource | undefined; records: string | undefined; db: Dynamo; prices: SnapshotPriceSource; now: () => number; install: Install;
  fetchFn: typeof fetch; byo?: Pick<ByoBedrock, "connection" | "sessions">; log: (event: { event: string } & Record<string, string | number | boolean>) => void;
}
export function reachableService(input: ReachableServiceInput): { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>; denied: ModelDenied } | undefined {
  if (input.keys === undefined || input.records === undefined) return undefined;
  const options: RefreshOptions = {
    store: new DynamoReachableStore(input.db, input.records), now: input.now, log: input.log,
    adapters: reachableAdapters({ keys: input.keys, prices: input.prices, now: input.now, fetchFn: input.fetchFn, ...(input.byo === undefined ? {} : { byo: input.byo }) }),
  };
  const verify = createSignedTokenVerifier({ registry: new StaticInstallRegistry([input.install]), readJwks: createJwksReader(input.fetchFn), now: input.now }, REACHABLE_MODELS_TOKEN_KIND);
  // A refused call marks its model in the company's snapshot (fire and forget: it never changes the call, and a failure here is nothing).
  return { handler: createReachableModelsHandler({ ...options, verify }), denied: (iss, cid, source, model, why) => { void markDenied(options, iss, cid, source, model, why).catch(() => undefined); } };
}
