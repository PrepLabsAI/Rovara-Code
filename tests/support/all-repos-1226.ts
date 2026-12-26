// OP-ALLREPOS 1226: a task whose change is in TWO repositories, on the whole Code path (`review-owed-world-1225.ts`): the merge job's verify, the reviews pass, the proof every surface reads. The same new test file sits at the SAME PATH in both
// repositories (`test/status.test.ts`), as in the beta task that showed the fault; the second repository's copy says something of its own so a reviewer that saw the wrong one would show. Only the first repository's pull request is registered until
// the test calls `registerApi()` (a publication that registers them one after the other, with the second a while later, or never).
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { keepTask } from "./review-owed-stored-1225.js";
import { answersFine, FLAT, HEAD, PATCHED, world, type Reply, type WorldOptions } from "./review-owed-world-1225.js";

export const WEB = "fx-web";
export const API = "fx-api";
export const TWO = createCandidateManifest([
  { repositoryId: WEB, commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) },
  { repositoryId: API, commitSha: HEAD, treeSha: "8".repeat(40), baseCommitSha: "6".repeat(40) },
]);
const urlOf = (name: string): string => `https://github.com/acme/${name}`;
/** What the second repository's test says: the same file path, other lines. `weak`: a test that asserts nothing. */
export const apiPatch = (weak: boolean): string => ["@@ -0,0 +1,4 @@", "+import { api } from '../src/app';", weak ? "+test('GET /status in the api', async () => { await api.inject('/status'); /* API_TEST_ASSERTS_NOTHING */ });" : "+test('GET /status in the api', async () => { expect((await api.inject('/status')).statusCode).toBe(200); });", "+", "+"].join("\n");
export const API_FILES = (weak: boolean) => [{ path: "test/status.test.ts", status: "added", patch: apiPatch(weak), additions: 4, deletions: 0 }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+api.get('/status', () => ({ ok: true }))", additions: 1, deletions: 0 }];

export type Decide = (prompt: string) => string | undefined;

export async function twoRepoWorld(options: WorldOptions & { reply?: Reply; weakApi?: boolean; decide?: Decide } = {}) {
  const w = await world(options.reply ?? answersFine, { shape: FLAT, candidate: TWO, stage: "PULL_REQUEST", state: "READY", noVerifiedRow: true, ...options });
  const deps = w.deps as unknown as { projects: { revision: () => Promise<unknown> }; tierReviewCall: (input: { prompt: string }) => Promise<string>; codeHosts: { require(kind: string, name: string): Record<string, unknown> } };
  deps.projects.revision = async () => ({ definition: { repositories: [WEB, API].map((name) => ({ name, url: urlOf(name), host: { kind: "fake" } })) } });
  const nameIn = (ref: unknown): string => [WEB, API].find((name) => JSON.stringify(ref).includes(`acme/${name}`))!;
  const host = deps.codeHosts.require("code-host", "fake");
  host["getChangeRequest"] = async (ref: unknown) => ({ state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: urlOf(nameIn(ref)) } });
  host["changedFiles"] = async (ref: unknown) => ({ files: nameIn(ref) === API ? API_FILES(options.weakApi === true) : PATCHED });
  // The code host's file at the head: each repository's own copy of the same path (the whole test file the reviewer is shown beside the diff).
  host["fileAtRevision"] = async (ref: { url: string }, path: string) => (path === "test/status.test.ts" ? `// WHOLE FILE OF ${ref.url.endsWith(API) ? API : WEB}\n` : undefined);
  const prompts: string[] = [];
  const inner = deps.tierReviewCall;
  deps.tierReviewCall = async (input) => { prompts.push(input.prompt); return options.decide?.(input.prompt) ?? inner(input); };
  const workflow = w.task.workflow as unknown as { stage: string; state: string; pullRequests: Array<Record<string, unknown>> };
  await keepTask(w);
  /** The second repository's pull request is registered: the publication completed. */
  const registerApi = async (): Promise<void> => {
    workflow.pullRequests.push({ ...workflow.pullRequests[0]!, repositoryId: API, number: 2, url: `${urlOf(API)}/pull/2` });
    workflow.stage = "WAIT_FOR_MERGE";
    workflow.state = "WAITING";
    await keepTask(w);
  };
  /** The prompts of the test review (not the kind review) asked so far. */
  const reviewPrompts = (): string[] => prompts.filter((prompt) => !prompt.includes("addedText"));
  return { ...w, prompts, reviewPrompts, registerApi, workflow };
}
export type TwoRepoWorld = Awaited<ReturnType<typeof twoRepoWorld>>;
