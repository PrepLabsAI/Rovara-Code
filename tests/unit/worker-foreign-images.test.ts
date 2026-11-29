// After the move to x86 a kept workspace volume can still hold arm64 images; a worker removes them at start, keeps every image it cannot judge, and never fails its start.
import { describe, expect, it } from "vitest";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import { removeForeignImages } from "../../packages/worker/src/foreign-images.js";

const result = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });

function fakeDocker(images: Record<string, string | undefined>, options: { listFails?: boolean; busy?: string[] } = {}) {
  const removed: string[] = [];
  const docker: DockerCli = {
    async run(args) {
      if (args[0] === "image" && args[1] === "ls") return options.listFails === true ? result(1) : result(0, `${Object.keys(images).join("\n")}\n${Object.keys(images)[0] ?? ""}\n`);
      if (args[0] === "image" && args[1] === "inspect") { const arch = images[args.at(-1)!]; return arch === undefined ? result(1) : result(0, `${arch}\n`); }
      if (args[0] === "image" && args[1] === "rm") { const id = args.at(-1)!; if (options.busy?.includes(id) === true) return result(1); removed.push(id); return result(0, `${id}\n`); }
      throw new Error(`unexpected docker call ${args.join(" ")}`);
    },
  };
  return { docker, removed };
}

describe("a worker on a kept workspace volume after the move to x86", () => {
  it("removes the arm64 images, keeps amd64 images and any whose architecture it cannot read, and counts what went", async () => {
    const { docker, removed } = fakeDocker({ "sha256:arm1": "arm64", "sha256:amd": "amd64", "sha256:unreadable": undefined, "sha256:arm2": "arm64" });
    expect(await removeForeignImages(docker)).toBe(2);
    expect(removed).toEqual(["sha256:arm1", "sha256:arm2"]);
  });

  it("leaves an arm64 image a container still uses (Docker refuses it) and counts only what was removed", async () => {
    const { docker, removed } = fakeDocker({ "sha256:arm1": "arm64", "sha256:arm2": "arm64" }, { busy: ["sha256:arm1"] });
    expect(await removeForeignImages(docker)).toBe(1);
    expect(removed).toEqual(["sha256:arm2"]);
  });

  it("removes nothing when Docker cannot list its images", async () => {
    const { docker, removed } = fakeDocker({ "sha256:arm1": "arm64" }, { listFails: true });
    expect(await removeForeignImages(docker)).toBe(0);
    expect(removed).toEqual([]);
  });
});
