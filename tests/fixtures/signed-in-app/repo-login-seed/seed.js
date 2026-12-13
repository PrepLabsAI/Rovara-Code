// The repo's own seed (a dev seed with literal users), run by `npm run db:seed`.
const users = [
  { email: "admin@seed.test", password: "seedpass-admin-1", role: "admin" },
  { email: "member@seed.test", password: "seedpass-member-1", role: "member" },
];
require("node:fs").writeFileSync("users.json", JSON.stringify(users));
