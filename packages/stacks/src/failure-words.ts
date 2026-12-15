// The wording a check's output is read by when there is no per-test report (today: `worker/src/verification/test-proof.ts` `LOAD_FAILURE` and `ASSERTION_FAILURE`, `missing-new-code.ts` `MISSING_NAME` and `MISSING_MODULE`,
// `missing-compiled-names.ts` `COMPILED_MISSING_NAME`), one named pattern each, copied exactly (source and flags). tests/unit/stacks-tests.test.ts asserts that the union of the runners' lists equals today's lists
// pattern for pattern. Today the lists are language-free and ordered; every reader asks "does any pattern match", so the order is not kept. A pattern shared by several runners is one constant here.
//
// NOTE for T2d: the `g` flag on the missing-name patterns is today's (the readers use `matchAll`); these objects are shared, so a reader must never call `.exec` or `.test` on them (`lastIndex`).

// ---- load / compile failures (LOAD_FAILURE)
export const CANNOT_FIND_MODULE = /Cannot find (?:module|package)\b/i;
export const FAILED_TO_RESOLVE = /Failed to (?:resolve|load) (?:import|url|module|entry)/i;
export const NO_EXPORT_NAMED = /does not provide an export named/i;
export const MODULE_NOT_FOUND = /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/;
export const PYTHON_IMPORT_ERROR = /ModuleNotFoundError|ImportError/;
export const SYNTAX_ERROR = /\bSyntaxError\b/;
export const TS_ERROR = /error TS\d{3,5}:/;
export const SUITE_FAILED_TO_RUN = /Test suite failed to run/i;
export const COLLECTION_ERROR = /ERROR collecting|errors? during collection/i;
export const NOT_EXPORTED = /is not exported by|has no exported member|Module '[^']*' has no exported/i;
export const NOT_A_FUNCTION = /\bis not a (?:function|constructor)\b/;
export const REFERENCE_ERROR = /ReferenceError: [^\n]{0,200} is not defined/;
export const COMPILER_ERROR = /cannot find symbol|cannot find name|undefined reference to|no required module provides package|error\[E\d{4}\]|could not compile|compilation (?:failed|error)|build failed|\[build failed\]/i;
export const GO_BUILD_ERROR = /\n# [\w./-]+\n[^\n]*\.go:\d+:\d+:/;
export const GO_UNDEFINED = /undefined: \w+/;
export const NO_SUCH_FILE = /no such file or directory/i;

// ---- assertion failures (ASSERTION_FAILURE)
const ASSERT_THEN_WHERE = /^[^\S\n\r\u2028\u2029]*assert\b.+\n.*(?:where|AssertionError)/m;
const PYTEST_FAILED_ASSERT = /(?<![^\n])(?=([^\n]*?\bFAILED ))\1(?=([^\n]*?::))\2[^\n]* - (?:assert|AssertionError)/i;
export const ASSERTION_ERROR = /AssertionError/;
export const EXPECTED_TO_BE = /\bexpected\b[\s\S]{0,160}?\b(?:to be|to equal|to deeply equal|to strictly equal|to match|to contain|to have|to throw|to include|received|but got|but was|actual)\b/i;
export const PYTEST_E_ASSERT = /^E\s+assert\b/m;
export const PYTEST_ASSERT_WHERE = ASSERT_THEN_WHERE;
export const GO_FAIL_LINE = /--- FAIL: /;
export const EXPECTED_ACTUAL = /\bExpected:?[\s\S]{0,200}\b(?:Actual|Received|Got):?/i;
export const PYTEST_FAILED_ASSERTION = PYTEST_FAILED_ASSERT;
export const ASSERTION_WORD = /Assertion (?:failed|error)/i;
/** Testing Library's own failure when a query finds nothing (`Unable to find an accessible element with the role ...`): what a new React component test reads on the code that lacks the component or label. */
export const TESTING_LIBRARY_ELEMENT = /TestingLibraryElementError/;

// ---- missing names and modules (MISSING_NAME, MISSING_MODULE)
export const NAME_NOT_A_FUNCTION = /([A-Za-z_$][\w$]*)\)? is not a (?:function|constructor)\b/gu;
export const NAME_NOT_DEFINED = /(?<![\w$'])([A-Za-z_$][\w$]*) is not defined\b/gu;
export const NAMED_EXPORT_MISSING = /does not provide an export named '([^']+)'/gu;
export const NO_EXPORTED_MEMBER = /has no exported member (?:named )?'([^']+)'/gu;
export const CANNOT_IMPORT_NAME = /cannot import name '([^']+)'/gu;
export const NO_ATTRIBUTE = /has no attribute '([^']+)'/gu;
export const PYTHON_NAME_NOT_DEFINED = /name '([^']+)' is not defined/gu;
// E2E 1215c: from an external test package the name follows its package (`undefined: sliceutil.Chunk`), and a missing method reads `s.Peek undefined (type *Stack has no field or method Peek)`.
export const GO_UNDEFINED_NAME = /\bundefined: (?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/gu;
export const GO_MISSING_METHOD = /\bundefined \(type [^)\n]{1,200} has no field or method ([A-Za-z_]\w*)/gu;
/** javac, kotlinc, C#, rustc, swiftc and scalac (today `COMPILED_MISSING_NAME`, in this order). */
export const COMPILED_MISSING_NAME_PATTERNS: readonly RegExp[] = [
  /^\s*(?:\[ERROR\]\s+)?symbol:\s+(?:method|variable|class|interface|enum)\s+([A-Za-z_$][\w$]*)/gu,
  /^e: .*\bUnresolved reference(?::\s+|\s+')([A-Za-z_]\w*)/gu,
  /\berror CS0103: The name '([A-Za-z_]\w*)' does not exist in the current context/gu,
  /\berror CS(?:0117|1061): '[^']+' does not contain a definition for '([A-Za-z_]\w*)'/gu,
  /\berror\[E0425\]: cannot find (?:function|value|macro) `([A-Za-z_]\w*)`/gu,
  /\berror\[E0599\]: no (?:method|function or associated item|associated item|variant or associated item) named `([A-Za-z_]\w*)` found/gu,
  /\berror\[E0432\]: unresolved import `(?:[A-Za-z_]\w*::)+([A-Za-z_]\w*)`/gu,
  /\.swift:\d+:\d+: error: cannot find '([A-Za-z_]\w*)' in scope/gu,
  /\.swift:\d+:\d+: error: (?:value of type|type) '[^']+' has no member '([A-Za-z_]\w*)'/gu,
  /\.scala:\d+(?::\d+)?: (?:error: )?not found: (?:value|type|object) ([A-Za-z_]\w*)/gu,
  /\.scala:\d+(?::\d+)?: (?:error: )?value ([A-Za-z_]\w*) is not a member of /gu,
];
export const MISSING_MODULE_NODE = /Cannot find (?:module|package) '([^']+)'/gu;
export const MISSING_MODULE_PYTHON = /No module named '([^']+)'/gu;
export const MISSING_MODULE_VITE = /Failed to (?:resolve import|load url) "?([^"\s]+)/gu;
