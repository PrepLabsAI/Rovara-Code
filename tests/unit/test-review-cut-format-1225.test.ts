// OP-CUT 1225: the FORMAT a cut answer must start as (`cutAskOf`): an entry list `{"answers":[ e, e, … ]}`, one object per entry, each an id the call asked and once, commas between entries and nowhere else. Anything else stops every
// requirement of the call (a cut that is not the format shows nothing of any requirement). Each row is a visible text (a good entry for 1 and 2 are written whole where they are named) and what each of the 3 requirements is kept as.
import { describe, expect, it } from "vitest";
import { PASSED } from "../support/cut-world-1225.js";
import { cutAsk } from "../support/cut-ask-1225.js";

const E = (id: string | number, over: object = {}): string => JSON.stringify({ id, ...PASSED, ...over });
const OPEN = "{\"answers\":[";
const STOP = { "1": "stopped", "2": "stopped", "3": "stopped" } as const;
const ASK = { "1": "ask_again", "2": "ask_again", "3": "ask_again" } as const;
const ROWS: Array<[string, string, Record<string, string>]> = [
  ["an id twice, both whole and good", `${OPEN}${E("1")},${E("1")},`, STOP],
  ["an id twice, the second cut", `${OPEN}${E("1")},{"id":"1","checks":{"pass":tr`, STOP],
  ["a number for the id, whole", `${OPEN}${E(2)},`, STOP],
  ["an array for the id, cut", `${OPEN}{"id":["2"],"checks":{"pass":`, STOP],
  ["a comma before the first entry", `${OPEN},${E("1")},`, STOP],
  ["two commas between entries", `${OPEN}${E("1")},,${E("2")}`, STOP],
  ["no comma between entries", `${OPEN}${E("1")} ${E("2")}`, STOP],
  ["a comma after the last entry, then the end of the list", `${OPEN}${E("1")},]}`, STOP],
  ["an id in a nested object of the entry that is cut", `${OPEN}{"checks":{"id":"1","pass":true`, STOP],
  ["the id's key and value with no colon between", `${OPEN}{"id" "1","checks"`, STOP],
  ["an unbalanced bracket in an entry", `${OPEN}{"id":"1","checks":]`, STOP],
  ["a stray top-level key before the list", `{"summary":"x","answers":[${E("1")},${E("2")}]}`, STOP],
  ["another key for the list", `{"results":[${E("1")},`, STOP],
  ["the list is not a list", `{"answers":{"1":true`, STOP],
  ["text after the list that is not its end", `${OPEN}${E("1")},${E("2")},${E("3")}], "summary": "x"}`, STOP],
  ["prose first", `Here is my answer: ${OPEN}${E("1")},`, STOP],
  ["an array as the answer", `[${E("1")},`, STOP],
  ["a good entry whole, then a cut in the middle of a second, whose id is not visible yet", `${OPEN}${E("1")},{"checks":{"pass":tru`, { "1": "ask_again", "2": "stopped", "3": "stopped" }],
  // An entry that never closes swallows the next ones: what it hides cannot be told from what is not begun, so nothing is asked again (not even the complete good entry before it).
  ["a cut entry that holds a second `\"id\":` (the entry before it never closed)", `${OPEN}${E("1")},{"id":"2","checks":{"pass":false},"failsForRightReason":{"pass":true},"id":"3"`, STOP],
  ["a cut entry that names another asked id as a key", `${OPEN}${E("1")},{"id":"2","checks":{"pass":false},"3":{"pass":true`, STOP],
  ["a cut entry with no id visible that names another asked id as an id value", `${OPEN}${E("1")},{"checks":{"pass":false},"note":{"x":"id"},"detail":"id":"3"`, STOP],
  ["a cut entry whose reason only says another id in words is not that", `${OPEN}${E("1")},{"id":"2","checks":{"pass":false,"reason":"requirement 3 is the same"`, { "1": "ask_again", "2": "stopped", "3": "ask_again" }],
  ["leading white space and newlines, then the opening fence", `\n  \`\`\`json\n${OPEN}${E("1")},`, ASK],
  ["a fence with no language", `\`\`\`\n${OPEN}${E("1")},`, ASK],
  ["a fence and then pretty-printed opening", `\`\`\`json\n{\n  "answers": [\n    ${E("1")},`, ASK],
  ["the closing of a whole answer, with its fence", `${OPEN}${E("1")},${E("2")},${E("3")}]}\n\`\`\``, ASK],
  ["the text ends inside the opening", `{"answ`, ASK],
  ["only a fence mark", "``", ASK],
  ["nothing", "", ASK],
];

describe("the format a cut answer must start as", () => {
  it.each(ROWS)("%s", async (_label, text, want) => {
    expect(await cutAsk(text)).toEqual(want);
  });
});
