import { createDockerCli, type DockerCli } from "./docker-cli.js";

const DOCKER_CALL_TIMEOUT_MS = 60_000;

/**
 * A workspace volume outlives the machine that used it, and Docker's data folder sits on that volume. After the move to x86 a volume can still hold arm64 images
 * (saved environments, service images, the old worker): they cannot run on this machine and only fill its disk. This removes every image whose architecture is known
 * and is not the host's (`amd64`); an image whose architecture cannot be read is kept, and one a container still uses is left (Docker refuses it). Best effort: a Docker
 * that fails answers nothing and removes nothing. Returns how many images it removed.
 */
export async function removeForeignImages(docker: DockerCli = createDockerCli(), hostArchitecture = "amd64"): Promise<number> {
  const listed = await docker.run(["image", "ls", "--all", "--quiet", "--no-trunc"], { timeoutMs: DOCKER_CALL_TIMEOUT_MS });
  if (listed.exitCode !== 0) return 0;
  let removed = 0;
  for (const id of new Set(listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== ""))) {
    const inspected = await docker.run(["image", "inspect", "--format", "{{.Architecture}}", id], { timeoutMs: DOCKER_CALL_TIMEOUT_MS });
    const architecture = inspected.exitCode === 0 ? inspected.stdout.trim() : "";
    if (architecture === "" || architecture === hostArchitecture) continue;
    if ((await docker.run(["image", "rm", "--force", id], { timeoutMs: DOCKER_CALL_TIMEOUT_MS })).exitCode === 0) removed += 1;
  }
  return removed;
}
