// P4 (toolchain): the Ruby and PHP runner rows (Minitest through Rovara's reporter, RSpec and PHPUnit through their wrappers), what they ask the runner for, and the per-test ids the reports give. One reading of "does this command run tests"
// by the broad recogniser (contracts) and the rows (stacks), and the reporter file the image ships (a real Ruby runs it where one is installed).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestRunnerCommand } from "@agentx/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { MINITEST_PLUGIN_DIRECTORY, STACK_ROWS, type CommandLike, type RunnerId, type SideFiles } from "../../packages/stacks/src/index.js";
import { resultsOf } from "../../packages/worker/src/verification/runner-reports.js";
import { parseJunit } from "../../packages/worker/src/verification/test-report.js";

const runner = (id: RunnerId) => STACK_ROWS.flatMap((row) => row.tests.runners).find((candidate) => candidate.id === id)!;
const command = (line: string, env?: Record<string, string>): CommandLike => { const [executable = "", ...args] = line.split(" "); return { executable, args, ...(env === undefined ? {} : { env }) }; };
const filesOf = (files: Record<string, string>): SideFiles => ({ read: (path) => Promise.resolve(files[path]) });
const none = filesOf({});
const NONCE = ".rovara/nonce-9";

describe("Minitest: recognised in every form a repository runs it, and asked for a JUnit report through the image's reporter", () => {
  const MINITEST_LINES = ["ruby -Ilib -Itest test/lru_cache_test.rb", "ruby -W -Itest test/x_test.rb", "ruby -r ./test/helper.rb -- test/x_test.rb", "ruby -I lib -I test test/cart_test.rb", "ruby -w -Itest test/test_cart.rb", "bundle exec ruby -Itest test/cart_test.rb", "rake test", "rake test:units", "bundle exec rake test", "rails test", "bin/rails test test/models", "bundle exec rails test"];
  it("each form is the minitest row, and the broad reading agrees", async () => {
    for (const line of MINITEST_LINES) {
      expect(await runner("minitest").matches(command(line), none), line).toBe(true);
      expect(isTestRunnerCommand(line.split(" ")), line).toBe(true);
    }
  });
  it("a Ruby command that is not a test run is neither", async () => {
    for (const line of ["ruby script.rb", "ruby -e puts", "ruby -e puts test/x_test.rb", "ruby -we puts test/x_test.rb", "ruby --eval=1 test/x_test.rb", "ruby script.rb test/x_test.rb", "ruby -Ilib bin/tool test/x_test.rb", "ruby -Ilib bin/tool", "rake build", "rake -T", "rails server", "rails console", "bundle install", "bundle exec rubocop", "ruby test/helpers/support.rb"]) {
      expect(await runner("minitest").matches(command(line), none), line).toBe(false);
      expect(isTestRunnerCommand(line.split(" ")), line).toBe(false);
    }
  });
  it("the report is a JUnit file named by ROVARA_JUNIT_FILE, with the image's plugin folder first on RUBYLIB (the command's own RUBYLIB kept after it)", async () => {
    const row = runner("minitest").report!;
    expect(row.read).toBe("junit");
    expect(MINITEST_PLUGIN_DIRECTORY).toBe("/opt/rovara/ruby/lib");
    const plain = row.apply(command("ruby -Itest test/x_test.rb"), NONCE);
    expect(plain.args).toEqual(["-Itest", "test/x_test.rb"]);
    expect(plain.env).toEqual({ ROVARA_JUNIT_FILE: `${NONCE}/minitest.xml`, RUBYLIB: MINITEST_PLUGIN_DIRECTORY });
    expect(row.apply(command("rake test", { RUBYLIB: "lib" }), NONCE).env).toEqual({ ROVARA_JUNIT_FILE: `${NONCE}/minitest.xml`, RUBYLIB: `${MINITEST_PLUGIN_DIRECTORY}:lib` });
    expect(await row.allows!(command("rake test"), none)).toBe(true);
    expect(await row.allows!(command("rake test", { ROVARA_JUNIT_FILE: "mine.xml" }), none)).toBe(false);
  });
  it("what a passing run prints is a summary the row reads; a missing test file is the existing `no such file` wording", () => {
    const fallback = runner("minitest").fallback;
    expect(fallback.summary.some((pattern) => pattern.test("6 runs, 18 assertions, 0 failures, 0 errors, 0 skips"))).toBe(true);
    expect(fallback.summary.some((pattern) => pattern.test("6 runs, 18 assertions, 1 failures, 0 errors, 0 skips"))).toBe(false);
    // No test ran is not a passing summary (as for phpunit and rspec).
    expect(fallback.summary.some((pattern) => pattern.test("0 runs, 0 assertions, 0 failures, 0 errors, 0 skips"))).toBe(false);
    expect(fallback.loadFailure.some((pattern) => pattern.test("ruby: No such file or directory -- test/lru_cache_test.rb (LoadError)"))).toBe(true);
    expect(fallback.assertion.some((pattern) => pattern.test("Expected: 3\n  Actual: 2"))).toBe(true);
  });
});

