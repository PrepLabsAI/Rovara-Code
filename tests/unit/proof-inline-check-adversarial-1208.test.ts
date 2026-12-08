// PR #1988 review: an inline script (`python3 -c`, `node -e`) may count as a check that READS a document and so prove its text (FABLE-FIX-DESIGN-1207 2.8). The AI model writes these scripts, and the answer is what a
// customer is told is proven, so the first rule (a list of dangerous words) was probed with scripts that always pass or run code: most got through (`import subprocess as s`, `os.popen`, `getattr`, `ctypes`, `assert True`,
// `try/except`, a project module, ruby `system`, `NODE_OPTIONS`). The rule is now an allowlist (inline-read-check.ts). Every script below that always passes, runs code, writes, or reads another file must be refused; the
// usual read-and-compare shapes must still count.
import { describe, expect, it } from "vitest";
import { inlineScriptIsReadOnlyCheck, inlineScriptReadPaths, type InlineCommand } from "../../packages/contracts/src/index.js";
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
};

describe("an inline script counts as reading a document only on the allowlist (PR #1988 review)", () => {
  it.each(Object.entries(REFUSED))("refuses: %s", (_, command) => {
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
