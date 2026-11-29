import { BatchGetImageCommand, ECRClient, GetDownloadUrlForLayerCommand } from "@aws-sdk/client-ecr";
import { agentXError } from "@agentx/contracts";

/** What an image override's platform is read with: `os/architecture` (`linux/amd64`), or undefined when the registry did not say. */
export type ImagePlatformReader = (image: string) => Promise<string | undefined>;

/** The reader a command uses: the one it was given (a test's), or the account's own ECR. */
export const imagePlatformReaderOf = (given: ImagePlatformReader | undefined): ImagePlatformReader => given ?? ecrImagePlatform();

/** The one platform a Rovara machine runs: every machine, Fargate task and CodeBuild project is x86 (X86 design). */
export const REQUIRED_IMAGE_PLATFORM = "linux/amd64";

const ECR_IMAGE = /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?\/([a-z0-9][a-z0-9._/-]*)@(sha256:[0-9a-f]{64})$/;

/**
 * Reads an image's platform from the account's own ECR (an override must be in it): the manifest, then the config blob the manifest names, which carries `os` and
 * `architecture`. An image elsewhere, an index (not one image), or any failure is undefined: never a guess.
 */
export function ecrImagePlatform(clientFor: (region: string) => Pick<ECRClient, "send"> = (region) => new ECRClient({ region }), fetchFn: typeof fetch = fetch): ImagePlatformReader {
  return async (image) => {
    const match = ECR_IMAGE.exec(image);
    if (match === null) return undefined;
    const [, registryId, region, repositoryName, imageDigest] = match as unknown as [string, string, string, string, string];
    try {
      const client = clientFor(region);
      const batch = await client.send(new BatchGetImageCommand({
        registryId, repositoryName, imageIds: [{ imageDigest }],
        acceptedMediaTypes: ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"],
      }));
      const configDigest = (JSON.parse(batch.images?.[0]?.imageManifest ?? "") as { config?: { digest?: unknown } }).config?.digest;
      if (typeof configDigest !== "string") return undefined;
      const layer = await client.send(new GetDownloadUrlForLayerCommand({ registryId, repositoryName, layerDigest: configDigest }));
      if (layer.downloadUrl === undefined) return undefined;
      const response = await fetchFn(layer.downloadUrl);
      if (!response.ok) return undefined;
      const { os, architecture } = (await response.json()) as { os?: unknown; architecture?: unknown };
      return typeof os === "string" && typeof architecture === "string" ? `${os}/${architecture}` : undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * Refuses an image override that is not linux/amd64 (or whose platform cannot be read), before anything is deployed. An install from before the x86 flip may hold an arm64
 * mirror of the worker, Slack or gateway image; on an x86 foundation and `X86_64` Fargate tasks it would never start, and nothing else catches it.
 */
export async function assertImageOverridesAreX86(
  images: { worker?: string | undefined; slack?: string | undefined; gateway?: string | undefined } | undefined,
  platformOf: ImagePlatformReader | undefined,
): Promise<void> {
  if (platformOf === undefined) return;
  for (const which of ["worker", "slack", "gateway"] as const) {
    const image = images?.[which];
    if (image === undefined) continue;
    const platform = await platformOf(image);
    if (platform !== REQUIRED_IMAGE_PLATFORM) {
      throw agentXError(
        "CONFIG_INVALID",
        `the ${which} image override is ${platform === undefined ? "of a platform the registry did not say (it must be a single image in this account's ECR)" : platform}, not ${REQUIRED_IMAGE_PLATFORM}: every Rovara machine is x86 now, so this image would never start. `
        + `Give an image built for ${REQUIRED_IMAGE_PLATFORM} with --${which}-image, or leave the override out to use the release's own image. Nothing was deployed.`,
      );
    }
  }
}
