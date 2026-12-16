// TOOL-STORE: the pinned list of what Rovara's worker may put into the trusted read-only tool store (tool-store.ts). Design: briefs one-plan-1210/TOOL-STORE-DESIGN-1212.md.
//
// Every entry is one official release archive, named by URL, exact size and SHA-256. The store installs an archive only when the bytes it downloaded hash to `sha256`; there is no other way a tool gets in, and nothing in this file
// is read from a repository, a task or a person's message. Adding a tool is a reviewed change to this file: copy the checksum from the vendor's own page (Adoptium's API, `static.rust-lang.org/dist/<file>.sha256`, the
// python-build-standalone release's SHA256SUMS), and check it against a download once. The image's own tools (Temurin 21, Rust 1.100, Python 3.12, Go 1.26.12, Ruby 3.4, PHP 8.3, .NET 10, Node) are baked and pinned in environments/base/Dockerfile and are
// not repeated here.
//
// Linux x86-64 only (the universal x86 image decision): a host of another architecture finds no entry and the tool reads as not offered.

/** The tools the store holds as manifest lines. The key of an entry is a JDK major (`17`), a Python minor (`3.10`), a full Rust or Ruby version (`1.85.1`, `3.3.14`), or a .NET SDK major (`8`). Gradle, Maven and Go releases are installed by version (tool-store.ts, tool-store-go.ts). */
export type StoreTool = "jdk" | "python" | "rust" | "ruby" | "dotnet";

export interface ToolEntry {
  tool: StoreTool;
  /** The version a selector asks for (see StoreTool). */
  version: string;
  /** What the vendor calls this release; recorded in the store's marker file. */
  release: string;
  /** An https URL on the vendor's own host. The worker follows redirects only to https. */
  url: string;
  /** The archive's exact size: a download that is larger or smaller is refused. */
  bytes: number;
  /** Lowercase hex SHA-256 of the archive. */
  sha256: string;
  /** Leading path parts removed when the archive is unpacked (`tar --strip-components`). */
  strip: number;
  /** Rust's standalone installers are folders of components with an `install.sh`: it is run once, with a fixed argument list, into the entry's folder. */
  install?: "rust-install-sh";
}

const ADOPTIUM = "https://github.com/adoptium";
const PBS = "https://github.com/astral-sh/python-build-standalone/releases/download";
const RUST = "https://static.rust-lang.org/dist";
const JDX_RUBY = "https://github.com/jdx/ruby/releases/download";
const DOTNET = "https://builds.dotnet.microsoft.com/dotnet/Sdk";

