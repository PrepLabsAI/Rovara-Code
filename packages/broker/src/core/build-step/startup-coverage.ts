// STARTUP COVERAGE (S2 gap 1, 1213): a requirement about startup, or about behaviour that holds while a dependency is unreachable, is proved by a test that RUNS the app's startup. The reviewer's own list of conditions is not enough
// (it checks only the conditions the model chose to list): a test that unsets the database setting but builds its client outside the context manager, so the lifespan never runs, listed only the database and read Proven.
// This is Rovara's own check, deterministic and the same for every language: a narrow table of lines that run startup (`START_LINES`), a narrow table of lines that build the app or client WITHOUT running it (`BUILT_LINES`), and a table
// of startup hooks in the changed source (`STARTUP_HOOKS`). Anything the tables do not recognise is "unclear" (the review reads "couldn't check"), never a pass.
//
// DECISION  (`startupCoverageOf`)
//   needed       the requirement is about startup and some app evidence exists (a hook in the changed source, or a start or build line in the test), or the requirement states a dependency condition ("does not depend on the
//                database") and a hook was changed or the test builds an app without starting it. Anything else is not asked for: a UI test or a pure function needs no startup.
//   started      the test has a start line and no line that builds without starting; or both, and the reviewer quoted a start line as the setup of its startup condition, in the same test as the condition it set up.
//                With an ASGI client built and never entered, an app factory is not a start (the lifespan runs only when the client is entered).
//   not_started  the test builds the app or client without starting it and has no start line: "the test never starts the app, so startup behaviour isn't exercised".
//   unclear      needed, and the test shows neither (a fixture in a file the change did not touch, a framework not in the tables), or it shows both and the reviewer did not quote a start in the test it judged.

/** The result of reading a test for startup coverage. */
export type StartupCoverage = "not_needed" | "started" | "not_started" | "unclear";

