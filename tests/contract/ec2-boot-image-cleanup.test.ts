import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// DISKFULL-1225: a task's volume kept Rovara's worker and executor images of every release it had started on (nothing removed them) until the next pull no longer fitted in 20 GB.
// boot.sh now removes this boot's SUPERSEDED worker and executor images before it pulls. These tests run the real function under bash against a fake docker that keeps its images,
// containers and disk on files, the way the other boot tests run boot.sh's own functions.
const bootScript = readFileSync(new URL("../../packages/worker/ec2/boot.sh", import.meta.url), "utf8");
const readme = readFileSync(new URL("../../packages/worker/ec2/README.md", import.meta.url), "utf8");

const REGISTRY = "111122223333.dkr.ecr.us-east-1.amazonaws.com";
const WORKER_REPO = `${REGISTRY}/agentx-worker-production`;
const TEST_SERVICE = `${REGISTRY}/agentx-production--test-services/postgres-17/postgres@sha256:${"7".repeat(64)}`;
const NODE = `node@sha256:${"a".repeat(64)}`;
const CUSTOMER = `customer/app@sha256:${"c".repeat(64)}`;
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const worker = (letter: string) => `${WORKER_REPO}@${digest(letter)}`;
// The executor image is in the same repository as the worker image (SSM worker-executor-image on beta): another digest.
const executor = (letter: string) => `${WORKER_REPO}@${digest(letter)}`;

// A fake docker. State: images (one `repo@digest` per line), containers (`name image`), and a capacity in images that `pull` honours with docker's own words for a full disk. `image rm`
// refuses an image a container uses, like the real one without --force, and needs no free space. `image ls` without --all lists nothing: every image here was pulled by digest and has no
// tag, and the Docker 29 command line hides those unless asked (25 lists them; boot.sh installs whatever version the machine's package list has).
const FAKE_DOCKER = `#!/bin/bash
set -u
images=$FAKE/images; containers=$FAKE/containers; calls=$FAKE/calls
echo "$*" >>"$calls"
case "$1 $2" in
  "image ls") [[ " $* " == *" -a "* || " $* " == *" --all "* ]] && cat "$images" ;;
  "image rm") [[ \${3:-} == -* ]] && { echo "unexpected flag $3" >&2; exit 64; }
    grep -qxF "$3" "$images" || { echo "Error: No such image: $3" >&2; exit 1; }
    awk -v i="$3" '$2 == i { found = 1 } END { exit !found }' "$containers" && { echo "Error: image is being used by running container" >&2; exit 1; }
    grep -vxF "$3" "$images" >"$images.t"; mv "$images.t" "$images" ;;
  "pull "*) ;;
esac
if [[ $1 == pull ]]; then
  grep -qxF "$2" "$images" && exit 0
  [[ $(wc -l <"$images") -lt $(cat "$FAKE/capacity") ]] || { echo "failed to register layer: write /opt/mise/installs/ruby/lib/libruby-static.a: no space left on device" >&2; exit 1; }
  echo "$2" >>"$images"
fi
if [[ $1 == create ]]; then printf '%s %s\\n' "$3" "$4" >>"$containers"; fi
if [[ $1 == rm ]]; then grep -v "^$3 " "$containers" >"$containers.t"; mv "$containers.t" "$containers"; fi
exit 0
`;

function volume(images: string[], options: { containers?: Array<[string, string]>; capacity?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "boot-cleanup-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  // CI runs on Linux (coreutils timeout); a Mac without it gets a stand-in that runs the command without a limit.
  writeFileSync(join(bin, "timeout"), '#!/bin/bash\nshift; exec "$@"\n');
  for (const file of ["docker", "timeout"]) chmodSync(join(bin, file), 0o755);
  writeFileSync(join(root, "images"), images.map((image) => `${image}\n`).join(""));
  writeFileSync(join(root, "containers"), (options.containers ?? []).map(([name, image]) => `${name} ${image}\n`).join(""));
  writeFileSync(join(root, "capacity"), String(options.capacity ?? 1000));
  writeFileSync(join(root, "calls"), "");
  const read = (name: string) => readFileSync(join(root, name), "utf8").split("\n").filter((line) => line !== "");
  /** Runs boot.sh's `drop_old_images` the way boot.sh runs it (set -euo pipefail), for one boot's worker and executor image; `then` follows it in the same shell. */
  const run = (boot: { worker: string; executor?: string }, then = "") => {
    const start = bootScript.indexOf("\ndrop_old_images() {");
    const end = bootScript.indexOf("\n}\n", start);
    expect(start, "drop_old_images is in boot.sh").toBeGreaterThan(-1);
    const program = `set -euo pipefail\nlog() { printf 'agentx-boot: %s\\n' "$*" >&2; }\ntry_seconds() { printf '%s\\n' "$1"; }\n${bootScript.slice(start + 1, end + 3)}\ndrop_old_images\n${then}`;
    const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE: root, AGENTX_WORKER_IMAGE: boot.worker };
    if (boot.executor !== undefined) env["EXECUTOR_IMAGE"] = boot.executor;
    const ran = spawnSync("bash", ["-c", program], { encoding: "utf8", env });
    return { status: ran.status, stderr: ran.stderr, stdout: ran.stdout };
  };
  const docker = (...args: string[]) => spawnSync(join(bin, "docker"), args, { encoding: "utf8", env: { PATH: process.env.PATH ?? "", FAKE: root } });
  return { run, docker, images: () => read("images"), containers: () => read("containers"), calls: () => read("calls") };
}