export const TOOL_MANIFEST: readonly ToolEntry[] = [
  // Temurin 8, 11 and 17 (Adoptium; the checksums are the ones api.adoptium.net publishes and were checked against the downloads). Java 21 is the image's own.
  { tool: "jdk", version: "8", release: "jdk8u514-b01", url: `${ADOPTIUM}/temurin8-binaries/releases/download/jdk8u514-b01/OpenJDK8U-jdk_x64_linux_hotspot_8u514b01.tar.gz`, bytes: 103_576_533, sha256: "27eda854481d20806d918b30cdd417c6bed4fd15882e24f3595dc8ae7fb5d095", strip: 1 },
  { tool: "jdk", version: "11", release: "jdk-11.0.33.1+1", url: `${ADOPTIUM}/temurin11-binaries/releases/download/jdk-11.0.33.1%2B1/OpenJDK11U-jdk_x64_linux_hotspot_11.0.33.1_1.tar.gz`, bytes: 195_756_795, sha256: "3119b6dd17543e8e61fd0186f9325414bf2601270bf1edf8a314b9a51c5fb89d", strip: 1 },
  { tool: "jdk", version: "17", release: "jdk-17.0.21.1+2", url: `${ADOPTIUM}/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz`, bytes: 193_630_735, sha256: "0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4", strip: 1 },
  // Python builds (python-build-standalone, the builds uv fetches). 3.11 and 3.12 are the image's own.
  { tool: "python", version: "3.9", release: "cpython-3.9.23+20251007", url: `${PBS}/20251007/cpython-3.9.23%2B20251007-x86_64-unknown-linux-gnu-install_only.tar.gz`, bytes: 40_922_764, sha256: "c479843a04b0504bc6c571a44219f25e98b7e83463a75aee241b51b1cb2aee27", strip: 1 },
  { tool: "python", version: "3.10", release: "cpython-3.10.21+20260825", url: `${PBS}/20260825/cpython-3.10.21%2B20260825-x86_64-unknown-linux-gnu-install_only.tar.gz`, bytes: 43_905_934, sha256: "b3cfb164a81b8fb16125cc7703689a6181e06983db3220a1765da68ebe430aff", strip: 1 },
  { tool: "python", version: "3.13", release: "cpython-3.13.18+20261211", url: `${PBS}/20261211/cpython-3.13.18%2B20261211-x86_64-unknown-linux-gnu-install_only.tar.gz`, bytes: 67_602_770, sha256: "edb354775570823a7f1e9beb417e53fa74463e194540178808eb6392bce02277", strip: 1 },
  { tool: "python", version: "3.14", release: "cpython-3.14.11+20261211", url: `${PBS}/20261211/cpython-3.14.11%2B20261211-x86_64-unknown-linux-gnu-install_only.tar.gz`, bytes: 68_343_532, sha256: "f6950575f0de7fd0ef59a93842fbaa104d1261b72c5264e03ca36bd5ffb08b09", strip: 1 },
  // Rust: the standalone installers (rustc, cargo and the x86-64 standard library only). 1.100.0 is the image's own. The pin file of a repository names a version; rustup is never involved in a round.
  { tool: "rust", version: "1.75.0", release: "rust-1.75.0", url: `${RUST}/rust-1.75.0-x86_64-unknown-linux-gnu.tar.xz`, bytes: 156_249_584, sha256: "6bf166ddcad545aa26aa2d12a186454d7697133b52b7fbbd271ce3ee1ecfedc6", strip: 1, install: "rust-install-sh" },
  { tool: "rust", version: "1.85.1", release: "rust-1.85.1", url: `${RUST}/rust-1.85.1-x86_64-unknown-linux-gnu.tar.xz`, bytes: 182_566_732, sha256: "912c76f602f5f630138fca2388b2688c2c1aabcf823d71890b2b9155f743792e", strip: 1, install: "rust-install-sh" },
  // Ruby (P4): the precompiled builds mise's `ruby` installs (jdx/ruby; the checksums are the ones GitHub publishes for the release assets and were checked against the downloads). 3.4 is the image's own; a Ruby minor is never swapped for another, so a
  // repository that pins 3.3 gets exactly this one. The `.rovara-tool.json` marker records the checksum it was installed from.
  { tool: "ruby", version: "3.3.14", release: "ruby-3.3.14-1", url: `${JDX_RUBY}/3.3.14-1/ruby-3.3.14.x86_64_linux.tar.gz`, bytes: 84_704_117, sha256: "0d9eeb16d9a962fd5ff3e2bf7f2c2df7017e7ffe98fb2af5418381429f3ee333", strip: 1 },
  // .NET SDKs (P4): Microsoft's own archives, whose SHA-512 the release metadata publishes (checked equal); the SHA-256 here was computed from the same bytes. 10 is the image's own. Each SDK carries the runtime of its major (a test host starts on it).
  // The archive holds the SDK at its top (no folder in front), so nothing is stripped.
  { tool: "dotnet", version: "8", release: "dotnet-sdk-8.0.428", url: `${DOTNET}/8.0.428/dotnet-sdk-8.0.428-linux-x64.tar.gz`, bytes: 217_266_728, sha256: "6f8b64ef9644b11bcab6748ebfec088d2ae4868df26204bb2354c3ada0f09cbe", strip: 0 },
  { tool: "dotnet", version: "9", release: "dotnet-sdk-9.0.321", url: `${DOTNET}/9.0.321/dotnet-sdk-9.0.321-linux-x64.tar.gz`, bytes: 218_714_762, sha256: "67f2b75c347b0fda115fa6c0d72f6ba4e05b9e96824ccc5ce835879a3f053875", strip: 0 },
  // Go is not a line here: a go.mod can name any release newer than the image's (1.26.12), so the store installs the exact release a go.mod names from go.dev's own release list, with the SHA-256 it publishes (tool-store-go.ts).
];

/** The entries of one tool, in manifest order. */
export const entriesOf = (tool: StoreTool, manifest: readonly ToolEntry[] = TOOL_MANIFEST): ToolEntry[] => manifest.filter((entry) => entry.tool === tool);
