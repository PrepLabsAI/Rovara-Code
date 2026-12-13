// AI behaviour checks: the CHECKS run's step (run-task.ts calls it once, after the eval's slot). It pins the check's candidate and round, runs the slot (prompt-check-slot.ts), saves `prompt-checks.json` and says one progress line.
// Never throws and never blocks: whatever stops it is a fixed reason in the artifact. It returns the candidate the run's result names (re-read after the step, so a tree that changed is seen by the broker).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROMPT_CHECKS_ARTIFACT, createCandidateManifest, promptCheckLineOf, type PromptChecksPayload } from "@agentx/contracts";
import { candidatePromptChanges, withEvalChangedPromptClassifier } from "./eval-changed-prompt.js";
import { withEvalPinnedCandidate } from "./eval-plan-source.js";
import { readCandidateRepositories, type CandidateRepositoryIdentity, type CandidateRepositoryInput } from "./candidate.js";
import type { PromptCheckHost } from "./prompt-check-binding.js";
import { runPromptChecksSlot } from "./prompt-check-slot.js";

export interface PromptChecksStepInput {
  readonly payload: PromptChecksPayload | undefined;
  readonly host: ((payload: PromptChecksPayload) => PromptCheckHost | undefined) | undefined;
  readonly status: string;
  readonly repositories: readonly CandidateRepositoryInput[];
  readonly candidateBefore: CandidateRepositoryIdentity[];
  readonly candidateAfter: CandidateRepositoryIdentity[];
  readonly sandboxName: string | undefined;
  readonly remainingMs: number;
  readonly signal: AbortSignal;
  readonly artifactSink: (artifact: { name: string; mediaType: string; content: string }) => Promise<unknown>;
  readonly events: { append(kind: string, fields: Record<string, unknown>): Promise<unknown> };
}

export async function runPromptChecksStep(input: PromptChecksStepInput): Promise<CandidateRepositoryIdentity[]> {
  const { payload } = input;
  if (payload === undefined || input.signal.aborted) return input.candidateAfter;
  let scratch: string | undefined;
  let artifact: Awaited<ReturnType<typeof runPromptChecksSlot>>;
  try {
    scratch = await mkdtemp(join(tmpdir(), "rvp-"));
    const scratchDir = scratch;
    const base = input.repositories.length === 1 ? input.repositories[0]?.baseCommitSha : undefined;
    const round = { workingSandbox: input.sandboxName ?? null, roundBudgetMs: Math.max(1, input.remainingMs), scratchDir };
    artifact = await withEvalPinnedCandidate(input.repositories, input.candidateBefore, input.signal, async () => {
      const report = await candidatePromptChanges(input.repositories, input.candidateBefore, input.signal, base);
      return await withEvalChangedPromptClassifier(input.repositories, input.candidateBefore, input.signal, async () => (base === undefined ? undefined : { key: { baseCommit: base } }),
        () => runPromptChecksSlot({ payload, status: input.status, candidateDigest: createCandidateManifest(input.candidateBefore).digest, host: input.host?.(payload), report, signal: input.signal, stageMs: Math.max(1, Math.min(input.remainingMs, 10 * 60_000)) }));
    }, round);
  } catch { artifact = undefined; }
  finally { if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
  if (artifact !== undefined) {
    const line = promptCheckLineOf(artifact);
    if (line !== undefined) await input.events.append("progress", { message: line });
    try { await input.artifactSink({ name: PROMPT_CHECKS_ARTIFACT, mediaType: "application/json", content: JSON.stringify(artifact) }); }
    catch { await input.events.append("progress", { message: "AI behaviour check result could not be saved." }); }
  }
  const after = await readCandidateRepositories(input.repositories);
  return createCandidateManifest(after).digest !== createCandidateManifest(input.candidateAfter).digest ? after : input.candidateAfter;
}