describe("boot.sh removes Rovara's superseded worker and executor images before it pulls (DISKFULL-1225)", () => {
  it("keeps this boot's worker and executor and removes three older releases' of each", () => {
    const v = volume([worker("1"), executor("2"), worker("3"), executor("4"), worker("5"), executor("6"), worker("7"), executor("8")]);
    const ran = v.run({ worker: worker("7"), executor: executor("8") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([worker("7"), executor("8")]);
  });

  it("works when the disk is already full: the pull that could not fit now fits", () => {
    const old = [worker("1"), executor("2"), worker("3"), executor("4"), worker("5"), executor("6")];
    const v = volume([...old, NODE, TEST_SERVICE], { capacity: old.length + 2 });
    // Before the clean-up the new worker image does not fit: docker's own words for a full disk.
    const before = v.docker("pull", worker("7"));
    expect(before.status).not.toBe(0);
    expect(before.stderr).toContain("no space left on device");
    const ran = v.run({ worker: worker("7"), executor: executor("8") }, `docker pull "$AGENTX_WORKER_IMAGE"\ndocker pull "$EXECUTOR_IMAGE"`);
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([NODE, TEST_SERVICE, worker("7"), executor("8")]);
  });

  it("keeps every image it cannot tie to this boot's worker or executor repository: the verifier's node image, test-service copies, a customer's image, an untagged one", () => {
    const keep = [NODE, TEST_SERVICE, CUSTOMER, "<none>@<none>", `${REGISTRY}/agentx-production/saved-env-builder@${digest("b")}`, `${WORKER_REPO}-other@${digest("d")}`];
    const v = volume([worker("1"), ...keep, worker("7")]);
    const ran = v.run({ worker: worker("7") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([...keep, worker("7")]);
  });

  it("keeps an image a container uses (no force), says so, and still removes the others", () => {
    const v = volume([worker("1"), worker("3"), worker("7")], { containers: [["agentx-sandbox-egress-gateway", worker("1")]] });
    const ran = v.run({ worker: worker("7") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([worker("1"), worker("7")]);
    expect(ran.stderr).toContain(`kept ${worker("1")}`);
    expect(v.containers()).toEqual([`agentx-sandbox-egress-gateway ${worker("1")}`]);
    expect(v.calls().filter((call) => /(--force|-f\b|prune)/.test(call))).toEqual([]);
  });

  it("says in the boot log which images it removed, and why Docker kept one", () => {
    const v = volume([worker("1"), worker("3"), worker("7")], { containers: [["agentx-sandbox-egress-gateway", worker("1")]] });
    const ran = v.run({ worker: worker("7") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toContain(`agentx-boot: removed ${worker("3")}`);
    expect(ran.stderr).not.toContain(`removed ${worker("1")}`);
    expect(ran.stderr).toContain("image is being used by running container");
  });

  it("after a rollback the NEWER images are the ones removed", () => {
    const v = volume([worker("9"), executor("a"), worker("5"), executor("6")]);
    const ran = v.run({ worker: worker("5"), executor: executor("6") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([worker("5"), executor("6")]);
  });

  it("a boot with no executor image removes the executor copies of the repository and never an empty match", () => {
    const v = volume([worker("1"), executor("2"), worker("7"), NODE, "<none>@<none>"]);
    const ran = v.run({ worker: worker("7") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(v.images()).toEqual([worker("7"), NODE, "<none>@<none>"]);
  });

  it("never stops the boot: Docker that cannot list or remove leaves the volume as it was and the shell going", () => {
    const broken = volume([worker("1"), worker("7")]);
    const program = `docker() { return 1; }\nexport -f docker\n`;
    const start = bootScript.indexOf("\ndrop_old_images() {");
    const end = bootScript.indexOf("\n}\n", start);
    const ranBroken = spawnSync("bash", ["-c", `set -euo pipefail\nlog() { :; }\ntry_seconds() { printf '%s\\n' "$1"; }\ntimeout() { shift; "$@"; }\n${program}${bootScript.slice(start + 1, end + 3)}\ndrop_old_images\necho survived`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", AGENTX_WORKER_IMAGE: worker("7") } });
    expect(ranBroken.status, ranBroken.stderr).toBe(0);
    expect(ranBroken.stdout).toContain("survived");
    expect(broken.images()).toEqual([worker("1"), worker("7")]);
  });

  it("uses no force, no prune and no container, volume or network command", () => {
    const body = /\ndrop_old_images\(\) \{\n([\s\S]*?)\n\}\n/.exec(bootScript)?.[1] ?? "";
    expect(body).not.toBe("");
    expect(body).not.toMatch(/--force|\s-f\b|prune|\brmi\b|container|volume|network|\bdocker (rm|stop|kill)\b/);
    expect(body).toContain("docker image rm");
  });

  it("runs after Docker answers and before the worker image is pulled", () => {
    const main = bootScript.slice(bootScript.indexOf("\nmain() {"));
    const at = (needle: string) => main.indexOf(needle);
    expect(at("  ensure_docker\n")).toBeGreaterThan(-1);
    expect(at("drop_old_images")).toBeGreaterThan(at("  ensure_docker\n"));
    expect(at("drop_old_images")).toBeLessThan(at('pull_worker_image "$region"'));
  });

  // The egress gateway container is recreated from THIS boot's worker image at the end of every boot (sandbox-egress.sh: `docker rm --force`, then `docker create ... "$AGENTX_WORKER_IMAGE"`),
  // so at the next boot it still pins the previous release's image: that one stays, every older one goes.
  it("keeps at most this boot's worker image plus the one the gateway container pins, however many releases the volume goes through", () => {
    const v = volume([NODE, TEST_SERVICE]);
    const gateway = (letter: string) => `docker rm --force agentx-sandbox-egress-gateway\ndocker create --name agentx-sandbox-egress-gateway "${worker(letter)}"`;
    const releases = ["1", "2", "3", "4", "5"];
    for (const letter of releases) {
      const ran = v.run({ worker: worker(letter), executor: executor(String.fromCharCode(96 + Number(letter))) },
        `docker pull "$AGENTX_WORKER_IMAGE"\ndocker pull "$EXECUTOR_IMAGE"\n${gateway(letter)}`);
      expect(ran.status, ran.stderr).toBe(0);
      const kept = v.images().filter((image) => image.startsWith(`${WORKER_REPO}@`));
      // This boot's worker + executor, and the one worker image the gateway of the boot before pinned (now unpinned, removed by the next boot).
      expect(kept.length, `after release ${letter}: ${kept.join(" ")}`).toBeLessThanOrEqual(3);
      expect(kept).toContain(worker(letter));
      expect(v.images()).toEqual(expect.arrayContaining([NODE, TEST_SERVICE]));
    }
    const final = v.images().filter((image) => image.startsWith(`${WORKER_REPO}@`));
    expect(final.filter((image) => image === worker("5") || image === worker("4"))).toHaveLength(2);
    expect(final).toHaveLength(3);
  });

  it("a rollback in the middle of the walk keeps the bound", () => {
    const v = volume([NODE]);
    const boots: Array<[string, string]> = [["1", "a"], ["2", "b"], ["3", "c"], ["2", "b"], ["4", "d"], ["1", "a"]];
    for (const [w, e] of boots) {
      const ran = v.run({ worker: worker(w), executor: executor(e) },
        `docker pull "$AGENTX_WORKER_IMAGE"\ndocker pull "$EXECUTOR_IMAGE"\ndocker rm --force agentx-sandbox-egress-gateway\ndocker create --name agentx-sandbox-egress-gateway "$AGENTX_WORKER_IMAGE"`);
      expect(ran.status, ran.stderr).toBe(0);
      expect(v.images().filter((image) => image.startsWith(`${WORKER_REPO}@`)).length).toBeLessThanOrEqual(3);
    }
  });
});

describe("the comments that moved out of boot.sh to keep its user data under the limit (DISKFULL-1225)", () => {
  it.each([
    "EC2 worker user data: mount the workspace EBS volume and start the worker (#81).",
    "Setup runs (rvbs<slot>: helper .2, sandbox .3) get only their helper's port 53, above every rvb+ rule; failing that, exactly these 5 go and setup is refused.",
    "DEC 254zm: the test-services stage is in the worker image pulled by digest; it never stops the boot.",
  ])("are in the README word for word: %s", (comment) => {
    expect(readme).toContain(comment);
    expect(bootScript).not.toContain(`# ${comment}`);
  });
});
