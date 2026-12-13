// Batch WIKI-CODE: Ask's new `code_find` lookup (bounded path and name search), "ask about this page" and the asker's own history.
import { describe, expect, it } from "vitest";
import { ANSWER_LIMITS, AnswerListResponseSchema } from "@agentx/contracts";
import { parseTurn } from "../../packages/broker/src/core/answers/protocol.js";
import { TOOL_WORDS } from "../../packages/broker/src/core/answers/tools.js";
import { answersView } from "../../packages/broker/src/core-host/wiki-view-routes.js";
import { A, REFUND_TS, answer, body, codeSource, goodSentence, page, scriptedModel, tool, world } from "../support/answer-world.js";

const ADA = "ada";
const BOB = "bob";
const PATHS = ["src/refund.ts", "src/refund.test.ts", "src/pay/charge.ts", ".env", "config/secrets/id_rsa", "README.md"];

function ready() {
  const w = world();
  w.roles.add(`${A}/alpha/${ADA}`);
  w.roles.add(`${A}/alpha/${BOB}`);
  return w;
}
const withTree = (calls: { tree: number } = { tree: 0 }, complete = true) => ({
  ...codeSource({ "web/src/refund.ts": REFUND_TS }),
  async tree(repo: string, _commit: string, options: { max: number }) { calls.tree += 1; return repo === "web" ? { paths: PATHS.slice(0, options.max), complete } : undefined; },
});
const transcripts = (model: ReturnType<typeof scriptedModel>): string => model.turns.map((turn) => turn.transcript).join("\n=====\n");

describe("code_find", () => {
  it("the protocol knows it, and refuses nothing else new", () => {
    expect(parseTurn(JSON.stringify({ action: "tool", tool: "code_find", query: "refund" }))).toMatchObject({ kind: "tool", call: { tool: "code_find", query: "refund" } });
    expect(parseTurn(JSON.stringify({ action: "tool", tool: "code_grep", query: "refund" })).kind).toBe("other_tool");
    expect(parseTurn(JSON.stringify({ action: "tool", tool: "code_find" })).kind).toBe("bad");
  });

  it("lists matching paths only (every word must match), never a secret-shaped path, and the model then reads and cites the file as before", async () => {
    const w = ready();
    const code = withTree();
    const model = scriptedModel([tool({ tool: "code_find", query: "refund ts" }), tool({ tool: "code_find", query: "id_rsa" }), tool({ tool: "code_read", repo: "web", path: "src/refund.ts", from: 1, to: 7 }), answer([goodSentence])]);
    const result = await w.service({ model, code: () => code }).ask({ personId: ADA, project: "alpha", body: body() });
    expect(result.outcome).toBe("answered");
    const seen = transcripts(model);
    expect(seen).toContain("src/refund.ts");
    expect(seen).toContain("src/refund.test.ts");
    expect(seen).not.toContain("src/pay/charge.ts");
    expect(seen).not.toContain("id_rsa\n");
    expect(seen).toContain(TOOL_WORDS.findNone);
    // Paths only: the file's text came from code_read, not from the search.
    expect(model.turns[1]!.transcript).not.toContain("MAX_REFUND_DAYS");
  });

  it("is bounded: a few searches, a capped list, and a host with no tree says so", async () => {
    const w = ready();
    const many = { ...codeSource({ "web/src/refund.ts": REFUND_TS }), async tree() { return { paths: Array.from({ length: 200 }, (_value, n) => `src/file${String(n)}.ts`), complete: false }; } };
    const model = scriptedModel((_turn, n) => (n < ANSWER_LIMITS.codeFinds + 1 ? tool({ tool: "code_find", query: "file" }) : answer([])));
    await w.service({ model, code: () => many }).ask({ personId: ADA, project: "alpha", body: body() });
    expect(model.turns[0]!.system).toContain("code_find");
    const first = model.turns[1]!.transcript;
    expect(first.match(/src\/file\d+\.ts/gu)).toHaveLength(ANSWER_LIMITS.findHits);
    expect(transcripts(model)).toContain(TOOL_WORDS.findUsed);
    const none = scriptedModel([tool({ tool: "code_find", query: "refund" }), answer([])]);
    await w.service({ model: none, code: () => codeSource({ "web/src/refund.ts": REFUND_TS }) }).ask({ personId: ADA, project: "alpha", body: body() });
    expect(transcripts(none)).toContain(TOOL_WORDS.findUnavailable);
  });
});

