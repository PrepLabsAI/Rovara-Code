// AUTO-SERVICES: the one migration command a unit's own files name plainly, for the step between "the test services are up" and "the checks run". Read from the unit's files only (never run here); a tool whose files
// are not enough (a Prisma schema with no migrations folder, two tools at once) gives NO command and one fixed note, because a guessed migration is a guessed change to a database. Only the non-destructive forms are
// named: `prisma migrate deploy` applies migrations that exist (it never resets), `alembic upgrade head`, `manage.py migrate`, `rails db:prepare` (creates or migrates, never drops).
// The command runs inside the run's sealed round, against the test database only (the seed path of a dependency), from the candidate's code.
// A tool is carried only when its settings take the address from DATABASE_URL (the variable the started database sets; Rails reads it on its own): a migration that goes to the address written in a file
// would only fail, and a failed seed fails the checks that ran before without it. Such a tool gives one fixed note instead.
import { parseCommandLine, type UnitMigrate } from "@agentx/contracts";
import type { RepositoryReader } from "../reader.js";
import { pythonToolPrefix } from "../scan/python.js";

export type MigrateRead = { migrate?: UnitMigrate; notes: string[] };

const MIGRATE_SECONDS = 600;
const READS_URL = /\bDATABASE_URL\b/u;
const NOT_FROM_URL = (tool: string): string => `${tool} was found, but its settings do not take the database address from DATABASE_URL, so no migration was run; read DATABASE_URL there and the tests get a prepared database.`;

/** Whether one of these files (at most 8) says DATABASE_URL. A file that cannot be read says nothing. */
async function anyReadsUrl(reader: RepositoryReader, paths: readonly string[]): Promise<boolean> {
  for (const path of paths.slice(0, 8)) {
    const text = await Promise.resolve(reader.read(path)).catch(() => undefined);
    if (typeof text === "string" && READS_URL.test(text)) return true;
  }
  return false;
}

const hasUnder = (paths: readonly string[], folder: string, pattern: RegExp): boolean => paths.some((path) => path.startsWith(folder) && pattern.test(path));

type Found = { found?: UnitMigrate; note?: string };
type Command = (line: string) => UnitMigrate["command"];

async function prismaMigrate(reader: RepositoryReader, command: Command): Promise<Found> {
  const schema = reader.paths.find((path) => /^(?:prisma\/)?schema\.prisma$/u.test(path));
  if (schema === undefined) return {};
  if (!hasUnder(reader.paths, schema.replace(/schema\.prisma$/u, "migrations/"), /\.sql$/u)) return { note: "A Prisma schema was found with no migrations folder, so no migration was run; add migrations (or a migrate step) and the tests get a prepared database." };
  if (!(await anyReadsUrl(reader, [schema]))) return { note: NOT_FROM_URL("A Prisma schema") };
  return { found: { command: command("npx --no-install prisma migrate deploy"), file: schema } };
}

async function alembicMigrate(reader: RepositoryReader, command: Command): Promise<Found> {
  const paths = reader.paths;
  if (!paths.includes("alembic.ini")) return {};
  if (!(await anyReadsUrl(reader, ["alembic.ini", ...paths.filter((path) => /(?:^|\/)env\.py$/u.test(path))]))) return { note: NOT_FROM_URL("Alembic") };
  return { found: { command: command(`${pythonToolPrefix(paths)}alembic upgrade head`), file: "alembic.ini" } };
}

async function djangoMigrate(reader: RepositoryReader, command: Command): Promise<Found> {
  const paths = reader.paths;
  if (!paths.includes("manage.py") || !hasUnder(paths, "", /(?:^|\/)migrations\/[^/]+\.py$/u)) return {};
  if (!(await anyReadsUrl(reader, paths.filter((path) => /(?:^|\/)settings(?:\.py|\/[^/]+\.py)$/u.test(path))))) return { note: NOT_FROM_URL("Django") };
  return { found: { command: command(`${pythonToolPrefix(paths)}python manage.py migrate --noinput`), file: "manage.py" } };
}

/** Rails reads DATABASE_URL on its own, so its plain form needs no settings check. */
async function railsMigrate(reader: RepositoryReader, command: Command): Promise<Found> {
  const paths = reader.paths;
  return paths.includes("bin/rails") && (paths.includes("db/schema.rb") || hasUnder(paths, "db/migrate/", /\.rb$/u)) ? { found: { command: command("bin/rails db:prepare"), file: "bin/rails" } } : {};
}

/** The migration command of a unit (`reader` is the unit's own view), with `.` as its directory. */
export async function detectMigrate(reader: RepositoryReader): Promise<MigrateRead> {
  const command: Command = (line) => { const { cwd: _cwd, ...rest } = parseCommandLine(line, "unit", MIGRATE_SECONDS); void _cwd; return rest; };
  const reads = await Promise.all([prismaMigrate, alembicMigrate, djangoMigrate, railsMigrate].map((tool) => tool(reader, command)));
  const found = reads.flatMap((read) => (read.found === undefined ? [] : [read.found]));
  const notes = reads.flatMap((read) => (read.note === undefined ? [] : [read.note]));
  if (found.length > 1) return { notes: [...notes, "More than one migration tool was found, so none was run; name the one the tests use."] };
  return { ...(found[0] === undefined ? {} : { migrate: found[0] }), notes };
}
