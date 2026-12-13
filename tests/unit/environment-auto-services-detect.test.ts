// AUTO-SERVICES, the reading half: what a unit's own files say its checks need (the dependency detectors the setup draft uses, now run by the profile), and its one plain migration command.
import { describe, expect, it } from "vitest";
import { DEPENDENCY_DETECTOR_NAMES, readUnitServices, runDetectors, type RepositoryReader } from "@agentx/environment";
import { emptyDetection } from "@agentx/environment/env-detect/types";

const readerOf = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: async (path) => files[path] });
const servicesOf = async (files: Record<string, string>) => {
  const reader = readerOf(files);
  return readUnitServices(reader, await runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] }));
};
const families = (services: Awaited<ReturnType<typeof servicesOf>>): string[] => (services?.candidates ?? []).map((item) => item.family).sort();

const COMPOSE = "services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: example\n    ports: [\"5432:5432\"]\n";

describe("a project profile reads the services its checks need", () => {
  it("a compose file with postgres and a .env.example naming DATABASE_URL gives postgres, with where it was seen", async () => {
    const services = await servicesOf({ "docker-compose.yml": COMPOSE, ".env.example": "DATABASE_URL=postgresql://app:app@localhost:5432/app\n", "tests/test_api.py": "def test_ok():\n    pass\n", "requirements.txt": "pytest\npsycopg[binary]\n" });
    expect(families(services)).toEqual(["postgres"]);
    const postgres = services!.candidates.find((item) => item.family === "postgres")!;
    expect(["declared", "used"]).toContain(postgres.strength);
    expect(postgres.evidence.map((entry) => entry.path)).toContain("docker-compose.yml");
    // Names and places only: nothing of the connection string (its user, password or host) is kept.
    expect(JSON.stringify(services)).not.toMatch(/app:app|localhost/u);
  });

  it("an app that reads DATABASE_URL and REDIS_URL from its code and an ORM config gets the same families", async () => {
    const services = await servicesOf({ "prisma/schema.prisma": 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n', "src/cache.ts": 'import Redis from "ioredis";\nexport const redis = new Redis(process.env.REDIS_URL!);\n', "package.json": JSON.stringify({ dependencies: { ioredis: "5", "@prisma/client": "5" } }) });
    expect(families(services)).toEqual(expect.arrayContaining(["postgres", "redis"]));
  });

  it("a project with no database need gets none, and no migration", async () => {
    const services = await servicesOf({ "package.json": JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { vitest: "2" } }), "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" });
    expect(services).toMatchObject({ candidates: [], notes: [] });
    expect(services?.migrate).toBeUndefined();
  });

  it("a driver named only in a manifest is kept, with a note that Rovara does not start it on that alone", async () => {
    const services = readUnitServices(readerOf({}), { ...emptyDetection(), dependencies: [{ family: "postgres", kind: "database", evidence: [{ path: "requirements.txt", line: 2 }], strength: "mentioned", hints: {} }] });
    expect(services?.candidates.some((item) => item.family === "postgres")).toBe(true);
    expect(services?.notes.join(" ")).toMatch(/does not start it/u);
  });

  it("a detection that could not run says nothing at all", () => {
    expect(readUnitServices(readerOf({}), undefined)).toBeUndefined();
  });

  it("an AWS SDK client of a service of the emulator's table is a candidate (Rovara local AWS starts it)", async () => {
    const services = await servicesOf({ "app/store.py": 'import boto3\ns3 = boto3.client("s3")\ntable = boto3.resource("dynamodb")\n', "requirements.txt": "boto3\n" });
    expect(families(services)).toEqual(expect.arrayContaining(["aws:dynamodb", "aws:s3"]));
  });
});

describe("the migration command", () => {
  const migrate = async (files: Record<string, string>) => (await servicesOf(files))?.migrate;

  it("Prisma with migrations: `migrate deploy` (applies what exists, never resets), never downloading the tool", async () => {
    const found = await migrate({ "prisma/schema.prisma": 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }', "prisma/migrations/0001_init/migration.sql": "create table a(id int);", "package.json": "{}" });
    expect(found?.command).toMatchObject({ executable: "npx", args: ["--no-install", "prisma", "migrate", "deploy"] });
  });

  it("Prisma with no migrations folder is not guessed: no command, and the note says why", async () => {
    const services = await servicesOf({ "prisma/schema.prisma": 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }', "package.json": "{}" });
    expect(services?.migrate).toBeUndefined();
    expect(services?.notes.join(" ")).toMatch(/no migrations folder/u);
  });

  it("Alembic uses the project's own Python tool prefix; Django and Rails have their plain forms", async () => {
    expect((await migrate({ "alembic.ini": "[alembic]\n", "uv.lock": "", "pyproject.toml": "[project]\nname='a'\n" }))?.command).toMatchObject({ executable: "uv", args: ["run", "alembic", "upgrade", "head"] });
    expect((await migrate({ "manage.py": "", "app/migrations/0001_initial.py": "", "requirements.txt": "django\n" }))?.command).toMatchObject({ executable: ".venv/bin/python", args: ["manage.py", "migrate", "--noinput"] });
    expect((await migrate({ "bin/rails": "", "db/schema.rb": "", Gemfile: "gem 'rails'\n" }))?.command).toMatchObject({ executable: "bin/rails", args: ["db:prepare"] });
  });

  it("two tools at once: none is run, and the note says so", async () => {
    const services = await servicesOf({ "alembic.ini": "", "manage.py": "", "app/migrations/0001_initial.py": "", "requirements.txt": "django\nalembic\n" });
    expect(services?.migrate).toBeUndefined();
    expect(services?.notes.join(" ")).toMatch(/More than one migration tool/u);
  });
});
