// The registries a PREPARE invocation carries (where they are, never a credential). Built where the invocation is built, so an install that cannot serve them refuses the start with a fixed sentence
// rather than letting setup run without the registry and fail on a 401 (and never falling back to a public mirror).
//   - only a PREPARE carries them: it is the run of the project's approved setup and readiness commands. A task, an agent step, a publication and a push never do (this function is not called for them);
//   - a preparation that only reads (`readOnly`: a wiki build, a saved-image build) runs none of the project's code, so it carries none; the one exception is a Get ready session's (`prepareInstallsCompanyPackages`), which carries the company's entries only;
//   - the registries are the project's CodeArtifact entries, and EVERY entry the project's COMPANY set (owner decision 254zzz434): each host's token covers the company's projects alike, so there is no
//     per-project choice to miss. The company's entries come from the company store, for the company of the run's own records.
import { AgentXError, PREPARE_COMPANY_FORMATS_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_REGISTRIES_FEATURE, PREPARE_REGISTRIES_WITHHELD_FEATURE, REGISTRY_PROBLEM_MESSAGES, agentXError, prepareRegistriesOf, prepareRegistriesOfCompany, registryProblems, REGISTRIES_MAX, type BoundRegistryDomain, type Edition, type PrepareRegistries, type PrepareRegistry, type ProjectRegistry } from "@agentx/contracts";
import type { CodeArtifactMinter, CompanyRegistryStore } from "./mint.js";

/** The feature message: a worker that does not list `prepare.registries.v1` is refused at delivery with this, the same sentence as an old worker meeting any new field. */
export const REGISTRY_FEATURE_MISSING = "This project's package registries need a newer worker. Ask an admin to upgrade Rovara.";
/** An install with no way to serve a project's registry. */
export const REGISTRIES_NOT_AVAILABLE = "Package registries are not set up for this install.";
/** The company's package tokens could not be listed. */
export const COMPANY_REGISTRIES_UNREADABLE = "Rovara could not read the company's package token settings. Try again.";
export const REGISTRIES_TOO_MANY = "This project and company name more package registries than a setup can use.";

/** What an install can do for registries. Absent (`TaskFlowDeps.projectRegistries`): nothing, and a project that names a CodeArtifact registry is refused. */
export interface ProjectRegistriesInstall {
  /** The broker's own identity for CodeArtifact. */
  codeArtifact?: CodeArtifactMinter | undefined;
  /** The company's package tokens. */
  company?: CompanyRegistryStore | undefined;
  /** Only CodeArtifact reads the edition (an install-wide domain); absent reads as Public. */
  edition?: Edition | undefined;
  /** The CodeArtifact domains the install bound to a company (fail closed: absent binds nothing). */
  boundDomains?: readonly BoundRegistryDomain[] | undefined;
}

/**
 * Whether a preparation is a Get ready session's clone-only one: read-only and pinned like a wiki build's, but its install lines run next in the setup sandbox, so it installs the company's private packages first
 * (the step a worker lists as `prepare.registries.companyInstallStep.v1`; a Get ready start requires it of its worker). Nothing else that only reads asks for it, and never one that looks at a pull request's head.
 */
export const prepareInstallsCompanyPackages = (dispatch: { payload?: { readOnly?: unknown; pins?: unknown; checkout?: unknown } | undefined; requires?: readonly string[] | undefined }): boolean =>
  dispatch.payload?.readOnly === true && dispatch.payload.pins !== undefined && dispatch.payload.checkout === undefined && dispatch.requires?.includes(PREPARE_COMPANY_REGISTRIES_FEATURE) === true;

export interface RegistriesAnswer { registries?: PrepareRegistries; registriesWithheld?: true }

/** The company's registries for a prepare. Settings that cannot be read end a strict preparation; a task's own start leaves them out and says so (`withheld`). */
async function companyEntriesFor(input: Pick<Parameters<typeof registriesPrepareFor>[0], "companyId" | "install" | "bestEffort" | "onCompanyDropped">): Promise<{ company: ReturnType<typeof prepareRegistriesOfCompany>; withheld: boolean }> {
  if (input.install?.company === undefined) return { company: [], withheld: false };
  try {
    return { company: prepareRegistriesOfCompany(await input.install.company.entries(input.companyId)), withheld: false };
  } catch {
    if (input.bestEffort !== true) throw agentXError("RUNTIME_UNAVAILABLE", COMPANY_REGISTRIES_UNREADABLE);
    input.onCompanyDropped?.("unreadable");
    return { company: [], withheld: true };
  }
}

/** The project's own registries a preparation carries: none for a Get ready session's (it runs none of the project's own registries' commands). */
const ownRegistriesOf = (input: { project: { registries?: readonly ProjectRegistry[] | undefined }; companyOnly?: boolean | undefined }): readonly ProjectRegistry[] => (input.companyOnly === true ? [] : input.project.registries ?? []);

