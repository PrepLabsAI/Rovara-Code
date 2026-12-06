// The security review is scaled by what the change touches (owner decision 2026-12-06). This file decides the level (light, normal, full) from the change tier's own predicates; it adds no second classifier:
// every test below is a function of `change-tier.ts` or `sensitive-list.ts` (docs, test, sensitive, infrastructure, CI, manifest, lock file, environment and package-source paths, the tier's reason codes). The only words it
// adds are three small lists of path words for what the tier has no word for: network, command execution and user data (read with `wordsOf`, the tier's own word reader).
//
//  - FULL: a path or a tier reason that touches auth, permissions, secrets, money, infrastructure, a dependency manifest or lock file, a package source, CI, a hook, an instruction file, an API shape, network, command
//    execution or user data; a tier that is risky (when it was read from the diff); and any change that could not be read in full (unknown is never light).
//  - LIGHT: every changed file is a document or a test (or test data), and nothing above applies.
//  - NORMAL: everything else, ordinary code.
// This file is pure: no store, no host, no clock.
import { SECURITY_REVIEW_REASON_MAX, type FlowTier, type SecurityReviewRecord, type SecurityReviewTier, type WorkflowFlow } from "@agentx/contracts";
import { TIER_REASON_CODES, TIER_RULES_VERSION, fitFlow, isDocsPath, isEnvFilePath, isLockfile, isManifest, isPackageSourcePath, isTestOrFixturePath } from "./change-tier.js";
import { isApiShapePath, isCiFilePath, isDocsBuildConfigPath, isHookPath, isInfraPath, isInstructionPath, isTierSensitivePath, normalizedTierPath, foldedTierPath, wordsOf } from "./sensitive-list.js";

/** Path words for the three things the change tier has no word for. Singular forms (`wordsOf` reads a plural as its singular). */
const NETWORK_WORDS: ReadonlySet<string> = new Set(["http", "https", "fetch", "webhook", "socket", "websocket", "proxy", "ssrf", "network", "cors", "url"]);
const EXEC_WORDS: ReadonlySet<string> = new Set(["exec", "spawn", "shell", "subprocess", "command", "eval", "sandbox"]);
const USER_DATA_WORDS: ReadonlySet<string> = new Set(["user", "account", "profile", "customer", "pii", "personal", "privacy", "upload", "export", "tenant", "member", "email"]);

/**
 * The tier's risky reason codes (the tier lists them before `more_than_lines`; every one of them is a full review), and the standard ones that also reach what the full review is for: a dependency or install script, a lock file,
 * an API shape. Read from the tier's own list of codes, so a code the tier adds later is risky here too.
 */
const RISKY_TIER_CODES: ReadonlySet<string> = new Set(TIER_REASON_CODES.slice(0, TIER_REASON_CODES.indexOf("more_than_lines")));
const STANDARD_FULL_CODES: ReadonlySet<string> = new Set(["new_dependency", "lock_package_changed", "lockfile_not_understood", "package_alias", "script_changed", "api_change"]);
/** Reason codes that say a document is not plain prose: such a change is not light. */
const DOCS_CAUTION_CODES: ReadonlySet<string> = new Set(["docs_not_plain", "docs_include", "docs_unread", "docs_site_build", "docs_build_config"]);

export interface SecurityTierInput {
  /** The changed paths (a rename lists both names), or undefined when the change could not be read. */
  paths: readonly string[] | undefined;
  /** False when the list of files was cut: the change is not known in full. */
  complete: boolean;
  /** The change tier recorded for the task, when there is one. An `estimate` (read before the code existed) is not used to lower or raise the level; a `diff` or `merge` tier is. */
  tier?: Pick<FlowTier, "level" | "reasons" | "source"> | undefined;
}

export interface SecurityTierDecision extends SecurityReviewTier { code: string }

const decision = (level: SecurityTierDecision["level"], code: string, reason: string): SecurityTierDecision => ({ level, code, reason: reason.slice(0, SECURITY_REVIEW_REASON_MAX) });
const named = (words: string, path: string): string => `${words} (${path.length > 60 ? `${path.slice(0, 57)}...` : path})`;

const hasWord = (path: string, words: ReadonlySet<string>): boolean => foldedTierPath(path).split("/").some((segment) => wordsOf(segment.replace(/\.[^.]*$/u, "")).some((word) => words.has(word)));

/** What a path touches that asks for the full review, or undefined. A test or test-data path is judged only by the signals no test can have (environment, CI, package, hook, infrastructure, manifest files); a document by the same. */
function fullSignalOf(path: string): { code: string; reason: string } | undefined {
  const normal = normalizedTierPath(path);
  const docsOrTest = isDocsPath(path) || isTestOrFixturePath(path);
  if (isEnvFilePath(path) || isPackageSourcePath(path)) return { code: "secret_or_package_source", reason: named("an environment or package-source file", path) };
  if (isManifest(normal) || isLockfile(normal)) return { code: "dependency_manifest", reason: named("a dependency manifest or lock file", path) };
  if (isCiFilePath(path) || isHookPath(path) || isInstructionPath(path)) return { code: "ci_or_hook", reason: named("CI, a hook or an instruction file", path) };
  if (isInfraPath(path)) return { code: "infra", reason: named("infrastructure", path) };
  if (docsOrTest) return undefined;
  if (isTierSensitivePath(path)) return { code: "sensitive_area", reason: named("auth, permissions, secrets, money or data deletion", path) };
  if (isApiShapePath(path)) return { code: "api_shape", reason: named("an API route or schema", path) };
  if (hasWord(path, NETWORK_WORDS)) return { code: "network", reason: named("network code", path) };
  if (hasWord(path, EXEC_WORDS)) return { code: "command_execution", reason: named("command execution", path) };
  if (hasWord(path, USER_DATA_WORDS)) return { code: "user_data", reason: named("user data", path) };
  return undefined;
}

