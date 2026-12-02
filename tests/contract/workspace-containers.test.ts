import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  containerIdFromProcFiles,
  containersToRemove,
  dockerSocketApi,
  pinEgressGateway,
  pinnedEgressGatewayId,
  resetPinnedEgressGatewayForTest,
  sweepWorkspaceContainers,
  type DockerApi,
  type DockerContainer,
  type DockerNetwork,
} from "../../packages/worker/src/workspace-containers.js";

const SELF = "a".repeat(64);
const DEVCONTAINER = "b".repeat(64);
const DETACHED = "c".repeat(64);
const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolveClose) => server.close(resolveClose))));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const container = (id: string, extra: Partial<DockerContainer> = {}): DockerContainer => ({ id, names: [`/${id.slice(0, 6)}`], labels: {}, state: "running", ...extra });

/** A fake Docker whose containers are `initial`, then whatever `remove` leaves. */
function fakeDocker(initial: DockerContainer[], behaviour: { list?: () => Promise<DockerContainer[]>; remove?: (id: string) => Promise<void> } = {}) {
  let containers = [...initial];
  const removed: string[] = [];
  const docker: DockerApi = {
    listContainers: behaviour.list ?? (async () => [...containers]),
    removeContainer: behaviour.remove ?? (async (id) => { removed.push(id); containers = containers.filter((entry) => entry.id !== id); }),
  };
  return { docker, removed };
}

const inContainer = (docker: DockerApi, extra: Partial<Parameters<typeof sweepWorkspaceContainers>[0]> = {}) => sweepWorkspaceContainers({
  rootPath: "/mnt/workspace",
  scope: "container",
  docker,
  socketMounted: async () => true,
  selfContainerId: async () => SELF,
  log: () => undefined,
  ...extra,
});

describe("removing containers left from the workspace before a push (docker containment)", () => {

  it("finds the worker's own container ID from Docker's bind mounts, or from a cgroup v1 path", () => {
    const mountinfo = [
      "820 700 0:52 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/mnt/workspace/.docker/overlay2/l/X",
      `833 820 259:1 /.docker/containers/${SELF}/resolv.conf /etc/resolv.conf rw,noatime - ext4 /dev/nvme1n1 rw`,
      `834 820 259:1 /.docker/containers/${SELF}/hostname /etc/hostname rw,noatime - ext4 /dev/nvme1n1 rw`,
    ].join("\n");
    expect(containerIdFromProcFiles({ mountinfo, cgroup: "0::/\n" })).toBe(SELF);
    expect(containerIdFromProcFiles({ mountinfo: "", cgroup: `12:pids:/docker/${SELF}\n` })).toBe(SELF);
    expect(containerIdFromProcFiles({ mountinfo: "820 700 0:52 / / rw - overlay overlay rw", cgroup: "0::/\n" })).toBeUndefined();
    // Two different IDs: AgentX cannot tell which is its own.
    expect(containerIdFromProcFiles({ mountinfo: `1 1 1:1 /containers/${SELF}/hosts /etc/hosts rw - ext4 x rw\n1 1 1:1 /containers/${DETACHED}/hosts /x rw - ext4 x rw`, cgroup: "" })).toBeUndefined();
  });

  it("selects every container but the worker's own: the workspace's dev containers and any other, running or not", () => {
    const containers = [
      container(SELF, { names: ["/agentx-worker"] }),
      container(DEVCONTAINER, { labels: { "devcontainer.local_folder": "/mnt/workspace/repo/sample" } }),
      container(DETACHED, { state: "exited", labels: { "agentx.role": "worker" }, names: ["/agentx-worker-2"] }),
    ];
    expect(containersToRemove(containers, { selfId: SELF, rootPath: "/mnt/workspace" })).toEqual([
      { ...containers[1], workspace: true },
      { ...containers[2], workspace: false },
    ]);
  });

  it("removes them, checks again, and reports how many it removed", async () => {
    const { docker, removed } = fakeDocker([
      container(SELF), container(DEVCONTAINER, { labels: { "devcontainer.local_folder": "/mnt/workspace/repo/sample" } }), container(DETACHED),
    ]);
    const log = vi.fn();
    await expect(inContainer(docker, { log })).resolves.toEqual({ removed: 2 });
    expect(removed).toEqual([DEVCONTAINER, DETACHED]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "publish.containers.removed", workspace: 1, other: 1 }));
    await expect(inContainer(docker)).resolves.toEqual({ removed: 0 });
  });

  it("does nothing outside the worker container, and only logs when no Docker socket is mounted", async () => {
    const list = vi.fn(async () => [] as DockerContainer[]);
    const { docker } = fakeDocker([], { list });
    const log = vi.fn();
    await expect(sweepWorkspaceContainers({ rootPath: "/w", scope: "workspace", docker, socketMounted: async () => true, log })).resolves.toEqual({ removed: 0 });
    await expect(inContainer(docker, { socketMounted: async () => false, log })).resolves.toEqual({ removed: 0 });
    expect(list).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "publish.containers.skipped" }));
  });

  it("fails closed when Docker cannot be reached, the worker's own container is unknown or missing, a container cannot be removed, or containers keep coming back", async () => {
    await expect(inContainer(fakeDocker([], { list: async () => { throw new Error("connect ECONNREFUSED"); } }).docker))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/could not reach Docker.*did not push/) as unknown });
    await expect(inContainer(fakeDocker([container(SELF)]).docker, { selfContainerId: async () => undefined }))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/its own container.*did not push/) as unknown });
    await expect(inContainer(fakeDocker([container(DETACHED)]).docker))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/its own container.*did not push/) as unknown });
    await expect(inContainer(fakeDocker([container(SELF), container(DETACHED)], { remove: async () => { throw new Error("permission denied"); } }).docker))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/could not remove the container .*permission denied.*did not push/) as unknown });
    let next = 0;
    const respawning = fakeDocker([], { list: async () => [container(SELF), container(String(next++).padStart(64, "d"))], remove: async () => undefined });
    await expect(inContainer(respawning.docker, { rounds: 3 }))
      .rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/kept finding new containers.*did not push/) as unknown });
  });
});

