// F7 (X86 train review): an image the person names (--worker-image, --slack-image, or `images` in a deploy answers file) must be linux/amd64: every machine and Fargate task is x86 now.
import { describe, expect, it } from "vitest";
import { assertImageOverridesAreX86, ecrImagePlatform } from "../../packages/cli/src/deploy/image-platform.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `123456789012.dkr.ecr.us-east-1.amazonaws.com/agentx-staging/worker@${DIGEST}`;

/** An ECR that holds one image whose config blob says `config`: the calls it was asked, and the answers a real registry gives. */
function registry(config: unknown, options: { manifest?: unknown; fail?: "batch" | "layer" | "download" } = {}) {
  const calls: string[] = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      calls.push(`${command.constructor.name} ${String(command.input.repositoryName)} ${command.input.registryId as string}`);
      if (command.constructor.name === "BatchGetImageCommand") {
        if (options.fail === "batch") throw new Error("AccessDeniedException");
        return { images: [{ imageManifest: JSON.stringify(options.manifest ?? { config: { digest: `sha256:${"b".repeat(64)}` } }) }] };
      }
      if (options.fail === "layer") throw new Error("LayersNotFoundException");
      return { downloadUrl: "https://layers.example.test/config" };
    },
  };
  const fetchFn = (async () => (options.fail === "download" ? new Response("no", { status: 403 }) : new Response(JSON.stringify(config)))) as unknown as typeof fetch;
  return { calls, platformOf: ecrImagePlatform(() => client as never, fetchFn) };
}

describe("reading an image's platform from the account's own ECR", () => {
  it("reads os/architecture from the config blob the manifest names, in the image's own account, repository and region", async () => {
    const { calls, platformOf } = registry({ os: "linux", architecture: "amd64" });
    expect(await platformOf(IMAGE)).toBe("linux/amd64");
    expect(calls).toEqual(["BatchGetImageCommand agentx-staging/worker 123456789012", "GetDownloadUrlForLayerCommand agentx-staging/worker 123456789012"]);
    expect(await registry({ os: "linux", architecture: "arm64" }).platformOf(IMAGE)).toBe("linux/arm64");
  });

  it("says nothing (never guesses) for an image elsewhere, an index, a failed read or an unreadable blob", async () => {
    expect(await registry({}).platformOf(`public.ecr.aws/x/worker@${DIGEST}`)).toBeUndefined();
    expect(await registry({}, { manifest: { manifests: [] } }).platformOf(IMAGE)).toBeUndefined();
    for (const fail of ["batch", "layer", "download"] as const) expect(await registry({ os: "linux", architecture: "amd64" }, { fail }).platformOf(IMAGE), fail).toBeUndefined();
    expect(await registry({ os: 1 }).platformOf(IMAGE)).toBeUndefined();
  });
});

describe("an image override that is not linux/amd64 is refused before anything deploys", () => {
  it("passes linux/amd64 and no override at all, and names the image and the fix for anything else", async () => {
    await expect(assertImageOverridesAreX86(undefined, async () => "linux/arm64")).resolves.toBeUndefined();
    await expect(assertImageOverridesAreX86({ worker: IMAGE, slack: IMAGE }, async () => "linux/amd64")).resolves.toBeUndefined();
    await expect(assertImageOverridesAreX86({ worker: IMAGE }, async () => "linux/arm64")).rejects.toThrow(/the worker image override is linux\/arm64, not linux\/amd64.*--worker-image.*leave the override out.*Nothing was deployed/s);
    await expect(assertImageOverridesAreX86({ slack: IMAGE }, async () => undefined)).rejects.toThrow(/the slack image override is of a platform the registry did not say/);
    await expect(assertImageOverridesAreX86({ worker: IMAGE, gateway: IMAGE }, async (image) => (image === IMAGE ? "linux/amd64" : undefined))).resolves.toBeUndefined();
  });
});