/** What the change tier read from the diff says that asks for the full review, or undefined. An estimate (read before the code existed) says nothing here. */
function tierSignalOf(tier: SecurityTierInput["tier"]): SecurityTierDecision | undefined {
  if (tier === undefined || tier.source === "estimate") return undefined;
  // A sensitive-path reason on a test or fixture file is not what the full review is for (a test about auth is a test): the paths were judged with that rule already.
  const reasons = tier.reasons.filter((reason) => !(reason.code === "sensitive_path" && reason.path !== undefined && isTestOrFixturePath(reason.path)));
  const code = reasons.find((reason) => RISKY_TIER_CODES.has(reason.code) || STANDARD_FULL_CODES.has(reason.code))?.code;
  if (code !== undefined) return decision("full", `tier_${code}`, `a change the change tier marks (${code.replaceAll("_", " ")})`);
  return tier.level === "risky" && tier.reasons.length === 0 ? decision("full", "tier_risky", "a change the change tier marks risky") : undefined;
}

/**
 * A test file the light check may clear: a test source by its name, or plain test data. Anything else under a test folder (a shell script, a binary, a runner setup or config file, a helper, a file with no extension) is code the CI
 * runs with its secrets, so it gets at least the normal review: the light check reads only for a secret or a dangerous file type.
 */
const LIGHT_TEST_SOURCE = /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/u;
const LIGHT_TEST_DATA = /\.(?:json|snap|txt|md|csv|tsv|sql|ya?ml|toml|xml|graphql|gql)$/u;
const isLightTestFile = (path: string): boolean => { const normal = normalizedTierPath(path); return LIGHT_TEST_SOURCE.test(normal) || LIGHT_TEST_DATA.test(normal); };

/**
 * A document the light check may clear: on the docs route, not inside a documentation build's setup (`.vitepress/`, `.storybook/` and the like run code when the site is built), and, for a page under `docs/` (the folder a
 * docs site builds, where front matter, macros or components can run), only when the change tier read the diff and found it plain prose. README, CHANGELOG and CONTRIBUTING are not site pages. An `.mdx` file is never a
 * document here (it is compiled code), nor is a docs build config: both get at least the normal review. Path-based.
 */
const SITE_PAGE = /^docs?\//u;
const isLightDocsPath = (path: string, diffRead: boolean): boolean => isDocsPath(path) && !isDocsBuildConfigPath(path) && (diffRead || !SITE_PAGE.test(normalizedTierPath(path)));

/** The light check, when every changed file is a document or a test and the tier does not say a document is more than prose; undefined otherwise. */
function lightDecisionOf(paths: readonly string[], tier: SecurityTierInput["tier"]): SecurityTierDecision | undefined {
  const diffRead = tier !== undefined && tier.source !== "estimate";
  const cautious = diffRead && tier.reasons.some((reason) => DOCS_CAUTION_CODES.has(reason.code));
  const docs = paths.filter((path) => isLightDocsPath(path, diffRead)).length;
  const tests = paths.filter((path) => !isDocsPath(path) && isTestOrFixturePath(path) && isLightTestFile(path)).length;
  if (cautious || docs + tests !== paths.length) return undefined;
  if (tests === 0) return decision("light", "docs_only", "docs-only change");
  return docs === 0 ? decision("light", "tests_only", "test-only change") : decision("light", "docs_and_tests_only", "docs and test change only");
}

/**
 * How deep the security review goes for a change. Unknown is never light: no list of paths, an incomplete list, or an empty one is the full review.
 */
export function securityTierOf(input: SecurityTierInput): SecurityTierDecision {
  const { paths, tier } = input;
  if (paths === undefined || !input.complete || paths.length === 0) return decision("full", "unreadable_change", "a change that could not be read in full");
  for (const path of paths) {
    const signal = fullSignalOf(path);
    if (signal !== undefined) return decision("full", signal.code, signal.reason);
  }
  return tierSignalOf(tier) ?? lightDecisionOf(paths, tier) ?? decision("normal", "ordinary_code", "an ordinary code change");
}

/** What is kept on the task for a candidate. */
export const securityRecordOf = (found: SecurityTierDecision, candidateDigest: string): SecurityReviewRecord => ({ level: found.level, code: found.code, reason: found.reason, candidateDigest });

/** What the worker is sent. */
export const securityTierFor = (found: Pick<SecurityTierDecision, "level" | "reason">): SecurityReviewTier => ({ level: found.level, reason: found.reason });

/** The `flow` record with the security review's tier written (one per task: a new candidate replaces it). */
export function recordSecurityReview(flow: WorkflowFlow | undefined, record: SecurityReviewRecord): WorkflowFlow {
  return fitFlow({ ...(flow ?? { rulesVersion: TIER_RULES_VERSION }), rulesVersion: TIER_RULES_VERSION, securityReview: record });
}

/** The record for this candidate, when there is one (a record for an older candidate says nothing about this code). */
export const securityRecordFor = (flow: WorkflowFlow | undefined, candidateDigest: string | undefined): SecurityReviewRecord | undefined =>
  candidateDigest !== undefined && flow?.securityReview?.candidateDigest === candidateDigest ? flow.securityReview : undefined;
