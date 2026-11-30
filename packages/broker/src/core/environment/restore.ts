// Earlier revisions and putting one back (SAVE). A revision is never edited or moved: "restore" writes a NEW revision whose lines are an earlier one's (`restoredFrom`), so history only goes forward and the next save
// still counts from the current number (a pointer moved back would make the next revision collide with a row that already exists).
import { agentXError, type DocumentStore, type OrgId } from "@agentx/contracts";
import { ENVIRONMENT_REVISIONS_PAGE, ENVIRONMENT_WORDS, EnvironmentRestoreRequestSchema, EnvironmentRevisionSchema, type EnvironmentRevisions } from "@preplabsai/rovara-code-api";
import { invalid, refuseLine, refuseSelection, writeRevision, type EnvironmentWrite, type SaveEnvironmentDeps } from "./save.js";
import { environmentRevisionKey, readEnvironmentPointer, readEnvironmentRevision, recordBelongsTo } from "./store.js";

/** `GET .../environment/{repo}/revisions`: the repository's revisions, newest first (at most one page), without their lines. A row that does not read is left out. */
export async function listRevisions(store: Pick<DocumentStore, "get" | "query">, orgId: OrgId, project: string, repo: string): Promise<EnvironmentRevisions> {
  const pointer = await readEnvironmentPointer(store, orgId, project, repo);
  const first = environmentRevisionKey(orgId, project, repo, 1);
  const prefix = first.sk.slice(0, first.sk.lastIndexOf("#") + 1);
  const page = await store.query({ pk: first.pk, sk: { op: "beginsWith", prefix }, descending: true, limit: ENVIRONMENT_REVISIONS_PAGE });
  const revisions = page.items.flatMap((item) => {
    const parsed = EnvironmentRevisionSchema.safeParse(item);
    if (!parsed.success || parsed.data.repo !== repo) return [];
    const { revision, parent, digest, savedAt, savedBy, via, restoredFrom } = parsed.data;
    return [{ revision, parent, digest, savedAt, savedBy, via, ...(restoredFrom === undefined ? {} : { restoredFrom }), installLines: parsed.data.install.length, checks: parsed.data.checks.length }];
  });
  return { repo, current: pointer.kind === "none" ? 0 : pointer.revision ?? 0, revisions };
}

/** `POST .../environment/{repo}/restore`: the earlier revision's lines (with their own sources) become the next revision. Refused for a revision that is the current one, is missing, does not read, or was made for another address. */
export async function restoreEnvironment(deps: SaveEnvironmentDeps, input: EnvironmentWrite & { by: string; body: unknown }) {
  const parsed = EnvironmentRestoreRequestSchema.safeParse(input.body);
  if (!parsed.success) { const issue = parsed.error.issues[0]; throw invalid(`${issue?.path.join(".") || "restore"}: ${issue?.message ?? "not valid"}`); }
  const { revision, expectedRevision } = parsed.data;
  const { repository } = input;
  if (revision === expectedRevision) throw invalid("revision: that is the revision in use now");
  const earlier = await readEnvironmentRevision(deps.store, input.orgId, input.project, repository.name, revision);
  if (earlier === undefined) throw agentXError("NOT_FOUND", "that revision does not exist or cannot be read");
  if (!recordBelongsTo(earlier, repository)) throw invalid(ENVIRONMENT_WORDS.addressChanged);
  return writeRevision(deps, input, {
    expected: expectedRevision, via: "person", savedBy: { kind: "person", id: input.by }, actor: { type: "person", id: input.by }, restoredFrom: revision, details: { restoredFrom: revision },
    lines: () => ({
      install: earlier.install.map((line, index) => { refuseLine(line.text, repository, line.source, `install.${index}.text`); return line; }),
      // A restored revision is not proved (no run checked these lines now) and its checks start unmeasured: Get ready proves it again.
      checks: earlier.checks.map((check, index) => { refuseSelection(check, refuseLine(check.text, repository, check.source, `checks.${index}.text`), index); const { baseline: _baseline, ...rest } = check; void _baseline; return rest; }),
      noAutomatedTests: earlier.noAutomatedTests === undefined ? undefined : { at: earlier.noAutomatedTests.at, looked: [...earlier.noAutomatedTests.looked] },
      pending: earlier.pending as never,
    }),
  });
}
