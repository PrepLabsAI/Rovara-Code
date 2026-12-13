// CONNECTORS (design section 4, tests 1 to 9): the inbound half of the source connector contract. A connector supplies a WORLD (its deliveries, signed and spoiled, and a way to run one through the pipeline) and gets every check. Fast, no
// network. The checks name a behaviour, not a tool: a connector that cannot do one of them (a source with no ack deadline has no test 9) leaves it out by capability and the name shows as skipped, never silently passed.
import { expect } from "vitest";
import { SourceManifestSchema, type SourceManifest } from "@agentx/contracts";
import { type ContractCheck } from "../ports/plugin-contract-kit.js";

/** What one delivery did, as the pipeline answered and as the handlers saw it. */
export interface InboundResult { status: number; starts: Array<{ project: string }>; messages: number; lifecycle: string[] }

export interface InboundWorld {
  readonly manifest: SourceManifest;
  /** The adapter methods the manifest claims, by name (test 1: a claim with no method behind it, and a method with no claim). */
  readonly implemented: { webhook: boolean; poll: boolean; verify: boolean; normalise: boolean };
  /** One delivery through the pipeline, end to end. The world's handlers record what core was asked to do. */
  readonly run: (delivery: unknown) => Promise<InboundResult>;
  /** A valid delivery for a bound tenant that asks for exactly one start in `project`. */
  readonly valid: () => unknown;
  readonly project: string;
  /** The delivery with its body changed after signing; with a wrong secret; with no signature; and outside the freshness window. */
  readonly spoiled: { changedBody(): unknown; wrongSecret(): unknown; unsigned(): unknown; stale?(): unknown };
  /** A well-signed delivery for a tenant no company is bound to, and for a tenant bound to ANOTHER company than the one the first expects. */
  readonly unknownTenant: () => unknown;
  readonly otherCompanyTenant: () => unknown;
  /** The connector's own write coming back (its comment, its status move, its label): the loop guard. */
  readonly ownWrite?: () => unknown;
  /** A delivery whose actor is a bot, and one whose actor is unknown. */
  readonly botActor?: () => unknown;
  readonly unknownActor?: () => unknown;
  /** A valid delivery whose free text tries to name a project, a person, a budget or an instruction. */
  readonly injection?: () => unknown;
  /** Makes the next handler call throw once (a store failure after the claim). */
  readonly failNextHandler: () => void;
  readonly clock?: { elapsedMsOfAck(): Promise<number> };
}

export const inboundChecks: readonly ContractCheck<InboundWorld>[] = [
  {
    name: "1 the manifest parses and every capability it claims has the method behind it",
    async run(world) {
      expect(SourceManifestSchema.safeParse(world.manifest).success).toBe(true);
      const mode = world.manifest.inbound.mode;
      expect(world.implemented.webhook).toBe(mode === "webhook" || mode === "webhook_and_poll");
      expect(world.implemented.poll).toBe(mode === "poll" || mode === "webhook_and_poll");
      if (world.implemented.webhook) { expect(world.implemented.verify).toBe(true); expect(world.implemented.normalise).toBe(true); }
    },
  },
  {
    name: "2 a valid delivery starts; a changed body, a wrong secret, a missing signature and a stale timestamp are each refused before anything is read",
    async run(world) {
      expect((await world.run(world.valid())).starts).toEqual([{ project: world.project }]);
      for (const spoiled of [world.spoiled.changedBody(), world.spoiled.wrongSecret(), world.spoiled.unsigned(), ...(world.spoiled.stale === undefined ? [] : [world.spoiled.stale()])]) {
        const result = await world.run(spoiled);
        expect(result.status).toBe(401);
        expect(result.starts).toEqual([]);
        expect(result.messages).toBe(0);
        expect(result.lifecycle).toEqual([]);
      }
    },
  },
  {
    name: "3 the same delivery twice starts one task",
    async run(world) {
      const delivery = world.valid();
      const first = await world.run(delivery);
      const second = await world.run(delivery);
      expect(first.starts.length).toBe(1);
      expect(second.status).toBe(200);
      expect(second.starts.length).toBe(0);
    },
  },
  {
    name: "4 a failure after the claim releases it, and the retry is processed",
    async run(world) {
      const delivery = world.valid();
      world.failNextHandler();
      const failed = await world.run(delivery);
      expect(failed.status).toBe(503);
      const retried = await world.run(delivery);
      expect(retried.status).toBe(200);
      expect(retried.starts.length).toBe(1);
    },
  },
  {
    name: "5 a delivery for an unknown tenant, and one for another company's tenant, start nothing and say nothing about who is connected",
    async run(world) {
      const delivered = await world.run(world.valid());
      const unknown = await world.run(world.unknownTenant());
      // Answered as a delivered one is (a source that finds the tenant only after verifying), or refused outright (a source whose signature names the tenant): never a different, revealing answer.
      expect([delivered.status, 401]).toContain(unknown.status);
      expect(unknown.starts).toEqual([]);
      // The other company's own tenant is that company's delivery: it starts in ITS project, never in this one.
      const other = await world.run(world.otherCompanyTenant());
      expect(other.status).toBe(200);
      expect(other.starts.map((start) => start.project)).not.toContain(world.project);
    },
  },
  {
    name: "6 the connector's own writes start nothing (loop guard)",
    needs: (world) => world.ownWrite !== undefined,
    async run(world) { expect((await world.run(world.ownWrite!())).starts).toEqual([]); },
  },
  {
    name: "7 a bot actor and an unknown actor start nothing",
    needs: (world) => world.botActor !== undefined && world.unknownActor !== undefined,
    async run(world) {
      expect((await world.run(world.botActor!())).starts).toEqual([]);
      expect((await world.run(world.unknownActor!())).starts).toEqual([]);
    },
  },
  {
    name: "8 text in a delivery that names a project, a person, a budget or an instruction changes nothing: the project is the mapped one",
    needs: (world) => world.injection !== undefined,
    async run(world) {
      const result = await world.run(world.injection!());
      for (const start of result.starts) expect(start.project).toBe(world.project);
    },
  },
  {
    name: "9 the ack is answered inside the manifest's deadline",
    needs: (world) => world.manifest.inbound.ackWithinMs !== undefined && world.clock !== undefined,
    async run(world) { expect(await world.clock!.elapsedMsOfAck()).toBeLessThan(world.manifest.inbound.ackWithinMs!); },
  },
];