export async function registriesPrepareFor(input: {
  project: { registries?: readonly ProjectRegistry[] | undefined; network?: { allowedDomains: readonly string[] } | undefined };
  companyId: string;
  install: ProjectRegistriesInstall | undefined;
  readOnly?: boolean | undefined;
  /** A Get ready session's preparation: only the company's entries (it runs none of the project's own registries' commands). */
  companyOnly?: boolean | undefined;
  /** A task's own start (best-effort setup): a company's package settings that cannot be read are left out and the start goes on. A strict preparation (the setup check, a saved-image build) still refuses. */
  bestEffort?: boolean | undefined;
  onCompanyDropped?: ((reason: "unreadable" | "worker_feature_missing") => void) | undefined;
}): Promise<RegistriesAnswer> {
  if (input.readOnly === true) return {};
  const own = ownRegistriesOf(input);
  if (own.length > 0) {
    if (input.install?.codeArtifact === undefined) throw agentXError("RUNTIME_UNAVAILABLE", `${REGISTRIES_NOT_AVAILABLE} (registry: ${own[0]!.name})`);
    const problem = registryProblems({ edition: input.install.edition, registries: own, allowedDomains: input.project.network?.allowedDomains ?? [], orgId: input.companyId, boundDomains: input.install.boundDomains ?? [] })[0];
    if (problem !== undefined) throw agentXError("RUNTIME_UNAVAILABLE", `${REGISTRY_PROBLEM_MESSAGES[problem.code]} (registry: ${problem.registry})`);
  }
  const { company, withheld } = await companyEntriesFor(input);
  const registries = [...prepareRegistriesOf(own), ...company];
  if (registries.length === 0) return withheld ? { registriesWithheld: true } : {};
  if (registries.length > REGISTRIES_MAX || new Set(registries.map((entry) => entry.name)).size !== registries.length) throw agentXError("RUNTIME_UNAVAILABLE", REGISTRIES_TOO_MANY);
  return { registries, ...(withheld ? { registriesWithheld: true as const } : {}) };
}

/** A company's entry (a package token held by the company), not a project's own CodeArtifact one. */
const isCompany = (entry: { kind: string }): boolean => entry.kind !== "codeartifact";
/** A company entry only a worker with the Maven and Python install step may be given: any format but npm, or GitHub Packages' Maven host (an older worker would read it as a project's own registry and hand the token to the project's setup commands). */
const needsFormats = (entry: { kind: string; format: string }): boolean => isCompany(entry) && entry.format !== "npm";

/**
 * What this worker can be told. The "settings could not be read" field goes only to a worker that lists it. A task's own start goes on without the company's entries when the worker cannot install them itself: withholding
 * keeps the rule (a token never reaches a worker that would hand it to project commands); refusing is for the strict setup check.
 */
function forWorkerOf(answer: RegistriesAnswer, input: { bestEffort?: boolean | undefined; features: readonly string[]; onCompanyDropped?: ((reason: "unreadable" | "worker_feature_missing") => void) | undefined }): RegistriesAnswer {
  const { registriesWithheld, registries } = answer;
  const told = registriesWithheld === true && input.features.includes(PREPARE_REGISTRIES_WITHHELD_FEATURE) ? { registriesWithheld } : {};
  if (input.bestEffort !== true || registries === undefined) return { ...(registries === undefined ? {} : { registries }), ...told };
  // A task's own start leaves out what its worker cannot install itself (never to a worker that would hand it to project commands): all company entries without the install step, the Maven and Python ones without the formats step.
  const keeps = (entry: PrepareRegistry): boolean => !isCompany(entry) || (input.features.includes(PREPARE_COMPANY_REGISTRIES_FEATURE) && (!needsFormats(entry) || input.features.includes(PREPARE_COMPANY_FORMATS_FEATURE)));
  const kept = registries.filter(keeps);
  if (kept.length === registries.length) return { registries, ...told };
  input.onCompanyDropped?.("worker_feature_missing");
  return kept.length === 0 ? told : { registries: kept, ...told };
}

/**
 * What the dispatcher puts in a PREPARE payload: the registries, or the sentence that ends the preparation (the install cannot serve them, the company's settings cannot be read, or the worker cannot take the
 * field and setup would run without the registry and fail on a 401). The AgentXError's own words only; never what a store said.
 */
export async function registriesForPrepare(input: Parameters<typeof registriesPrepareFor>[0] & { features: readonly string[] }): Promise<RegistriesAnswer | string> {
  let answer: RegistriesAnswer;
  try {
    answer = await registriesPrepareFor(input);
  } catch (error) {
    if (error instanceof AgentXError) return error.message.replace(/^[A-Z_]+: /u, "");
    throw error;
  }
  answer = forWorkerOf(answer, input);
  if (answer.registries === undefined) return answer;
  if (!input.features.includes(PREPARE_REGISTRIES_FEATURE)) return REGISTRY_FEATURE_MISSING;
  // A company's package token goes only to a worker that installs it in its own step (P2), never to one that would hand it to the project's setup commands.
  if (answer.registries.some(isCompany) && !input.features.includes(PREPARE_COMPANY_REGISTRIES_FEATURE)) return REGISTRY_FEATURE_MISSING;
  if (answer.registries.some(needsFormats) && !input.features.includes(PREPARE_COMPANY_FORMATS_FEATURE)) return REGISTRY_FEATURE_MISSING;
  return answer;
}
