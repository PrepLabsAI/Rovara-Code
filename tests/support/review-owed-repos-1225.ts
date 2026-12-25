// OP-REPOS 1225: a task with SEVERAL pull requests in the review-owed world (`review-owed-world-1225.ts`): two repositories, one pull request each, each in the state the test names, with a kept diff for each, a code host that answers
// by the pull request's state, and the pull requests' texts as the host keeps them.
import { publishedDiffKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { CODE, HEAD, type World } from "./review-owed-world-1225.js";

export type PullRequestState = "OPEN" | "MERGED" | "CLOSED";
export const REPOS = ["fx-web", "fx-api"] as const;
const urlOf = (name: string): string => `https://github.com/acme/${name}`;

export async function twoRepos(w: World, states: readonly [PullRequestState, PullRequestState], initialText = "") {
  const deps = w.deps as unknown as { projects: Record<string, unknown>; codeHosts: { require(kind: string, name: string): Record<string, unknown> } };
  deps.projects["revision"] = async () => ({ definition: { repositories: REPOS.map((name) => ({ name, url: urlOf(name), host: { kind: "fake" } })) } });
  const workflow = w.task.workflow as unknown as { pullRequests: Array<Record<string, unknown>> };
  const first = workflow.pullRequests[0]!;
  workflow.pullRequests = REPOS.map((name, index) => ({ ...first, repositoryId: name, number: index + 1, url: `${urlOf(name)}/pull/${String(index + 1)}`, state: states[index]! }));
  const bodies = new Map<string, string>(REPOS.map((name) => [name, initialText]));
  const writes: string[] = [];
  const nameIn = (ref: unknown): string => REPOS.find((name) => JSON.stringify(ref).includes(`acme/${name}`))!;
  const hostStateOf = (name: string): string => { const state = (workflow.pullRequests.find((entry) => entry["repositoryId"] === name)!["state"] as PullRequestState); return state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed"; };
  const host = deps.codeHosts.require("code-host", "fake");
  host["getChangeRequest"] = async (ref: unknown) => ({ state: hostStateOf(nameIn(ref)), headRevision: HEAD, body: bodies.get(nameIn(ref)), sourceBranch: "rovara/x", targetBranch: "main", ref: { url: urlOf(nameIn(ref)) } });
  host["updateChangeRequest"] = async (ref: unknown, input: { body: string }) => { bodies.set(nameIn(ref), input.body); writes.push(nameIn(ref)); };
  for (const [index, name] of REPOS.entries()) await w.store.put({ item: { pk: w.workspace.pk, sk: `PULL_REQUEST#${name}#${String(index + 1).padStart(10, "0")}`, entityType: "PULL_REQUEST", body: initialText, repositoryId: name, number: index + 1 } });
  // The second repository's kept diff: the first's, as the publication kept it for its own repository.
  const kept = await w.store.get(publishedDiffKey(w.workspace, CODE.digest, "fx-web"));
  if (kept !== undefined) await w.store.put({ item: { ...kept, ...publishedDiffKey(w.workspace, CODE.digest, "fx-api"), repositoryId: "fx-api", number: 2 } });
  const setState = (name: (typeof REPOS)[number], state: PullRequestState): void => { workflow.pullRequests.find((entry) => entry["repositoryId"] === name)!["state"] = state; };
  return { bodies, writes, setState, workflow };
}
