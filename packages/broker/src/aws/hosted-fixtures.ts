// The fixture store and the fake drafter of one hosted company: where `AwsBrokerDependencies`' test environment gets its `fixtureStore`, the worker's `fixture-set` callback and the fake cards get the whole store, and the
// task start and Get ready get the drafter. One place, so every caller sees the same store (the state table's rows, the install's object storage, the project's own deny list).
//   - The pages the drafter reads go through the broker's own guarded outside fetch (`checkEndpointUrl`: https, a public DNS name, every address public; the connection is pinned to the checked addresses; a redirect is
//     returned, never followed, and the drafter re-checks each hop against the service's allow-list).
//   - The model is the install's answers model for THIS company (the company's own AI source, billed like any Rovara answer). Without one nothing is drafted.
import type { AdapterRegistry, DocumentStore, OrgId } from "@agentx/contracts";
import { checkEndpointUrl, dnsResolveHost } from "../connections/endpoint-check.js";
import { lookupFetch, pinnedLookup } from "../connections/pinned-endpoint.js";
import type { AnswerModel } from "../core/answers/ports.js";
import { documentFixtureIndex } from "../core/test-env/fixture-index-document.js";
import { answerModelDraftPort, type GuardedFetch } from "../core/test-env/fixture-autodraft.js";
import { createFixtureDrafting, type FixtureDrafting } from "../core/test-env/fixture-drafting.js";
import { readApprovedTestEnvironment } from "../core/test-env/environment.js";
import { hostedFixtures, type HostedFixtures } from "../core/test-env/fixture-store-hosted.js";

type Registry = Pick<AdapterRegistry, "require">;


export function hostedFixturesFor(registry: Registry, env: NodeJS.ProcessEnv, now: () => Date): HostedFixtures {
  const store = registry.require("storage");
  return hostedFixtures({ store, objectStorage: registry.require("object-storage"), testEnv: { store, now: () => now().getTime(), env }, now });
}

/** One GET through the guarded egress. The caller owns the address's allow-list; this only keeps the connection to public addresses and never follows a redirect. */
export const guardedOutsideFetch: GuardedFetch = async (address, signal) => {
  const checked = await checkEndpointUrl(address, dnsResolveHost);
  return lookupFetch(pinnedLookup(checked.addresses), { origin: checked.url.origin, returnRedirects: true })(address, { method: "GET", signal, headers: { accept: "text/html,application/json,application/yaml;q=0.9,*/*;q=0.5" } });
};

export function hostedFixtureDrafting(input: { registry: AdapterRegistry; companyId: OrgId; env: NodeJS.ProcessEnv; now: () => Date; log: (entry: Record<string, unknown>) => void; answersModel: ((companyId: OrgId) => AnswerModel | undefined) | undefined }): FixtureDrafting {
  const store: DocumentStore = input.registry.require("storage");
  return createFixtureDrafting({
    orgId: input.companyId, store, codeHosts: input.registry, env: input.env, now: () => input.now().getTime(), log: input.log,
    drafter: (project) => {
      const model = input.answersModel?.(input.companyId);
      if (model === undefined) return undefined;
      const fixtures = hostedFixturesFor(input.registry, input.env, input.now);
      return {
        store, fixtures: fixtures.fixtureStore, index: documentFixtureIndex(store), model: answerModelDraftPort(model, { companyId: input.companyId, project, personId: "rovara-fixtures" }), guardedFetch: guardedOutsideFetch,
        deny: async (orgId, name) => (await readDeny(input.registry, input.env, input.now, orgId, name)), now: () => input.now().getTime(), log: input.log,
      };
    },
  });
}

async function readDeny(registry: Registry, env: NodeJS.ProcessEnv, now: () => Date, orgId: string, project: string) {
  const found = await readApprovedTestEnvironment({ store: registry.require("storage"), now: () => now().getTime(), env }, orgId as OrgId, project);
  return found?.environment.prodDeny ?? { accountIds: [], hosts: [], arnPrefixes: [] };
}
