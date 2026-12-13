// PR-5, step 5: which Rust a command runs with. The image carries one (1.100.0, the toolchain folder only: /usr/local/bin/cargo and rustc are its real binaries, no rustup). A repository that pins another channel in
// rust-toolchain.toml or rust-toolchain gets the image's `rustup` (/opt/rovara/rustup/bin, with cargo, rustc and the other proxies as links to it) first on PATH, and a RUSTUP_HOME in the workspace cache: rustup reads the
// pin file itself and installs the toolchain it names from static.rust-lang.org on first use (RUSTUP_AUTO_INSTALL defaults to 1 since rustup 1.28; the image has 1.29), including the components and targets the file lists.
// `stable`, and the image's own version, keep the image's Rust: nothing is fetched. The pin file itself is never run; only a fixed set of channel shapes is accepted, everything else is refused in words.
import type { ScanVersion } from "@preplabsai/rovara-code-api";

/** The Rust the image carries (environments/base/Dockerfile ARG RUST_VERSION; a contract test keeps them equal). */
export const DEFAULT_RUST = "1.100.0";
/** Where the image keeps rustup and its proxies. */
export const RUSTUP_BIN = "/opt/rovara/rustup/bin";
/** The programs of a Rust project; a refused Rust stops exactly the commands that start with one. */
export const isRustProgram = (program: string): boolean => /^(?:cargo(?:-[a-z0-9-]+)?|rustc|rustdoc|rustfmt|clippy-driver|rustup)$/u.test(program);

/** `stable`, `beta`, `nightly`, `1.75`, `1.75.0`, `nightly-2025-01-01`, with an optional host triple on the end (which is ignored). */
const CHANNEL = /^(stable|beta|nightly|\d{1,2}\.\d{1,3}(?:\.\d{1,3})?)(-\d{4}-\d{2}-\d{2})?(-[a-z0-9_]+(?:-[a-z0-9_]+){1,3})?$/u;

export interface RustChoice {
  /** True when the image's own Rust is the answer (no PATH or environment change). */
  image: boolean;
  used: string;
  refusal?: string;
}

/** The Rust for the entries of one folder (the first `rust` entry), or undefined when it names none. `rustupAvailable`: the image carries rustup. */
export function chooseRust(versions: readonly Pick<ScanVersion, "tool" | "spec">[], rustupAvailable: boolean): RustChoice | undefined {
  const spec = versions.find((entry) => entry.tool === "rust")?.spec;
  if (spec === undefined) return undefined;
  const match = CHANNEL.exec(spec.trim().toLowerCase());
  if (match === null) return { image: false, used: "needs a channel", refusal: `needs a Rust channel Rovara cannot read; Rovara offers stable, beta, nightly or a version such as ${DEFAULT_RUST}` };
  const [, channel = "", date, host] = match;
  const bare = host === undefined && date === undefined;
  const imageVersion = bare && (channel === "stable" || channel === DEFAULT_RUST || channel === DEFAULT_RUST.replace(/\.0$/u, ""));
  if (imageVersion) return { image: true, used: DEFAULT_RUST };
  const label = `${channel}${date ?? ""}`;
  return rustupAvailable ? { image: false, used: label } : { image: false, used: `needs ${label}`, refusal: `needs Rust ${label}; Rovara offers Rust ${DEFAULT_RUST}` };
}

export interface StoredRustChoice {
  /** The tool store version to put on PATH; undefined when the image's own Rust is the answer (or for a refusal). */
  stored?: string;
  used: string;
  refusal?: string;
}

const versionNumbers = (version: string): number[] => version.split(".").map(Number);
const byVersion = (a: string, b: string): number => { const [x, y] = [versionNumbers(a), versionNumbers(b)]; for (let at = 0; at < 3; at += 1) if ((x[at] ?? 0) !== (y[at] ?? 0)) return (x[at] ?? 0) - (y[at] ?? 0); return 0; };

/**
 * The Rust a PROOF command runs with: the image's, or one of `stored` (the versions the tool store can hold). No rustup and no download: a channel that moves (`beta`, `nightly`, a dated nightly) or a version in neither place is
 * refused in words. `1.85` is the newest stored 1.85.x; `1.85.1` is exactly that.
 */
export function chooseStoredRust(versions: readonly Pick<ScanVersion, "tool" | "spec">[], stored: readonly string[]): StoredRustChoice | undefined {
  const spec = versions.find((entry) => entry.tool === "rust")?.spec;
  if (spec === undefined) return undefined;
  const offers = `Rovara offers Rust ${[...stored, DEFAULT_RUST].sort(byVersion).join(", ")}`;
  const match = CHANNEL.exec(spec.trim().toLowerCase());
  if (match === null) return { used: "needs a channel", refusal: `needs a Rust channel Rovara cannot read; ${offers}` };
  const [, channel = "", date, host] = match;
  if (date === undefined && host === undefined && (channel === "stable" || channel === DEFAULT_RUST || channel === DEFAULT_RUST.replace(/\.0$/u, ""))) return { used: DEFAULT_RUST };
  const label = `${channel}${date ?? ""}`;
  const found = date !== undefined || !/^\d/u.test(channel) ? undefined : stored.filter((version) => version === channel || version.startsWith(`${channel}.`)).sort(byVersion).pop();
  return found === undefined ? { used: `needs ${label}`, refusal: `needs Rust ${label}; ${offers}` } : { stored: found, used: found };
}
