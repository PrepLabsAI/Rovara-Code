// The kept tests one review is shown, in order: a requirement to KEEP is judged on tests that passed before and after the change, and only the first few of them reach the reviewer. The order is the worker's own rule
// (contracts `kept-test-order.ts`), made again here because this side knows the requirement's own plan links, and because an older worker, or a proof kept before the rule, lists them in report order. It reads the test files the
// review reads anyway. Which tests are kept, and how many are shown, is not decided here.
import { changedCodeOf, isTestPath, orderKeptTests, placeInId, type KeptTestPlace } from "@agentx/contracts";
import { REVIEW_CONTEXT_FILES_MAX, type HeadFileReader } from "./test-review-context.js";

/** The most kept test ids the reviewer is shown for one review (as `changedTests` and `linkedTests`). */
export const KEPT_TESTS_SHOWN_MAX = 20;

/** The test file a test id names (`file::name`), when it names one that is a test file; a Go package or a JUnit class names none (the reviewer then has the id alone). */
export const keptTestFileOf = (testId: string): string | undefined => {
  const file = placeInId(testId).file.trim().replace(/^\.\//u, "");
  return file !== "" && isTestPath(file) ? file : undefined;
};

/** The tests whose file the reviewer is sent come first (a test shown without its text cannot be judged); an id that names no file keeps its place among them. The order is otherwise as it was. */
export function withTextFirst(tests: readonly string[], sent: ReadonlySet<string>): string[] {
  if (sent.size === 0) return [...tests];
  const shown = (test: string): boolean => { const file = keptTestFileOf(test); return file === undefined || sent.has(file); };
  return [...tests.filter(shown), ...tests.filter((test) => !shown(test))];
}

export interface KeptTestsShownInput {
  tests: readonly string[];
  /** The plan's links of the requirements the review is about. */
  links: readonly string[];
  /** The change's files, with the host's patch text. */
  files: ReadonlyArray<{ path: string; patch?: string | undefined }>;
  /** Reads a file at head; give one that reads each file once, the review reads the same files after. */
  read: HeadFileReader | undefined;
  repositories: ReadonlyArray<string | undefined>;
}

/** The kept tests in the order they are shown. Never throws: a file that cannot be read says nothing, and with nothing known the tests are spread across their files. */
export async function keptTestsInOrder(input: KeptTestsShownInput): Promise<string[]> {
  const { tests, links, read } = input;
  const changed = changedCodeOf(input.files.filter((file) => !isTestPath(file.path)));
  const order = (placeOf?: (test: string) => KeptTestPlace): string[] => orderKeptTests({ tests, links, changed, placeOf, limit: KEPT_TESTS_SHOWN_MAX });
  if (read === undefined) return order();
  // The files are looked at in the order the ids alone give, as many as a review reads: a worker with the rule lists the related ones first.
  const paths = [...new Set(order().flatMap((test) => keptTestFileOf(test) ?? []))].slice(0, REVIEW_CONTEXT_FILES_MAX);
  const texts = new Map<string, string>();
  for (const path of paths) {
    for (const place of input.repositories) {
      const text = await read(place, path).catch(() => undefined);
      if (text !== undefined && !text.includes("\u0000")) texts.set(path, `${texts.get(path) ?? ""}\n${text}`);
    }
  }
  return order((test) => { const path = keptTestFileOf(test); return path === undefined || !texts.has(path) ? placeInId(test) : { file: path, path, text: texts.get(path) }; });
}
