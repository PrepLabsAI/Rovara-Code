// PR #1988 review: an inline script (`python3 -c`, `node -e`) may count as a check that READS a document and so prove its text (FABLE-FIX-DESIGN-1207 2.8). The AI model writes these scripts, and the answer is what a
// customer is told is proven, so the first rule (a list of dangerous words) was probed with scripts that always pass or run code: most got through (`import subprocess as s`, `os.popen`, `getattr`, `ctypes`, `assert True`,
// `try/except`, a project module, ruby `system`, `NODE_OPTIONS`). The rule became a word allowlist; a second, independent review broke that too (ROUND 2 below: `x=exec(..); exec=1` ran code because a name was allowed
// anywhere once the script assigned it; `assert ('x' in t,)`, `1 if C and 0 else 0`, `t.count('x') >= 0`, `'x' in t + 'x'`, `re.search('.*', t)` always passed). The rule is now a grammar (inline-read-check.ts). Every
// script below that always passes, runs code, writes, or reads another file must be refused; the usual read-and-compare shapes must still count.
import { describe, expect, it } from "vitest";
import { inlineScriptIsReadOnlyCheck, inlineScriptMayLoadRepositoryModule, inlineScriptReadPaths, type InlineCommand, type PlanDocument } from "../../packages/contracts/src/index.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { commandNamesDocument } from "../../packages/broker/src/core/proof/content-only.js";
import { readsOneOf } from "../../packages/broker/src/developer/plan-quality.js";

const py = (script: string): InlineCommand => ({ executable: "python3", args: ["-c", script] });
const nd = (script: string): InlineCommand => ({ executable: "node", args: ["-e", script] });
const R = "t=open('README.md').read(); ";
const NODE_OK = "process.exit(require('fs').readFileSync('README.md','utf8').includes('x') ? 0 : 1)";