describe("code_find by text", () => {
  it("adds the host's text search (paths only, plain words, bounded, never a secret-shaped path, no repeat of a path match); a search that fails is skipped", async () => {
    const w = ready();
    const asked: Array<{ repo: string; words: readonly string[]; max: number }> = [];
    const code = {
      ...withTree(),
      async search(repo: string, words: readonly string[], options: { max: number }) {
        asked.push({ repo, words, max: options.max });
        return { paths: ["src/refund.ts", "src/pay/charge.ts", "deploy/.env", ...Array.from({ length: 30 }, (_value, n) => `lib/l${String(n)}.ts`)], complete: false };
      },
    };
    const model = scriptedModel([tool({ tool: "code_find", query: "refund" }), tool({ tool: "code_find", query: "refund: repo:other/secret" }), answer([])]);
    await w.service({ model, code: () => code }).ask({ personId: ADA, project: "alpha", body: body() });
    // Plain words only: a qualifier the model writes is split into words, so the search never leaves the repository.
    expect(asked).toEqual([{ repo: "web", words: ["refund"], max: ANSWER_LIMITS.findTextHits }, { repo: "web", words: ["refund", "repo", "other", "secret"], max: ANSWER_LIMITS.findTextHits }]);
    const seen = model.turns[1]!.transcript.split("Reply now with ONE JSON object")[0]!;
    expect(seen.split(TOOL_WORDS.findByText)[0]).toContain("src/refund.ts");
    expect(seen).toContain(TOOL_WORDS.findByText);
    expect(seen.split(TOOL_WORDS.findByText)[1]).toContain("src/pay/charge.ts");
    expect(seen.split(TOOL_WORDS.findByText)[1]).not.toContain("src/refund.ts");
    expect(seen).not.toContain(".env");
    expect(seen.match(/lib\/l\d+\.ts/gu)?.length).toBe(ANSWER_LIMITS.findTextHits - 1);
    const failing = { ...codeSource({ "web/src/refund.ts": REFUND_TS }), async search() { throw new Error("rate limited"); } };
    const none = scriptedModel([tool({ tool: "code_find", query: "refund" }), answer([])]);
    await w.service({ model: none, code: () => failing }).ask({ personId: ADA, project: "alpha", body: body() });
    expect(transcripts(none)).toContain(TOOL_WORDS.unavailable);
  });
});

describe("ask about this page, and the asker's own history", () => {
  it("a page id tells the model where to start; a page that is not there changes nothing and is no error", async () => {
    const w = ready();
    await w.wiki(A).writePage("alpha", page("A-alpha"));
    const here = scriptedModel([answer([goodSentence])]);
    await w.service({ model: here }).ask({ personId: ADA, project: "alpha", body: body({ pageId: "billing" }) });
    expect(here.turns[0]!.transcript).toContain('wiki page "Billing A-alpha" (page id billing)');
    const gone = scriptedModel([answer([goodSentence])]);
    await w.service({ model: gone }).ask({ personId: ADA, project: "alpha", body: body({ pageId: "nope" }) });
    expect(gone.turns[0]!.transcript).not.toContain("is reading the wiki page");
    const bad = scriptedModel([answer([goodSentence])]);
    await expect(w.service({ model: bad }).ask({ personId: ADA, project: "alpha", body: body({ pageId: "../../x" }) })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("the history is the person's own questions only, newest first, with no one else's", async () => {
    const w = ready();
    const service = w.service({ model: scriptedModel([answer([goodSentence])]) });
    await service.ask({ personId: ADA, project: "alpha", body: body({ question: "First question about refunds?" }) });
    w.clock.now += 60_000;
    await service.ask({ personId: ADA, project: "alpha", body: body({ question: "Second question about refunds?" }) });
    await service.ask({ personId: BOB, project: "alpha", body: body({ question: "Bob asks about refunds?" }) });
    const mine = AnswerListResponseSchema.parse(await answersView(w.wiki(A), "alpha", ADA));
    expect(mine.entries.map((entry) => entry.question)).toEqual(["Second question about refunds?", "First question about refunds?"]);
    expect(mine.entries[0]).toMatchObject({ outcome: "answered", sources: [{ n: 1, repo: "web", path: "src/refund.ts" }] });
    expect(JSON.stringify(mine)).not.toContain("Bob asks");
    expect((await answersView(w.wiki(A), "alpha", "carol")).entries).toEqual([]);
  });
});
