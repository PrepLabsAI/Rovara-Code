// PR-5, step 6: which Go a command runs with. Nothing is selected or put on PATH: the `go` command (1.21 and later) reads the `go` and `toolchain` lines of go.mod itself and, when the file asks for a newer Go than the
// image's, downloads that toolchain from proxy.golang.org (checked by sum.golang.org, both on the default hosts) into GOPATH, which the home cache already keeps in the workspace (home-cache.ts), and runs it. This only
// works out which Go that will be, so the run records it: the image's, or the newer one go will fetch. GOTOOLCHAIN is left alone (its default is `auto`).
import type { ScanVersion } from "@preplabsai/rovara-code-api";

/** The Go the image carries (environments/base/mise.toml; a contract test keeps them equal). */
export const DEFAULT_GO = "1.26.11";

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

/**
 * The Go a PROOF command runs with (GOTOOLCHAIN is `local`: the `go` command never switches itself, so a toolchain in a module cache is never run). The image's Go when go.mod's needs are not newer than it; else the
 * lowest of `stored` (tool store versions) that meets them, put first on PATH; else a refusal in words. Undefined when the folder's go.mod asks for nothing.
 */
export function chooseStoredGo(versions: readonly Pick<ScanVersion, "tool" | "spec" | "source">[], stored: readonly string[]): { stored?: string; used: string; refusal?: string } | undefined {
  const asked = chooseGo(versions);
  if (asked === undefined) return undefined;
  if (asked.used === DEFAULT_GO) return { used: DEFAULT_GO };
  const found = stored.filter((version) => !newer(asked.used, version)).sort((a, b) => (newer(a, b) ? 1 : -1))[0];
  return found === undefined ? { used: `needs ${asked.used}`, refusal: `needs Go ${asked.used}; Rovara offers Go ${DEFAULT_GO}` } : { stored: found, used: found };
}
