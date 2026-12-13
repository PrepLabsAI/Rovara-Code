// A stand-in for the `pg` package, for the database-session fixture app: the "database" is a JSON file named by DATABASE_URL (`file:///path/db.json`), and it answers only the two statements the sign-in helper issues.
const { readFileSync, writeFileSync } = require("node:fs");
const fileOf = (url) => new URL(url).pathname;
class Pool {
  constructor(options) { this.file = fileOf(options.connectionString); }
  async query(sql, params) {
    const db = JSON.parse(readFileSync(this.file, "utf8"));
    if (/^SELECT id FROM "users" WHERE email = \$1/u.test(sql)) return { rows: db.users.filter((user) => user.email === params[0]).map((user) => ({ id: user.id })) };
    if (/^INSERT INTO "session"/u.test(sql)) { db.sessions.push({ sid: params[0], sess: JSON.parse(params[1]) }); writeFileSync(this.file, JSON.stringify(db)); return { rows: [] }; }
    throw new Error("unsupported statement");
  }
  async end() {}
}
module.exports = { Pool };