describe("the Docker API client", () => {
  async function fakeDaemon(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ socketPath: string; requests: string[] }> {
    const directory = await mkdtemp(join(tmpdir(), "dk-"));
    directories.push(directory);
    const socketPath = join(directory, "d.sock");
    const requests: string[] = [];
    const server = createServer((request, response) => { requests.push(`${request.method} ${request.url}`); handler(request, response); });
    servers.push(server);
    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    return { socketPath, requests };
  }

  it("lists every container, stopped ones included, and force-removes one; a container already gone counts as removed", async () => {
    const { socketPath, requests } = await fakeDaemon((request, response) => {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify([{ Id: SELF, Names: ["/agentx-worker"], Labels: null, State: "running" }, { Id: DETACHED, Names: ["/x"], Labels: { a: "b" }, State: "exited" }]));
      } else {
        response.writeHead(request.url?.includes(DETACHED) ? 204 : 404);
        response.end();
      }
    });
    const docker = dockerSocketApi(socketPath);
    await expect(docker.listContainers()).resolves.toEqual([
      { id: SELF, names: ["/agentx-worker"], labels: {}, state: "running" },
      { id: DETACHED, names: ["/x"], labels: { a: "b" }, state: "exited" },
    ]);
    await docker.removeContainer(DETACHED);
    await docker.removeContainer(DEVCONTAINER);
    expect(requests).toEqual(["GET /containers/json?all=1", `DELETE /containers/${DETACHED}?force=1`, `DELETE /containers/${DEVCONTAINER}?force=1`]);
  });

  it("reports a refused removal or an unreadable list as an error", async () => {
    const { socketPath } = await fakeDaemon((request, response) => {
      response.writeHead(request.method === "GET" ? 200 : 500, { "content-type": "application/json" });
      response.end(request.method === "GET" ? "not json" : JSON.stringify({ message: "container is paused" }));
    });
    const docker = dockerSocketApi(socketPath);
    await expect(docker.listContainers()).rejects.toThrow();
    await expect(docker.removeContainer(DETACHED)).rejects.toThrow(/500.*container is paused/);
    await expect(dockerSocketApi(join(tmpdir(), "no-such.sock")).listContainers()).rejects.toThrow();
  });
});


