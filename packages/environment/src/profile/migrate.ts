// AUTO-SERVICES: the one migration command a unit's own files name plainly, for the step between "the test services are up" and "the checks run". Read from the unit's files only (never run here); a tool whose files
// are not enough (a Prisma schema with no migrations folder, two tools at once) gives NO command and one fixed note, because a guessed migration is a guessed change to a database. Only the non-destructive forms are
// named: `prisma migrate deploy` applies migrations that exist (it never resets), `alembic upgrade head`, `manage.py migrate`, `rails db:prepare` (creates or migrates, never drops).
// The command runs inside the run's sealed round, against the test database only (the seed path of a dependency), from the candidate's code.
import { parseCommandLine, type UnitMigrate } from "@agentx/contracts";
import type { RepositoryReader } from "../reader.js";
import { pythonToolPrefix } from "../scan/python.js";

export type MigrateRead = { migrate?: UnitMigrate; notes: string[] };

const MIGRATE_SECONDS = 600;
const hasUnder = (paths: readonly string[], folder: string, pattern: RegExp): boolean => paths.some((path) => path.startsWith(folder) && pattern.test(path));

/** The migration command of a unit (`reader` is the unit's own view), with `.` as its directory. */
export function detectMigrate(reader: RepositoryReader): MigrateRead {
  const paths = reader.paths;
  const command = (line: string): UnitMigrate["command"] => { const { cwd: _cwd, ...rest } = parseCommandLine(line, "unit", MIGRATE_SECONDS); void _cwd; return rest; };
  const found: UnitMigrate[] = [];
  const notes: string[] = [];
  const prismaSchema = paths.find((path) => /^(?:prisma\/)?schema\.prisma$/u.test(path));
  if (prismaSchema !== undefined) {
    if (hasUnder(paths, prismaSchema.replace(/schema\.prisma$/u, "migrations/"), /\.sql$/u)) found.push({ command: command("npx --no-install prisma migrate deploy"), file: prismaSchema });
    else notes.push("A Prisma schema was found with no migrations folder, so no migration was run; add migrations (or a migrate step) and the tests get a prepared database.");
  }
  if (paths.includes("alembic.ini")) found.push({ command: command(`${pythonToolPrefix(paths)}alembic upgrade head`), file: "alembic.ini" });
  if (paths.includes("manage.py") && hasUnder(paths, "", /(?:^|\/)migrations\/[^/]+\.py$/u)) found.push({ command: command(`${pythonToolPrefix(paths)}python manage.py migrate --noinput`), file: "manage.py" });
  if (paths.includes("bin/rails") && (paths.includes("db/schema.rb") || hasUnder(paths, "db/migrate/", /\.rb$/u))) found.push({ command: command("bin/rails db:prepare"), file: "bin/rails" });
  if (found.length > 1) return { notes: [...notes, "More than one migration tool was found, so none was run; name the one the tests use."] };
  return { ...(found[0] === undefined ? {} : { migrate: found[0] }), notes };
}
