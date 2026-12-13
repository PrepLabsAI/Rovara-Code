// The hosted worker reads the repo's saved browser state from the checkout while the app of the side is still up in the sandbox: a sandbox process can swap a folder of the checkout for a link between the host's checks and its read.
// This makes that swap happen at exactly that moment (right after the host's `stat`) and shows the host reads nothing of the folder the link points to.
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as FsPromises from "node:fs/promises";

const swap = vi.hoisted(() => ({ before: undefined as undefined | ((path: string) => Promise<void>) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, stat: async (...args: Parameters<typeof actual.stat>) => { const info = await actual.stat(...args); const hook = swap.before; swap.before = undefined; if (hook !== undefined) await hook(String(args[0])); return info; } };
});
const { readCheckoutFile } = await import("../../packages/verifier/src/executor/signed-in-repo-login.js");

const roots: string[] = [];
afterEach(async () => { swap.before = undefined; await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("the saved browser state is read only while it is still the file checked inside the checkout", () => {
  it("a folder swapped for a link out of the checkout after the checks reads nothing of the host", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "swap-checkout-"));
    const outside = await mkdtemp(join(tmpdir(), "swap-host-"));
    roots.push(checkout, outside);
    await mkdir(join(checkout, "admin"));
    await writeFile(join(checkout, "admin", "state.json"), JSON.stringify({ cookies: [], origins: [] }));
    await writeFile(join(outside, "state.json"), "HOST-FILE-NOT-FOR-THE-RUN");
    // Unchanged, the file is read.
    expect(await readCheckoutFile(checkout, "admin/state.json")).toBe(JSON.stringify({ cookies: [], origins: [] }));
    // Swapped right after the host looked at it: the folder is now a link to a folder of the host.
    swap.before = async () => { await rename(join(checkout, "admin"), join(checkout, "admin-moved")); await symlink(outside, join(checkout, "admin")); };
    expect(await readCheckoutFile(checkout, "admin/state.json")).toBeUndefined();
  });

  it("the file itself swapped for a link after the checks reads nothing either", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "swap-checkout-"));
    const outside = await mkdtemp(join(tmpdir(), "swap-host-"));
    roots.push(checkout, outside);
    await mkdir(join(checkout, "auth"));
    await writeFile(join(checkout, "auth", "admin.json"), "{}");
    await writeFile(join(outside, "secret.json"), "HOST-FILE-NOT-FOR-THE-RUN");
    swap.before = async () => { await rm(join(checkout, "auth", "admin.json")); await symlink(join(outside, "secret.json"), join(checkout, "auth", "admin.json")); };
    expect(await readCheckoutFile(checkout, "auth/admin.json")).toBeUndefined();
  });
});
