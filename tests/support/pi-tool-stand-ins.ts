import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Pi's `find` and `grep` tools run `fd` and `rg`, and when one is not installed Pi downloads it from GitHub the first time it is used (a slow or refused download failed
 * tests/unit/wiki-secret-tools.test.ts; a CI runner has neither tool). These two small programs stand in for them, so such a test needs no network and no installed tool, and
 * behaves the same on a developer's Mac and on the Linux runner.
 *
 * `fd` lists every entry under its last argument (what `fd --glob "**\/*" <dir>` prints). `rg` covers the flags Pi's grep sends (`--json --line-number --hidden`, `--ignore-case`,
 * `--fixed-strings`, `--context N`, `--`, pattern, path): it searches the files of a directory (symlinks not followed, binary files skipped, dotfiles included, as `rg --hidden` does)
 * or one file, prints `match` and `context` events with the path as rg prints it (`./dir/file` for a directory search), and exits 1 when nothing matched. A flag it does not know (`--glob`)
 * is refused loudly, so a later test that needs more fails instead of passing on a stand-in that ignored the flag.
 */
const FD = '#!/bin/sh\ncase "$1" in --version) echo "fd stand-in"; exit 0 ;; esac\nfor last; do :; done\nexec find "$last" -mindepth 1\n';

const RG = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("ripgrep stand-in"); process.exit(0); }
let ignoreCase = false, fixed = false, context = 0, i = 0;
for (; i < argv.length && argv[i] !== "--"; i += 1) {
  const flag = argv[i];
  if (["--no-config", "--json", "--line-number", "--color=never", "--hidden"].includes(flag)) continue;
  if (flag === "--ignore-case") ignoreCase = true;
  else if (flag === "--fixed-strings") fixed = true;
  else if (flag === "--context") { context = Number(argv[i + 1]); i += 1; }
  else { console.error("rg stand-in: unsupported flag " + flag); process.exit(2); }
}
const [pattern, target] = [argv[i + 1], argv[i + 2]];
const source = fixed ? pattern.replace(/[.*+?^()|{}$\[\]\\]/g, "\\$&") : pattern;
const matcher = new RegExp(source, ignoreCase ? "i" : "");
const files = [];
const walk = (dir) => {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) walk(full); else if (stat.isFile()) files.push(full);
  }
};
let shown;
if (fs.statSync(target).isDirectory()) { walk(target); shown = (file) => "./" + path.relative(target, file).split(path.sep).join("/"); }
else { files.push(target); shown = (file) => file; }
let any = false;
const emit = (type, file, number, text) => console.log(JSON.stringify({ type, data: { path: { text: shown(file) }, lines: { text: text + "\n" }, line_number: number } }));
for (const file of files) {
  const buffer = fs.readFileSync(file);
  if (buffer.subarray(0, 8000).includes(0)) continue;
  const lines = buffer.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hits = lines.flatMap((line, index) => (matcher.test(line) ? [index] : []));
  if (hits.length === 0) continue;
  any = true;
  const wanted = new Set(hits.flatMap((hit) => Array.from({ length: 2 * context + 1 }, (_, k) => hit - context + k)));
  for (let index = 0; index < lines.length; index += 1) {
    if (wanted.has(index)) emit(hits.includes(index) ? "match" : "context", file, index + 1, lines[index]);
  }
}
process.exit(any ? 0 : 1);
`;

/** Puts stand-in `fd` and `rg` first on the PATH and sets PI_OFFLINE (so no other lookup reaches the network); returns what to call to undo it. */
export async function installPiToolStandIns(): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), "pi-tools-"));
  for (const [name, body] of [["fd", FD], ["rg", RG]] as const) {
    await writeFile(join(dir, name), body);
    await chmod(join(dir, name), 0o755);
  }
  const saved = { PATH: process.env.PATH, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
  process.env.PI_OFFLINE = "1";
  return async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  };
}
