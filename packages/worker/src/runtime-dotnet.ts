// P4 (toolchain): which .NET SDK a command runs with. Pure over the scan's own version entries (`readVersions`: global.json's `sdk.version`, and the highest target framework of the folder's project files as `>=8.0`) and over the SDK majors the machine carries.
//
// A test run starts the test host on the runtime of the target framework (`net8.0`), so the SDK with that runtime is the right one:
//  1. A PIN (global.json) or a target framework asks for that major. If the machine carries it, that is the answer. If it does not, the smallest carried major ABOVE it runs the code with `DOTNET_ROLL_FORWARD=Major` and the record says `10 instead of 7`;
//     with none above it, the answer is a refusal.
//  2. No entry: nothing is chosen, and the image's SDK is used as before.
// A global.json whose version names a feature band the carried SDK is not in (`8.0.100` against SDK 8.0.428 with the default rollForward) is the `dotnet` command's own message, not this reader's.
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import { listed } from "./runtime-constraint.js";

/** The .NET SDK major the image carries (Dockerfile DOTNET_SDK_VERSION; a contract test keeps them equal). */
export const DEFAULT_DOTNET_MAJOR = 10;
/** The programs of a .NET project; a refused .NET stops exactly the commands that start with one of them. */
export const DOTNET_PROGRAMS: ReadonlySet<string> = new Set(["dotnet"]);

export interface DotnetChoice {
  /** The carried major to run with; undefined for a refusal. */
  major?: number;
  /** True when the major is above the one asked for: the test host needs `DOTNET_ROLL_FORWARD=Major`. */
  rollForward?: boolean;
  used: string;
  refusal?: string;
}

const majorOf = (spec: string): number | undefined => { const match = /^(?:>=)?\s*(\d{1,2})(?:\.\d{1,3}){0,3}/u.exec(spec.trim()); return match === null ? undefined : Number(match[1]); };

/** The SDK for the entries of one folder. `offered` is the majors the machine carries; undefined when the folder names no .NET. */
export function chooseDotnet(versions: readonly Pick<ScanVersion, "tool" | "spec">[], offered: readonly number[]): DotnetChoice | undefined {
  const asked = versions.filter((entry) => entry.tool === "dotnet").map((entry) => majorOf(entry.spec)).filter((major): major is number => major !== undefined);
  if (asked.length === 0) return undefined;
  const want = Math.max(...asked);
  const carried = [...offered].sort((a, b) => a - b);
  if (carried.includes(want)) return { major: want, used: String(want) };
  // The smallest carried major above it, for a target no older than .NET 6 (older ones have no runtime to roll forward from that a current SDK builds for).
  const next = want >= 6 ? carried.find((major) => major > want) : undefined;
  if (next !== undefined) return { major: next, rollForward: true, used: `${String(next)} instead of ${String(want)}` };
  return { used: `needs ${String(want)}`, refusal: `needs .NET ${String(want)}; Rovara offers .NET ${listed(carried.map(String))}` };
}