const REFUSED: Record<string, InlineCommand> = {
  "assert True": py(R + "assert True"),
  "assert t==t": py(R + "assert t==t"),
  "exit 0 if True": py("import sys; " + R + "sys.exit(0 if True else 1)"),
  "always-true literal compare": py("import sys; " + R + "sys.exit(0 if 'x' in 'xx' else 1)"),
  "len(t) >= 0": py("import sys; " + R + "sys.exit(0 if len(t)>=0 else 1)"),
  "empty literal in": py("import sys; " + R + "sys.exit(0 if '' in t else 1)"),
  "or a constant": py("import sys; " + R + "sys.exit(0 if 'x' in t or 1 else 1)"),
  "same status both ways": py("import sys; " + R + "sys.exit(0 if 'x' in t else 0)"),
  "dead raise behind if False": py(R + "if False: raise SystemExit(1)\nprint(t=='x')"),
  "exit(False)": py("import sys; " + R + "sys.exit(False)"),
  "exit(not True)": py("import sys; " + R + "sys.exit(not True)"),
  "exit(0) before the real exit": py("import sys; " + R + "sys.exit(0); sys.exit(0 if 'x' in t else 1)"),
  "try/except swallows the assert": py("import sys\ntry:\n  " + R + "assert t=='x'\nexcept BaseException: pass"),
  "sys.exit replaced": py("import sys; sys.exit=lambda *a: None; " + R + "sys.exit(t!='x')"),
  "exit = print": py("exit = print; " + R + "exit(0 if 'x' in t else 1)"),
  "sys reassigned": py("import sys; sys = 'a'; " + R + "sys.exit(0 if 'x' in t else 1)"),
  "os._exit(0)": py("import os,sys; " + R + "os._exit(0); sys.exit(t!='x')"),
  "python -O drops asserts": { executable: "python3", args: ["-O", "-c", R + "assert t=='x'"] },
  "extra args after the script": { executable: "python3", args: ["-c", "import sys; " + R + "sys.exit(t!='x')", "-m", "pytest"] },
  exec: py("import sys; " + R + "exec('import os'); sys.exit(t!='x')"),
  eval: py("import sys; " + R + "eval('1'); sys.exit(t!='x')"),
  "__import__": py("import sys; " + R + "__import__('os').system('pytest'); sys.exit(t!='x')"),
  "getattr os system": py("import sys,os; " + R + "getattr(os,'sys'+'tem')('pytest'); sys.exit(t!='x')"),
  "builtins getattr exec": py("import sys,builtins; " + R + "getattr(builtins,'ex'+'ec')('import os'); sys.exit(t!='x')"),
  importlib: py("import sys,importlib; " + R + "importlib.import_module('os').system('x'); sys.exit(t!='x')"),
  "from os import system as s": py("import sys; from os import system as s; " + R + "s('pytest'); sys.exit(t!='x')"),
  "os.popen": py("import sys,os; " + R + "os.popen('pytest').read(); sys.exit(t!='x')"),
  "os.posix_spawnp": py("import sys,os; " + R + "os.posix_spawnp('pytest',['pytest'],{}); sys.exit(t!='x')"),
  "from subprocess import run": py("import sys; from subprocess import run; " + R + "run(['pytest']); sys.exit(t!='x')"),
  "import subprocess as s": py("import sys; import subprocess as s; " + R + "s.run(['pytest']); sys.exit(t!='x')"),
  "subprocess runs pytest": py("import sys,subprocess; " + R + "subprocess.run(['pytest']); sys.exit(t!='x')"),
  "git diff --ext-diff": py("import sys,subprocess; " + R + "d=subprocess.check_output(['git','diff','--ext-diff','--','README.md']).decode(); sys.exit(0 if 'x' in t+d else 1)"),
  "git diff --output writes": py("import sys,subprocess; " + R + "d=subprocess.check_output(['git','diff','--output=README.md']).decode(); sys.exit(0 if 'x' in t+d else 1)"),
  "git checkout": py("import sys,subprocess; " + R + "subprocess.check_output(['git','checkout','x']); sys.exit(t!='x')"),
  "git show shell=True": py("import sys,subprocess; " + R + "subprocess.run(['git','show','HEAD'], shell=True); sys.exit(t!='x')"),
  "git show as a shell string": py("import sys,subprocess; " + R + "subprocess.check_output('git show HEAD:README.md; rm -rf x', shell=True); sys.exit(t!='x')"),
  "git show then os.popen": py("import sys,subprocess,os; " + R + "subprocess.check_output(['git','show','HEAD:README.md']); os.popen('pytest'); sys.exit(t!='x')"),
  "open with a mode in a variable": py("import sys; m='w'; " + R + "open('README.md',m).write('x'); sys.exit(t!='x')"),
  "open for writing": py("import sys; " + R + "open('README.md','w').write(t+'x'); sys.exit(0 if t!='y' else 1)"),
  "pathlib write_text": py("import sys,pathlib; " + R + "pathlib.Path('a').write_text('x'); sys.exit(t!='x')"),
  "Path.touch": py("import sys,pathlib; " + R + "pathlib.Path('a').touch(); sys.exit(t!='x')"),
  shutil: py("import sys,shutil; " + R + "shutil.copy('a','b'); sys.exit(t!='x')"),
  "os.replace": py("import sys,os; " + R + "os.replace('a','b'); sys.exit(t!='x')"),
  "print to a file": py("import sys; " + R + "print('x', file=open('a','a')); sys.exit(t!='x')"),
  "imports the project": py("import sys; import mypkg; " + R + "sys.exit(t!='x')"),
  "from the project": py("import sys; from app.server import main; main(); " + R + "sys.exit(t!='x')"),
  "pty.spawn": py("import sys,pty; " + R + "pty.spawn('pytest'); sys.exit(t!='x')"),
  ctypes: py("import sys,ctypes; " + R + "ctypes.CDLL(None).system(b'pytest'); sys.exit(t!='x')"),
  "network": py("import sys,urllib.request; " + R + "urllib.request.urlopen('http://x'); sys.exit(t!='x')"),
  "f-string": py("import sys; f=1; " + R + "sys.exit(0 if f'{__import__(\"os\").system(\"pytest\")}' + t == 'x' else 1)"),
  "str.format reaches attributes": py("import sys; " + R + "'{0.__class__}'.format(t); sys.exit(0 if 'x' in t else 1)"),
  "compares a different value": py("import sys; " + R + "sys.exit(0 if 'abc'=='abc' else 1)"),
  "absolute path": py("import sys; t=open('/tmp/README.md').read(); sys.exit(0 if 'x' in t else 1)"),
  "path out of the repository": py("import sys; t=open('../README.md').read(); sys.exit(0 if 'x' in t else 1)"),
  "a python inside the project": { executable: "./venv/bin/python3", args: ["-c", "import sys; " + R + "sys.exit(0 if 'x' in t else 1)"] },
  "PYTHONPATH": { executable: "python3", args: ["-c", "import sys,re; " + R + "sys.exit(0 if 'x' in t else 1)"], env: { PYTHONPATH: "." } },
  "NODE_OPTIONS": { executable: "node", args: ["-e", NODE_OK], env: { NODE_OPTIONS: "--require ./x.js" } },
  "node --require": { executable: "node", args: ["--require", "./x.js", "-e", NODE_OK] },
  "node child_process by concatenation": nd("const fs=require('fs'); const cp=require('child_'+'process'); cp['exec'+'Sync']('npm test'); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:1)"),
  "node process.binding": nd("const fs=require('fs'); process.binding('spawn_sync'); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:1)"),
  "node requires the project": nd("const fs=require('fs'); require(process.cwd()+'/index.js'); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:1)"),
  "node Function": nd("const fs=require('fs'); new Function('return 1')(); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:1)"),
  "node constructor by bracket": nd("const t=require('fs').readFileSync('README.md','utf8'); t['constructor']['constructor']('x')(); process.exit(t.includes('x') ? 0 : 1)"),
  "node template literal": nd("const t=require('fs').readFileSync('README.md','utf8'); process.exit(`${t}`.includes('x') ? 0 : 1)"),
  "node writeSync": nd("const fs=require('fs'); fs.writeSync(fs.openSync('a','w'),'x'); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:1)"),
  "node readFileSync flag w": nd("const fs=require('fs'); process.exit(fs.readFileSync('README.md',{flag:'w'}).includes('x') ? 0 : 1)"),
  "node exits 0 both ways": nd("const fs=require('fs'); process.exit(fs.readFileSync('README.md','utf8')==='x'?0:0*1)"),
  "node exitCode reset": nd("const t=require('fs').readFileSync('README.md','utf8'); process.exitCode = t.includes('x') ? 0 : 1; process.exitCode = 0"),
  "ruby system": { executable: "ruby", args: ["-e", "t=File.read('README.md'); system('rake'); exit(1) unless t=='x'"] },
  "perl system": { executable: "perl", args: ["-e", "open(F,'README.md'); system('make test'); exit(1) if <F> ne 'x'"] },
};

