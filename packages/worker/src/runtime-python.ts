// PR-5, step 4: which Python a command runs with. uv does the work: it reads `.python-version` and `requires-python` itself, and fetches the interpreter build it needs from releases.astral.sh into the workspace cache
// (UV_PYTHON_INSTALL_DIR, home-cache.ts). This only (a) hands uv the pin from a file uv does not read (`.tool-versions`, mise.toml) by setting `UV_PYTHON`, (b) records the Python the files ask for, and (c) says in plain words
// when a pin is one the image's uv cannot fetch, instead of letting uv or pip fail with a stranger message. A range (`requires-python = ">=3.11"`) is never turned into a pin: uv picks within it.
// The pin reaches uv only: plain `python3`, `pip` and `pytest` stay Debian's Python (nothing agent-writable goes on PATH), so a pin other than Debian's is recorded as `3.10 via uv; python3 is 3.11`, never as plain `3.10`.
import type { ScanVersion } from "@preplabsai/rovara-code-api";

/** The Pythons offered: the stable CPython minors the image's uv (environments/base/Dockerfile UV_VERSION 0.12.20) has downloads for, from its own download-metadata.json: 3.8 to 3.14. 3.7 and older, and 3.15 (a
 * pre-release in that uv), are refused. Raise this with UV_VERSION. */
export const OFFERED_PYTHON: readonly string[] = ["3.8", "3.9", "3.10", "3.11", "3.12", "3.13", "3.14"];
/** Debian bookworm's `python3`, which the final image stage is based on (a test keeps the two in step): what plain `python3`, `pip` and `pytest` run whatever the pin. */
export const SYSTEM_PYTHON = "3.11";
/** The minors the image carries as `python3.<minor>` on PATH (Debian's 3.11 and the default 3.12): a proof command finds those, and the tool store's, and nothing a uv download left in the workspace. */
export const IMAGE_PYTHON: readonly string[] = ["3.11", "3.12"];
/** A program of a Python project; a refused Python stops exactly the commands that start with one. */
export const isPythonProgram = (program: string): boolean => /^(?:python[0-9.]*|pip[0-9.]*|uvx?|poetry|pipenv|pdm|hatch|tox|pytest|py\.test|ruff|mypy|flake8|black)$/u.test(program);

export interface PythonChoice {
  /** The `UV_PYTHON` value (`3.10`); undefined for a refusal. */
  minor?: string;
  used: string;
  refusal?: string;
}

/** `3.10`, `3.10.4`, `python-3.10`, `cpython-3.10.4` give `3.10`; a range, `system`, `pypy3.10` and anything else give undefined. */
export function pythonMinorOf(spec: string): string | undefined {
  const match = /^(?:c?python-?)?(\d{1,2})\.(\d{1,2})(?:\.(?:\d{1,3}|x))?$/iu.exec(spec.trim());
  return match === null ? undefined : `${match[1]!}.${match[2]!}`;
}

const listed = (offered: readonly string[]): string => `${offered[0]!} to ${offered[offered.length - 1]!}`;

/** The Python for the Python entries of one folder (the first pin, in the reader's order: `.python-version`, then `.tool-versions`, then mise), or undefined when the folder pins none. */
export function choosePython(versions: readonly Pick<ScanVersion, "tool" | "spec">[], offered: readonly string[] = OFFERED_PYTHON): PythonChoice | undefined {
  const pin = versions.filter((entry) => entry.tool === "python").map((entry) => pythonMinorOf(entry.spec)).find((minor) => minor !== undefined);
  if (pin === undefined) return undefined;
  if (offered.includes(pin)) return { minor: pin, used: pin === SYSTEM_PYTHON ? pin : `${pin} via uv; python3 is ${SYSTEM_PYTHON}` };
  return { used: `needs ${pin}`, refusal: `needs Python ${pin}; Rovara offers Python ${listed(offered)}` };
}
