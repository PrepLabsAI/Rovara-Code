// PR-5, step 4: the Python a command runs with. uv fetches the build; this hands it the pin and says plainly when a pin is not offered.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { choosePython, isPythonProgram, pythonMinorOf } from "../../packages/worker/src/runtime-python.js";
import { runtimeFor, type Catalogue } from "../../packages/worker/src/runtime-select.js";

const python = (spec: string) => ({ tool: "python", spec });

describe("choosePython", () => {
  it("reads the spellings of a pin and never turns a range into one", () => {
    expect(["3.10", "3.10.4", "python-3.12", "cpython-3.11.9", "3.13.x", ">=3.11", "<3.13", "~=3.10", "system", "pypy3.10", "3", ""].map(pythonMinorOf)).toEqual(["3.10", "3.10", "3.12", "3.11", "3.13", undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("a pin Rovara offers is handed to uv; a range, no pin and other tools give nothing to hand over", () => {
    expect(choosePython([python("3.10.4")])).toEqual({ minor: "3.10", used: "3.10" });
    expect(choosePython([python(">=3.11"), python("3.12")])).toEqual({ minor: "3.12", used: "3.12" });
    expect(choosePython([python(">=3.11,<3.13")])).toBeUndefined();
    expect(choosePython([{ tool: "node", spec: "3.10" }])).toBeUndefined();
  });

  it("a pin outside what uv fetches is a refusal in plain words", () => {
    expect(choosePython([python("3.7")])).toEqual({ used: "needs 3.7", refusal: "needs Python 3.7; Rovara offers Python 3.9 to 3.14" });
    expect(choosePython([python("3.15")])).toMatchObject({ refusal: "needs Python 3.15; Rovara offers Python 3.9 to 3.14" });
  });

  it("a refused Python stops Python programs only", () => {
    for (const program of ["python", "python3", "python3.12", "pip", "uv", "poetry", "pytest"]) expect(isPythonProgram(program), program).toBe(true);
    for (const program of ["node", "npm", "mvn", "git", "echo", "pythonista"]) expect(isPythonProgram(program), program).toBe(false);
  });
});

describe("the runtime", () => {
  let root: string;
  beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "agentx-py-"))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const put = async (path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
  const catalogue: Catalogue = { nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => undefined };

  it("a pin from .python-version or .tool-versions sets UV_PYTHON and is recorded; nothing goes on PATH", async () => {
    await put("a/.python-version", "3.10\n");
    await put("b/.tool-versions", "python 3.13.1\nnodejs 22\n");
    expect(await runtimeFor(root, join(root, "a"), catalogue)).toMatchObject({ pathPrefix: [], env: { UV_PYTHON: "3.10" }, used: { python: "3.10" } });
    expect(await runtimeFor(root, join(root, "b"), catalogue)).toMatchObject({ pathPrefix: [], env: { UV_PYTHON: "3.13" }, used: { python: "3.13", node: "22" } });
  });

  it("a requires-python range alone changes nothing", async () => {
    await put("c/pyproject.toml", '[project]\nrequires-python = ">=3.11"\n');
    expect(await runtimeFor(root, join(root, "c"), catalogue)).toEqual({ pathPrefix: [], env: {}, used: {} });
  });

  it("an old pin stops Python commands with the words, and nothing else", async () => {
    await put("d/.python-version", "3.6\n");
    const runtime = await runtimeFor(root, join(root, "d"), catalogue);
    expect(runtime.used).toEqual({ python: "needs 3.6" });
    expect(runtime.refuse?.("uv sync --frozen")).toBe("needs Python 3.6; Rovara offers Python 3.9 to 3.14");
    expect(runtime.refuse?.("npm test")).toBeUndefined();
  });
});
