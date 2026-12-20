// MACHINE-IMAGE: infra/machine-image.sh run against fake docker, aws and systemctl (no AWS, no root).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = new URL("../../infra/machine-image.sh", import.meta.url).pathname;
const WORKER = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${"a".repeat(64)}`;
const EXECUTOR = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-executor@sha256:${"c".repeat(64)}`;
const VERIFIER = `node@sha256:${"b".repeat(64)}`;

function machine(settings: Record<string, string>, options: { missing?: string[]; leftLogin?: boolean; tokenBytes?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "machine-image-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const seed = join(root, "seed");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".docker"), { recursive: true });
  const log = join(root, "calls.log");
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  // The real aws CLI v2 creates ~/.aws/cli/cache/session.db (no credentials in it) on every run.
  fake("aws", `echo "aws $*" >>${log}
mkdir -p ${home}/.aws/cli/cache && : >${home}/.aws/cli/cache/session.db
case "$*" in
  *"ssm get-parameter"*) set -- "$@"; while [ "$1" != --name ]; do shift; done; name=$2; v=$(grep "^$name=" ${join(root, "settings")} | cut -d= -f2-); [ -n "$v" ] || exit 254; echo "$v" ;;
  *"ecr get-login-password"*) if [ -n "${options.tokenBytes ?? ""}" ]; then head -c ${options.tokenBytes ?? 0} /dev/zero | tr '\\0' 't'; echo; else echo token; fi ;;
esac`);
  fake("docker", `echo "docker $*" >>${log}
case "$1" in info) exit 0 ;; image) grep -q "^pulled $3$" ${log} || grep -q "docker pull $3" ${log} ;; esac`);
  fake("systemctl", `echo "systemctl $*" >>${log}`);
  fake("dnf", `echo "dnf $*" >>${log}`);
  fake("uname", `echo x86_64`);
  writeFileSync(join(root, "dnf.conf"), "[main]\n");
  writeFileSync(join(root, "settings"), Object.entries(settings).map(([k, v]) => `${k}=${v}`).join("\n"));
  if (options.leftLogin === true) writeFileSync(join(home, ".docker", "config.json"), "{}");
  const run = (command: "bake" | "verify") => spawnSync("bash", ["-c", `sed 's#/root/\\.docker#${home}/.docker#g; s#/root/\\.aws#${home}/.aws#g; s#/home/\\*/\\.[a-z]*#${home}/.nothing#g; s#/etc/docker#${root}/etc-docker#g; s#/etc/dnf/dnf.conf#${root}/dnf.conf#g; s#/root/\\.ssh/authorized_keys#${home}/ak#g' ${script} >${root}/script.sh; bash ${root}/script.sh ${command} us-east-1 /agentx/production/ ${VERIFIER}`], {
    encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, ROVARA_SEED_DIR: seed, HOME: home },
  });
  return { root, seed, home, run, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

describe("machine-image.sh bake", () => {
  it("pulls the worker, executor and verifier images into the seed, records them, and leaves no login behind", () => {
    const m = machine({ "/agentx/production/worker-image": WORKER, "/agentx/production/worker-executor-image": EXECUTOR }, { leftLogin: true });
    const ran = m.run("bake");
    expect(ran.status, ran.stderr).toBe(0);
    const calls = m.calls();
    for (const ref of [WORKER, EXECUTOR, VERIFIER]) expect(calls).toContain(`docker pull ${ref}`);
    expect(calls.match(/docker login/g)).toHaveLength(1); // one registry
    expect(JSON.parse(readFileSync(join(m.seed, "manifest.json"), "utf8"))).toEqual({ schema: 1, images: [WORKER, EXECUTOR, VERIFIER] });
    expect(existsSync(join(m.seed, ".complete"))).toBe(true);
    expect(existsSync(join(m.home, ".docker"))).toBe(false);
    expect(calls).toContain("systemctl stop docker.service docker.socket");
  });

  it("holds two images when the release has no executor image", () => {
    const m = machine({ "/agentx/production/worker-image": WORKER, "/agentx/production/worker-executor-image": "none" });
    expect(m.run("bake").status).toBe(0);
    expect((JSON.parse(readFileSync(join(m.seed, "manifest.json"), "utf8")) as { images: string[] }).images).toEqual([WORKER, VERIFIER]);
  });

  it("fails, and writes no completion marker, when the worker image setting cannot be read", () => {
    const m = machine({});
    expect(m.run("bake").status).not.toBe(0);
    expect(existsSync(join(m.seed, ".complete"))).toBe(false);
  });
});

describe("machine-image.sh bake and a login that stops reading early", () => {
  it("is not failed by SIGPIPE (141) when docker login exits without draining a long token (the fake docker never reads stdin)", () => {
    const m = machine({ "/agentx/production/worker-image": WORKER, "/agentx/production/worker-executor-image": "none" }, { tokenBytes: 1_000_000 });
    const ran = m.run("bake");
    expect(ran.status, ran.stderr).toBe(0);
    expect(existsSync(join(m.seed, ".complete"))).toBe(true);
  });
});

describe("machine-image.sh verify", () => {
  const baked = (settings: Record<string, string>) => {
    const m = machine(settings);
    expect(m.run("bake").status).toBe(0);
    return m;
  };
  const settings = { "/agentx/production/worker-image": WORKER, "/agentx/production/worker-executor-image": "none" };

  it("passes on a clean seed that matches the settings", () => {
    const ran = baked(settings).run("verify");
    expect(ran.status, ran.stderr).toBe(0);
  });

  it("passes although the aws CLI creates its own cache directory when verify reads the settings (it must judge the image as booted, not its own side effects)", () => {
    const m = baked(settings);
    expect(existsSync(join(m.home, ".aws"))).toBe(false); // the bake scrubbed it
    const ran = m.run("verify");
    expect(ran.status, ran.stderr).toBe(0);
    expect(existsSync(join(m.home, ".aws", "cli", "cache", "session.db"))).toBe(true); // verify's own aws call made it, after the check
  });

  it("still refuses an image with a real AWS credential file left in it, and with a registry login left in it", () => {
    const m = baked(settings);
    mkdirSync(join(m.home, ".aws"), { recursive: true });
    writeFileSync(join(m.home, ".aws", "credentials"), "[default]\n");
    const ran = m.run("verify");
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("a registry login or AWS credential is left in the image");
    const n = baked(settings);
    mkdirSync(join(n.home, ".docker"), { recursive: true });
    writeFileSync(join(n.home, ".docker", "config.json"), '{"auths":{"registry.example":{"auth":"c2VjcmV0"}}}');
    expect(n.run("verify").status).not.toBe(0);
  });

  describe("what counts as a leftover credential", () => {
    const SECRET = "wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY";
    // Key-shaped values are built here, so no key-shaped literal sits in the file for the secret scanners.
    const KEY_ID = `${"AK"}${"IA"}ABCDEFGHIJKLMNOP`;
    const TEMP_KEY_ID = `${"AS"}${"IA"}ABCDEFGHIJKLMNOP`;
    const put = (m: ReturnType<typeof machine>, rel: string, body: string) => {
      const file = join(m.home, rel);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, body);
      return file;
    };

    it("passes an empty ~/.aws, a config with a region only, and a docker config with no auth entry", () => {
      const m = baked(settings);
      mkdirSync(join(m.home, ".aws"), { recursive: true });
      put(m, ".aws/config", "[default]\nregion = us-east-1\n");
      put(m, ".docker/config.json", '{"auths":{}}');
      const ran = m.run("verify");
      expect(ran.status, ran.stderr).toBe(0);
    });

    it("passes the aws CLI's own cache (session.db with no key in it) left by an earlier run", () => {
      const m = baked(settings);
      put(m, ".aws/cli/cache/session.db", "SQLite format 3\0");
      const ran = m.run("verify");
      expect(ran.status, ran.stderr).toBe(0);
    });

    it.each([
      ["a credentials file", ".aws/credentials", `[default]\naws_secret_access_key = ${"x"}\n`],
      ["a config holding keys", ".aws/config", `[default]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`],
      ["an SSO token cache file", ".aws/sso/cache/abc123.json", `{"accessToken":"${SECRET}"}`],
      ["a CLI credential cache file", ".aws/cli/cache/1a2b3c.json", `{"Credentials":{"SessionToken":"${SECRET}"}}`],
      ["a key inside an unexpected file", ".aws/notes.txt", `key ${TEMP_KEY_ID}`],
      ["a docker config with an auth entry", ".docker/config.json", `{"auths":{"registry.example":{"auth":"${SECRET}"}}}`],
    ])("fails on %s, names its path, and never prints its contents", (_name, rel, body) => {
      const m = baked(settings);
      const file = put(m, rel, body);
      const ran = m.run("verify");
      expect(ran.status).not.toBe(0);
      expect(ran.stderr).toContain("a registry login or AWS credential is left in the image");
      expect(ran.stderr).toContain(file);
      expect(ran.stderr).not.toContain(SECRET);
      expect(ran.stderr).not.toContain(KEY_ID);
      expect(ran.stderr).not.toContain(TEMP_KEY_ID);
    });

    it("lists every offending path in one message", () => {
      const m = baked(settings);
      const a = put(m, ".aws/credentials", "[default]\n");
      const b = put(m, ".docker/config.json", '{"auths":{"r":{"auth":"x"}}}');
      const ran = m.run("verify");
      expect(ran.stderr).toContain(a);
      expect(ran.stderr).toContain(b);
    });
  });

  it("refuses an image whose seed is older than the settings (a release landed during the bake)", () => {
    const m = baked(settings);
    writeFileSync(join(m.root, "settings"), `/agentx/production/worker-image=${WORKER.replace("a".repeat(64), "f".repeat(64))}\n/agentx/production/worker-executor-image=none\n`);
    const ran = m.run("verify");
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("the settings changed during the bake");
  });
});

describe("machine-image.sh arguments", () => {
  it("refuses an unknown command and a wrong argument count", () => {
    expect(spawnSync("bash", [script, "bake"], { encoding: "utf8" }).status).not.toBe(0);
    expect(spawnSync("bash", [script, "frobnicate", "a", "b", "c"], { encoding: "utf8" }).status).not.toBe(0);
  });
});

describe("machine-image.sh seed", () => {
  const seedRun = (layout: (paths: { seed: string; root: string }) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "machine-image-seed-"));
    const seed = join(dir, "seed");
    const root = join(dir, "vol", ".docker");
    mkdirSync(seed, { recursive: true });
    mkdirSync(join(dir, "vol"), { recursive: true });
    writeFileSync(join(seed, ".complete"), "");
    writeFileSync(join(seed, "image"), "layers");
    // CS-1219: the seed copies only images the launch names (the manifest bake wrote) and only when a timed read says it ends in time; this small seed reads at once.
    writeFileSync(join(seed, "manifest.json"), `{"schema":1,"images":["${WORKER}","${EXECUTOR}","${VERIFIER}"]}\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    if (spawnSync("bash", ["-c", "command -v timeout"]).status !== 0) { writeFileSync(join(bin, "timeout"), '#!/bin/bash\nshift; exec "$@"\n'); chmodSync(join(bin, "timeout"), 0o755); }
    layout({ seed, root });
    const result = spawnSync("bash", [script, "seed", root, WORKER, EXECUTOR, VERIFIER], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, ROVARA_SEED_DIR: seed, HOME: dir } });
    return { result, root, dir };
  };

  it("starts a volume with no Docker store as a copy of the seed, and clears the temporary copies an earlier killed boot left", () => {
    const { result, root, dir } = seedRun(({ root: r }) => { mkdirSync(`${r}.seed.AbC123`, { recursive: true }); writeFileSync(`${r}.seed.AbC123/partial`, "x"); mkdirSync(`${r}.seed.ZzZ999`); });
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, "image"), "utf8")).toBe("layers");
    expect(existsSync(`${root}.seed.AbC123`)).toBe(false);
    expect(existsSync(`${root}.seed.ZzZ999`)).toBe(false);
    expect(readdirSync(join(dir, "vol")).sort()).toEqual([".docker"]);
  });

  it("seeds a clean volume when no temporary copy was left", () => {
    const { result, root } = seedRun(() => undefined);
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, "image"), "utf8")).toBe("layers");
  });

  it("leaves a volume that already has a Docker store alone, and removes nothing beside it", () => {
    const { result, root } = seedRun(({ root: r }) => { mkdirSync(join(r, "volumes"), { recursive: true }); writeFileSync(join(r, "volumes", "f"), "mine"); mkdirSync(`${r}.seed.OLD000`); });
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, "volumes", "f"), "utf8")).toBe("mine");
    expect(existsSync(join(root, "image"))).toBe(false);
    expect(existsSync(`${root}.seed.OLD000`)).toBe(true);
  });
});
