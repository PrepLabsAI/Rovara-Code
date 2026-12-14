// The PATH folders a command run in `cwd` (under `rootPath`) starts with: the part of the runtime selection (`runtimeFor`, packages/worker/src/runtime-select.ts) that the Node-per-repo tests read.
// It was the module `worker/node-runtime.ts` (a wrapper no production code called); the tests keep it here, so the selection stays covered.
import { NODE_24_BIN, machineCatalogue, runtimeFor } from "../../packages/worker/src/runtime-select.js";

export { NODE_24_BIN };

/** The PATH folders to put FIRST for a command run in `cwd` (absolute, under `rootPath`): the folder of the Node it asks for (`bin` replaces the image's Node 24 folder; a test gives its own), else nothing. Never throws. */
export async function nodePathPrefixFor(rootPath: string, cwd: string, bin: string = NODE_24_BIN): Promise<readonly string[]> {
  const image = machineCatalogue();
  return (await runtimeFor(rootPath, cwd, { ...image, nodeBin: (major) => (major === 24 ? bin : image.nodeBin(major)) })).pathPrefix;
}
