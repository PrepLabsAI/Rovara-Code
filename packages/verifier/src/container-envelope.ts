import { homedir } from "node:os";
import { resolve, join } from "node:path";

/** An index digest of the official node image: the same pin serves linux/arm64 and linux/amd64, Docker resolves it to the host's own architecture. */
export const CONTAINED_IMAGE = "node@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9";

export type ContainedRuntimeProfile = Readonly<{
  id: "darwin-arm64-colima-v1" | "linux-arm64-docker-v1" | "linux-x64-docker-v1";
  platform: "darwin" | "linux";
  arch: "arm64" | "x64";
  /** What `docker image inspect` reports for the pulled image on this host (`--platform=linux/<this>` on create). */
  imageArchitecture: "arm64" | "amd64";
  dockerPath: string;
  commandPath: string;
  dockerHost: string;
  socketEndpoint: string;
  image: typeof CONTAINED_IMAGE;
  stateRoot: string;
  /** Absent on the established local profile, which keeps its working-directory anchor. */
  candidateScratchRoot?: string;
  /** Fixed location in the released worker image, not the mounted source checkout. */
  installedRuntimeRoot: string;
  /** Present on EC2 only; the boot script provisions it on the workspace EBS volume. */
  evidenceRoot?: string;
}>;

/** The EC2 worker's fixed Docker host layout; the two Linux architectures differ only in what they say about themselves. */
function linuxDockerProfile(id: "linux-arm64-docker-v1" | "linux-x64-docker-v1", arch: "arm64" | "x64", imageArchitecture: "arm64" | "amd64"): ContainedRuntimeProfile {
  return Object.freeze({
    id,
    platform: "linux",
    arch,
    imageArchitecture,
    dockerPath: "/usr/local/bin/docker",
    commandPath: "/usr/local/bin:/usr/bin:/bin",
    dockerHost: "unix:///var/run/docker.sock",
    socketEndpoint: "unix:///var/run/docker.sock",
    image: CONTAINED_IMAGE,
    stateRoot: "/mnt/agentx-runtime/state",
    candidateScratchRoot: "/mnt/agentx-runtime/candidates",
    installedRuntimeRoot: "/opt/agentx",
    evidenceRoot: "/mnt/agentx-runtime/evidence",
  });
}

/** Selects only code-pinned hosts. No environment variable or candidate field can select a profile. */
export function containedRuntimeProfileForHost(platform: string, arch: string): ContainedRuntimeProfile | undefined {
  if (platform === "darwin" && arch === "arm64") {
    // The person's own Docker socket under their own home folder (the state root below is home-relative too).
    const colimaSocket = `unix://${join(homedir(), ".colima", "default", "docker.sock")}`;
    return Object.freeze({
      id: "darwin-arm64-colima-v1",
      platform,
      arch,
      imageArchitecture: "arm64",
      dockerPath: "/opt/homebrew/bin/docker",
      commandPath: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      dockerHost: colimaSocket,
      socketEndpoint: colimaSocket,
      image: CONTAINED_IMAGE,
      stateRoot: join(homedir(), ".local", "state", "agentx", "contained-candidate-v1"),
      installedRuntimeRoot: resolve(process.cwd()),
    });
  }
  if (platform === "linux" && arch === "arm64") return linuxDockerProfile("linux-arm64-docker-v1", "arm64", "arm64");
  if (platform === "linux" && arch === "x64") return linuxDockerProfile("linux-x64-docker-v1", "x64", "amd64");
  return undefined;
}

/** Whether what `docker image inspect` said about the pulled image is the pinned one for this profile: its digest, linux, and the architecture this host's profile expects. */
export function pinnedImageMatchesProfile(info: { RepoDigests?: string[]; Os?: string; Architecture?: string } | null | undefined, profile: Pick<ContainedRuntimeProfile, "image" | "imageArchitecture">): boolean {
  return info?.RepoDigests?.includes(profile.image) === true && info.Os === "linux" && info.Architecture === profile.imageArchitecture;
}

export const CONTAINED_RUNTIME_PROFILE = containedRuntimeProfileForHost(process.platform, process.arch);
/** Empty only on unsupported hosts; the runtime readiness gate withholds the optional feature there. */
export const CONTAINED_SOCKET = CONTAINED_RUNTIME_PROFILE?.dockerHost ?? "";

export type CreateArgsInput = { name: string; cidfile: string; sourcePath: string; sourceDigest: string; nonce: string; entry: string; exportName?: string; imageArchitecture: ContainedRuntimeProfile["imageArchitecture"] };

function folded(value: string): string { return value.normalize("NFKC").normalize("NFD").toLowerCase().replaceAll("ß", "ss").replaceAll("ς", "σ").normalize("NFC"); }
function reservedSegment(segment: string): boolean {
  const key = folded(segment);
  return key.startsWith(".env") || key === ".git" || key === ".ssh" || key === ".aws" || key === ".docker"
    || key === ".npmrc" || key === ".pypirc" || key === ".netrc" || key === ".git-credentials"
    || key === "credentials" || key === "credentials.json" || key === "credential" || key === "config.json";
}
function safeEntry(entry: string): boolean {
  if (!entry || [...entry].length > 240 || entry.startsWith("/") || entry.includes("\\") || entry !== entry.normalize("NFC")
    || [...entry].some((character) => { const code = character.codePointAt(0)!; return code < 32 || code === 127; })) return false;
  const segments = entry.split("/");
  return entry.endsWith(".mjs") && segments.every((part) => part && part !== "." && part !== ".." && !reservedSegment(part));
}

export function buildCreateArgs(input: CreateArgsInput): string[] {
  const exportName = input.exportName ?? "default";
  if (!/^agentx-contained-[a-f0-9]{20}$/.test(input.name) || !/^[a-f0-9]{64}$/.test(input.sourceDigest) || !/^[a-f0-9]{48}$/.test(input.nonce)
    || !safeEntry(input.entry) || !/^(default|[A-Za-z_$][A-Za-z0-9_$]{0,63})$/.test(exportName) || [input.cidfile, input.sourcePath].some((path) => !path.startsWith("/") || path.includes(","))) {
    throw new Error("invalid fixed-container allocation input");
  }
  const labels = [
    ["agentx.owner", "contained-candidate-v1"],
    ["agentx.nonce", input.nonce],
    ["agentx.source", input.sourceDigest],
  ];
  return [
    "create", "--pull=never", `--platform=linux/${input.imageArchitecture}`, "--name", input.name, "--cidfile", input.cidfile,
    ...labels.flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--user=65532:65532", "--interactive", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--pids-limit=256", "--cpus=2", "--memory=4096m", "--memory-swap=4096m", "--init",
    "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=512m",
    ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS", "NODE_PATH"].flatMap((key) => ["--env", `${key}=`]),
    "--env", `AGENTX_ENTRY=/candidate/${input.entry}`, "--env", `AGENTX_EXPORT=${exportName}`,
    "--mount", `type=bind,src=${input.sourcePath},dst=/candidate,readonly`,
    "--workdir=/candidate", "--entrypoint=node", CONTAINED_IMAGE, "/candidate/.agentx-bootstrap.mjs",
  ];
}

export function isOwnedContainer(labels: unknown, owner: unknown): boolean {
  if (!labels || typeof labels !== "object" || !owner || typeof owner !== "object") return false;
  const actual = labels as Record<string, unknown>;
  const expected = owner as Record<string, unknown>;
  return actual["agentx.owner"] === "contained-candidate-v1"
    && actual["agentx.nonce"] === expected.nonce
    && actual["agentx.source"] === expected.sourceDigest;
}
