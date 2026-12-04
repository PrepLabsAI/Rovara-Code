// PLAN-CHECK-QUALITY-1204 review: `script-split-argument` must not flag legitimate checks (regular expressions with a slash in a character class, brackets inside strings, script files),
// and the shell line must round trip newlines, unicode and quotes through real shells.
import { describe, expect, it } from "vitest";
import { scriptSplitArgumentLints } from "../../packages/broker/src/developer/plan-script-split.js";
import { shellCommandText } from "@agentx/contracts";
import { execFileSync, spawnSync } from "node:child_process";
// CI runners have bash but not always zsh: the zsh half runs only where zsh is installed (the bash half always runs).
const hasZsh = spawnSync("zsh", ["-c", "true"]).status === 0;
const lint = (executable: string, args: string[]) => scriptSplitArgumentLints([{ executable, args }]);
describe("script-split-argument false positives and shell round trip", () => {
  const ok: Array<[string, string[]]> = [
    ["npm", ["test", "--", "--grep", "a b"]], ["node", ["script.js"]], ["python3", ["tests/check.py"]], ["python3", ["-m", "pytest", "-c", "pytest.ini"]],
    ["python3", ["-c", "import sys; sys.exit(0)", "README.md"]], ["python3", ["-c", "import re\nprint(re.match(r'a(b', 'x'))"]],
    ["python3", ["-c", "d={'a':[1,2]}; print(f\"{d['a'][0]}\")"]], ["python3", ["-c", "s='''x'''; print(s) # don't"]],
    ["python3", ["-c", "print('it\\'s')"]], ["python3", ["-c", "s='''a'b'''; t=\"\"\"say \"hi\" (\"\"\"; print(s, t)"]],
    ["node", ["-e", "const a=[1,2].map(x=>x/2); console.log(`${a}`)"]], ["node", ["-e", "console.log(/[/]/.test('/'))"]], ["node", ["-e", "console.log(/a\\/b/.test('a/b'))"]],
    ["node", ["-p", "JSON.parse(require('fs').readFileSync('package.json')).name"]],
    ["awk", ["END{exit NR==1?0:1}", "README.md"]], ["awk", ["-F:", "$1==\"x\"{f=1} END{exit !f}", "f"]], ["awk", ["/a\\/b/ {f=1} END{exit !f}", "f"]], ["awk", ["/[/]/ {f=1} END{exit !f}", "f"]],
    ["awk", ["-f", "prog.awk", "x"]], ["awk", ["BEGIN{print 1/2}"]], ["awk", ["{ n = a / b; m = c / d }"]],
  ];
  for (const [e, a] of ok) it(`legitimate ${e} ${JSON.stringify(a)}`, () => expect(lint(e, a)).toEqual([]));
  const bad: Array<[string, string[]]> = [["python3", ["-c", "import", "sys;", "sys.exit(0)"]], ["python3", ["-c", "s='''a'b"]],["awk", ["END{exit", "NR==1?0:1}", "README.md"]], ["node", ["-e", "const", "a=1"]]];
  for (const [e, a] of bad) it(`split program ${e}`, () => expect(lint(e, a)).toEqual(["script-split-argument"]));
  it("roundtrip newline unicode", () => {
    const args = ["a\nb", "héllo ✓", "'", "''", "a'b'c", "-", "~", "#x", "a=b c", "!x", "{a,b}", "=ls", "x=1"];
    const line = shellCommandText({ executable: "printf", args });
    const out = execFileSync("bash", ["-c", `set -- ${line}; shift; for a; do printf '%s\\0' "$a"; done`], { encoding: "utf8" });
    expect(out.split("\0").slice(0, -1)).toEqual(args);
  });
  it.skipIf(!hasZsh)("roundtrip newline unicode in zsh", () => {
    const args = ["a\nb", "héllo ✓", "'", "''", "a'b'c", "-", "~", "#x", "a=b c", "!x", "{a,b}", "=ls", "x=1"];
    const line = shellCommandText({ executable: "printf", args });
    const out2 = execFileSync("zsh", ["-c", `set -- ${line}; shift; for a; do printf '%s\\0' "$a"; done`], { encoding: "utf8" });
    expect(out2.split("\0").slice(0, -1)).toEqual(args);
  });
});
