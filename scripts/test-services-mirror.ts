// DEC 254zm: copy the hosted test-service starter images (the five databases and, once its digest is pinned, Rovara local AWS) into this install's own ECR repositories BY DIGEST, and check the copies. The controller runs it; it makes no AWS call itself.
//
//   1. Log crane in to the registry with the staging guard (the password goes through a pipe, never a file or the log):
//        ~/.local/share/rovara-tools/staging-aws.sh ecr get-login-password | crane auth login <account>.dkr.ecr.<region>.amazonaws.com -u AWS --password-stdin
//   2. See what will be copied (no network):   npx tsx scripts/test-services-mirror.ts --registry <registry> --env <environment>
//   3. Copy:                                     npx tsx scripts/test-services-mirror.ts --registry <registry> --env <environment> --copy
//      Each copy is `crane copy <source>@sha256:<pinned> <registry>/<repository>:<version>-<first 12 of the digest>` (the source is docker.io/library/<image> for a database): crane copies the multi-platform index and every platform image
//      byte for byte, so the copy's index digest IS the pinned digest. The tag is a label (immutable, unique per digest); the digest is the identity.
//   4. Check (the gate before `agentx config set testServices.images mirrored`):
//        npx tsx scripts/test-services-mirror.ts --registry <registry> --env <environment> --verify
//      For every starter: the copy answers by the pinned digest, its tag points at that same digest, and its index lists linux/amd64 (every Rovara machine is x86), which answers by its own digest in
//      the copy. Exit 0 only when every starter passes. Run --copy once per environment (the tags are immutable); if a copy stopped midway, --verify names what is missing.
//   4b. Rovara local AWS has NO public source (owner 2026-12-13: private ECR only). It is BUILT into the first account's own repository (infra/lib/local-aws-image-build.ts), and this script copies that same image by digest into
//       another account's repository: log crane in to BOTH registries, then add `--only rovara-local-aws --from-registry <the registry it was built in>` to step 3 (`--copy`). Steps 2 and 4 take `--only rovara-local-aws`
//       alone (the account the image was built in needs no copy: `--verify` checks it). Its repository is made by the runtime stack (the same in every account), so deploy that first.
//   5. Log out: crane auth logout <registry>
//
// The repositories, names, tags and digests come from @agentx/contracts (test-service-mirror.ts over owner-starter-images.ts), the same functions the infrastructure and the worker's boot stage use.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { testServiceMirrorRepositories, type OwnerStarterImage, type TestServiceMirrorRepository, ECR_REGISTRY_PATTERN } from "../packages/contracts/src/index.js";

export interface MirrorStep {
  requested: string;
  /** Where the copy comes from. For Rovara local AWS (no public source: it is built into a private registry) it is the other account's repository `--from-registry` names, else the image's own NAME, which is never pulled (`copyable` is false). */
  source: string;
  /** False for an image that has no source to copy from in this run; absent means it can be copied. */
  copyable?: false;
  /** Where the copy is pushed: by its label tag. */
  target: string;
  /** How the copy is pulled and checked: by the pinned digest. */
  pinned: string;
  digest: string;
}

/** What `--copy` does, one step per starter image. Throws on a registry or environment that is not one. */
export function mirrorPlan(registry: string, env: string, fromRegistry?: string, starters?: readonly OwnerStarterImage[]): MirrorStep[] {
  if (!ECR_REGISTRY_PATTERN.test(registry)) throw new Error("--registry must be <account>.dkr.ecr.<region>.amazonaws.com");
  if (fromRegistry !== undefined && (!ECR_REGISTRY_PATTERN.test(fromRegistry) || fromRegistry === registry)) throw new Error("--from-registry must be another ECR registry: <account>.dkr.ecr.<region>.amazonaws.com");
  return testServiceMirrorRepositories(env, starters).map((repository: TestServiceMirrorRepository) => ({
    requested: repository.starter.requested,
    // Rovara local AWS is never public: its only source is another account's private registry, by the same repository name and the same digest.
    source: repository.starter.family === "local-aws" && fromRegistry !== undefined ? `${fromRegistry}/${repository.repositoryName}@sha256:${repository.digest}` : repository.starter.reference,
    ...(repository.starter.family === "local-aws" && fromRegistry === undefined ? { copyable: false as const } : {}),
    target: `${registry}/${repository.repositoryName}:${repository.tag}`,
    pinned: `${registry}/${repository.repositoryName}@sha256:${repository.digest}`,
    digest: `sha256:${repository.digest}`,
  }));
}