describe("RSpec: through Bundler and Rake, and PHPUnit: through Composer and artisan", () => {
  it("rspec is the rspec row direct, through `bundle exec`, and through `rake spec` (the formatter words travel in SPEC_OPTS there)", async () => {
    for (const line of ["rspec", "bundle exec rspec spec/models", "rake spec", "bundle exec rake spec:models"]) expect(await runner("rspec").matches(command(line), none), line).toBe(true);
    for (const line of ["bundle exec rubocop", "rake test", "bundle exec rake build"]) expect(await runner("rspec").matches(command(line), none), line).toBe(false);
    const row = runner("rspec").report!;
    expect(row.apply(command("bundle exec rspec spec/a_spec.rb"), NONCE).args).toEqual(["exec", "rspec", "spec/a_spec.rb", "--format", "progress", "--format", "json", "--out", `${NONCE}/r.json`]);
    expect(row.apply(command("rake spec"), NONCE)).toEqual({ executable: "rake", args: ["spec"], env: { SPEC_OPTS: `--format progress --format json --out ${NONCE}/r.json` } });
    expect(await row.allows!(command("rake spec", { SPEC_OPTS: "--tag fast" }), none)).toBe(false);
    expect(await row.allows!(command("bundle exec rspec --format json --out x.json"), none)).toBe(false);
  });

  const composerFiles = (script: unknown): SideFiles => filesOf({ "composer.json": JSON.stringify({ scripts: { test: script } }) });
  it("composer test is PHPUnit when composer.json's test script is, and the log flag goes after `--` only for a plain runner script", async () => {
    const row = runner("phpunit");
    for (const script of ["phpunit", "vendor/bin/phpunit --colors=always", "@php vendor/bin/phpunit", "php artisan test", "pest", ["phpunit"]]) {
      const side = composerFiles(script);
      expect(await row.matches(command("composer test"), side), JSON.stringify(script)).toBe(true);
      expect(await row.matches(command("composer run-script test"), side), JSON.stringify(script)).toBe(true);
      expect(await row.report!.allows!(command("composer test"), side), JSON.stringify(script)).toBe(true);
    }
    expect(row.report!.apply(command("composer test"), NONCE).args).toEqual(["test", "--", "--log-junit", `${NONCE}/r.xml`]);
    expect(row.report!.apply(command("composer test -- --filter X"), NONCE).args).toEqual(["test", "--", "--filter", "X", "--log-junit", `${NONCE}/r.xml`]);
    // A script that is more than the runner (a chain, a redirect), a list, another program, or no script: the command runs as it is.
    for (const script of ["phpunit && php-cs-fixer fix", "phpunit > out.txt", "composer lint", ["@lint", "phpunit"]]) {
      const side = composerFiles(script);
      expect(await row.report!.allows!(command("composer test"), side), JSON.stringify(script)).toBe(false);
    }
    expect(await row.matches(command("composer test"), composerFiles("eslint .")), "not PHP").toBe(false);
    expect(await row.matches(command("composer test"), none)).toBe(false);
    expect(await row.matches(command("composer install"), composerFiles("phpunit"))).toBe(false);
  });
  it("artisan test takes the log flag (it forwards what it does not know to PHPUnit) except in --parallel mode, and phpunit's own --log-junit is left alone", async () => {
    const row = runner("phpunit").report!;
    expect(await row.allows!(command("php artisan test"), none)).toBe(true);
    expect(row.apply(command("php artisan test --filter X"), NONCE).args).toEqual(["artisan", "test", "--filter", "X", "--log-junit", `${NONCE}/r.xml`]);
    expect(await row.allows!(command("php artisan test --parallel"), none)).toBe(false);
    expect(await row.allows!(command("phpunit --log-junit out.xml"), none)).toBe(false);
    expect(await row.allows!(command("vendor/bin/phpunit tests"), none)).toBe(true);
  });
});

