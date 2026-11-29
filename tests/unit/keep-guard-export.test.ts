// KEEP-GUARD (M1): the read-only export of one company's keep-list records. Real key builders, the repo's in-memory document store behind a client that can only Get and Query.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, orgChannelLinkKey, orgDeveloperChannelLinkKey, orgScoped, projectMemberKey } from "@agentx/contracts";
import { assertOutsideRepository, FILES, parseLines, plain, rowSha256, sha256, type Row, type SecretRow } from "../../scripts/keep-guard/rows.js";
import { accountHint, awsCli, cliEnvironment, errorCodeOf, kmsDescriber, parseArguments, resolveTables, runExport, signInTableOf, tablesLine, withTables, writeToDisk } from "../../scripts/keep-guard/export.js";
import { A, B, EMAIL, FINGERPRINT, ISSUER, KMS_KEY, LINEAR_SECRET, P1, P2, P_OLD, SEALED_ACCESS, SEALED_PRODUCT_KEY, SEALED_REFRESH, SIGNED_IN_ACCOUNT, SLACK_SECRET, ROLE_ARN, fakeStsCli, world } from "../support/keep-guard-world.js";

const outDirectory = () => mkdtempSync(join(tmpdir(), "keep-guard-out-"));

describe("the keep-guard export", () => {
  it("exports every keep-list record type of the company, counted by type, and nothing of another company", async () => {
    const w = await world();
    const out = outDirectory();
    const { manifest, snapshot } = await runExport(w.connections, { ...w.options, out });
    expect(manifest.counts).toEqual({
      COMPANY: 1, INSTALL_COMPANY: 1, COMPANY_MEMBER_VIEW: 2, COMPANY_MEMBERSHIP: 2, DEVELOPER: 2,
      PROJECT_CATALOG: 2, PROJECT_META: 2, PROJECT_SELECTION: 1, PROJECT: 5, MEMBERSHIP: 3, PROJECT_MEMBER: 3,
      CHANNEL_LINK_OF: 2, CHANNEL_LINK: 2,
      GITHUB_COMPANY_INSTALLATION: 1, GITHUB_INSTALLATION_BINDING: 1, GITHUB_ACCOUNT_LINK: 1, GITHUB_ACCOUNT_OF: 1,
      SLACK_COMPANY_WORKSPACE: 2, SLACK_WORKSPACE_BINDING: 1, SLACK_CHANNEL_BINDING_LEGACY: 1,
      LINEAR_CONNECTION: 1, LINEAR_WORKSPACE_BINDING: 1, LINEAR_PROJECT_TEAM: 1, ACCOUNT_LINK: 1, ACCOUNT_OF: 1,
      SLACK_CHANNEL_BINDING: 2, CHANNEL_BINDING: 1, SLACK_COMPANY_INSTALL: 1, SLACK_TEAM_COMPANY_CLAIM: 1,
      DEVELOPER_ORG_POINTER: 2, LEGACY_COMPANY: 1, LEGACY_MEMBER: 1, LEGACY_BAN: 1,
      CLOUD_SETTINGS: 1, CLOUD_PROFILE: 1, CLOUD_AGENT_AI: 1, CLOUD_TRIAL: 1, CLOUD_GITHUB_TRIAL: 1, CLOUD_SPEND_LIMIT: 2, CLOUD_INSTALL_PAUSE: 1,
      PRODUCT_KEY_DOC: 1, PRODUCT_KEY: 2, SECRET_DESCRIBED: 2, KMS_DESCRIBED: 1,
    });
    // Not exported: the task index beside DEVELOPER, usage, a person who is no longer a member, invites, pending changes, the other company.
    const text = readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n");
    for (const left of [`TASK#`, "USAGE#", P_OLD, "INVITE#", "PENDING", B, "bbbbbbbbbbbbbbbbbbbb", "SLACK_CHANNEL_AUDIT", "#req#", "#audit#", "_bedrock_roles"]) expect(text).not.toContain(left);
    expect(snapshot.warnings).toEqual(["a SLACK_WORKSPACE_BINDING row names another company and was left out"]);
  });

  it("writes one canonical-JSON line per record sorted by pk then sk, a manifest with a SHA-256 per row, and a hash manifest with no key in it", async () => {
    const w = await world();
    const out = outDirectory();
    const { manifest } = await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8"));
    const raw = readFileSync(join(out, FILES.state), "utf8").split("\n").filter(Boolean);
    expect(raw).toEqual(rows.map((row) => canonicalJson(row)));
    const keys = rows.map((row) => `${row.pk}\u0000${row.sk}`);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(keys.length);
    expect(manifest.rows.filter((row) => row.table === "state").map((row) => row.sha256)).toEqual(rows.map(rowSha256));
    expect(manifest.total).toBe(rows.length + [FILES.companies, FILES.productKeys, FILES.signIn].reduce((sum, file) => sum + parseLines<Row>(readFileSync(join(out, file), "utf8")).length, 0));
    const hashes = readFileSync(join(out, FILES.hashes), "utf8");
    for (const identifier of [A, P1, P2, "web", "T0123456789", EMAIL]) expect(hashes).not.toContain(identifier);
    expect((JSON.parse(hashes) as { exportSha256: string }).exportSha256).toBe(manifest.exportSha256);
  });

  it("walks the partitions with Query and GetItem only: no Scan is ever issued, every read is consistent, and a partition larger than a page is read to its end", async () => {
    const w = await world();
    await runExport(w.connections, { ...w.options, out: outDirectory() });
    expect(new Set(w.recorder.commands)).toEqual(new Set(["GetCommand", "QueryCommand"]));
    expect(w.recorder.commands.filter((name) => /scan/i.test(name))).toEqual([]);
    expect(w.scanned()).toBe(0);
    expect(w.recorder.reads.every((read) => read.consistent === true)).toBe(true);
    // the web project's partition holds META, SELECTION and three revisions: more than the 2-item page the fake serves
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const web = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8")).filter((row) => row.pk === `ORG#${A}#PROJECT#web`);
    expect(web.map((row) => row.sk)).toEqual(["META", "REV#000000000001", "REV#000000000002", "REV#000000000003", "REV#000000000004", "SELECTION"]);
  });

  it("never writes a sealed Linear token: its row carries only the SHA-256, in the file and in the manifest", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const text = readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n");
    expect(text).not.toContain(SEALED_ACCESS);
    expect(text).not.toContain(SEALED_REFRESH);
    const connection = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8")).find((row) => row.kind === "LINEAR_CONNECTION")!;
    expect(connection.attrs["sealedAccess"]).toEqual({ $sha256: sha256(canonicalJson(SEALED_ACCESS)) });
    expect(connection.attrs["sealedRefresh"]).toEqual({ $sha256: sha256(canonicalJson(SEALED_REFRESH)) });
  });

  it("describes secrets by name and metadata only: DescribeSecret, never GetSecretValue; a missing secret reads as absent", async () => {
    const w = await world();
    w.secrets.present.delete(LINEAR_SECRET);
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out, extraSecrets: ["agentx/beta/org-connectors/org_aaaaaaaaaaaaaaaaaaaa/conn-1"] });
    expect(new Set(w.secrets.commands)).toEqual(new Set(["DescribeSecretCommand"]));
    const secrets = parseLines<SecretRow>(readFileSync(join(out, FILES.secrets), "utf8"));
    expect(secrets.map((row) => [row.name, row.present])).toEqual([
      [SLACK_SECRET, true], [LINEAR_SECRET, false], ["agentx/beta/org-connectors/org_aaaaaaaaaaaaaaaaaaaa/conn-1", false],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    const slack = secrets.find((row) => row.name === SLACK_SECRET)!;
    expect(slack.attrs).toEqual({ versions: { v1: ["AWSCURRENT"] }, lastChangedDate: "2026-10-01T00:00:00.000Z", kmsKeyId: "key-1" });
    expect(JSON.stringify(secrets)).not.toContain("arn:aws");
  });

  it("exports Cloud's company settings, profile, AI choice, trial and spend-limit overrides by GetItem and one Query, and not invites", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const cloud = parseLines<Row>(readFileSync(join(out, FILES.companies), "utf8"));
    expect(cloud.map((row) => `${row.pk} ${row.sk}`)).toEqual([
      `COMPANY#${A} AGENT_AI`, `COMPANY#${A} PROFILE`, `COMPANY#${A} SETTINGS`, `COMPANY#${A} SPEND_LIMIT#PERSON#a`, `COMPANY#${A} SPEND_LIMIT#PROJECT#web`, `COMPANY#${A} TRIAL`, "GITHUBTRIAL#1001 TRIAL", "INSTALL#ROVARA_AI SETTING",
    ]);
  });

  it("exports the project-to-Slack-channel links of every workspace the company has, and another adapter's bindings, from the company's own partitions", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8"));
    const bindings = rows.filter((row) => row.kind === "SLACK_CHANNEL_BINDING");
    expect(bindings.map((row) => [row.pk, row.sk, row.attrs["projectName"]])).toEqual([
      [`ORG#${A}#SLACK_BINDING#T0123456789`, "CHANNEL#C0123456789", "web"], [`ORG#${A}#SLACK_BINDING#T0123456789`, "CHANNEL#C0987654321", "api"],
    ]);
    expect(rows.filter((row) => row.kind === "CHANNEL_BINDING").map((row) => [row.pk, row.sk])).toEqual([[`ORG#${A}#BINDING#chat-bot/tenant-1`, "SPACE#room-1"]]);
    expect(rows.filter((row) => row.kind === "SLACK_COMPANY_INSTALL").map((row) => [row.pk, row.sk])).toEqual([[`ORG#${A}#SLACK_INSTALL`, "WORKSPACE"]]);
  });

  it("exports the install's old company rows when they exist and reads on without them", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8"));
    expect(rows.filter((row) => row.kind.startsWith("LEGACY_") || row.kind === "DEVELOPER_ORG_POINTER" || row.kind === "SLACK_TEAM_COMPANY_CLAIM").map((row) => `${row.kind} ${row.pk} ${row.sk}`).sort()).toEqual([
      `DEVELOPER_ORG_POINTER DEVELOPER_ORG#${P1} ORG`, `DEVELOPER_ORG_POINTER DEVELOPER_ORG#${P2} ORG`, `LEGACY_COMPANY ORG#${A} META`, `LEGACY_MEMBER ORG#${A} MEMBER#${P1}`, `LEGACY_BAN ORG#${A}#BAN ${P2}`,
      "SLACK_TEAM_COMPANY_CLAIM SLACK_TEAM#T0123456789 ORG",
    ].sort());
    // an install that never had the old layout: the same export, minus those rows, with no error
    const bare = await world();
    for (const row of rows.filter((candidate) => candidate.kind.startsWith("LEGACY_") || candidate.kind === "DEVELOPER_ORG_POINTER" || candidate.kind === "SLACK_TEAM_COMPANY_CLAIM")) await bare.state.delete({ key: { pk: row.pk, sk: row.sk } });
    const { manifest } = await runExport(bare.connections, { ...bare.options, out: outDirectory() });
    expect(manifest.counts["LEGACY_COMPANY"]).toBeUndefined();
    expect(manifest.counts["COMPANY"]).toBe(1);
  });

  it("exports the company's product keys (the gateway's table) by Query and GetItem only, as hashes: never a sealed key or its fingerprint", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.productKeys), "utf8"));
    const pk = `CO#${JSON.stringify([ISSUER, A])}`;
    expect(rows.map((row) => [row.kind, row.pk, row.sk])).toEqual([
      ["PRODUCT_KEY_DOC", pk, "doc#company"], ["PRODUCT_KEY", pk, "key#company#src1#v0"], ["PRODUCT_KEY", pk, "key#company#src1#v1"],
    ]);
    const current = rows.find((row) => row.sk === "key#company#src1#v1")!;
    expect(current.attrs["f_sealed"]).toEqual({ $sha256: sha256(canonicalJson(SEALED_PRODUCT_KEY)) });
    expect(current.attrs["f_fingerprint"]).toEqual({ $sha256: sha256(canonicalJson(FINGERPRINT)) });
    expect(current.attrs["f_stage"]).toBe("AWSCURRENT");
    const text = readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n");
    for (const secret of [SEALED_PRODUCT_KEY, FINGERPRINT, "SEALED-PRODUCT-KEY-0"]) expect(text).not.toContain(secret);
    expect(new Set(w.recorder.commands)).toEqual(new Set(["GetCommand", "QueryCommand"]));
    expect(w.scanned()).toBe(0);
  });

  it("records the Linear token key's metadata with describe-key and get-key-rotation-status only, and an unknown key as absent", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out, kmsKeyIds: [KMS_KEY, "example-missing-key"] });
    expect(new Set(w.kms.calls.map((call) => call[1]))).toEqual(new Set(["describe-key", "get-key-rotation-status"]));
    const keys = parseLines<SecretRow>(readFileSync(join(out, FILES.kms), "utf8"));
    expect(keys.map((row) => [row.name, row.present])).toEqual([[KMS_KEY, true], ["example-missing-key", false]]);
    expect(keys[0]!.attrs).toEqual({ keyId: KMS_KEY, keyState: "Enabled", enabled: true, keyUsage: "ENCRYPT_DECRYPT", keySpec: "SYMMETRIC_DEFAULT", origin: "AWS_KMS", rotationEnabled: true });
    expect(JSON.stringify(keys)).not.toContain("arn:aws");
  });

  it("refuses an output directory inside a git work tree, and takes one outside", () => {
    expect(() => assertOutsideRepository(join(process.cwd(), "keep-guard-output"))).toThrow(/inside a git repository/);
    expect(() => assertOutsideRepository(join(process.cwd(), "scripts"))).toThrow(/inside a git repository/);
    expect(() => assertOutsideRepository(outDirectory())).not.toThrow();
  });

  it("turns a DynamoDB set or binary value into tagged JSON so canonical JSON accepts it", () => {
    expect(plain({ a: new Set(["b", "a"]), c: new Uint8Array([1, 2]), d: 10n, e: undefined, sealedX: "secret" })).toEqual({
      a: { $set: ["a", "b"] }, c: { $bytes: "AQI=" }, d: { $bigint: "10" }, sealedX: { $sha256: sha256(canonicalJson("secret")) },
    });
  });

  it("checks its arguments: a company id, a profile and a region (never the environment's), an agentx/ secret name, no unknown flag", () => {
    const base = ["--company", A, "--profile", "p", "--region", "us-east-1"];
    expect(parseArguments(["--company", "nope"])).toMatch(/--company/);
    expect(parseArguments(["--company", A, "--region", "us-east-1"])).toMatch(/--profile/);
    expect(parseArguments(["--company", A, "--profile", "p"])).toMatch(/--region/);
    expect(parseArguments([...base, "--secret-name", "other/secret"])).toMatch(/agentx\//);
    expect(parseArguments([...base, "--delete", "x"])).toMatch(/Unknown option/);
    expect(parseArguments([...base, "--out"])).toMatch(/needs a value/);
    expect(parseArguments([...base, "--product-keys-table", "t"])).toMatch(/--product-keys-issuer/);
    expect(parseArguments([...base, "--product-keys-issuer", ISSUER])).toMatch(/--product-keys-table/);
    expect(parseArguments([...base, "--product-keys-table", "t", "--product-keys-issuer", ISSUER, "--kms-key-id", "k1", "--kms-key-id", "k2"])).toMatchObject({ productKeysTable: "t", productKeysIssuer: ISSUER, kmsKeyIds: ["k1", "k2"] });
    expect(parseArguments([...base, "--out", "/tmp/x", "--secret-name", "agentx/a/b", "--secret-name", "agentx/a/c", "--force"])).toMatchObject({ company: A, profile: "p", region: "us-east-1", out: "/tmp/x", extraSecrets: ["agentx/a/b", "agentx/a/c"], stack: "AgentXControlPlane", force: true });
    expect(parseArguments(base)).toMatchObject({ force: false });
  });

  it("does not let the environment's AWS keys, profile or region reach a CLI call, and shows only the last four digits of the account", () => {
    expect(cliEnvironment({ PATH: "/bin", HOME: "/h", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "y", AWS_SESSION_TOKEN: "z", AWS_PROFILE: "q", AWS_REGION: "r", AWS_DEFAULT_REGION: "r", AWS_CONFIG_FILE: "/c" })).toEqual({ PATH: "/bin", HOME: "/h", AWS_CONFIG_FILE: "/c" });
    const calls: string[][] = [];
    const hint = accountHint({ profile: "p", region: "eu-west-1" }, (args) => { calls.push([...args]); return fakeStsCli(args); });
    expect(hint).toBe("account ending 9012, region eu-west-1, profile p");
    expect(hint).not.toContain(SIGNED_IN_ACCOUNT);
    expect(calls).toEqual([["sts", "get-caller-identity", "--output", "json", "--region", "eu-west-1", "--profile", "p"]]);
  });

  it("walks a project by GetItem on its META and SELECTION and a Query on its REV# rows only: test-environment, known-failing and setup-request rows are not exported", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const sks = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8")).filter((row) => row.pk === `ORG#${A}#PROJECT#web`).map((row) => row.sk);
    expect(sks).toEqual(["META", "REV#000000000001", "REV#000000000002", "REV#000000000003", "REV#000000000004", "SELECTION"]);
    expect(readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n")).not.toMatch(/TESTENV|KNOWN_FAILING|SETUP_CHECK_REQUEST/u);
  });

  it("keeps Cloud's PROFILE row that has no companyId when it sits in the company's own partition, and leaves a row that names another company out", async () => {
    const w = await world();
    const pk = `COMPANY#${A}`;
    await w.cloud.put({ item: { pk, sk: "TRIAL", companyId: B, githubUserId: 1001 } });
    const out = outDirectory();
    const { snapshot } = await runExport(w.connections, { ...w.options, out });
    expect(snapshot.companies.map((row) => row.sk)).toEqual(["AGENT_AI", "PROFILE", "SETTINGS", "SPEND_LIMIT#PERSON#a", "SPEND_LIMIT#PROJECT#web", "SETTING"]);
    expect(snapshot.warnings).toContain("a CLOUD_TRIAL row names another company and was left out");
    const bare = await world();
    for (const sk of ["PROFILE", "TRIAL"]) await bare.cloud.delete({ key: { pk, sk } });
    expect((await runExport(bare.connections, { ...bare.options, out: outDirectory() })).manifest.counts["CLOUD_PROFILE"]).toBeUndefined();
  });

  it("hashes anything that looks like a token or a long encoded value, by attribute name or by value, and leaves ids, hashes and sentences readable", () => {
    const github = ["gh", "p_", "a".repeat(36)].join(""), slack = ["xo", "xb-", "1234-5678-abcdef"].join(""), openai = ["s", "k-", "b".repeat(30)].join("");
    const long = Buffer.from("x".repeat(150)).toString("base64");
    const out = plain({ a: github, b: slack, c: openai, d: long, apiToken: "short", clientSecret: { n: 1 }, person: "a".repeat(64), text: "a plain sentence", nested: { list: [github] } }) as Record<string, unknown>;
    for (const name of ["a", "b", "c", "d", "apiToken", "clientSecret"]) expect(Object.keys(out[name] as object), name).toEqual(["$sha256"]);
    expect(out["nested"]).toEqual({ list: [{ $sha256: sha256(canonicalJson(github)) }] });
    expect(out["person"]).toBe("a".repeat(64));
    expect(out["text"]).toBe("a plain sentence");
  });

  it("writes with directory mode 0700 and file mode 0600, refuses an existing non-empty or symlinked --out unless --force, and follows symlinks before the git check", async () => {
    const w = await world();
    const mode = (path: string) => statSync(path).mode & 0o777;
    const fresh = join(outDirectory(), "run-1");
    await runExport(w.connections, { ...w.options, out: fresh });
    expect(mode(fresh)).toBe(0o700);
    for (const file of readdirSync(fresh)) expect(mode(join(fresh, file)), file).toBe(0o600);
    // a second run into the same directory is refused, and with --force loose modes are tightened
    await expect(runExport(w.connections, { ...w.options, out: fresh })).rejects.toThrow(/not empty/);
    chmodSync(fresh, 0o755); chmodSync(join(fresh, FILES.manifest), 0o644);
    await runExport(w.connections, { ...w.options, out: fresh, force: true });
    expect(mode(fresh)).toBe(0o700);
    expect(mode(join(fresh, FILES.manifest))).toBe(0o600);
    // an existing empty directory is fine; a symlink to it is not (unless --force); a symlink into the repository is refused even with --force
    const empty = join(outDirectory(), "empty");
    mkdirSync(empty);
    const link = join(outDirectory(), "link");
    symlinkSync(empty, link);
    await expect(runExport(w.connections, { ...w.options, out: link })).rejects.toThrow(/symbolic link/);
    const intoRepo = join(outDirectory(), "into-repo");
    symlinkSync(join(process.cwd(), "scripts"), intoRepo);
    await expect(runExport(w.connections, { ...w.options, out: intoRepo, force: true })).rejects.toThrow(/inside a git repository/);
    const viaChild = join(intoRepo, "child");
    expect(() => writeToDisk(viaChild, { state: [], signIn: [], companies: [], productKeys: [], companyRecords: [], secrets: [], kms: [], warnings: [] }, true)).toThrow(/inside a git repository/);
    writeFileSync(join(empty, "x"), "1");
    await expect(runExport(w.connections, { ...w.options, out: empty })).rejects.toThrow(/not empty/);
  });

  it("stores the options that decide what is exported in the manifest, without the profile", async () => {
    const w = await world();
    const out = outDirectory();
    const { manifest } = await runExport(w.connections, { ...w.options, out, workspaceIds: ["w1"], extraSecrets: ["agentx/beta/org-connectors/org_aaaaaaaaaaaaaaaaaaaa/c1"], companiesTable: "companies-table" });
    expect(manifest.options).toEqual({
      company: A, env: "beta", region: "us-east-1", stack: "AgentXControlPlane", signInTable: "signin-table", companiesTable: "companies-table", productKeysTable: "product-keys-table", productKeysIssuer: ISSUER,
      connectorPrefix: "agentx/connectors/", extraSecrets: ["agentx/beta/org-connectors/org_aaaaaaaaaaaaaaaaaaaa/c1"], workspaceIds: ["w1"], kmsKeyIds: [KMS_KEY],
    });
    expect(readFileSync(join(out, FILES.manifest), "utf8")).not.toContain("example-profile");
  });

  it("names a KMS key by its key id even when it is given as an ARN: no account id in any file", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out, kmsKeyIds: [`arn:aws:kms:us-east-1:${SIGNED_IN_ACCOUNT}:key/${KMS_KEY}`] });
    const keys = parseLines<SecretRow>(readFileSync(join(out, FILES.kms), "utf8"));
    expect(keys.map((row) => row.name)).toEqual([KMS_KEY]);
    expect(readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n")).not.toContain(SIGNED_IN_ACCOUNT);
  });

  it("exports the company record, members, memberships and sign-in records from the SIGN-IN table, found through its member view with Query and GetItem only, and names the table in the manifest", async () => {
    const w = await world();
    const out = outDirectory();
    const { manifest } = await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.signIn), "utf8"));
    expect(rows.map((row) => row.kind).sort()).toEqual(["COMPANY", "COMPANY_MEMBERSHIP", "COMPANY_MEMBERSHIP", "COMPANY_MEMBER_VIEW", "COMPANY_MEMBER_VIEW", "DEVELOPER", "DEVELOPER", "INSTALL_COMPANY"]);
    expect(rows.map((row) => row.pk)).toContain(`ORG#${A}#MEMBERS`);
    expect(manifest.rows.filter((row) => row.table === "signin")).toHaveLength(8);
    const state = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8"));
    expect(state.filter((row) => ["COMPANY", "COMPANY_MEMBERSHIP", "DEVELOPER", "COMPANY_MEMBER_VIEW", "INSTALL_COMPANY"].includes(row.kind))).toEqual([]);
    expect(new Set(w.recorder.commands)).toEqual(new Set(["GetCommand", "QueryCommand"]));
    expect(w.scanned()).toBe(0);
  });

  it("finds the people of a company only in the sign-in table when nothing in the State table names them, and still follows their channel links", async () => {
    const w = await world();
    for (const [person, project] of [[P1, "web"], [P1, "api"], [P2, "api"]] as const) {
      await w.state.delete({ key: projectMemberKey(A, person, project) });
      await w.state.delete({ key: { pk: orgScoped(A, `PROJECT_MEMBERS#${project}`), sk: `DEVELOPER#${person}` } });
    }
    const out = outDirectory();
    const { manifest } = await runExport(w.connections, { ...w.options, out });
    expect(manifest.counts["MEMBERSHIP"]).toBeUndefined();
    expect(manifest.counts["PROJECT_MEMBER"]).toBeUndefined();
    expect(manifest.counts["CHANNEL_LINK"]).toBe(2);
    expect(manifest.counts["DEVELOPER"]).toBe(2);
    expect(manifest.counts["COMPANY_MEMBER_VIEW"]).toBe(2);
  });

  it("walks the pre-company Slack bindings only of the workspaces whose binding names this company: never a team or tenant seen only in a member's links", async () => {
    const w = await world();
    const foreign = { channel: "slack", tenant: "T0FOREIGN01", userId: "U0FOREIGN01" } as const;
    const chat = { channel: "chat-bot", tenant: "foreign-tenant", userId: "user-5" } as const;
    for (const actor of [foreign, chat]) {
      await w.state.put({ item: { ...orgChannelLinkKey(A, actor), entityType: "CHANNEL_LINK", actor, developerId: P1, linkedAt: "2026-11-01T10:00:00.000Z" } });
      await w.state.put({ item: { ...orgDeveloperChannelLinkKey(A, P1, actor), entityType: "DEVELOPER_CHANNEL_LINK", actor, developerId: P1, linkedAt: "2026-11-01T10:00:00.000Z" } });
    }
    // other companies' unscoped rows (they carry no company attribute) in partitions a link names, and in a workspace listed by this company but bound to another
    await w.state.put({ item: { pk: "SLACK_BINDING#T0FOREIGN01", sk: "CHANNEL#C0FOREIGN01", entityType: "SLACK_CHANNEL_BINDING", teamId: "T0FOREIGN01", channelId: "C0FOREIGN01", projectName: "other" } });
    await w.state.put({ item: { pk: "BINDING#chat-bot/foreign-tenant", sk: "SPACE#room-9", entityType: "CHANNEL_BINDING", projectName: "other" } });
    await w.state.put({ item: { pk: "SLACK_BINDING#T0STRAYTEAM", sk: "CHANNEL#C0STRAY0001", entityType: "SLACK_CHANNEL_BINDING", teamId: "T0STRAYTEAM", channelId: "C0STRAY0001", projectName: "other" } });
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const rows = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8"));
    expect(rows.filter((row) => row.kind.endsWith("_LEGACY")).map((row) => [row.kind, row.pk, row.sk])).toEqual([["SLACK_CHANNEL_BINDING_LEGACY", "SLACK_BINDING#T0123456789", "CHANNEL#C0LEGACY001"]]);
    expect(readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n")).not.toMatch(/C0FOREIGN01|room-9|C0STRAY0001/u);
  });

  it("exports the pre-company Slack channel bindings (the unscoped partition of a team the company holds) and says when a Slack workspace has no binding at all", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const legacy = parseLines<Row>(readFileSync(join(out, FILES.state), "utf8")).filter((row) => row.kind === "SLACK_CHANNEL_BINDING_LEGACY");
    expect(legacy.map((row) => [row.pk, row.sk])).toEqual([["SLACK_BINDING#T0123456789", "CHANNEL#C0LEGACY001"]]);
    const none = await world();
    for (const sk of ["CHANNEL#C0123456789", "CHANNEL#C0987654321"]) await none.state.delete({ key: { pk: `ORG#${A}#SLACK_BINDING#T0123456789`, sk } });
    await none.state.delete({ key: { pk: "SLACK_BINDING#T0123456789", sk: "CHANNEL#C0LEGACY001" } });
    const { snapshot } = await runExport(none.connections, { ...none.options, out: outDirectory() });
    expect(snapshot.warnings).toContain("no Slack channel binding was found for the company's 2 Slack workspace(s)");
  });

  it("keeps a channel link only when it belongs to the person whose reverse row led to it", async () => {
    const w = await world();
    const key = { pk: "CHANNEL_LINK#chat-bot/tenant-1", sk: "USER#user-9" };
    await w.state.put({ item: { ...(await w.state.get(key))!, developerId: "someone-else" } });
    const { snapshot } = await runExport(w.connections, { ...w.options, out: outDirectory() });
    expect(snapshot.state.filter((row) => row.kind === "CHANNEL_LINK").map((row) => row.pk)).toEqual([`ORG#${A}#CHANNEL_LINK#slack/T0123456789`]);
    expect(snapshot.warnings).toContain("a CHANNEL_LINK row belongs to another person and was left out");
  });

  it("hashes any AWS ARN, wherever it sits: a customer's Bedrock role ARN is in no file, in the gateway's key record or in Cloud's AI choice", async () => {
    const w = await world();
    const out = outDirectory();
    await runExport(w.connections, { ...w.options, out });
    const text = readdirSync(out).map((file) => readFileSync(join(out, file), "utf8")).join("\n");
    expect(text).not.toContain("arn:aws");
    expect(text).not.toContain(ROLE_ARN);
    expect(plain({ a: `see ${ROLE_ARN} here`, b: { roleArn: ROLE_ARN }, c: "arn:aws-us-gov:s3:::example" })).toEqual({
      a: { $sha256: sha256(canonicalJson(`see ${ROLE_ARN} here`)) }, b: { roleArn: { $sha256: sha256(canonicalJson(ROLE_ARN)) } }, c: { $sha256: sha256(canonicalJson("arn:aws-us-gov:s3:::example")) },
    });
  });

  it("tells a missing or unsupported KMS key by the error CODE the CLI runner reports, never by words in a message", async () => {
    const options = { profile: "p", region: "r" };
    const withCode = (code: string, message: string) => Object.assign(new Error(message), { code });
    const metadata = { KeyMetadata: { KeyId: "k", KeyState: "Enabled" } };
    expect(await kmsDescriber(() => { throw withCode("NotFoundException", "nothing"); }, options).describe("k")).toBeUndefined();
    await expect(kmsDescriber(() => { throw new Error("An error occurred (NotFoundException) in the words only"); }, options).describe("k")).rejects.toThrow(/words only/);
    await expect(kmsDescriber(() => { throw withCode("AccessDeniedException", "not found"); }, options).describe("k")).rejects.toThrow(/not found/);
    const run = (args: readonly string[]) => { if (args[1] === "describe-key") return metadata; throw withCode("UnsupportedOperationException", "x"); };
    expect(await kmsDescriber(run, options).describe("k")).toEqual({ keyId: "k", keyState: "Enabled" });
  });

  it("finds the sign-in table from the stack's resources when it is not given, and says so when it cannot", () => {
    const calls: string[][] = [];
    const resources = { StackResourceSummaries: [
      { ResourceType: "AWS::DynamoDB::Table", LogicalResourceId: "StateTable1A2B3C", PhysicalResourceId: "State-xyz" },
      { ResourceType: "AWS::DynamoDB::Table", LogicalResourceId: "DeveloperSignInTableAB12CD34", PhysicalResourceId: "SignIn-abc" },
      { ResourceType: "AWS::Lambda::Function", LogicalResourceId: "DeveloperSignInTableFunction", PhysicalResourceId: "fn" },
    ] };
    expect(signInTableOf({ stack: "AgentXControlPlane", profile: "p", region: "r" }, (args) => { calls.push([...args]); return resources; })).toBe("SignIn-abc");
    expect(calls).toEqual([["cloudformation", "list-stack-resources", "--stack-name", "AgentXControlPlane", "--output", "json", "--region", "r", "--profile", "p"]]);
    expect(() => signInTableOf({ stack: "S", profile: "p", region: "r" }, () => ({ StackResourceSummaries: [] }))).toThrow(/--signin-table/);
  });

  it("refuses a flag value that points at a local file or URL", () => {
    const base = ["--company", A, "--profile", "p", "--region", "r"];
    expect(parseArguments([...base, "--stack", "file://x"])).toMatch(/must not be a file or URL/);
    expect(parseArguments([...base, "--kms-key-id", "https://x"])).toMatch(/must not be a file or URL/);
    expect(parseArguments([...base, "--signin-table", "signin-table"])).toMatchObject({ signInTable: "signin-table" });
  });

  it("reads both table names from the one describe-stacks answer (outputs StateTableName and DeveloperSignInTableName), asks for nothing else, and refuses a stack without the State table", () => {
    const calls: string[][] = [];
    const answer = { Stacks: [{ Outputs: [{ OutputKey: "ApiEndpoint", OutputValue: "x" }, { OutputKey: "StateTableName", OutputValue: "State-ABC" }, { OutputKey: "DeveloperSignInTableName", OutputValue: "SignIn-DEF" }] }] };
    const options = { stack: "AgentXControlPlane", profile: "p", region: "us-east-1" };
    expect(resolveTables(options, (args) => { calls.push([...args]); return answer; })).toEqual({ state: "State-ABC", signIn: "SignIn-DEF" });
    expect(calls).toEqual([["cloudformation", "describe-stacks", "--stack-name", "AgentXControlPlane", "--output", "json", "--region", "us-east-1", "--profile", "p"]]);
    expect(resolveTables({ ...options, table: "mine" }, () => answer)).toEqual({ state: "mine", signIn: "SignIn-DEF" });
    // both given: no call at all
    expect(resolveTables({ ...options, table: "a", signInTable: "b" }, () => { throw new Error("no call expected"); })).toEqual({ state: "a", signIn: "b" });
    expect(() => resolveTables({ ...options, stack: "Other" }, () => ({ Stacks: [{ Outputs: [] }] }))).toThrow(/no StateTableName output/);
  });

  it("stores the resolved table names in the baseline and shows them next to the credentials", async () => {
    const w = await world();
    const options = withTables(w.options, { state: "State-ABC", signIn: "SignIn-DEF" });
    const { manifest } = await runExport(w.connections, { ...options, out: outDirectory() });
    expect(manifest.options).toMatchObject({ table: "State-ABC", signInTable: "SignIn-DEF" });
    expect(tablesLine(options)).toBe("state State-ABC, sign-in SignIn-DEF");
  });

  it("falls back to the stack's resources for the sign-in table only when the output is missing", () => {
    const calls: string[][] = [];
    const run = (args: readonly string[]) => {
      calls.push([...args]);
      return args[1] === "describe-stacks" ? { Stacks: [{ Outputs: [{ OutputKey: "StateTableName", OutputValue: "State-ABC" }] }] }
        : { StackResourceSummaries: [{ ResourceType: "AWS::DynamoDB::Table", LogicalResourceId: "DeveloperSignInTable1A", PhysicalResourceId: "SignIn-fallback" }] };
    };
    expect(resolveTables({ stack: "S", profile: "p", region: "r" }, run)).toEqual({ state: "State-ABC", signIn: "SignIn-fallback" });
    expect(calls.map((call) => call[1])).toEqual(["describe-stacks", "list-stack-resources"]);
  });

  it("reads the AWS error code from the CLI's own error text, through the real runner", () => {
    expect(errorCodeOf("\nAn error occurred (NotFoundException) when calling the DescribeKey operation: Key 'x' does not exist\n")).toBe("NotFoundException");
    expect(errorCodeOf("An error occurred (UnsupportedOperationException) when calling the GetKeyRotationStatus operation: x")).toBe("UnsupportedOperationException");
    expect(errorCodeOf("aws: [ERROR]: argument --key-id: expected one argument")).toBeUndefined();
    expect(errorCodeOf("a line that says An error occurred (Fake) in the middle")).toBeUndefined();
    // the runner itself, with a stand-in `aws` first on the PATH
    const bin = mkdtempSync(join(tmpdir(), "keep-guard-bin-"));
    const script = join(bin, "aws");
    writeFileSync(script, `#!/bin/sh\nif [ "$2" = "describe-key" ]; then echo "An error occurred (NotFoundException) when calling the DescribeKey operation: gone" >&2; exit 254; fi\necho '{"ok":true}'\n`);
    chmodSync(script, 0o755);
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      expect(awsCli(["kms", "get-key-rotation-status"])).toEqual({ ok: true });
      let caught: unknown;
      try { awsCli(["kms", "describe-key"]); } catch (error) { caught = error; }
      expect((caught as { code?: string }).code).toBe("NotFoundException");
      expect(String((caught as Error).message)).toContain("gone");
    } finally { process.env["PATH"] = path; }
  });

  it("refuses to run without --out", async () => {
    const w = await world();
    await expect(runExport(w.connections, w.options)).rejects.toThrow(/--out is required/);
  });
});
