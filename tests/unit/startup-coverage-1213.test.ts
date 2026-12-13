// S2 gap 1 (1213): a requirement about startup, or one that states a dependency condition over code with a startup hook, is proved only by a test that RUNS startup, whatever the reviewer listed. Generic: the same table reads
// Python, Node, JVM, .NET, Django and Rails tests. The table is narrow on purpose: a line it does not know is "unclear" (couldn't check), never a pass.
// Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { testReviewFailureWords } from "@agentx/contracts";
import { isStartLine, sourceHasStartupHook, startupCoverageOf } from "../../packages/broker/src/core/build-step/startup-coverage.js";
import { conditionsAnswerOf, outcomeOfReply } from "../../packages/broker/src/core/build-step/test-review.js";

const DEPENDENCY = "- The answer does not depend on the database being reachable or configured.";
const STARTUP = "- The service starts up and answers /health.";
const lines = (...code: string[]) => code;
const cover = (over: Partial<Parameters<typeof startupCoverageOf>[0]>) => startupCoverageOf({ requirement: DEPENDENCY, dependencyStated: true, lines: [], codeHasStartup: true, quoted: [], ...over });

describe("which lines run startup, in each ecosystem", () => {
  // Kills: a start table that misses a framework's own way of starting the app (a real test reads "unclear" or "not started").
  it.each([
    ["FastAPI: the client entered", "with TestClient(app) as client:"],
    ["FastAPI: async lifespan manager", "async with LifespanManager(app) as manager:"],
    ["Starlette: explicit lifespan", "async with app.router.lifespan_context(app):"],
    ["Flask: the app factory", "app = create_app({\"TESTING\": True})"],
    ["Express: the bootstrapped app", "const app = await createApp();"],
    ["Express: listening", "server = app.listen(0);"],
    ["Nest: the application started", "const app = await NestFactory.create(AppModule);"],
    ["Fastify: ready", "await app.ready();"],
    ["Spring: the whole application", "@SpringBootTest(webEnvironment = RANDOM_PORT)"],
    ["Spring: run directly", "ConfigurableApplicationContext context = SpringApplication.run(App.class);"],
    ["Quarkus", "@QuarkusTest"],
    [".NET: the host factory", "var factory = new WebApplicationFactory<Program>();"],
    ["Django: set up", "django.setup()"],
    ["Django: db mark (apps loaded)", "@pytest.mark.django_db"],
    ["Rails: initialised", "Rails.application.initialize!"],
  ])("%s", (_name, line) => { expect(isStartLine(line)).toBe(true); });

  // Kills: a start table that also takes lines that start nothing (an import, the bare client, an ASGI transport, a plain open).
  it.each([
    ["the bare client", "client = TestClient(app)"],
    ["an ASGI transport (no lifespan)", "transport = ASGITransport(app=app)"],
    ["the import of the client", "from fastapi.testclient import TestClient"],
    ["an import of the factory", "from app import create_app"],
    ["a file opened with `with`", "with open(\"data.txt\") as handle:"],
    ["a request", "response = client.get(\"/health\")"],
    ["a slice test (part of the app)", "@WebMvcTest(HealthController.class)"],
    ["the app object", "const app = express();"],
  ])("does not read as a start: %s", (_name, line) => { expect(isStartLine(line)).toBe(false); });
});

describe("the startup hooks of the changed source", () => {
  // Kills: a hook table that misses a framework (the dependency requirement is then never held to startup).
  it.each([
    "@@ -27,6 +27,11 @@ async def lifespan(_app: FastAPI):",
    "+@app.on_event(\"startup\")",
    "+    app.before_first_request(init)",
    "+  @PostConstruct\n+  void load() {}",
    "+public class Seeder implements ApplicationRunner {",
    "+class CatalogConfig(AppConfig):",
    "+    def ready(self):",
    "+export async function bootstrap() {",
    "+public class Worker : BackgroundService",
    "+func init() {",
  ])("%s", (patch) => { expect(sourceHasStartupHook([patch])).toBe(true); });
  it("a patch with no startup code has none", () => { expect(sourceHasStartupHook(["@@ -1,3 +1,4 @@\n+def add(a, b):\n+    return a + b"])).toBe(false); });
});

