// TOOL-STORE: the pinned list of what Rovara's worker may put into the trusted read-only tool store (tool-store.ts). Design: briefs one-plan-1210/TOOL-STORE-DESIGN-1212.md.
//
// Every entry is one official release archive, named by URL, exact size and SHA-256. The store installs an archive only when the bytes it downloaded hash to `sha256`; there is no other way a tool gets in, and nothing in this file
// is read from a repository, a task or a person's message. Adding a tool is a reviewed change to this file: copy the checksum from the vendor's own page (Adoptium's API, `static.rust-lang.org/dist/<file>.sha256`, the
// python-build-standalone release's SHA256SUMS), and check it against a download once. The image's own tools (Temurin 21, Rust 1.100, Python 3.12, Go 1.26, Node) are baked and pinned in environments/base/Dockerfile and are
// not repeated here.
//
// Linux x86-64 only (the universal x86 image decision): a host of another architecture finds no entry and the tool reads as not offered.

/** The tools the store holds. The key of an entry is a JDK major (`17`), a Python minor (`3.10`), or a full Rust or Go version (`1.85.1`). */
export type StoreTool = "jdk" | "python" | "rust" | "go";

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
  // Go: none today. The image carries Go 1.26.11, the newest release, and a go.mod can only ask for something newer by naming a release that does not exist yet; an older one is satisfied by the image's. The store
  // takes Go archives (`https://go.dev/dl/go<version>.linux-amd64.tar.gz`, strip 1) the day one is needed, by adding a line here.
];

/** The entries of one tool, in manifest order. */
export const entriesOf = (tool: StoreTool, manifest: readonly ToolEntry[] = TOOL_MANIFEST): ToolEntry[] => manifest.filter((entry) => entry.tool === tool);
