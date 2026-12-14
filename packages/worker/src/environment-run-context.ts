// What the Get ready run shares between its steps (SESSION-1): the journal, the clock and money (the governor), the one model session, and the ONE place that says whether the AI may be used now.
//
// The AI is never needed to finish a repository whose lines pass. When it IS needed it must be available: the company's AI set up, the company's limits not stopping it (the gateway stops a company with no monthly AI
// limit, and a spent limit, with typed sentences), and the run's own cap not used up. When it is not, `aiOff()` says why in fixed words and the repository ends `needs you`; the repositories that need no AI still finish.
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import type { AppStartCandidate } from "@agentx/environment";
import { GATEWAY_STOP_FAILURES, SetupJournalEntrySchema, redactText, stopWords, type SetupJournalEntry } from "@agentx/contracts";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { RunNetwork } from "./setup-network.js";
import type { TaskSandbox } from "./task-sandbox.js";
import type { PiSessionHandle } from "./pi-session.js";
import { SetupSpendMeter, createSetupUsageReporter, type SetupUsageReporter } from "./run-spend.js";
import { checkTrackedFiles, type SetupAgentRepository, type SetupCommandRecord, type TrackedFilesVerdict } from "./sandbox-shell.js";
import { SetupAgentGovernor, centsFromDollars, shellOneLine } from "./run-governor.js";
import { createSetupWatchdog, type SetupWatchdog } from "./run-watchdog.js";
import { createEnvironmentTools, type EnvironmentTools } from "./environment-tools.js";
import { createRunNotes, type RunNotes } from "./environment-run-notes.js";
import type { EnvironmentRunInput } from "./environment-run.js";
import type { RepositoryPackageKeys } from "./package-key-files.js";

/** Why the AI cannot be used now, as the row's reason and one fixed sentence (never a provider's or a model's words). */
export interface AiOff { reason: "ai_not_set_up" | "run_budget_used"; note: string }

export const AI_NOT_SET_UP_NOTE = "This repository needs the AI, and the AI is not set up for this company yet.";
export const AI_USED_UP_NOTE = "The run used up its AI budget or its time before it could fix this repository. Press Continue.";
export const AI_NOT_ALLOWED_NOTE = "The AI model is not allowed for this company, so this repository could not be fixed.";

export interface RunState {
  session?: PiSessionHandle | undefined;
  cancelled: boolean;
  /** The repository the run is working on now: each command it journals says so. */
  repo?: string | undefined;
  /** Set once a broker refused journal entries that carry `repo`: the rest of the run leaves it out. */
  plainJournal?: boolean | undefined;
  /** Set when the gateway or the model refused the AI (a company with no monthly limit, a spent limit): no further AI attempt in this run. */
  aiStop?: AiOff | undefined;
  /** Where the current repository's AI spend started, and whether its own cap stopped it (the next turn could have cost more than was left). */
  repoStart?: number | undefined;
  repoCapHit?: boolean | undefined;
  sandbox?: TaskSandbox | undefined;
  currentOps?: BashOperations | undefined;
  fileTarget?: ReturnType<TaskSandbox["fileOpsTarget"]> | undefined;
  unsubscribe?: (() => void) | undefined;
  /** GET READY LOCAL AWS: stops the repository's test services start or round in progress (set while its services run). */
  servicesAbort?: (() => Promise<void>) | undefined;
}

export interface RunContext {
  input: EnvironmentRunInput;
  now: () => number;
  checkFiles: (repositories: ReadonlyArray<SetupAgentRepository>) => Promise<TrackedFilesVerdict>;
  network: RunNetwork;
  governor: SetupAgentGovernor;
  watchdog: SetupWatchdog;
  usage: SetupUsageReporter;
  tools: EnvironmentTools;
  /** What a person said to the run (the press's note, and later messages), held for the next AI prompt. */
  notes: RunNotes;
  spend: SetupSpendMeter | undefined;
  state: RunState;
  /** The commands the journal holds, waiting to be sent, and the websites this repository could not reach. */
  pending: SetupJournalEntry[];
  hostsOfRepo: string[];
  /** The scan of each repository and the trusted copy of its `.git`, both taken before the first command ran. */
  scans: Map<string, ScanRepo>;
  trusted: Map<string, string>;
  /** N3: the app start each repository's own files name, read before the first command ran (none: nothing to start, or the port is absent). */
  appStarts: Map<string, AppStartCandidate | undefined>;
  /** PR-5: the tool versions each repository's top folder asks for (what the commands will run with), read before the first command ran. Becomes the row's `toolchain`. */
  toolchains: Map<string, Record<string, string>>;
  /** What a proof command could not be given for each repository's top folder (`needs Go 1.27.5; Rovara offers Go 1.26.12`), read before the first command ran; the same decision a check makes. */
  toolchainRefusals: Map<string, readonly string[]>;
  /** The same decision asked of one check's text, read before the first command ran: the sentence that says why a proof check with this text could never run here, or undefined. */
  toolchainRefusers: Map<string, (commandText: string) => string | undefined>;
  /** The private registries each repository's files name (and whether it is untested for want of a package token), and where the preparation's package cache was copied to, both read before the first command ran. */
  packageKeys: Map<string, RepositoryPackageKeys>;
  cacheSnapshot: { path: string | undefined };
  /** Websites already asked for in this run (each is asked once). */
  seenHosts: Set<string>;
  /** Undoes the cancellation registration when the run ends. */
  unregister?: (() => void) | undefined;
  /** The agent's shell and file tools follow the repository's sandbox: this delegates to the current one. */
  delegatingOps: BashOperations;
  emit(record: SetupCommandRecord): void;
  refreshBlocked: () => Promise<void>;
  runSpendCents(): number;
  /** The whole run is over (a person's Stop, a stall, the wall clock). Not "the AI is used up". */
  over(): boolean;
  aiOff(): AiOff | undefined;
}

