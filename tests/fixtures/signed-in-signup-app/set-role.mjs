// The app's own admin command (R3-4 tests): `node set-role.mjs <email> <role>` writes DATA_DIR/roles.json.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [email, role] = process.argv.slice(2);
const file = join((process.env.DATA_DIR ?? process.env.ROVARA_DATA_DIR), "roles.json");
const roles = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
roles[email] = role;
writeFileSync(file, JSON.stringify(roles));
