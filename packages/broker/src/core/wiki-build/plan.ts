// Wiki W3: which pages a build writes, and in what order. Pure: no model, no read. Built from the free file map (W0) and the run's pinned repositories.
//
// Stages (plan section 3.2, the brief): (1) the overview and one page per repository; (2) module pages, most active first; (3) "How the repos connect", only with two or more
// repositories. The page limit cuts module pages, never stage 1 or the connections page (their slots are held first).
//
// What can change the order, and what cannot:
//   - the file map's own activity rank (busiest first), then size for areas with no rank;
//   - a person's "write first" chips, and folders the "Tell Rovara what matters" notes name exactly (as `repo/path` or a folder path that is a whole token of the notes), go first;
//   - "skip" chips (generated folders, on by default; old folders, off by default) leave folders out.
// The notes are only ever matched as text against the map's own folder names: nothing in them adds a page, a path or a repository, and they never become wiki text.
import { createHash } from "node:crypto";
import {
  AGENTX_NAME_PATTERN, WIKI_TOPICS_MAX, WIKI_TOPIC_FOLDERS_MAX, WIKI_TOPIC_PLAN_ID, WIKI_TOPIC_PURPOSE_MAX, WIKI_TOPIC_TITLE_MAX, WikiPageIdSchema, WikiTopicPlanDraftSchema, type WikiFileMap, type WikiPagePlan,
} from "@agentx/contracts";
import { wikiStoredText } from "./check.js";

/** The store's page id of a repository's page. */
export const repoPageId = (repo: string): string => `repo-${repo}`;
/**
 * The store's page id of a module page: `m-<repo>-<folder as a slug>-<8 hex>`, at most 120 characters. The hash covers the exact repository and folder, so two folders whose slugs agree
 * (`src/a_b` and `src/a-b`) still get different pages.
 */
export function modulePageId(repo: string, path: string): string {
  const hash = createHash("sha256").update(`${repo}\0${path}`, "utf8").digest("hex").slice(0, 8);
  const slug = path.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  const head = `m-${repo}-${slug}`.slice(0, 120 - 9).replace(/-+$/u, "");
  return `${head}-${hash}`;
}

/** The architecture page's id (one per project). */
export const ARCHITECTURE_PAGE_ID = "architecture";

/** A topic the build's planning step chose: one idea across folders. Plain data, cleaned. */
export interface PlannedTopic { title: string; purpose: string; folders: Array<{ repo: string; path?: string | undefined }> }

/**
 * The store's page id of a topic page: `topic-<title as a slug>-<8 hex>`. The hash covers the exact title, so two titles that share a slug still get different pages, and the same title keeps its page across builds
 * (notes and flags stay on it).
 */
export function topicPageId(title: string): string {
  const hash = createHash("sha256").update(`topic\0${title}`, "utf8").digest("hex").slice(0, 8);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60).replace(/-+$/u, "") || "topic";
  return `topic-${slug}-${hash}`;
}

/** The plan entry of a planned topic. */
export function topicPagePlan(topic: PlannedTopic, position: number): WikiPagePlan {
  return { id: topicPageId(topic.title), kind: "topic", stage: 4, title: topic.title, purpose: topic.purpose, ...(topic.folders.length === 0 ? {} : { folders: topic.folders }), position, order: "fixed" };
}

/** The topics a plan already holds, as data (for a later build to carry). */
export const topicsOfPlan = (pages: readonly WikiPagePlan[]): PlannedTopic[] =>
  pages.flatMap((page) => (page.kind === "topic" && page.title !== undefined && page.purpose !== undefined ? [{ title: page.title, purpose: page.purpose, folders: page.folders ?? [] }] : []));

/**
 * What the planning step's answer becomes: topic pages, and ONLY data the broker accepts. Titles and purposes are cleaned (hidden characters out, one line, redacted, frame tags broken, bounded); a folder is kept only when the
 * file map's own listing names it for that repository (`known`: repository -> the folders the plan has module pages for, plus the repository itself); a topic with no usable repository is dropped; titles are unique;
 * the count is capped by the build's page room and `WIKI_TOPICS_MAX`. Nothing in the answer names a path to read, an instruction or a page id. Never throws.
 */
export function acceptTopicPlan(raw: unknown, input: { repositories: ReadonlySet<string>; folders: ReadonlyMap<string, ReadonlySet<string>>; room: number }): PlannedTopic[] {
  const parsed = WikiTopicPlanDraftSchema.safeParse(raw);
  if (!parsed.success) return [];
  const topics: PlannedTopic[] = [];
  const seen = new Set<string>();
  for (const topic of parsed.data.topics) {
    if (topics.length >= Math.min(WIKI_TOPICS_MAX, Math.max(0, input.room))) break;
    const title = wikiStoredText(topic.title, WIKI_TOPIC_TITLE_MAX);
    const purpose = wikiStoredText(topic.purpose, WIKI_TOPIC_PURPOSE_MAX);
    if (title === "" || purpose === "" || seen.has(title.toLowerCase())) continue;
    const folders = acceptTopicFolders(topic.folders, input);
    if (folders.length === 0) continue;
    seen.add(title.toLowerCase());
    topics.push({ title, purpose, folders });
  }
  return topics;
}

