// Test support (deep check 1227): a folder of tiny WHEELS for the packages the clean-copy flow tests install (a stand-in `pytest` and its plugins, `freezegun`, two versions of `idna`), so `uv` can install them with no network
// (`UV_NO_INDEX=1`, `UV_FIND_LINKS=<folder>`). The stand-in pytest is the part of pytest the proof reads: it finds `test_*.py` files, runs the test functions, fails on a failed assert, errors on a missing fixture (`mocker` needs the
// `pytest-mock` stand-in) or an import error, prints a summary, and writes the JUnit file `PYTEST_ADDOPTS=--junitxml=<file>` asks for. Not a copy of pytest: only its outcomes and exit codes.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const FAKE_PYTEST = String.raw`
import importlib.util, inspect, os, sys, time, traceback
import xml.sax.saxutils as saxutils
quoteattr = saxutils.quoteattr

def _collect(paths):
    found = []
    for path in paths or ["."]:
        if os.path.isdir(path):
            for root, dirs, files in os.walk(path):
                dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "__pycache__" and d != "node_modules")
                found += [os.path.normpath(os.path.join(root, f)) for f in sorted(files) if f.startswith("test_") and f.endswith(".py")]
        else:
            found.append(os.path.normpath(path.split("::")[0]))
    return found

def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    options = os.environ.get("PYTEST_ADDOPTS", "").split()
    junit = next((o.split("=", 1)[1] for o in options if o.startswith("--junitxml=")), None)
    paths = [a for a in argv if not a.startswith("-")]
    for extra in (os.getcwd(), os.path.join(os.getcwd(), "src")):
        if extra not in sys.path:
            sys.path.insert(0, extra)
    cases, errors, started = [], 0, time.time()
    for file in _collect(paths):
        module_name = os.path.splitext(os.path.relpath(file))[0].replace(os.sep, ".")
        try:
            spec = importlib.util.spec_from_file_location(module_name, file)
            module = importlib.util.module_from_spec(spec)
            sys.modules[module_name] = module
            spec.loader.exec_module(module)
        except BaseException:
            text = traceback.format_exc()
            print(text.rstrip(), file=sys.stdout)
            print("ERROR " + file.replace(os.sep, "/"))
            cases.append(("", module_name, "collection", "collection failure\n" + text))
            errors += 1
            continue
        for name in sorted(dir(module)):
            function = getattr(module, name)
            if not name.startswith("test_") or not callable(function):
                continue
            wanted = list(inspect.signature(function).parameters)
            fixtures, missing = {}, None
            for parameter in wanted:
                if parameter == "mocker":
                    try:
                        import pytest_mock
                        fixtures["mocker"] = pytest_mock.MockerFixture()
                    except ImportError:
                        missing = "mocker"
                else:
                    missing = parameter
            if missing is not None:
                text = "E       fixture '" + missing + "' not found"
                print("ERROR " + file.replace(os.sep, "/") + "::" + name)
                print(text)
                cases.append((module_name, name, "setup", "failed on setup with \"" + text + "\""))
                errors += 1
                continue
            try:
                function(**fixtures)
                cases.append((module_name, name, "passed", ""))
            except AssertionError:
                text = traceback.format_exc()
                print("FAILED " + file.replace(os.sep, "/") + "::" + name + " - AssertionError")
                print(text.rstrip())
                cases.append((module_name, name, "failed", text))
            except BaseException:
                text = traceback.format_exc()
                print("FAILED " + file.replace(os.sep, "/") + "::" + name + " - " + text.strip().splitlines()[-1])
                cases.append((module_name, name, "failed", text))
    passed = sum(1 for c in cases if c[2] == "passed")
    failed = sum(1 for c in cases if c[2] == "failed")
    parts = [str(n) + " " + label for n, label in ((failed, "failed"), (passed, "passed"), (errors, "error")) if n]
    print(", ".join(parts or ["no tests ran"]) + " in " + format(time.time() - started, ".2f") + "s")
    if junit:
        out = ['<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="' + str(errors) + '" failures="' + str(failed) + '" skipped="0" tests="' + str(len(cases)) + '" time="0.01">']
        for classname, name, status, text in cases:
            body = ""
            if status == "failed":
                body = "<failure message=" + quoteattr(text.strip().splitlines()[-1][:200]) + ">" + quoteattr(text)[1:-1] + "</failure>"
            elif status in ("setup", "collection"):
                body = "<error message=" + quoteattr(text.splitlines()[0][:200]) + ">" + quoteattr(text)[1:-1] + "</error>"
            out.append("<testcase classname=" + quoteattr(classname) + " name=" + quoteattr(name) + ' time="0.001">' + body + "</testcase>")
        out.append("</testsuite></testsuites>")
        with open(junit, "w") as handle:
            handle.write("".join(out))
    if errors and not failed and not passed:
        print("!!!!!!!!!!!!!!!!!!!! Interrupted: " + str(errors) + " error during collection !!!!!!!!!!!!!!!!!!!!")
        return 2
    return 1 if failed or errors else 0

