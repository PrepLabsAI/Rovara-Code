// The fixture store on a hosted install: the index in the control-plane state table (`documentFixtureIndex`), the sets in the install's object storage (`fixtureObjectPortOf`, signed reads from `fixturePresignOf`),
// and the production deny list of a PROJECT from its approved test environment (`prodDeny`; a project with no approved environment has an empty list, and a list that cannot be read is an error, never an empty one).
// One function makes both views of the same store: `fixtureStore` (the whole store, for the callback and the decision cards) and `factory` (the narrow read view `TestEnvDeps.fixtureStore` takes).
import type { DocumentStore, ObjectStorage, OrgId, TestEnvProdDeny } from "@agentx/contracts";
import { documentFixtureIndex } from "./fixture-index-document.js";
import { fixtureObjectPortOf, fixturePresignOf } from "./fixture-store-aws.js";
import { createFixtureStore, type FixtureObjectPort, type FixtureStore } from "./fixture-store.js";
import type { FixtureStoreFactory } from "./fixture-lookup.js";
import type { TestEnvDeps } from "./deps.js";
import { readApprovedTestEnvironment } from "./environment.js";
import { testServicesEnabled } from "./test-services-switch.js";

const EMPTY_DENY: TestEnvProdDeny = { accountIds: [], hosts: [], arnPrefixes: [] };

export interface HostedFixtures {
  /** The whole store, with the project's own deny list. */
  fixtureStore: FixtureStore;
  /** What `TestEnvDeps.fixtureStore` takes: the store with the deny list the CALLER knows. */
  factory: FixtureStoreFactory;
}

export interface HostedFixtureInputs {
  store: DocumentStore;
  /** The object store the sets live in. A port can be given directly (a test); otherwise it is built from `objectStorage`. */
  objects?: FixtureObjectPort | undefined;
  objectStorage?: ObjectStorage | undefined;
  /** The test environment's deps, to read a project's approved environment (its production list). */
  testEnv: Pick<TestEnvDeps, "store" | "now" | "env">;
  now?: (() => Date) | undefined;
}

export function hostedFixtures(input: HostedFixtureInputs): HostedFixtures {
  const objects = input.objects ?? (input.objectStorage === undefined ? undefined : fixtureObjectPortOf(input.objectStorage, { presign: fixturePresignOf(input.objectStorage) }));
  if (objects === undefined) throw new Error("the fixture store needs an object store");
  const index = documentFixtureIndex(input.store);
  const enabled = (): boolean => testServicesEnabled(input.testEnv.env);
  const projectDeny = async (orgId: string, project: string): Promise<TestEnvProdDeny> => (await readApprovedTestEnvironment(input.testEnv, orgId as OrgId, project))?.environment.prodDeny ?? EMPTY_DENY;
  const make = (denyFor: Parameters<FixtureStoreFactory>[0]): FixtureStore => createFixtureStore({ enabled, objects, index, denyFor, ...(input.now === undefined ? {} : { now: input.now }) });
  return { fixtureStore: make(projectDeny), factory: make };
}
