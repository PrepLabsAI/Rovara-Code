// A seed that logs in with a CI secret the run does not have: refused, never run.
const users = [
  { email: "admin@seed.test", password: process.env.E2E_PASSWORD ?? "seedpass-admin-1", role: "admin" },
  { email: "member@seed.test", password: "seedpass-member-1", role: "member" },
];
require("node:fs").writeFileSync("users.json", JSON.stringify(users));