if __name__ == "__main__":
    sys.exit(main())
`;

interface WheelSpec { name: string; version: string; files: Record<string, string>; scripts?: Record<string, string>; requires?: string[] }

/** The wheels the flow tests use. `pytest` has a console script, so `.venv/bin/pytest` exists beside `python -m pytest`. */
export const FAKE_WHEELS: readonly WheelSpec[] = [
  { name: "pytest", version: "9.0.0", files: { "pytest/__init__.py": "", "pytest/__main__.py": `from pytest.runner import main\nimport sys\nsys.exit(main())\n`, "pytest/runner.py": FAKE_PYTEST }, scripts: { pytest: "pytest.runner:main" } },
  { name: "pytest-cov", version: "7.0.0", files: { "pytest_cov.py": "" } },
  { name: "pytest-mock", version: "3.14.0", files: { "pytest_mock.py": "class MockerFixture:\n    pass\n" } },
  { name: "freezegun", version: "1.5.0", files: { "freezegun.py": "" } },
  { name: "freezegun", version: "1.4.0", files: { "freezegun.py": "" } },
  { name: "idna", version: "3.22", files: { "idna/__init__.py": "__version__ = '3.22'\n" } },
  { name: "idna", version: "2.10", files: { "idna/__init__.py": "__version__ = '2.10'\n" } },
];

const BUILDER = String.raw`
import json, sys, zipfile, hashlib, base64, os
folder, specs = sys.argv[1], json.loads(sys.argv[2])
def record(rows):
    out = []
    for path, data in rows:
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        out.append(path + ",sha256=" + digest + "," + str(len(data)))
    return out
for spec in specs:
    dist = spec["name"].replace("-", "_")
    info = dist + "-" + spec["version"] + ".dist-info"
    files = {path: text.encode() for path, text in spec["files"].items()}
    meta = "Metadata-Version: 2.1\nName: " + spec["name"] + "\nVersion: " + spec["version"] + "\n" + "".join("Requires-Dist: " + r + "\n" for r in spec.get("requires", []))
    files[info + "/METADATA"] = meta.encode()
    files[info + "/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: fake\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    if spec.get("scripts"):
        files[info + "/entry_points.txt"] = ("[console_scripts]\n" + "".join(k + " = " + v + "\n" for k, v in spec["scripts"].items())).encode()
    rows = sorted(files.items())
    files[info + "/RECORD"] = ("\n".join(record(rows) + [info + "/RECORD,,"]) + "\n").encode()
    with zipfile.ZipFile(os.path.join(folder, dist + "-" + spec["version"] + "-py3-none-any.whl"), "w") as wheel:
        for path, data in sorted(files.items()):
            wheel.writestr(path, data)
`;

/** Writes the wheels into `folder` (made if needed). Needs `python3` only. */
export async function writeFakeWheels(folder: string, wheels: readonly WheelSpec[] = FAKE_WHEELS): Promise<void> {
  await mkdir(folder, { recursive: true });
  const builder = join(folder, "..", `build-wheels-${process.pid}.py`);
  await writeFile(builder, BUILDER);
  await run("python3", [builder, folder, JSON.stringify(wheels)]);
}