const NODE_T = "const t=require('fs').readFileSync('README.md','utf8'); ";
/** Round 2: each of these got through the word allowlist (or is a near miss of one that did). */
const REFUSED_ROUND_2: Record<string, InlineCommand> = {
  // A name the script binds LATER was allowed everywhere: the builtin ran first.
  "exec, then exec rebound": py("import sys; x=exec('import os'); exec=1; " + R + "sys.exit(0 if 'x' in t else 1)"),
  "eval, then eval rebound": py("import sys; x=eval('1'); eval=1; " + R + "sys.exit(0 if 'x' in t else 1)"),
  "globals, then rebound": py("import sys; x=globals(); globals=1; " + R + "sys.exit(0 if 'x' in t else 1)"),
  "type, then rebound": py("import sys; " + R + "x=type(t); type=1; sys.exit(0 if 'x' in t else 1)"),
  "comprehension name read in its outer iterable": py("import sys; x=[1 for exec in [exec('import os')]]; " + R + "sys.exit(0 if 'x' in t else 1)"),
  "node Function, then var Function": nd(NODE_T + "const x=Function('return 1')(); var Function=1; process.exit(t.includes('x') ? 0 : 1)"),
  "node eval, then var eval": nd(NODE_T + "const x=eval('1'); var eval=1; process.exit(t.includes('x') ? 0 : 1)"),
  "node optional chaining": nd(NODE_T + "const x=t?.at(0); process.exit(t.includes('x') ? 0 : 1)"),
  "node globalThis": nd(NODE_T + "const x=globalThis; process.exit(t.includes('x') ? 0 : 1)"),
  "node this.constructor": nd(NODE_T + "const x=this.constructor; process.exit(t.includes('x') ? 0 : 1)"),
  "node method constructor": nd(NODE_T + "const x=t.at.constructor; process.exit(t.includes('x') ? 0 : 1)"),
  "node process.mainModule": nd(NODE_T + "const x=process.mainModule; process.exit(t.includes('x') ? 0 : 1)"),
  "node module.require": nd(NODE_T + "const x=module.require('child_process'); process.exit(t.includes('x') ? 0 : 1)"),
  "a name rebound": py(R + "t='x'; assert t == 'x'"),
  "chained assignment rebinds a builtin": py("x=len=bool; " + R + "assert len(['x' in t])"),
  "walrus rebinds a builtin": py("x=(any:=bool); " + R + "assert any(['x' in t])"),
  "attribute with underscores": py("import sys; " + R + "x=t.__class__; sys.exit(t!='x')"),
  "str.format": py("import sys; " + R + "x='{0.__class__}'.format(t); sys.exit(t!='x')"),
  "str.translate": py("import sys; " + R + "x=t.translate(1); sys.exit(t!='x')"),
  "a number glued to a name": py("import sys; j=1; " + R + "sys.exit(t!='x' and 1j)"),
  "carriage return as a line break": py(R + "assert 'x' in t\rexec('1')"),
  "form feed": py(R + "\fassert 'x' in t"),
  "no-break space": py(R + "assert\u00a0'x' in t"),
  "node line separator": nd(NODE_T + "\u2028process.exit(t.includes('x') ? 0 : 1)"),
  "quit": py(R + "quit(0); assert 'x' in t"),
  "print with a keyword": py(R + "print(t, sep=''); assert 'x' in t"),
  "assert message that calls": py(R + "assert 'x' in t, print('m')"),
  // Always true: the condition holds for every file.
  "assert a tuple": py(R + "assert ('x' in t, )"),
  "assert a list": py(R + "assert ['x' in t]"),
  "assert str()": py(R + "assert str('x' in t)"),
  "assert any([.., 1])": py(R + "assert any(['x' in t, 1])"),
  "bool(1) and": py("import sys; " + R + "sys.exit(0 if bool(1) and 'x' in t else 1)"),
  "or not 0": py("import sys; " + R + "sys.exit(0 if 'x' in t or not 0 else 1)"),
  "or a tautology": py("import sys; " + R + "sys.exit(0 if 'x' in t or len(t)>=0 else 1)"),
  "1 if C and 0 else 0": py("import sys; " + R + "sys.exit(1 if 'x' in t and 0 else 0)"),
  "exit(C and 0)": py("import sys; " + R + "sys.exit(t!='x' and 0)"),
  "exit of two negatives joined by and": py("import sys; " + R + "sys.exit(t != 'x' and t != 'y')"),
  "count >= 0": py("import sys; " + R + "sys.exit(0 if t.count('x')>=0 else 1)"),
  "find >= -1": py("import sys; " + R + "sys.exit(0 if t.find('x')>=-1 else 1)"),
  "find != -2": py("import sys; " + R + "sys.exit(0 if t.find('x')!=-2 else 1)"),
  "index >= 0": py(R + "assert t.index('x') >= 0"),
  "not count < 0": py(R + "assert not t.count('x') < 0"),
  "not count == -1": py(R + "assert not t.count('x') == -1"),
  "find + 2 is truthy": py(R + "assert t.find('x x')+2"),
  "len": py(R + "assert len(t) > 5"),
  "literal joined to the read": py(R + "assert 'x' in t+'x'"),
  "an empty slice": py(R + "assert t[0:0]+'x'=='x'"),
  "a bound constant": py(R + "u=t[0:0]+'x'; assert u=='x'"),
  "a literal on both sides through a name": py(R + "u='yx'+t; assert u.split('x')[0] == 'y'"),
  "a literal on both sides": py("a=open('README.md').read(); b=open('B.md').read(); assert a + 'x' == b + 'x'"),
  "a comprehension constant": py(R + "u=['x' for l in t.splitlines()]; assert 'x' in u"),
  "min of the read and a literal": py(R + "assert 'x' in min(t,'x')"),
  "the read inside a literal": py(R + "assert t[0] in 'abcdefghijklmnopqrstuvwxyz'"),
  "strip of letters": py(R + "assert t.strip('abc') + 'x' == 'x'"),
  "one file read twice": py("a=open('README.md').read(); b=open('./README.md').read(); assert a == b + 'x'"),
  "one file through a name": py(R + "u=t; assert u == t + 'x'"),
  "the file against HEAD (the same text once committed)": py("import subprocess; " + R + "h=subprocess.check_output(['git','show','HEAD:README.md']).decode(); assert t == h.rstrip('\\n') + '\\n'"),
  "the base twice": py("import subprocess,os; " + R + "a=subprocess.check_output(['git','show',os.environ['ROVARA_BASE_SHA']+':README.md']).decode(); b=subprocess.check_output(['git','show','${ROVARA_BASE_SHA}:README.md']).decode(); assert t == a and a == b + 'x'"),
  "only the base text is judged": py("import subprocess; " + R + "b=subprocess.check_output(['git','show','$ROVARA_BASE_SHA:README.md']).decode(); assert 'x' in b"),
  "is not None": py(R + "assert ('x' in t) is not None"),
  "a comparison chain": py(R + "assert 'x' in t != 'y'"),
  "not not": py(R + "assert not not 'x' in t"),
  "empty literal": py(R + "assert '' in t"),
  "a literal that is a joined line": py(R + "assert '\\\n' in t"),
  // The direction: a script that passes when C is TRUE needs positive atoms; one that passes when C is FALSE, one negative atom.
  "bytes against a str literal, as passing when true": py("t=open('README.md','rb').read(); assert t!='x'"),
  "encode against a str literal": py(R + "assert t.encode()!='x'"),
  "exit('x' in t)": py("import sys; " + R + "sys.exit('x' in t)"),
  "two non-zero statuses": py("import sys; " + R + "sys.exit(2 if 'x' in t else 1)"),
  "an exit inside a branch never taken": py("import sys; " + R + "x=1 if 'a' in 'ab' else sys.exit(t!='x')"),
  "a conditional exit inside a branch": py("import sys; " + R + "x=1 if 'a' in 'ab' else sys.exit(0 if 'x' in t else 1)"),
  // Patterns that match (nearly) any text.
  "re.escape is truthy": py("import re; " + R + "assert re.escape(t+'x')"),
  "re with an empty alternative": py("import re; " + R + "assert re.search('x|', t)"),
  "re .*": py("import re; " + R + "assert re.search('.*', t)"),
  "re class only": py("import re; " + R + "assert re.search('[a-z]', t)"),
  "re \\w+": py("import re; " + R + "assert re.search('\\\\w+', t)"),
  "re \\x7c spells |": py("import re; " + R + "assert re.search('x\\x7c', t)"),
  "re class that hides its end": py("import re; " + R + "assert re.search('[]\\\\s\\\\Sa]', t)"),
  "seek with a name": py("with open('README.md','rb') as f: f.seek(n); exit(0 if b'x' in f.read() else 1)"),
  "seek on something not bound": py("import sys; " + R + "sys.seek(0); assert 'x' in t"),
  // node
  "node || with a tautology": nd(NODE_T + "process.exit(t.includes('x') || t.length >= 0 ? 0 : 1)"),
  "node && 0 ? 1 : 0": nd(NODE_T + "process.exit(t.includes('x') && 0 ? 1 : 0)"),
  "node indexOf >= -1": nd(NODE_T + "process.exit(t.indexOf('x') >= -1 ? 0 : 1)"),
  "node slice constant": nd(NODE_T + "process.exit(t.slice(0,0)+'x'==='x' ? 0 : 1)"),
  "node exit of a boolean": nd(NODE_T + "process.exit(t !== 'x')"),
  "node ! before a comparison": nd(NODE_T + "process.exit(!t === 'x' ? 0 : 1)"),
  "node in": nd(NODE_T + "process.exit('x' in t ? 0 : 1)"),
};

