// PR-5, step 6: which Go a command needs. This reads the `go` and `toolchain` lines of go.mod (the way the `go` command 1.21 and later does) and works out which Go that is: the image's, or the newer one the file names. What is done
// about a newer one is runtime-select.ts's: a machine with a tool store installs that exact release into it (tool-store-go.ts) and puts it first on PATH with GOTOOLCHAIN=local, so `go` never fetches a toolchain itself (a sealed
// round has no network for it); a machine without a store leaves it to the `go` command, which downloads the toolchain from proxy.golang.org into GOPATH (home-cache.ts) in a command that has the network.
import type { ScanVersion } from "@preplabsai/rovara-code-api";

/** The Go the image carries (environments/base/mise.toml; a contract test keeps them equal). */
export const DEFAULT_GO = "1.26.12";

const numbers = (version: string): number[] => /^(\d{1,3})\.(\d{1,3})(?:\.(\d{1,3}))?/u.exec(version.trim())?.slice(1).map((part) => Number(part ?? 0)) ?? [];
function newer(a: string, b: string): boolean {
  const [x, y] = [numbers(a), numbers(b)];
  for (let at = 0; at < 3; at += 1) if ((x[at] ?? 0) !== (y[at] ?? 0)) return (x[at] ?? 0) > (y[at] ?? 0);
  return false;
}

/** The Go the folder's go.mod makes the `go` command use (the newest of its `go` and `toolchain` lines, or the image's when that is newer), or undefined when the folder has no go.mod version. Only go.mod counts: `.tool-versions` is not read by `go`. */
export function chooseGo(versions: readonly Pick<ScanVersion, "tool" | "spec" | "source">[]): { used: string } | undefined {
  const asked = versions.filter((entry) => entry.tool === "go" && entry.source.file?.endsWith("go.mod") === true && numbers(entry.spec).length > 0).map((entry) => entry.spec.trim());
  if (asked.length === 0) return undefined;
  const need = asked.reduce((best, spec) => (newer(spec, best) ? spec : best));
  return { used: newer(need, DEFAULT_GO) ? need : DEFAULT_GO };
}

/** The programs of a Go project; a refused Go stops exactly the commands that start with one. */
export const isGoProgram = (program: string): boolean => /^(?:go|gofmt)$/u.test(program);