/** A topic's folders the broker keeps: a repository of the build (the whole repository), or a folder the plan has a module page for; each once, at most `WIKI_TOPIC_FOLDERS_MAX`. */
function acceptTopicFolders(raw: ReadonlyArray<{ repo: string; path?: string | undefined }>, input: { repositories: ReadonlySet<string>; folders: ReadonlyMap<string, ReadonlySet<string>> }): PlannedTopic["folders"] {
  const folders: PlannedTopic["folders"] = [];
  for (const folder of raw) {
    if (folders.length >= WIKI_TOPIC_FOLDERS_MAX) break;
    const path = folder.path === undefined || folder.path === "" || folder.path === "." ? undefined : folder.path;
    const known = input.repositories.has(folder.repo) && (path === undefined || input.folders.get(folder.repo)?.has(path) === true);
    if (known && !folders.some((entry) => entry.repo === folder.repo && entry.path === path)) folders.push(path === undefined ? { repo: folder.repo } : { repo: folder.repo, path });
  }
  return folders;
}

/** The folders a topic planning step may name: the plan's own module pages, per repository. */
export function planFolders(pages: readonly WikiPagePlan[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const page of pages) if (page.kind === "module" && page.repo !== undefined && page.path !== undefined) (out.get(page.repo) ?? out.set(page.repo, new Set()).get(page.repo)!).add(page.path);
  return out;
}

/** The kinds of area a module page is written for. Tests, docs and config are read for other pages but get no page of their own. */
const MODULE_AREA_KINDS: ReadonlySet<string> = new Set(["source", "other"]);

/** The most left-out folders a build keeps by name (the build record's own `skipped` limit). */
export const WIKI_LEFT_OUT_MAX = 200;

export interface WikiPlanInput {
  map: WikiFileMap;
  /** The repositories the run reads (pinned at start). A map repository not in it gets no page. */
  repositories: readonly string[];
  /** Page limit of the run. */
  pages: number;
  /** The chip ids a person turned on, or undefined for the map's defaults (`defaultOn`). */
  chipsOn?: readonly string[] | undefined;
  notes?: string | undefined;
  /**
   * The topics an earlier build planned (they keep their pages). Undefined: topics were never planned for this wiki, so the plan holds the planning step first. An empty list: planned, and nothing was worth a topic page.
   */
  topics?: readonly PlannedTopic[] | undefined;
}

export interface WikiPlan {
  pages: WikiPagePlan[];
  /** Module pages that did not fit the page limit (or the map's per-repository cap). */
  modulesLeftOut: number;
  /** The folders those module pages were for, in the order they would have been written (at most `WIKI_LEFT_OUT_MAX`; `modulesLeftOut` is the whole count). */
  leftOut: Array<{ repo: string; path: string }>;
  /** Areas left out by a skip chip. */
  skipped: number;
}

const isWholeToken = (text: string, token: string): boolean => {
  if (token === "") return false;
  for (let from = text.indexOf(token); from !== -1; from = text.indexOf(token, from + 1)) {
    const before = from === 0 ? "" : text[from - 1]!;
    const after = text[from + token.length] ?? "";
    const afterNext = text[from + token.length + 1] ?? "";
    // "src/api" in the notes names src/api, not src: a "/" after the token counts only when nothing name-like follows it ("src/" at a sentence end).
    const endsHere = !/[A-Za-z0-9_-]/u.test(after) && !(after === "/" && /[A-Za-z0-9_.-]/u.test(afterNext));
    if (!/[A-Za-z0-9_./-]/u.test(before) && endsHere) return true;
  }
  return false;
};