describe("what the test shows, for the requirement", () => {
  // Kills: the partial dodge (the database is unset, the client is built and never entered) reading as covered.
  it("a client built and never entered, over code with a lifespan: not started", () => {
    expect(cover({ lines: lines("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "client = TestClient(app)", "response = client.get(\"/health\")") })).toBe("not_started");
  });
  // Kills: not_started for a client that IS entered later (`with client:`), a common fixture shape.
  it("a client built into a name that is entered later is a start, not a build", () => {
    expect(cover({ lines: lines("client = TestClient(app)", "with client:", "response = client.get(\"/health\")") })).toBe("started");
  });
  // Kills: the control failing (the client entered inline is a start).
  it("a client entered inline is started", () => {
    expect(cover({ lines: lines("with TestClient(app) as client:", "response = client.get(\"/health\")") })).toBe("started");
  });
  // Kills: a framework the table does not know being called "not started" (a false Not proven): it is unclear.
  it("a test with neither a start nor a client built, over code with a lifespan, is unclear", () => {
    expect(cover({ lines: lines("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "response = client.get(\"/health\")") })).toBe("unclear");
  });
  // Kills: a test file with both a dodge test and a started test passing on the started one without the reviewer saying which it judged.
  it("both a built client and a started one: unclear until the reviewer quotes the start line", () => {
    const both = lines("client = TestClient(app)", "def test_two():", "with TestClient(app) as started:");
    expect(cover({ lines: both })).toBe("unclear");
    expect(cover({ lines: both, quoted: ["with TestClient(app) as started:"] })).toBe("started");
    expect(cover({ lines: both, quoted: ["client = TestClient(app)"] })).toBe("unclear");
  });
  // Kills: startup being demanded of every test (a UI or pure-function requirement has no startup).
  it("a requirement that is not about startup or a dependency asks nothing", () => {
    expect(cover({ requirement: "- The title is shown in bold.", dependencyStated: false, lines: lines("client = TestClient(app)") })).toBe("not_needed");
    expect(cover({ requirement: "- The form initialises with today's date.", dependencyStated: false, codeHasStartup: false, lines: lines("render(<Form />)") })).toBe("not_needed");
  });
  // Kills: a dependency requirement over code with no startup and no app built being held to startup.
  it("a dependency requirement over a plain function (no startup hook, no app) asks nothing", () => {
    expect(cover({ codeHasStartup: false, lines: lines("monkeypatch.delenv(\"DATABASE_URL\")", "assert health() == {\"status\": \"ok\"}") })).toBe("not_needed");
  });
  // Kills: a requirement that is about startup being skipped when it states no dependency.
  it("a requirement about startup, over code with a startup hook, needs a start line", () => {
    expect(cover({ requirement: STARTUP, dependencyStated: false, lines: lines("client = TestClient(app)") })).toBe("not_started");
    expect(cover({ requirement: STARTUP, dependencyStated: false, lines: lines("with TestClient(app) as client:") })).toBe("started");
  });
  // Kills: a build line the table does not know (a Spring slice) being read as a start.
  it("a Spring slice test is built without startup", () => {
    expect(cover({ lines: lines("@WebMvcTest(HealthController.class)", "mvc.perform(get(\"/health\"))") })).toBe("not_started");
  });
});

describe("the review's reading", () => {
  const diff = (...code: string[]) => ["--- tests/test_health.py", "@@ -0,0 +1,9 @@", ...code.map((line) => `+${line}`)].join("\n");
  const db = [{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\", raising=False)" }];
  // Kills: the review passing the partial dodge on the reviewer's list alone.
  it("the dodge with only the database listed fails question 1 with the startup gap", () => {
    const answer = conditionsAnswerOf(db, diff("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "client = TestClient(app)"), DEPENDENCY, true);
    expect(answer).toMatchObject({ pass: false, gap: "startup_not_run", reason: "the test never starts the app, so startup behaviour isn't exercised" });
  });
  // Kills: a test that starts the app failing on the reviewer's list alone.
  it("the same test with the client entered passes", () => {
    expect(conditionsAnswerOf(db, diff("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "with TestClient(app) as client:"), DEPENDENCY, true)).toEqual({ pass: true });
  });
  // Kills: an unclear reading failing the review as a bad test (it is "couldn't check").
  it("an unclear test is kept as a review that could not check, never as a pass or a fail", () => {
    const reply = { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" }, conditions: db };
    expect(outcomeOfReply(reply, diff("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "response = client.get(\"/health\")"), DEPENDENCY, true)).toEqual({ ran: false, failure: "startup_unclear" });
  });
  // Kills: a reviewer that already failed question 1 losing its own reason when Rovara's check also fails.
  it("a reviewer that failed question 1 keeps its own reason, and the gap is added for the page", () => {
    const reply = { checks: { pass: false, reason: "Nothing makes the database unreachable." }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" }, conditions: db };
    const outcome = outcomeOfReply(reply, diff("monkeypatch.delenv(\"DATABASE_URL\", raising=False)", "client = TestClient(app)"), DEPENDENCY, true);
    expect(outcome).toMatchObject({ ran: true, verdict: { checks: { pass: false, reason: "Nothing makes the database unreachable.", gap: "startup_not_run" } } });
  });
  // Kills: a page that shows the generic sentence, or the model's words, for a failure Rovara's own check found.
  it("the page words are Rovara's fixed sentence for the gap; a reviewer-only failure keeps the generic sentence", () => {
    const base = { failsForRightReason: { pass: true, reason: "" }, real: { pass: true, reason: "" } };
    expect(testReviewFailureWords({ ...base, checks: { pass: false, reason: "secret model words", gap: "startup_not_run" } })).toBe("Not proven: Rovara's test didn't pass review (the test never starts the app, so startup behaviour isn't exercised)");
    expect(testReviewFailureWords({ ...base, checks: { pass: false, reason: "x", gap: "dependency_not_changed" } })).toBe("Not proven: Rovara's test didn't pass review (the test never makes the dependency unreachable or unconfigured)");
    expect(testReviewFailureWords({ ...base, checks: { pass: false, reason: "x", gap: "condition_not_created" } })).toBe("Not proven: Rovara's test didn't pass review (the test never creates the condition the requirement states)");
    expect(testReviewFailureWords({ ...base, checks: { pass: false, reason: "secret model words" } })).toBe("Not proven: Rovara's test didn't pass review (it does not check what the requirement asks)");
  });
  // Kills: the stated-condition gaps staying generic on the page (the existing rules now carry their codes).
  it("the existing stated-condition failures carry their gap codes", () => {
    expect(conditionsAnswerOf([], diff("client = TestClient(app)"), DEPENDENCY, false)).toMatchObject({ pass: false, gap: "dependency_not_changed" });
    expect(conditionsAnswerOf([{ condition: "the database is down", line: null }], diff("client = TestClient(app)"), "", false)).toMatchObject({ pass: false, gap: "condition_not_created" });
  });
});
