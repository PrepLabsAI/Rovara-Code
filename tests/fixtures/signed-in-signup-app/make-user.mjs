// The app's own seed command (SIGNEDIN-SIGNUP tests): `node make-user.mjs <email> <password> <role>` appends a confirmed user to DATA_DIR/users.json.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [email, password, role] = process.argv.slice(2);
const file = join((process.env.DATA_DIR ?? process.env.ROVARA_DATA_DIR), "users.json");
const users = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
users.push({ email, password, role });
writeFileSync(file, JSON.stringify(users));