const underFolder = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The pages every plan has before its module pages: the planning step (once per wiki), the overview, one page per repository, how the repos connect, the architecture page and the known topics. */
function fixedPagesOf(input: Pick<WikiPlanInput, "pages" | "topics">, repos: readonly string[]) {
  const topicCap = Math.min(WIKI_TOPICS_MAX, Math.floor(Math.max(0, input.pages) / 10));
  const planStep: WikiPagePlan[] = input.topics === undefined && repos.length > 0 && topicCap > 0 ? [{ id: WIKI_TOPIC_PLAN_ID, kind: "topic_plan", stage: 1, position: 0, order: "fixed" }] : [];
  const stage1: WikiPagePlan[] = [
    ...planStep,
    { id: "overview", kind: "overview", stage: 1, position: 0, order: "fixed" },
    ...repos.map((repo, index): WikiPagePlan => ({ id: repoPageId(repo), kind: "repo", stage: 1, repo, position: index + 1, order: "fixed" })),
  ];
  const connections: WikiPagePlan[] = repos.length >= 2 ? [{ id: "connections", kind: "connections", stage: 3, position: repos.length + 1, order: "fixed" }] : [];
  // Stage 4, written last: ONE architecture page, then the topics (known ones now; the planning step's are added when it answers).
  const architecture: WikiPagePlan[] = repos.length > 0 ? [{ id: ARCHITECTURE_PAGE_ID, kind: "architecture", stage: 4, position: 0, order: "fixed" }] : [];
  // Topics may take a tenth of the page limit at most (never more than `WIKI_TOPICS_MAX`), so a small limit still gets its module pages.
  const knownTopics = (input.topics ?? []).slice(0, topicCap).map((topic, index) => topicPagePlan(topic, index));
  return { planStep, stage1, connections, architecture, knownTopics, topicRoom: input.topics === undefined ? topicCap : knownTopics.length };
}

/** The plan. Never throws; a map area whose name cannot be a page id is left out. */
export function planWikiPages(input: WikiPlanInput): WikiPlan {
  const pinned = new Set(input.repositories);
  const repos = input.map.repositories.filter((repo) => repo.status !== "unavailable" && pinned.has(repo.name) && AGENTX_NAME_PATTERN.test(repo.name));
  const chipsOn = input.chipsOn === undefined ? new Set(input.map.chips.filter((chip) => chip.defaultOn).map((chip) => chip.id)) : new Set(input.chipsOn);
  const activeChips = input.map.chips.filter((chip) => chipsOn.has(chip.id));
  const skips = activeChips.filter((chip) => chip.kind !== "write_first");
  const firsts = activeChips.filter((chip) => chip.kind === "write_first");
  const notes = (input.notes ?? "").normalize("NFKC");

  const { planStep, stage1, connections, architecture, knownTopics, topicRoom } = fixedPagesOf(input, repos.map((repo) => repo.name));

  type Candidate = { page: WikiPagePlan; first: number; rank: number; files: number; commits: number };
  const candidates: Candidate[] = [];
  let skipped = 0;
  let overRepoCap = 0;
  const overCapAreas: Array<{ repo: string; path: string }> = [];
  const perRepoCap = Math.max(0, input.map.limits.modulePagesPerRepository);
  for (const repo of repos) {
    let taken = 0;
    for (const area of repo.areas) {
      if (!MODULE_AREA_KINDS.has(area.kind)) continue;
      const id = modulePageId(repo.name, area.path);
      if (!WikiPageIdSchema.safeParse(id).success) continue;
      if (skips.some((chip) => chip.repo === repo.name && underFolder(area.path, chip.path))) { skipped += 1; continue; }
      if (taken >= perRepoCap) { overRepoCap += 1; overCapAreas.push({ repo: repo.name, path: area.path }); continue; }
      taken += 1;
      const chipFirst = firsts.findIndex((chip) => chip.repo === repo.name && underFolder(area.path, chip.path));
      const named = isWholeToken(notes, `${repo.name}/${area.path}`) || isWholeToken(notes, area.path);
      const first = chipFirst !== -1 ? chipFirst : named ? firsts.length : Number.POSITIVE_INFINITY;
      const order: WikiPagePlan["order"] = Number.isFinite(first) ? "write_first" : area.rank !== undefined ? "activity" : "size";
      candidates.push({ page: { id, kind: "module", stage: 2, repo: repo.name, path: area.path, parentId: repoPageId(repo.name), position: 0, order }, first, rank: area.rank ?? Number.POSITIVE_INFINITY, files: area.files, commits: area.commits ?? 0 });
    }
  }
  candidates.sort((a, b) => a.first - b.first || a.rank - b.rank || b.commits - a.commits || b.files - a.files || (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : 0));
  const room = Math.max(0, Math.floor(input.pages) - stage1.length - connections.length - architecture.length - topicRoom);
  const modules = candidates.slice(0, room).map((candidate, index) => ({ ...candidate.page, position: index }));
  const fixed = [...stage1, ...connections, ...architecture].slice(0, Math.max(0, Math.floor(input.pages) + planStep.length));
  const pages = [...fixed.filter((page) => page.stage === 1), ...modules, ...fixed.filter((page) => page.stage === 3), ...fixed.filter((page) => page.stage === 4), ...knownTopics];
  const leftOut = [...candidates.slice(room).map((candidate) => ({ repo: candidate.page.repo!, path: candidate.page.path! })), ...overCapAreas].slice(0, WIKI_LEFT_OUT_MAX);
  return { pages, modulesLeftOut: Math.max(0, candidates.length - modules.length) + overRepoCap, leftOut, skipped };
}
