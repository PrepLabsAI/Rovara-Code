// What the free scan of one repository says (SCAN): the install lines and checks its own files and CI support, each with where it came from, plus the tool versions, browser downloads and private package sources
// it names. A scan is a pure function of (repository commit, scanner version): it is never saved as truth, and Save recomputes it to decide whether a line came from the repository's files.
//
// `install` and `checks` are ENVREC's `EnvironmentLine` and `EnvironmentCheck` field for field and `source` is ENVREC's `EnvironmentSource`, so a line the scan made and a line a person saved read the same.
// Readers are tolerant (unknown members pass through, an unknown state reads as `unavailable`). This package imports nothing of Code's.
import { z } from "zod";
import { EnvironmentCheckSchema, EnvironmentLineSchema } from "./environment.js";

/** How much of the repository the scan could read: `read` (everything it looks at), `partial` (the host cut its file list, a limit was reached or a file was too slow: it says so and guesses nothing), `unavailable` (not read at all). */
export const SCAN_STATES = ["read", "partial", "unavailable"] as const;

/** The sentences a scan says in fixed words. */
export const SCAN_WORDS = {
  partial: "Rovara could only read part of this repository, so this is what it found there and nothing more.",
  unavailable: "Rovara could not read this repository just now.",
  tooSlow: "Reading this repository took too long and was stopped, so this is only part of it.",
  noGuard: "Rovara could not start the safe reader for this repository just now.",
  notRepository: "That repository is not one of this project's.",
} as const;

const Source = z.object({ kind: z.enum(["scan", "ci"]).catch("scan"), detector: z.string().max(80).optional(), file: z.string().max(256).optional(), quote: z.string().max(1024).optional() }).passthrough();

export const ScanVersionSchema = z.object({
  /** node, python, java, go, rust, dotnet, ruby or php. */
  tool: z.string().max(40),
  /** The version exactly as the file says it (`^20`, `>=3.10,<3.13`, `1.22`): nothing here resolves it. */
  spec: z.string().max(80),
  /** The folder it applies to ("." is the repository's top). */
  folder: z.string().max(256),
  source: Source,
}).passthrough();
export type ScanVersion = z.infer<typeof ScanVersionSchema>;

export const ScanBrowserSchema = z.object({
  tool: z.string().max(40),
  /** `on_install`: the package's own install downloads it; `separate_step`: a command has to. */
  how: z.enum(["on_install", "separate_step"]).catch("separate_step"),
  file: z.string().max(256).optional(),
  quote: z.string().max(1024).optional(),
  /** The vendor's public download hosts (a fixed list; nothing read from the repository). */
  hosts: z.array(z.string().max(120)).max(8),
}).passthrough();

export const ScanRegistrySchema = z.object({ kind: z.string().max(20), name: z.string().max(200), file: z.string().max(256) }).passthrough();

export const ScanRepoSchema = z.object({
  repo: z.string(),
  commit: z.string(),
  state: z.enum(SCAN_STATES).catch("unavailable"),
  words: z.string().optional(),
  scannerVersion: z.string(),
  /** sha256 of the scan without its notes: the same files at the same commit give the same digest. */
  digest: z.string(),
  ecosystems: z.array(z.object({ id: z.string().max(20), folder: z.string().max(256), manager: z.string().max(20).optional() }).passthrough()).max(40),
  install: z.array(EnvironmentLineSchema),
  checks: z.array(EnvironmentCheckSchema),
  versions: z.array(ScanVersionSchema).max(40),
  browserDownloads: z.array(ScanBrowserSchema).max(20),
  registries: z.array(ScanRegistrySchema).max(64),
  /** Fixed words about what the scan could not use. */
  notes: z.array(z.string().max(400)).max(40),
}).passthrough();
export type ScanRepo = z.infer<typeof ScanRepoSchema>;

export const SCAN_EXAMPLE: ScanRepo = {
  repo: "api", commit: "a".repeat(40), state: "read", scannerVersion: "1", digest: "b".repeat(64),
  ecosystems: [{ id: "node", folder: ".", manager: "npm" }],
  install: [{ text: "npm ci", source: { kind: "scan", detector: "node", file: "package-lock.json", quote: "package-lock.json" } }],
  checks: [{ id: "unit", label: "Tests", text: "npm run test", kind: "test", source: { kind: "scan", detector: "node", file: "package.json", quote: "\"test\": \"vitest run\"" } }],
  versions: [{ tool: "node", spec: "20", folder: ".", source: { kind: "scan", file: ".nvmrc", quote: "20" } }],
  browserDownloads: [], registries: [], notes: [],
};