// INFRA-BETA-1202: the sweep before the first read-only step removed the egress gateway, so later steps had no name server (`uv sync` exit 2).
describe("the sandbox egress gateway survives the sweep, and only the real one", () => {
  const GATEWAY = "e".repeat(64);
  const FORGED = "f".repeat(64);
  const INNER = "rovara-snet";
  const OUTER = "rovara-xnet";
  const gatewayEntry = (extra: Partial<DockerContainer> = {}): DockerContainer => ({
    id: GATEWAY, names: ["/rovara-egw"], labels: { "rovara.sandbox-egress": "gateway" }, state: "running", networks: [INNER, OUTER], ...extra,
  });
  const setting = { enabled: true, id: GATEWAY, innerNetwork: INNER, outerNetwork: OUTER };

  /** A fake Docker that also answers the task network's inspect: its members are every running container that lists the network. */
  function gatewayDocker(initial: DockerContainer[], network: Partial<DockerNetwork> = {}) {
    const fake = fakeDocker(initial);
    let current = [...initial];
    const docker: DockerApi = {
      listContainers: async () => [...current],
      removeContainer: async (id) => { fake.removed.push(id); current = current.filter((entry) => entry.id !== id); },
      inspectNetwork: async (name) => ({ internal: true, containerIds: current.filter((entry) => entry.networks?.includes(name) === true).map((entry) => entry.id), ...network }),
    };
    return { docker, removed: fake.removed };
  }
  const sweep = (docker: DockerApi, gateway: Parameters<typeof inContainer>[1] = {}) => inContainer(docker, { egressGateway: setting, ...gateway });

  it("keeps the pinned gateway, removes the task's containers, and lists the gateway as still running afterwards", async () => {
    const { docker, removed } = gatewayDocker([
      container(SELF), gatewayEntry(),
      container(DEVCONTAINER, { labels: { "devcontainer.local_folder": "/mnt/workspace/repo/sample" }, networks: [INNER] }),
      container(DETACHED, { state: "exited" }),
    ]);
    await expect(sweep(docker)).resolves.toEqual({ removed: 2 });
    expect(removed).toEqual([DEVCONTAINER, DETACHED]);
    expect((await docker.listContainers()).map((entry) => entry.id)).toEqual([SELF, GATEWAY]);
    // A second sweep finds nothing to remove and still passes.
    await expect(sweep(docker)).resolves.toEqual({ removed: 0 });
  });

  it("removes a container named like the gateway without the owned label, one with the label but another name, and one with both but another ID", async () => {
    const byName = container(DEVCONTAINER, { names: ["/rovara-egw"], networks: [INNER] });
    const byLabel = container(DETACHED, { labels: { "rovara.sandbox-egress": "gateway" }, names: ["/something-else"], networks: [INNER] });
    const both = container(FORGED, { labels: { "rovara.sandbox-egress": "gateway" }, names: ["/rovara-egw-copy"], networks: [INNER] });
    const { docker, removed } = gatewayDocker([container(SELF), gatewayEntry(), byName, byLabel, both]);
    await expect(sweep(docker)).resolves.toEqual({ removed: 3 });
    expect(removed.sort()).toEqual([DEVCONTAINER, DETACHED, FORGED].sort());
    expect((await docker.listContainers()).map((entry) => entry.id)).toEqual([SELF, GATEWAY]);
  });

  it("does not let a look-alike take the real gateway's place: with the pinned one gone, the look-alike is removed and the sweep fails closed", async () => {
    const lookAlike = container(FORGED, { names: ["/rovara-egw"], labels: { "rovara.sandbox-egress": "gateway" }, networks: [INNER, OUTER] });
    const { docker, removed } = gatewayDocker([container(SELF), lookAlike]);
    await expect(sweep(docker)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/the internet gateway was replaced; restart needed/) as unknown });
    expect(removed).toEqual([FORGED]);
  });

  it("fails closed when the gateway is stopped, on another network set, or the task network is no longer internal or has another member", async () => {
    const failing = async (entries: DockerContainer[], network: Partial<DockerNetwork> = {}) => sweep(gatewayDocker(entries, network).docker);
    const expected = { code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/egress gateway.*did not continue/) as unknown };
    await expect(failing([container(SELF)])).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/internet gateway was replaced; restart needed/) as unknown });
    await expect(failing([container(SELF), gatewayEntry({ state: "exited" })])).rejects.toMatchObject(expected);
    await expect(failing([container(SELF), gatewayEntry({ networks: [INNER] })])).rejects.toMatchObject(expected);
    await expect(failing([container(SELF), gatewayEntry({ networks: [INNER, OUTER, "bridge"] })])).rejects.toMatchObject(expected);
    const unlisted: DockerContainer = { id: GATEWAY, names: ["/rovara-egw"], labels: { "rovara.sandbox-egress": "gateway" }, state: "running" };
    await expect(failing([container(SELF), unlisted])).rejects.toMatchObject(expected);
    // Restricted egress rests on the task network having no route but the gateway: an open (non-internal) network is not acceptable after a sweep.
    await expect(failing([container(SELF), gatewayEntry()], { internal: false })).rejects.toMatchObject(expected);
    await expect(failing([container(SELF), gatewayEntry()], { containerIds: [GATEWAY, FORGED] })).rejects.toMatchObject(expected);
    await expect(sweep({ ...gatewayDocker([container(SELF), gatewayEntry()]).docker, inspectNetwork: async () => { throw new Error("no such network"); } })).rejects.toMatchObject(expected);
    const listed = gatewayDocker([container(SELF), gatewayEntry()]).docker;
    await expect(sweep({ listContainers: () => listed.listContainers(), removeContainer: (id) => listed.removeContainer(id) })).rejects.toMatchObject(expected);
  });

  it("fails closed before removing anything when this worker has no pinned gateway", async () => {
    const { docker, removed } = gatewayDocker([container(SELF), gatewayEntry(), container(DEVCONTAINER)]);
    await expect(sweep(docker, { egressGateway: { enabled: true } })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: expect.stringMatching(/internet gateway was replaced; restart needed/) as unknown });
    expect(removed).toEqual([]);
  });

  it("ignores the gateway label and name on a worker that is not in gateway mode: every container but the worker's own goes", async () => {
    const { docker, removed } = gatewayDocker([container(SELF), gatewayEntry()]);
    await expect(sweep(docker, { egressGateway: { enabled: false, id: GATEWAY } })).resolves.toEqual({ removed: 1 });
    expect(removed).toEqual([GATEWAY]);
  });

  it("keeps the exemption out of containersToRemove unless the ID is the pinned one", () => {
    const entries = [container(SELF), gatewayEntry(), container(FORGED, { names: ["/rovara-egw"], labels: { "rovara.sandbox-egress": "gateway" } })];
    expect(containersToRemove(entries, { selfId: SELF, rootPath: "/mnt/workspace", gatewayId: GATEWAY }).map((entry) => entry.id)).toEqual([FORGED]);
    expect(containersToRemove(entries, { selfId: SELF, rootPath: "/mnt/workspace" }).map((entry) => entry.id)).toEqual([GATEWAY, FORGED]);
  });

  it("pins the gateway at boot only when exactly one container is the gateway, running on exactly its two networks", async () => {
    const pin = (entries: DockerContainer[]) => pinEgressGateway({ docker: fakeDocker(entries).docker, innerNetwork: INNER, outerNetwork: OUTER });
    resetPinnedEgressGatewayForTest();
    await expect(pin([container(SELF), container(DEVCONTAINER, { names: ["/rovara-egw"] })])).resolves.toBe("none");
    expect(pinnedEgressGatewayId()).toBeUndefined();
    await expect(pin([container(SELF), gatewayEntry({ state: "exited" })])).resolves.toBe("none");
    await expect(pin([container(SELF), gatewayEntry({ networks: [INNER] })])).resolves.toBe("none");
    await expect(pin([container(SELF), gatewayEntry(), gatewayEntry({ id: FORGED })])).resolves.toBe("ambiguous");
    expect(pinnedEgressGatewayId()).toBeUndefined();
    await expect(pin([container(SELF), gatewayEntry()])).resolves.toBe("pinned");
    expect(pinnedEgressGatewayId()).toBe(GATEWAY);
    resetPinnedEgressGatewayForTest();
  });

  it("reads a container's networks and a network's internal flag and members from Docker", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dk-"));
    directories.push(directory);
    const socketPath = join(directory, "d.sock");
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(request.url?.startsWith("/networks/") ? JSON.stringify({ Internal: true, Containers: { [GATEWAY]: {} } })
        : JSON.stringify([{ Id: GATEWAY, Names: ["/rovara-egw"], Labels: { "rovara.sandbox-egress": "gateway" }, State: "running", NetworkSettings: { Networks: { [INNER]: {}, [OUTER]: {} } } }]));
    });
    servers.push(server);
    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    const docker = dockerSocketApi(socketPath);
    await expect(docker.listContainers()).resolves.toEqual([gatewayEntry()]);
    await expect(docker.inspectNetwork!(INNER)).resolves.toEqual({ internal: true, containerIds: [GATEWAY] });
  });
});
