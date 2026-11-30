// SECRETS round 2 (S1): the variables of one `docker exec` go in a file, not on the command line. `docker exec --env NAME=value` puts the value in the argument list of the docker client, which every process of the
// worker's container (and the host) can list for the length of the command; `--env-file <path>` puts only a path there. The file is written for this one exec in a folder of its own (mode 0700, on the run's tmpfs when the
// host names one, else the machine's temporary folder), as the file's own mode 0600, and the folder is removed as soon as the exec has returned, whatever it did.
//
// A variable that an env file cannot hold (a name that is not a plain variable name, a value with a line break or a NUL) stays a `--env` argument; none of those is a project secret (a secret's value is one plain line).
// The devcontainer CLI has no such file option (`--remote-env` only), so a command run in a project's own devcontainer still passes its variables that way: said in SECRETS-DONE.md.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The run directory's parent the host mounts as a tmpfs (test-services-run.ts TEST_SERVICES_RUN_DIR_ENVIRONMENT); the same variable, read here so this file imports nothing heavy. */
const RUN_DIRECTORY_ENVIRONMENT = "AGENTX_TEST_SERVICES_RUN_DIR";
const envParent = (): string => process.env[RUN_DIRECTORY_ENVIRONMENT] ?? tmpdir();
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const PLAIN_VALUE = /^[^\n\r\0]*$/u;

/** The arguments (`--env-file <path>` and, for what a file cannot hold, `--env K=V`) for `env`, given to `use` while the file exists. No variables: `use([])`. */
export async function withExecEnvFile<T>(env: Readonly<Record<string, string>> | undefined, use: (args: string[]) => Promise<T>, parent: string = envParent()): Promise<T> {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) return use([]);
  const inFile = entries.filter(([name, value]) => PLAIN_NAME.test(name) && PLAIN_VALUE.test(value));
  const inline = entries.filter((entry) => !inFile.includes(entry)).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
  if (inFile.length === 0) return use(inline);
  const directory = join(parent, `agentx-exec-env-${randomUUID()}`);
  try {
    await mkdir(directory, { mode: 0o700 });
    const path = join(directory, "exec.env");
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${inFile.map(([name, value]) => `${name}=${value}`).join("\n")}\n`);
    } finally {
      await handle.close();
    }
    return await use(["--env-file", path, ...inline]);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

const ENV_FILE_NAME = /^agentx-exec-env-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/exec\.env$/u;
const ENV_FILE_MAX_BYTES = 1024 * 1024;

/**
 * The variables of an env file THIS module wrote (`withExecEnvFile`), for a guard that must still judge a command's variables by name (setup-agent.ts `assertSetupSandboxExecArgs`: a credential-shaped variable is refused
 * to the setup sandbox). Undefined for any other file: a path that is not exactly one of ours (absolute, no `..`, directly under the folder this module writes to (the run directory or the machine's temporary folder), named like ours), a file that is not a plain file, that anyone but the owner can
 * touch, that is large, or that does not read. The guard then refuses the exec, so `--env-file` can never be a way to read some other file of the worker.
 */
export function readExecEnvFile(path: string, parent: string = envParent()): Record<string, string> | undefined {
  if (!isAbsolute(path) || path.split("/").includes("..") || !path.startsWith(`${parent}/`) || !ENV_FILE_NAME.test(path.slice(parent.length + 1))) return undefined;
  try {
    const info = lstatSync(path);
    const owner = process.getuid?.();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > ENV_FILE_MAX_BYTES || (owner !== undefined && info.uid !== owner)) return undefined;
    const variables: Record<string, string> = {};
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line === "") continue;
      const at = line.indexOf("=");
      if (at <= 0 || !PLAIN_NAME.test(line.slice(0, at))) return undefined;
      variables[line.slice(0, at)] = line.slice(at + 1);
    }
    return variables;
  } catch {
    return undefined;
  }
}

/** An exec's env folder lives as long as the exec (the longest is a setup group, 45 minutes); one older than this was left by a worker that crashed. */
export const LEFTOVER_ENV_FOLDER_AGE_MS = 2 * 60 * 60 * 1000;
const ENV_FOLDER_NAME = /^agentx-exec-env-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * At worker start: removes the env folders a crashed worker left behind (the twin of `removeLeftoverRegistryConfigs`). Only a folder named exactly like ours, a real directory (a link is never followed)
 * owned by this user and older than LEFTOVER_ENV_FOLDER_AGE_MS goes, so an exec that is still running (another worker sharing the folder) keeps its file. Answers how many were removed.
 */
export async function removeLeftoverExecEnvFolders(parent: string = envParent(), now: number = Date.now()): Promise<number> {
  let removed = 0;
  for (const name of (await readdir(parent).catch(() => [] as string[])).filter((entry) => ENV_FOLDER_NAME.test(entry))) {
    const path = join(parent, name);
    const info = await lstat(path).catch(() => undefined);
    const owner = process.getuid?.();
    if (info === undefined || !info.isDirectory() || (owner !== undefined && info.uid !== owner) || now - info.mtimeMs < LEFTOVER_ENV_FOLDER_AGE_MS) continue;
    await rm(path, { recursive: true, force: true }).then(() => { removed += 1; }, () => undefined);
  }
  return removed;
}