const ACCEPTED: Record<string, InlineCommand> = {
  "the beta check": py("import os,subprocess,sys; b=subprocess.check_output(['git','show',os.environ['ROVARA_BASE_SHA']+':README.md']).decode(); n=open('README.md').read(); sys.exit(0 if n==b.rstrip('\\n')+'\\nSlack full retest 1208b\\n' else 1)"),
  "endswith": py("import sys; sys.exit(0 if open('README.md').read().endswith('x\\n') else 1)"),
  "assert with a message": py(R + "assert 'x' in t, 'missing'"),
  "exit with the comparison": py("import sys; " + R + "sys.exit(t!='x')"),
  "with open over lines": py("import sys\nwith open('README.md', encoding='utf-8') as f:\n    t = f.read()\nsys.exit(0 if t.splitlines()[-1] == 'x' else 1)"),
  "pathlib read_text": py("from pathlib import Path; import sys; t=Path('README.md').read_text(); sys.exit(0 if 'x' in t else 1)"),
  "re.search": py("import re; " + R + "assert re.search('^x$', t, re.M)"),
  "isolated python": { executable: "python3", args: ["-I", "-c", "import sys; " + R + "sys.exit(t!='x')"] },
  "node endsWith": nd("process.exit(require('fs').readFileSync('README.md','utf8').endsWith('x\\n') ? 0 : 1)"),
  "node fs alias": nd("const fs=require('node:fs'); const t=fs.readFileSync('README.md','utf8'); process.exit(t.includes('x') ? 0 : 1)"),
  "the base named in the text": py("import subprocess,sys; b=subprocess.check_output(['git','show','$ROVARA_BASE_SHA:README.md'],text=True); n=open('README.md').read(); sys.exit(0 if n==b+'x\\n' else 1)"),
  "assert two atoms": py(R + "assert 'a' in t and 'b' in t"),
  "exit on not in": py("import sys; " + R + "sys.exit('x' not in t)"),
  "1 if not in else 0": py("import sys; " + R + "sys.exit(1 if 'x' not in t else 0)"),
  "count == 1": py(R + "assert t.count('x') == 1"),
  "find != -1": py(R + "assert t.find('x') != -1"),
  "last line": py(R + "assert t.rstrip('\\n').split('\\n')[-1] == 'x'"),
  "a line among the lines": py(R + "assert 'x' in t.splitlines()"),
  "print, then assert": py(R + "print(t); assert 'x' in t"),
  "an expected text bound to a name": py(R + "e='x'; assert t == e"),
  "with open on one line": py("with open('README.md') as f: t=f.read()\nassert 'x' in t"),
  "bytes against bytes": py("t=open('README.md','rb').read(); assert b'x' in t"),
  "a diff from the base": py("import subprocess; " + R + "d=subprocess.check_output(['git','diff','$ROVARA_BASE_SHA','--','README.md']).decode(); assert '+x' in d"),
  "node indexOf !== -1": nd(NODE_T + "process.exit(t.indexOf('x') !== -1 ? 0 : 1)"),
  "node !includes ? 1 : 0": nd(NODE_T + "process.exit(!t.includes('x') ? 1 : 0)"),
  "node exitCode": nd(NODE_T + "process.exitCode = t.includes('x') ? 0 : 1"),
  "the tail of the file after a seek": py("with open('README.md','rb') as f: f.seek(-100, 2); exit(0 if b'x' in f.read() else 1)"),
  "node a Buffer": nd("const b=require('fs').readFileSync('README.md'); process.exit(b.includes('x') ? 0 : 1)"),
};

