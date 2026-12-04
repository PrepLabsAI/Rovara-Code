// `script-split-argument` reads a `/` after an operand as a division, so correct node code is not read as an unclosed regular expression. After an identifier, a number, `)`, `]` and `++` or `--` the slash divides;
// after an operator or an opening bracket it still starts a regular expression, and a split program is still flagged.
import { describe, expect, it } from "vitest";
import { scriptSplitArgumentLints } from "../../packages/broker/src/developer/plan-script-split.js";

const lint = (executable: string, args: string[]) => scriptSplitArgumentLints([{ executable, args }]);

describe("script-split-argument: a slash after an operand divides", () => {
  const divides = [
    "let i=0; console.log(i++ / 2)",
    "let i=3; console.log(i-- / 2 + 1)",
    "let i=1; const a=4; console.log(i++ / 2, a / 2)",
    "console.log((6) / 2)",
    "const a=[4]; console.log(a[0] / 2)",
    "const n=8; console.log(n / 2 / 2)",
    "console.log(10 / 4)",
    "let i=2; const x=(i++) / 2; console.log(x)",
  ];
  for (const script of divides) it(`node ${JSON.stringify(script)} is not flagged`, () => expect(lint("node", ["-e", script])).toEqual([]));

  it("a regular expression after an operator is still a regular expression", () => {
    expect(lint("node", ["-e", "console.log(1 + /a[(]/.test('a('))"])).toEqual([]);
    expect(lint("node", ["-e", "console.log(x=/a(/.source)"])).toEqual([]);
    expect(lint("node", ["-e", "console.log(/a\\/b/.test('a/b'))"])).toEqual([]);
  });

  it("a split program is still flagged", () => {
    expect(lint("node", ["-e", "const", "a=i++", "/", "2"])).toEqual(["script-split-argument"]);
    expect(lint("node", ["-e", "console.log(i++", "/", "2)"])).toEqual(["script-split-argument"]);
    expect(lint("node", ["-e", "console.log((i++ / 2"])).toEqual(["script-split-argument"]);
    expect(lint("python3", ["-c", "import", "sys"])).toEqual(["script-split-argument"]);
  });
});
