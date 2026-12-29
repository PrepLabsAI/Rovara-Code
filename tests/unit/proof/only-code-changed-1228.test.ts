// Reviewer DR5 (1228): `onlyCodeChanged` says no changed file can alter what a side installs, so two readable package lists that differ are drift, not the change. The harmless kinds of file are named; every other file may DECLARE packages.
// Every file that can declare Python packages is covered, by the build-file rule (`isBuildFile`: it is never a "source", and one changed is `buildChanged`) or by this rule (the lists are compared).
import { describe, expect, it } from "vitest";
import { isBuildFile } from "../../../packages/worker/src/verification/fails-without-change.js";
import { onlyCodeChanged } from "../../../packages/worker/src/verification/test-proof.js";

const one = (...sources: string[]) => [{ changed: { sources } }];

describe("a file is code only when its kind cannot declare packages", () => {
  it.each(["src/a.py", "a.pyi", "lib/x.pyx", "README.md", "docs/a.rst", "a.html", "a.css", "a.js", "a.ts", "q.sql", "data.json", "config.yaml", "config.yml", "ui/app.tsx", "assets/logo.png", "scripts/lint.sh", "setup-dev.py", "docs/environment.md", ".pre-commit-config.yaml", "Dockerfile.dev.sh", "Dockerfile", "docker/Dockerfile", "LICENSE", "a.go", "a.rs", "a.java", "ui/app.vue", "a.svg", ".github/workflows/ci.yml"])("%s is code: with only it changed the lists are not compared", (path) => {
    expect(onlyCodeChanged(false, one(path))).toBe(true);
  });

  // Not code: the lists are compared. An unknown name or extension (`-r requirements.dev` and `-r tools.list` are real package lists), no extension, a dependency list or setting, a package or archive, a conda environment.
  it.each(["Procfile", "Pipfile", "requirements.dev", "tools.list", "requirements.prod", "deps/TOOLS", "Dockerfile.dev", "MYLICENSE", "a.unknown", "requirements.txt", "notes/data.txt", "deps.in", "x.pip", "x.req", "setup.cfg", "pyproject.toml", "pixi.toml", "hatch.toml", "tox.ini", "uv.lock", "pdm.lock", "pixi.lock", "MANIFEST.in", "vendor/x.whl", "vendor/x.egg", "vendor/x.tar.gz", "vendor/x.tgz", "vendor/x.zip", "vendor/x.tar", "environment.yml", "environment.yaml", "conda.yaml", "env/conda-env.yml", "conda-lock.yml", "environment.lock.yml", "ci/environment-dev.yml"])("%s compares the lists", (path) => {
    expect(onlyCodeChanged(false, one(path))).toBe(false);
  });

  it("a build file changed is never only code, whatever else changed", () => {
    expect(onlyCodeChanged(true, one("a.py"))).toBe(false);
    expect(onlyCodeChanged(true, [])).toBe(false);
  });
});

// How each file that can declare Python packages is covered: a build file (never a source, `buildChanged` is set) or compared here. None is neither.
describe("every file that can declare Python packages is covered", () => {
  const DECLARING = ["setup.py", "pkg/setup.py", "setup.cfg", "noxfile.py", "tox.ini", "pyproject.toml", "Pipfile", "Pipfile.lock", "environment.yml", "environment.yaml", "conda.yaml", "requirements.txt", "requirements-dev.txt", "dev-requirements.txt", "tests/requirements.txt", "requirements.in", "constraints.txt", "uv.lock", "poetry.lock", "pdm.lock", "pixi.toml", "pixi.lock", "hatch.toml", "runtime.txt", ".python-version", "MANIFEST.in"];
  it.each(DECLARING)("%s is a build file or is compared", (path) => {
    // A build file is taken out of `sources` by the caller (`sortedAsTest`), so it is covered when `isBuildFile` says so; otherwise it must be compared as the only changed source.
    expect(isBuildFile(path) || !onlyCodeChanged(false, one(path)), path).toBe(true);
  });
  it("the ones that are not build files are compared by this rule, the others by the build-file rule", () => {
    const byBuild = DECLARING.filter((path) => isBuildFile(path));
    const byThis = DECLARING.filter((path) => !isBuildFile(path));
    for (const path of ["setup.py", "noxfile.py", "Pipfile", "pyproject.toml", "requirements.txt", "tox.ini"]) expect(byBuild, path).toContain(path);
    for (const path of ["environment.yml", "environment.yaml", "conda.yaml"]) expect(byThis, path).toContain(path);
  });
});

// Two repositories: the change is only code when EVERY repository's sources are (a repository that changed `Procfile` makes the lists differ even when the other changed code).
describe("two repositories", () => {
  it("only code in both: only code", () => {
    expect(onlyCodeChanged(false, [{ changed: { sources: ["a.py"] } }, { changed: { sources: ["b.ts", "c.json"] } }])).toBe(true);
  });
  it("code in one and a file that can declare packages in the other: compared, in either order", () => {
    expect(onlyCodeChanged(false, [{ changed: { sources: ["a.py"] } }, { changed: { sources: ["environment.yml"] } }])).toBe(false);
    expect(onlyCodeChanged(false, [{ changed: { sources: ["Procfile"] } }, { changed: { sources: ["a.py"] } }])).toBe(false);
    expect(onlyCodeChanged(false, [{ changed: { sources: ["a.py"] } }, { changed: { sources: ["b.ts"] } }, { changed: { sources: ["x.whl"] } }])).toBe(false);
  });
  it("a repository with no changed source is only code by itself", () => {
    expect(onlyCodeChanged(false, [{ changed: { sources: [] } }, { changed: { sources: ["a.py"] } }])).toBe(true);
    expect(onlyCodeChanged(false, [{ changed: { sources: [] } }, { changed: { sources: ["Procfile"] } }])).toBe(false);
  });
});