/** The registry calls `--verify` needs, so a test can answer them. */
export interface MirrorRegistry {
  /** `crane digest <reference>`: the digest the registry answers for it, or throws. */
  digest(reference: string): string;
  /** `crane manifest <reference>`: the manifest text, or throws. */
  manifest(reference: string): string;
}

/** One line per starter, and whether every copy passed. */
export function verifyMirror(steps: readonly MirrorStep[], registry: MirrorRegistry): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  for (const step of steps) {
    const problems: string[] = [];
    try {
      if (registry.digest(step.pinned).trim() !== step.digest) problems.push("the copy does not answer by the pinned digest");
    } catch { problems.push("no copy by the pinned digest"); }
    try {
      if (registry.digest(step.target).trim() !== step.digest) problems.push("the tag points at another digest");
    } catch { problems.push("no copy by its tag"); }
    try {
      const index = JSON.parse(registry.manifest(step.pinned)) as { manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string } }> };
      const repository = step.pinned.slice(0, step.pinned.indexOf("@"));
      for (const platform of ["linux/amd64"]) {
        const child = (index.manifests ?? []).find((entry) => `${entry.platform?.os ?? ""}/${entry.platform?.architecture ?? ""}` === platform);
        if (child === undefined || typeof child.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(child.digest)) { problems.push(`the copy's index does not list ${platform}`); continue; }
        // The platform image itself must be in the copy (a partial copy would pass the index check and fail at the worker's pull).
        try {
          if (registry.digest(`${repository}@${child.digest}`).trim() !== child.digest) problems.push(`the ${platform} image is not in the copy`);
        } catch { problems.push(`the ${platform} image is not in the copy`); }
      }
    } catch { problems.push("the copy's index could not be read"); }
    if (problems.length > 0) ok = false;
    lines.push(`${problems.length === 0 ? "OK  " : "FAIL"} ${step.requested} ${step.pinned}${problems.length === 0 ? "" : `: ${problems.join("; ")}`}`);
  }
  return { ok, lines };
}

/**
 * The release's own check (B1, owner 2026-12-12): the registry questions `verifyMirror` asks, answered by ECR through the AWS CLI (read only: DescribeImages and BatchGetImage on the five repositories) instead of crane, which the
 * release build does not have. `aws` returns the command's text and throws when it fails (an image that is not there, or a role that may not read it: both read as "not in the copy").
 */
export function ecrMirrorRegistry(aws: (args: readonly string[]) => string): MirrorRegistry {
  const imageIds = (reference: string): string[] => {
    const at = reference.indexOf("@");
    const [repository, id] = at >= 0 ? [reference.slice(reference.indexOf("/") + 1, at), `imageDigest=${reference.slice(at + 1)}`] : [reference.slice(reference.indexOf("/") + 1, reference.lastIndexOf(":")), `imageTag=${reference.slice(reference.lastIndexOf(":") + 1)}`];
    return [repository, id];
  };
  return {
    digest: (reference) => { const [repository, id] = imageIds(reference); return aws(["ecr", "describe-images", "--repository-name", repository!, "--image-ids", id!, "--query", "imageDetails[0].imageDigest", "--output", "text"]); },
    manifest: (reference) => { const [repository, id] = imageIds(reference); return aws(["ecr", "batch-get-image", "--repository-name", repository!, "--image-ids", id!, "--query", "images[0].imageManifest", "--output", "text"]); },
  };
}

