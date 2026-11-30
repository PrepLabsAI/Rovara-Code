// MACHINE-IMAGE: packages/worker/ec2/machine-image.sh run against fake docker, aws and systemctl (no AWS, no root).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = new URL("../../packages/worker/ec2/machine-image.sh", import.meta.url).pathname;
const WORKER = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${"a".repeat(64)}`;
const EXECUTOR = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-executor@sha256:${"c".repeat(64)}`;
const VERIFIER = `node@sha256:${"b".repeat(64)}`;

function machine(settings: Record<string, string>, options: { missing?: string[]; leftLogin?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "machine-image-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const seed = join(root, "seed");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".docker"), { recursive: true });
  const log = join(root, "calls.log");
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  fake("aws", `echo "aws $*" >>${log}
case "$*" in
  *"ssm get-parameter"*) set -- "$@"; while [ "$1" != --name ]; do shift; done; name=$2; v=$(grep "^$name=" ${join(root, "settings")} | cut -d= -f2-); [ -n "$v" ] || exit 254; echo "$v" ;;
  *"ecr get-login-password"*) echo token ;;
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
    expect(JSON.parse(readFileSync(join(m.seed, "manifest.json"), "utf8")).images).toEqual([WORKER, VERIFIER]);
  });

  it("fails, and writes no completion marker, when the worker image setting cannot be read", () => {
    const m = machine({});
    expect(m.run("bake").status).not.toBe(0);
    expect(existsSync(join(m.seed, ".complete"))).toBe(false);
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
