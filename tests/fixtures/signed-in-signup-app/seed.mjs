// The R3-5 tests' seed: what `npm run db:seed` runs in the fixture app's repo. A dev seed with two users and their dev passwords, written to DATA_DIR/users.json.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const users = [
  { email: "admin@example.test", password: "dev-password-admin", role: "admin" },
  { email: "member@example.test", password: "dev-password-member", role: "member" },
];
writeFileSync(join(process.env.DATA_DIR, "users.json"), JSON.stringify(users));