/** An import or require line never runs anything: it is not a line that starts or builds. */
const IMPORT_LINE = /^(?:import\b|from\s+\S+\s+import\b|export\b[^=]*\bfrom\b|(?:const|let|var)\b[^=]*=\s*require\(|using\s+[\w.]+;|#include\b|package\b)/u;

/** The requirement is about what happens at startup: "starts up", "at boot", "the lifespan", "the app starts". A bare "start" or "initial value" is not (a UI requirement says those). */
const ABOUT_STARTUP = /\b(?:start-?ups?|boot(?:s|ed|ing|strap\w*)?|lifespan|cold starts?|initiali[sz](?:e|es|ed|ing|ation)|(?:app|application|server|service|process|worker|api)\s+(?:starts?|boots?|launch(?:es)?|comes?\s+up|is\s+(?:started|launched|booted)|runs?\s+for\s+the\s+first\s+time)|(?:on|at|during|before)\s+(?:the\s+)?(?:app\s+|server\s+)?(?:start|launch|boot|first\s+request))/iu;

/**
 * Lines of a test that run the app's startup, by ecosystem. Each is a line the test author writes to bring the app up the way it runs for real. Kept narrow: a pattern that also matches a line that does not start anything would let a dodge read Proven.
 */
/** Python (FastAPI, Starlette): the lines that run an ASGI app's lifespan: the test client entered as a context manager, an explicit lifespan, the router's startup. */
const LIFESPAN_START_LINES: readonly RegExp[] = [
  /\bwith\s+(?:[\w.]+\.)?TestClient\s*\(/u, /\bLifespanManager\s*\(/u, /\blifespan_context\s*\(/u, /\.router\.startup\s*\(/u, /\.__a?enter__\s*\(/u, /^(?:async\s+)?with\s+\w*(?:client|app|server)\w*\s*:/iu,
];

const START_LINES: readonly RegExp[] = [
  ...LIFESPAN_START_LINES,
  // App factories and bootstraps, any language: create_app(), createApp(), make_app(), build_app(), bootstrap(), start_server(), NestFactory.create(...), app.init(), app.listen(...), app.ready().
  /\b(?:create|make|build|init|initiali[sz]e|setup|bootstrap|start|boot)_?(?:app|application|server)\s*\(/iu, /\bbootstrap\s*\(/u, /\bNestFactory\.create\s*\(/u, /\bcreateNestApplication\s*\(/u, /\bapp\.init\s*\(/u, /\.listen\s*\(/u, /\.ready\s*\(\s*\)/u,
  // JVM and .NET: the whole application started by the test framework.
  /@SpringBootTest\b/u, /\bSpringApplication\.run\s*\(/u, /\brunApplication\s*[<(]/u, /@QuarkusTest\b/u, /@MicronautTest\b/u, /\bWebApplicationFactory\s*</u,
  // Django loads every app (and runs each AppConfig.ready) when a test is marked for it or sets Django up; Rails loads its environment.
  /\bdjango\.setup\s*\(/u, /\bpytest\.mark\.django_db\b/u, /\b(?:Static)?LiveServerTestCase\b/u, /\bRails\.application\.initialize!/u,
];

/** Lines of a test that build the app or its client WITHOUT running startup: a Python test client that is not entered, an ASGI transport (it never runs the lifespan), a framework slice test (it loads part of the app). */
const BUILT_LINES: readonly RegExp[] = [
  /\bTestClient\s*\(/u, /\bASGITransport\s*\(/u, /@(?:WebMvcTest|WebFluxTest|DataJpaTest|JsonTest)\b/u, /\bMockMvcBuilders\.standaloneSetup\s*\(/u,
];

/** An ASGI client or transport (Starlette, FastAPI): built and not entered, it never runs the lifespan, whatever built the app. With one in the test, an app factory (`create_app()`) is not a start: only a lifespan line is. */
const ASGI_BUILT = /\b(?:TestClient|ASGITransport)\s*\(/u;

/**
 * The hooks that run at startup, in changed source. Seen anywhere in the patch (an added line, a context line or the hunk's heading): a change under a file that has a startup hook is a change to code that runs at startup.
 */
const STARTUP_HOOKS: readonly RegExp[] = [
  /\blifespan\b/u, /\.on_event\s*\(\s*["'](?:startup|shutdown)["']/u, /\bon_startup\b/u, // FastAPI, Starlette
  /\bbefore_first_request\b/u, /\bbefore_serving\b/u, /\bdef\s+create_app\s*\(/u, // Flask, Quart
  /\bapp\.listen\s*\(/u, /\bbootstrap\s*\(/u, /\bNestFactory\.create\b/u, /\bonModuleInit\b/u, /\bonApplicationBootstrap\b/u, /\baddHook\s*\(\s*["']onReady["']/u, // Express, Nest, Fastify
  /@PostConstruct\b/u, /\bApplicationRunner\b/u, /\bCommandLineRunner\b/u, /\bApplicationReadyEvent\b/u, /\bInitializingBean\b/u, /\bSmartInitializingSingleton\b/u, // Spring
  // Not here: Go `init()`, Django `AppConfig.ready` and Rails initializers. The framework's own test run always runs them (`go test` loads the package, the Django runner and pytest-django call `django.setup()`, a Rails
  // test loads the environment), so no test can build that code without starting it, and holding a dependency requirement to a start line there would only turn honest unit tests into "couldn't check".
  /\bIHostedService\b/u, /\bBackgroundService\b/u, /\bApplicationStarted\b/u, // .NET
];

/** A changed file that is prose or data, not code: a startup hook named in it (a README that mentions the lifespan) is not code that runs at startup. */
export const PROSE_PATH = /\.(?:md|mdx|markdown|rst|txt|adoc|json|ya?ml|toml|ini|cfg|lock|csv|svg|png|jpe?g|gif)$/iu;

/** Whether the changed source holds a startup hook. `patches` are the host's patch texts of the non-test code files the change touched (not `PROSE_PATH`). */
export function sourceHasStartupHook(patches: readonly string[]): boolean {
  return patches.some((patch) => STARTUP_HOOKS.some((hook) => hook.test(patch)));
}

/** Whether a test line runs startup (never an import). */
export const isStartLine = (code: string): boolean => !IMPORT_LINE.test(code) && START_LINES.some((pattern) => pattern.test(code));

/** The names a test line binds a built client to: `client = TestClient(app)` binds `client`. */
const BOUND_NAME = /^(?:self\.)?(\w+)\s*(?::[^=]+)?=/u;

/** A line that enters a bound name: `with client:`, `async with self.client as c:`, `client.__enter__()`. */
const ENTERED_NAME = /\bwith\s+(?:self\.)?(\w+)\b(?!\s*[.(])|\b(\w+)\.__a?enter__\s*\(/u;

/**
 * The indexes of the test's lines that build the app or client without starting it. A built line that is itself entered (`with TestClient(...)`) is a start. A built line bound to a name is a start when a LATER line enters
 * that name before it is bound again: a second test that reuses the name `client` for a client it never enters is still a build, even though the first test entered its own.
 */
function builtIndexesOf(lines: readonly string[]): number[] {
  const built = new Set<number>();
  const latest = new Map<string, number>();
  lines.forEach((code, index) => {
    const entered = ENTERED_NAME.exec(code);
    const at = entered === null ? undefined : latest.get(entered[1] ?? entered[2] ?? "");
    if (at !== undefined) built.delete(at);
    if (IMPORT_LINE.test(code) || isStartLine(code) || !BUILT_LINES.some((pattern) => pattern.test(code))) return;
    built.add(index);
    const name = BOUND_NAME.exec(code)?.[1];
    if (name !== undefined) latest.set(name, index);
  });
  return [...built];
}

/** A line that opens one test: a Python test function, a JS `it` or `test`, a JVM or .NET test annotation, a Go test. */
const TEST_OPEN = /^(?:async\s+)?def\s+test\w*\s*\(|^(?:it|test)(?:\.\w+)?\s*\(|^@(?:Test|ParameterizedTest)\b|^\[(?:Fact|Theory|Test)\]|^func\s+Test\w*\s*\(/u;
/** A line that opens setup shared by the tests after it: a fixture, a before hook, a setUp. */
const SHARED_OPEN = /^@pytest\.fixture\b|^(?:beforeEach|beforeAll|before)\s*\(|^def\s+(?:setUp|setUpClass|setup_method|setup_class)\s*\(|^@Before(?:Each|All|Class)?\b|^\[SetUp\]/u;
/** The unit of a line that is not inside one test: the file's top, a fixture, a before hook. */
const SHARED = -1;

/** For each line, the test it is in (0, 1, ...), or `SHARED` for a line at the top of the file or in shared setup. The lines are trimmed, so a test is read from where it opens to where the next test or setup opens. */
function unitsOf(lines: readonly string[]): number[] {
  let unit = SHARED;
  let tests = 0;
  return lines.map((code) => {
    if (TEST_OPEN.test(code)) unit = tests++;
    else if (SHARED_OPEN.test(code)) unit = SHARED;
    return unit;
  });
}

export interface StartupCoverageInput {
  /** The requirements the review covers, one per line. */
  requirement: string;
  /** The requirement states a dependency condition ("does not depend on the database", "works offline"). */
  dependencyStated: boolean;
  /** The test diff's code lines (comments, docstrings and removed lines already taken out). */
  lines: readonly string[];
  /** The changed source holds a startup hook (`sourceHasStartupHook`). */
  codeHasStartup: boolean;
  /** The lines the reviewer quoted as the setup of a condition, as code. */
  quoted: readonly string[];
}

/** What the test shows about startup, for the requirements it covers. See the head of the file for the decision. */
export function startupCoverageOf(input: StartupCoverageInput): StartupCoverage {
  const built = builtIndexesOf(input.lines);
  const anyStart = input.lines.some(isStartLine);
  const startsOf = startTestOf(built.some((index) => ASGI_BUILT.test(input.lines[index] ?? "")));
  const aboutStartup = ABOUT_STARTUP.test(input.requirement) && (input.codeHasStartup || built.length > 0 || anyStart);
  const aboutDependency = input.dependencyStated && (input.codeHasStartup || built.length > 0);
  if (!aboutStartup && !aboutDependency) return "not_needed";
  if (!input.lines.some(startsOf)) return built.length > 0 && !anyStart ? "not_started" : "unclear";
  if (built.length === 0) return "started";
  // Both are in the diff: the requirement may be proved by the one that starts the app or by the one that does not. Only the reviewer's own quote of a start line, in the same test as the condition it set up, says which.
  return quotedStartCovers(input, built, startsOf) ? "started" : "unclear";
}

/** What counts as a start: any start line, or with an ASGI client built and never entered, only a line that runs the lifespan (an app factory then built the app, it did not run its lifespan). */
function startTestOf(asgiBuilt: boolean): (code: string) => boolean {
  return asgiBuilt ? (code) => isStartLine(code) && LIFESPAN_START_LINES.some((pattern) => pattern.test(code)) : isStartLine;
}

/**
 * Whether the reviewer quoted a start line that covers the condition it set up. For a requirement that states a dependency condition, the quoted start must be in the same test as a quoted setup line (or in shared setup,
 * a fixture or the file's top), and that test must not itself build a client it never starts: a start quoted from another test in the file proves nothing about the test that set the condition.
 */
function quotedStartCovers(input: StartupCoverageInput, built: readonly number[], startsOf: (code: string) => boolean): boolean {
  const starts = input.quoted.filter(startsOf);
  if (!input.dependencyStated) return starts.length > 0;
  const units = unitsOf(input.lines);
  const unitsQuoting = (quote: string): number[] => input.lines.flatMap((code, index) => (code.includes(quote) ? [units[index] ?? SHARED] : []));
  const builtUnits = new Set(built.map((index) => units[index]));
  const setupUnits = input.quoted.filter((quote) => !startsOf(quote)).flatMap(unitsQuoting).filter((unit) => unit === SHARED || !builtUnits.has(unit));
  return starts.flatMap(unitsQuoting).some((unit) => setupUnits.some((setup) => setup === unit || setup === SHARED || unit === SHARED));
}