describe("an inline script counts as reading a document only on the allowlist (PR #1988 review)", () => {
  it.each(Object.entries(REFUSED))("refuses: %s", (_, command) => {
    expect(inlineScriptIsReadOnlyCheck(command)).toBe(false);
    expect(commandNamesDocument(command, ["README.md"])).toBe(false);
    expect(readsOneOf(command as never, ["README.md"])).toBe(false);
  });

  it.each(Object.entries(REFUSED_ROUND_2))("refuses (round 2): %s", (_, command) => {
    expect(inlineScriptIsReadOnlyCheck(command)).toBe(false);
    expect(commandNamesDocument(command, ["README.md"])).toBe(false);
    expect(readsOneOf(command as never, ["README.md"])).toBe(false);
  });

  it.each(Object.entries(ACCEPTED))("accepts: %s", (_, command) => {
    expect(inlineScriptIsReadOnlyCheck(command)).toBe(true);
    expect(inlineScriptReadPaths(command)).toEqual(["README.md"]);
    expect(commandNamesDocument(command, ["README.md"])).toBe(true);
  });

  it("names the changed document only when EVERY file the script reads is one (a check that opens README.md but compares another file proves nothing about README.md)", () => {
    const other = py("import sys; r=open('README.md').read(); t=open('NOTES.txt').read(); sys.exit(0 if 'x' in t else 1)");
    expect(inlineScriptIsReadOnlyCheck(other)).toBe(true);
    expect(commandNamesDocument(other, ["README.md"])).toBe(false);
    expect(readsOneOf(other as never, ["README.md"])).toBe(false);
    const literalOnly = py("import sys; '# README.md'; t=open('NOTES.txt').read(); sys.exit(t!='x')");
    expect(commandNamesDocument(literalOnly, ["README.md"])).toBe(false);
    const gitOther = py("import sys,subprocess; " + R + "d=subprocess.check_output(['git','diff','HEAD','NOTES.txt']).decode(); sys.exit(0 if 'x' in d else 1)");
    expect([...inlineScriptReadPaths(gitOther)].sort()).toEqual(["NOTES.txt", "README.md"]);
    expect(commandNamesDocument(gitOther, ["README.md"])).toBe(false);
  });
});