const RUN_OVER: ReadonlySet<string | undefined> = new Set(["time_used", "infrastructure", "changed_repository_files", "hosts_waiting"]);

export async function createRunContext(input: EnvironmentRunInput): Promise<RunContext> {
  const { ports } = input;
  const now = ports.now ?? Date.now;
  const state: RunState = { cancelled: false };
  const spend = input.price === undefined ? undefined : new SetupSpendMeter(input.price);
  const runSpendCents = (): number => {
    if (state.session === undefined || spend === undefined) return 0;
    return Math.max(centsFromDollars(state.session.getSessionStats().cost) ?? 0, centsFromDollars(spend.spentUsd) ?? 0);
  };
  const journal = journalOf();
  const network = await ports.startNetwork();
  const watchdog = createSetupWatchdog({ now, stallMs: ports.modelStallMs, abortConfirmMs: ports.abortConfirmMs, tickMs: ports.stallTickMs, onStall: () => { governor.stop("infrastructure"); } });
  const governor = new SetupAgentGovernor({
    limits: input.limits, now, spendCents: runSpendCents, nextTurnCents: () => (spend === undefined || state.session === undefined ? 0 : spend.reserveCents()),
    onStop: () => { watchdog.noteStop(); void state.session?.abort().catch(() => undefined); }, onEntry: (entry) => { journal.add(entry); },
  });
  const over = (): boolean => state.cancelled || RUN_OVER.has(governor.check()) || governor.secondsLeft() <= 0;
  const aiOff = (): AiOff | undefined => {
    if (input.ports.openSession === undefined || spend === undefined) return { reason: "ai_not_set_up", note: AI_NOT_SET_UP_NOTE };
    if (state.aiStop !== undefined) return state.aiStop;
    const word = governor.check();
    return over() || word === "budget_used" || word === "attempts_used" ? { reason: "run_budget_used", note: AI_USED_UP_NOTE } : undefined;
  };
  const refreshBlocked = async (): Promise<void> => { journal.blocked = await network.readBlocked().catch(() => journal.blocked); };
  return {
    input, now, checkFiles: ports.checkFiles ?? ((list) => checkTrackedFiles(list)), network, governor, watchdog, tools: createEnvironmentTools(), notes: createRunNotes(input.environmentRun.note), spend, state, over, aiOff, refreshBlocked, runSpendCents,
    usage: createSetupUsageReporter({ report: ports.reportUsage?.bind(ports), cacheRetention: input.cacheRetention, ownUsd: () => spend?.bookedUsd ?? 0 }),
    pending: journal.pending, hostsOfRepo: [], seenHosts: new Set<string>(), scans: new Map(), trusted: new Map(), appStarts: new Map(), toolchains: new Map(), toolchainRefusals: new Map(), toolchainRefusers: new Map(), packageKeys: new Map(), cacheSnapshot: { path: undefined }, emit: (record) => { journal.add(journal.entryOf(record, state.repo)); },
    delegatingOps: { exec: (command, cwd, options) => { if (state.currentOps === undefined) throw new Error("no sandbox"); return state.currentOps.exec(command, cwd, options); } },
  };
}

/** The journal of the run: deterministic commands and the agent's, numbered by this run (the broker keeps the first entry of a position). */
function journalOf() {
  const pending: SetupJournalEntry[] = [];
  const delivered: string[] = [];
  let n = 0;
  const journal = {
    pending, blocked: [] as string[],
    add(entry: Omit<SetupJournalEntry, "n">): void {
      const parsed = n >= 400 ? undefined : SetupJournalEntrySchema.safeParse({ ...entry, n: n + 1 });
      if (parsed?.success !== true) return;
      n += 1;
      pending.push(parsed.data);
    },
    entryOf(record: SetupCommandRecord, repo?: string): Omit<SetupJournalEntry, "n"> {
      const fresh = journal.blocked.filter((name) => !delivered.includes(name));
      delivered.push(...fresh);
      return {
        source: "agent", command: shellOneLine(redactText(record.command)).slice(0, 2_000) || "(empty command)", exitCode: record.exitCode === null ? null : Math.max(-1, Math.min(255, record.exitCode)),
        durationMs: Math.min(7_200_000, record.durationMs), timedOut: record.timedOut, flagged: record.flagged, blockedHosts: fresh.slice(0, 20), tail: record.tail, startedAt: new Date(record.startedAt).toISOString(),
        ...(repo === undefined ? {} : { repo }),
      };
    },
  };
  return journal;
}

/** The words of the gateway's own stop (a company with no monthly AI limit, a limit used up): the shared sentences. */
export const gatewayWords = (code: keyof typeof GATEWAY_STOP_FAILURES): string => GATEWAY_STOP_FAILURES[code];
export const limitWords = (stop: Parameters<typeof stopWords>[0]): string => stopWords(stop);
