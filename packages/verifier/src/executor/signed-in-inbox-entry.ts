// SIGNEDIN-SIGNUP: the program of the fake inbox container (`signed-in-inbox.ts`), run from the executor image on the task sandbox's network namespace: `node signed-in-inbox-entry.js <smtp port> <http port>`. It listens on the sandbox's loopback
// only, ends itself after `ROVARA_INBOX_LIFETIME_MS` (a worker that died cannot leave one running), and prints one fixed word when it is ready.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startInbox } from "./signed-in-inbox.js";

const portOf = (text: string | undefined): number | undefined => (text !== undefined && /^\d{4,5}$/u.test(text) && Number(text) >= 1_024 && Number(text) <= 65_535 ? Number(text) : undefined);

async function main(): Promise<void> {
  const smtpPort = portOf(process.argv[2]);
  const httpPort = portOf(process.argv[3]);
  const lifetime = Number(process.env["ROVARA_INBOX_LIFETIME_MS"] ?? "");
  if (smtpPort === undefined || httpPort === undefined || smtpPort === httpPort || process.argv.length !== 4 || !Number.isInteger(lifetime) || lifetime < 1_000 || lifetime > 3_600_000) { process.stderr.write("inbox is not valid\n"); process.exit(2); }
  try { await startInbox({ smtpPort, httpPort }); } catch { process.stderr.write("inbox did not start\n"); process.exit(1); }
  setTimeout(() => process.exit(0), lifetime);
  process.stdout.write("ready\n");
}

// Runs only as the program itself.
const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && (() => { try { return realpathSync(process.argv[1]) === realpathSync(thisFile); } catch { return false; } })()) void main();