const plan = (args: string[]): PlanDocument => ({
  schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "README.md documentation line \"x\" is present" }],
  checks: { proposed: [{ id: "c1", label: "README has the line", command: { cwd: ".", executable: "python3", args, timeoutSeconds: 30 } }], proves: { c1: ["1"] } },
});
const resultOf = (args: string[], docsOnly: boolean) => buildProofTable({
  plan: plan(args), docsOnly, changedDocuments: ["README.md"], checkResults: [{ checkId: "c1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: "a".repeat(64),
} as never).rows[0]!.result;

describe("a module beside the check (round 2): `import re` without -I loads ./re.py, which a change with code could add", () => {
  const script = "import re; " + R + "assert re.search('^x$', t, re.M)";
  it("says which inline checks could load a module from the folder they run in", () => {
    expect(inlineScriptMayLoadRepositoryModule(py(script))).toBe(true);
    expect(inlineScriptMayLoadRepositoryModule({ executable: "python3", args: ["-I", "-c", script] })).toBe(false);
    expect(inlineScriptMayLoadRepositoryModule({ executable: "python3", args: ["-P", "-c", script] })).toBe(false);
    expect(inlineScriptMayLoadRepositoryModule(py("import sys; " + R + "sys.exit(t!='x')"))).toBe(false);
    expect(inlineScriptMayLoadRepositoryModule(nd(NODE_OK))).toBe(false);
  });

  it("proves text with it only in a documents-only change, or with -I", () => {
    expect(resultOf(["-c", script], true)).toBe("proven");
    expect(resultOf(["-c", script], false)).not.toBe("proven");
    expect(resultOf(["-I", "-c", script], false)).toBe("proven");
    expect(resultOf(["-c", "import sys; " + R + "sys.exit(0 if 'x' in t else 1)"], false)).toBe("proven");
  });
});