describe("a Minitest report is read per test, with the test's own file in its id", () => {
  const scratch = mkdtempSync(join(tmpdir(), "p4-minitest-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="minitest" tests="3" failures="1" errors="0" skipped="1" time="0.000072">
    <testcase classname="LruCacheTest" name="test_skips" file="test/lru_cache_test.rb" line="6" time="0.000013"><skipped/></testcase>
    <testcase classname="LruCacheTest" name="test_fails" file="test/lru_cache_test.rb" line="4" time="0.000021"><failure message="wrong">wrong
Expected: 3
  Actual: 2</failure></testcase>
    <testcase classname="LruCacheTest" name="test_adds" file="test/lru_cache_test.rb" line="3" time="0.000002"></testcase>
  </testsuite>
</testsuites>
`;
  it("ids are `file::name`, statuses and totals are the report's", async () => {
    const parsed = parseJunit(REPORT)!;
    const { totals, tests } = await resultsOf(parsed, { root: scratch, cwd: "." });
    expect(totals).toMatchObject({ passed: 1, failed: 1, skipped: 1 });
    expect(tests.map((test) => `${test.status} ${test.id}`)).toEqual(["failed test/lru_cache_test.rb::test_fails", "skipped test/lru_cache_test.rb::test_skips", "passed test/lru_cache_test.rb::test_adds"]);
  });

  // The reporter file itself, run by a real Ruby where there is one (CI's image build proves it again in the image's Ruby smoke): the report it writes is parsed by the same parser.
  const ruby = spawnSync("ruby", ["-e", "print RUBY_VERSION"], { encoding: "utf8" });
  it.skipIf(ruby.status !== 0 || !/^3\.\d+/u.test(ruby.stdout))("the reporter writes that report when ROVARA_JUNIT_FILE is set, and nothing otherwise", async () => {
    const folder = join(scratch, "ruby");
    mkdirSync(join(folder, "test"), { recursive: true });
    writeFileSync(join(folder, "test", "lru_cache_test.rb"), [
      'require "minitest/autorun"', "class LruCacheTest < Minitest::Test", "  def test_adds = assert_equal(2, 1 + 1)", '  def test_fails = assert_equal(3, 1 + 1, "wrong <sum> & more")', '  def test_errors = raise("boom")', '  def test_skips = skip("later")', "end", "",
    ].join("\n"));
    const lib = join(process.cwd(), "environments/base/rovara-ruby");
    const report = join(folder, "r", "m.xml");
    mkdirSync(join(folder, "r"));
    const withReport = spawnSync("ruby", ["-Itest", "test/lru_cache_test.rb"], { cwd: folder, encoding: "utf8", env: { ...process.env, RUBYLIB: lib, ROVARA_JUNIT_FILE: report } });
    expect(withReport.status).not.toBe(0);
    const xml = readFileSync(report, "utf8");
    const parsed = parseJunit(xml)!;
    expect(parsed.tests.map((test) => `${test.status} ${test.name}`).sort()).toEqual(["errored test_errors", "failed test_fails", "passed test_adds", "skipped test_skips"]);
    expect(xml).toContain('file="test/lru_cache_test.rb"');
    expect(xml).toContain("wrong &lt;sum&gt; &amp; more");
    const { tests } = await resultsOf(parsed, { root: folder, cwd: "." });
    expect(tests.map((test) => test.id).sort()).toEqual(["test/lru_cache_test.rb::test_adds", "test/lru_cache_test.rb::test_errors", "test/lru_cache_test.rb::test_fails", "test/lru_cache_test.rb::test_skips"]);
    // No variable: no reporter, no file, and Minitest's own output is as before.
    const without = spawnSync("ruby", ["-Itest", "test/lru_cache_test.rb"], { cwd: folder, encoding: "utf8", env: { ...process.env, RUBYLIB: lib, ROVARA_JUNIT_FILE: "" } });
    expect(without.stdout).toMatch(/4 runs, 2 assertions, 1 failures, 1 errors, 1 skips/u);
  });
});