/** Throws, naming every missing copy, unless every starter copy of `env` are in `registry`: a release that switches an install to `mirrored` must never leave test services failing at boot. */
export function assertMirrorPresent(registry: string, env: string, mirror: MirrorRegistry): void {
  const result = verifyMirror(mirrorPlan(registry, env), mirror);
  if (!result.ok) throw new Error(`TestServiceImages would switch to mirrored, but the starter image copies are not all in this account's registry, so nothing was deployed:\n${result.lines.join("\n")}\nCopy them once (scripts/test-services-mirror.ts --copy, then --verify), then run the release again. FAIL lines can also mean the release role may not read the five repositories (ecr:DescribeImages, ecr:BatchGetImage).`);
}

/** Said before any copy when a starter has no source in this run, so a half-copied set is never the result of a missing flag. */
const noSourceSentence = (step: MirrorStep): string => `${step.requested} has no public source: it is built into a private registry (infra/lib/local-aws-image-build.ts). Add --from-registry <the registry it was built in> to copy it into this one, or copy it alone with --only.`;

function argsOf(argv: readonly string[]): { registry: string; env: string; mode: "plan" | "copy" | "verify"; only?: string; fromRegistry?: string } {
  const value = (name: string): string => {
    const at = argv.indexOf(name);
    const found = at < 0 ? undefined : argv[at + 1];
    if (found === undefined || found.startsWith("--")) throw new Error(`${name} is required`);
    return found;
  };
  const copy = argv.includes("--copy");
  const verify = argv.includes("--verify");
  if (copy && verify) throw new Error("--copy and --verify are separate runs");
  // `--only <image>`: the starters whose name starts with it (`rovara-local-aws`, `postgres`), for an image added after the others were copied.
  const only = argv.includes("--only") ? value("--only") : undefined;
  // `--from-registry <registry>`: where an image with no public source (Rovara local AWS) is copied from, another account's registry.
  const fromRegistry = argv.includes("--from-registry") ? value("--from-registry") : undefined;
  return { registry: value("--registry"), env: value("--env"), mode: copy ? "copy" : verify ? "verify" : "plan", ...(only === undefined ? {} : { only }), ...(fromRegistry === undefined ? {} : { fromRegistry }) };
}

export function main(argv: readonly string[]): number {
  let args;
  let steps: MirrorStep[];
  try {
    args = argsOf(argv);
    const only = args.only;
    steps = mirrorPlan(args.registry, args.env, args.fromRegistry).filter((step) => only === undefined || step.requested.startsWith(only));
    if (steps.length === 0) throw new Error("--only names no starter image");
  } catch (error) {
    console.error(`test-services-mirror: ${error instanceof Error ? error.message : "bad arguments"}`);
    return 2;
  }
  return runMode(args.mode, steps);
}

/** What the chosen mode does with the steps: print them (plan), copy them (copy), or check the copies (verify). Returns the exit code. */
function runMode(mode: "plan" | "copy" | "verify", steps: readonly MirrorStep[]): number {
  const crane = process.env["CRANE"] ?? "crane";
  const run = (...craneArgs: string[]): string => execFileSync(crane, craneArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 600_000 });
  if (mode === "plan") {
    for (const step of steps) console.log(`${step.requested}: ${step.copyable === false ? "(built into the registry, no copy source)" : step.source} -> ${step.target} (pulled as ${step.pinned})`);
    return 0;
  }
  if (mode === "copy") {
    const sourceless = steps.find((step) => step.copyable === false);
    if (sourceless !== undefined) { console.error(noSourceSentence(sourceless)); return 2; }
    for (const step of steps) {
      console.log(`copying ${step.requested} -> ${step.target}`);
      run("copy", step.source, step.target);
    }
    console.log("copied; now run --verify");
    return 0;
  }
  const result = verifyMirror(steps, { digest: (reference) => run("digest", reference), manifest: (reference) => run("manifest", reference) });
  for (const line of result.lines) console.log(line);
  console.log(result.ok ? "VERIFIED: every copy answers by its pinned digest" : "NOT VERIFIED: do not set testServices.images to mirrored");
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
