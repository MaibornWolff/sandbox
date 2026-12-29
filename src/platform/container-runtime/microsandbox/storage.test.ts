import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { LocalContext, Volume } from "microsandbox";
import { runWithTestLogger } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { MiB, storageOperations } from "./storage.js";

test("retains existing disk capacity and cleans only an idle, owned project disk", async () => {
  const root = createTestDir("msb-storage");
  using _cleanup = { [Symbol.dispose]: () => cleanupTestDir(root) };
  mkdirSync(path.join(root, "sb-runtime-v1"));
  const context = new LocalContext({ home: root });
  const removed: string[] = [];
  let busy = true;
  let owned = true;
  let filesystem = "ext4";
  context.volumes.get = async (name) => {
    const kind = name === "sb-runtime-v1" ? "dir" : "disk";
    return new Volume({
      name,
      kind,
      path: path.join(root, name),
      id: name,
      isDefault: false,
      diskFormat: null,
      diskFstype: filesystem,
      createdAt: null,
      context: () => context.native,
      fs() {
        throw new Error("Unexpected access to host storage.");
      },
      async info() {
        return JSON.stringify({
          name,
          kind,
          is_default: false,
          disk_fstype: filesystem,
          capacity_bytes: 256 * MiB,
          labels: owned || kind === "dir" ? [["sb.storage", name]] : [],
        });
      },
      async destroy() {
        removed.push(name);
      },
    });
  };
  const storage = storageOperations(
    async () => ({ context }),
    512 * MiB,
    async () => busy,
  );
  await runWithTestLogger(async () => {
    const spec = {
      scope: "project",
      key: "deps",
      disk: { project: "one" },
    } as const;
    const disk = await storage.ensure(spec);
    expect(
      await storage.ensure({
        ...spec,
        disk: { project: "one", bytes: 1024 * MiB },
      }),
    ).toEqual(disk);
    const global = await storage.ensure({
      scope: "global",
      key: "deps",
      disk: {},
    });
    expect(global.id).not.toBe(disk.id);
    const other = await storage.ensure({ ...spec, key: "another" });
    const unrelated = await storage.ensure({
      ...spec,
      disk: { project: "two" },
    });
    context.volumes.list = () =>
      Promise.all(
        [disk, other, unrelated, global].map(({ id }) =>
          context.volumes.get(id),
        ),
      );
    const clean = () => storage.removeProjectDisks("one");
    await expect(clean()).rejects.toThrow("Stop the VM");
    busy = false;
    owned = false;
    await expect(clean()).rejects.toThrow("owner");
    owned = true;
    filesystem = "xfs";
    await expect(storage.find(spec)).rejects.toThrow("type");
    await expect(clean()).rejects.toThrow("type");
    filesystem = "ext4";
    await expect(storage.remove(global)).rejects.toThrow(
      "Invalid Microsandbox storage ID",
    );
    expect(removed).toEqual([]);
    await clean();
    expect(removed).toEqual([disk.id, other.id]);
  });
});
