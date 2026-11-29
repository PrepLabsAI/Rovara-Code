import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { CONTAINED_IMAGE, buildCreateArgs, containedRuntimeProfileForHost, pinnedImageMatchesProfile } from "../../packages/verifier/src/container-envelope.js";
import { evaluateContainedRuntimePrerequisites } from "../../packages/verifier/src/contained-runtime-readiness.js";

describe("trusted contained runtime profiles", () => {
  it("selects a fixed Linux ARM64 runtime whose Docker paths and storage are shared with the EC2 host", () => {
    const profile = containedRuntimeProfileForHost("linux", "arm64");
    expect(profile).toMatchObject({
      id: "linux-arm64-docker-v1",
      dockerPath: "/usr/local/bin/docker",
      commandPath: "/usr/local/bin:/usr/bin:/bin",
      dockerHost: "unix:///var/run/docker.sock",
      image: CONTAINED_IMAGE,
      stateRoot: "/mnt/agentx-runtime/state",
      candidateScratchRoot: "/mnt/agentx-runtime/candidates",
      evidenceRoot: "/mnt/agentx-runtime/evidence",
      installedRuntimeRoot: "/opt/agentx",
    });
    expect(Object.isFrozen(profile)).toBe(true);
    expect(process.env.DOCKER_HOST === undefined || profile?.dockerHost !== process.env.DOCKER_HOST).toBe(true);
  });

  it("keeps the established local Mac profile and rejects unsupported hosts", () => {
    const mac = containedRuntimeProfileForHost("darwin", "arm64");
    expect(mac).toMatchObject({
      id: "darwin-arm64-colima-v1",
      dockerPath: "/opt/homebrew/bin/docker",
      // The person's own Docker socket, under their own home folder: never another person's.
      dockerHost: `unix://${homedir()}/.colima/default/docker.sock`,
    });
    expect(containedRuntimeProfileForHost("darwin", "x64")).toBeUndefined();
    expect(containedRuntimeProfileForHost("linux", "riscv64")).toBeUndefined();
    expect(containedRuntimeProfileForHost("win32", "x64")).toBeUndefined();
  });

  it("selects the same fixed host layout on Linux x64, and asks Docker for the image of that architecture", () => {
    const x64 = containedRuntimeProfileForHost("linux", "x64");
    const layout = (profile: NonNullable<typeof x64>) => ({ ...profile, id: undefined, arch: undefined, imageArchitecture: undefined });
    expect(x64).toMatchObject({ id: "linux-x64-docker-v1", arch: "x64", imageArchitecture: "amd64", image: CONTAINED_IMAGE });
    expect(layout(x64!)).toEqual(layout(containedRuntimeProfileForHost("linux", "arm64")!));
    const input = { name: "agentx-contained-0123456789abcdefabcd", cidfile: "/tmp/ax/cid", sourcePath: "/tmp/ax/source", entry: "candidate.mjs", sourceDigest: "a".repeat(64), nonce: "a".repeat(48) };
    expect(buildCreateArgs({ ...input, imageArchitecture: "amd64" })).toContain("--platform=linux/amd64");
    expect(buildCreateArgs({ ...input, imageArchitecture: "arm64" })).toContain("--platform=linux/arm64");
  });

  it("is ready on a Linux x64 host exactly as on ARM", () => {
    expect(evaluateContainedRuntimePrerequisites({ profileId: "linux-x64-docker-v1", nodeVersion: "v22.23.2", privatePathsReady: true, pinnedImageReady: true }))
      .toEqual({ status: "ready", profileId: "linux-x64-docker-v1" });
  });

  it("reports missing fixed runtime prerequisites as unavailable", () => {
    expect(evaluateContainedRuntimePrerequisites({
      profileId: "linux-arm64-docker-v1",
      nodeVersion: "v22.23.2",
      privatePathsReady: false,
      pinnedImageReady: true,
    })).toEqual({ status: "unavailable", reason: "private-runtime-paths-unavailable" });
    expect(evaluateContainedRuntimePrerequisites({
      profileId: "linux-arm64-docker-v1",
      nodeVersion: "v22.23.2",
      privatePathsReady: true,
      pinnedImageReady: false,
    })).toEqual({ status: "unavailable", reason: "pinned-contained-image-unavailable" });
    expect(evaluateContainedRuntimePrerequisites({
      profileId: undefined,
      nodeVersion: "v22.23.2",
      privatePathsReady: true,
      pinnedImageReady: true,
    })).toEqual({ status: "unavailable", reason: "unsupported-runtime-host" });
    expect(evaluateContainedRuntimePrerequisites({
      profileId: "linux-arm64-docker-v1",
      nodeVersion: "v22.24.0",
      privatePathsReady: true,
      pinnedImageReady: true,
    })).toEqual({ status: "unavailable", reason: "worker-node-version-mismatch" });
  });

  it("accepts the pulled image only when its architecture is the one the host's profile expects, both ways", () => {
    const inspected = (Architecture: string, extra: object = {}) => ({ RepoDigests: [CONTAINED_IMAGE], Os: "linux", Architecture, ...extra });
    const x64 = containedRuntimeProfileForHost("linux", "x64")!;
    const arm = containedRuntimeProfileForHost("linux", "arm64")!;
    expect(pinnedImageMatchesProfile(inspected("amd64"), x64)).toBe(true);
    expect(pinnedImageMatchesProfile(inspected("arm64"), x64)).toBe(false);
    expect(pinnedImageMatchesProfile(inspected("arm64"), arm)).toBe(true);
    expect(pinnedImageMatchesProfile(inspected("amd64"), arm)).toBe(false);
    expect(pinnedImageMatchesProfile(inspected("amd64", { Os: "windows" }), x64)).toBe(false);
    expect(pinnedImageMatchesProfile(inspected("amd64", { RepoDigests: ["node@sha256:" + "0".repeat(64)] }), x64)).toBe(false);
    expect(pinnedImageMatchesProfile(null, x64)).toBe(false);
  });
});
