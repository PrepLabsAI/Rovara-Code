// Lane E, "Node 24 per repo" (use), now one case of the version picker (runtime-select.ts): which Node a command in the task sandbox starts with. The image's default is Node 22 (/usr/local/bin/node); a repository
// whose own files ask for another Node the image carries gets that Node's folder first on PATH, for its commands only. `nodePathPrefixFor` is the PATH part of the selection for tests and callers that want only that.
import { NODE_24_BIN, machineCatalogue, runtimeFor } from "./runtime-select.js";

export { NODE_24_BIN };

/** The PATH folders to put FIRST for a command run in `cwd` (absolute, under `rootPath`): the folder of the Node it asks for (`bin` replaces the image's Node 24 folder; a test gives its own), else nothing. Never throws. */
export async function nodePathPrefixFor(rootPath: string, cwd: string, bin: string = NODE_24_BIN): Promise<readonly string[]> {
  const image = machineCatalogue();
  return (await runtimeFor(rootPath, cwd, { ...image, nodeBin: (major) => (major === 24 ? bin : image.nodeBin(major)) })).pathPrefix;
}
