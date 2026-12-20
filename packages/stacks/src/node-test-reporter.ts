// DEEP-CHECK-1220 Issue 2 (owner 12-20): Rovara's own reporter for Node's built-in test runner (`node --test`). Node's `junit` reporter writes `classname="test"` and no file for every test case, so a per-test report cannot say which
// file a test came from, and the run-inclusion proof ("the new tests run as part of the project's test command") reads Couldn't check. This reporter writes the same JUnit XML Node's own `junit` reporter writes (the same nesting:
// a test with subtests is a `<testsuite>`, a leaf is a `<testcase>`; the same `<skipped>` and `<failure>` children), plus each test case's own `file` attribute, which every node:test event carries (`data.file`).
// Review TP2-2310: `data.file` is the file where `test()` was CALLED (Node 22, checked), not the file `node --test` loaded. A test a shared helper registers names the helper's file, so it never reads as the new test file (a missed
// Proven, never a false one); a test the new file registers reads as the new file wherever it is loaded from, and it then really runs in the command.
//
// It is written into Rovara's own report folder for the run (`ReportRow.files`) and loaded by `--test-reporter=<that path>` in NODE_OPTIONS, beside the TAP reporter on stdout the check always printed. A reporter only reads the
// runner's events: it never changes which tests run, their results, the exit code or the output on stdout. Defensive by design: an event it cannot read is skipped, and nothing in it throws out of the generator.
//
// Plain JavaScript (an ES module), with no imports, so any Node that has custom reporters (18.15 and later, 20 and later in practice) loads it from any folder.

/** The reporter's file name inside the run's report folder. */
export const NODE_TEST_REPORTER_FILE = "rovara-node-junit.mjs";

/** The reporter's source. Kept here as text so the worker writes it next to the report (the side's container mounts that folder and nothing else of Rovara's). */
export const NODE_TEST_REPORTER_SOURCE = String.raw`// Rovara's node:test reporter: the JUnit XML Node's own junit reporter writes, with each test case's file.
const escaped = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ");
const errorText = (error) => {
  try {
    const cause = error && error.cause !== undefined ? error.cause : error;
    return String((cause && (cause.stack || cause.message)) || cause || "").slice(0, 8000);
  } catch { return ""; }
};
const toXml = (node, indent) => {
  if (node.tag === undefined) return "";
  const attrs = Object.entries(node.attrs).map(([key, value]) => " " + key + "=\"" + escaped(value) + "\"").join("");
  if (node.tag === "testsuite") return indent + "<testsuite" + attrs + ">\n" + node.children.map((child) => toXml(child, indent + "\t")).join("") + indent + "</testsuite>\n";
  if (node.body === "") return indent + "<testcase" + attrs + "/>\n";
  return indent + "<testcase" + attrs + ">\n" + indent + "\t" + node.body + "\n" + indent + "</testcase>\n";
};
export default async function* rovaraNodeJunit(source) {
  const roots = [];
  let current = null;
  const start = (data) => {
    const node = { attrs: { name: data.name }, nesting: data.nesting, file: data.file, parent: current, children: [], tag: undefined, body: "" };
    if (current !== null) current.children.push(node); else roots.push(node);
    current = node;
  };
  for await (const event of source) {
    try {
      if (event.type === "test:start") { start(event.data); continue; }
      if (event.type !== "test:pass" && event.type !== "test:fail") continue;
      const data = event.data;
      if (current === null || current.attrs.name !== data.name || current.nesting !== data.nesting) start(data);
      const node = current;
      if (current.nesting === data.nesting) current = current.parent;
      const seconds = Number((data.details && data.details.duration_ms) || 0) / 1000;
      node.attrs.time = Number.isFinite(seconds) ? seconds.toFixed(6) : "0";
      if (node.children.length > 0) { node.tag = "testsuite"; continue; }
      node.tag = "testcase";
      node.attrs.classname = data.classname === undefined ? "test" : data.classname;
      const file = data.file === undefined ? node.file : data.file;
      if (typeof file === "string" && file !== "") node.attrs.file = file;
      const error = data.details && data.details.error;
      if (data.skip !== undefined && data.skip !== false) node.body = "<skipped type=\"skipped\" message=\"" + escaped(data.skip === true ? "" : data.skip) + "\"/>";
      else if (data.todo !== undefined && data.todo !== false) node.body = "<skipped type=\"todo\" message=\"" + escaped(data.todo === true ? "" : data.todo) + "\"/>";
      else if (event.type === "test:fail") node.body = "<failure type=\"" + escaped((error && error.failureType) || "testCodeFailure") + "\" message=\"" + escaped(String((error && error.message) || "").slice(0, 500)) + "\">" + escaped(errorText(error)) + "</failure>";
    } catch { /* an event that cannot be read never stops the report */ }
  }
  yield "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<testsuites>\n" + roots.map((node) => toXml(node, "\t")).join("") + "</testsuites>\n";
}
`;
