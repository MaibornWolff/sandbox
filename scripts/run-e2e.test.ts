import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVmStore } from "./run-e2e.js";

test.skipIf(process.platform === "win32")(
  "removes read-only VM store directories without changing linked directories",
  async () => {
    const outside = await mkdtemp(join(tmpdir(), "sb-link-"));
    const store = await createVmStore();
    const layer = join(store.root, "msb", "layer");
    try {
      await mkdir(layer, { recursive: true });
      await writeFile(join(layer, "file"), "data");
      await symlink(outside, join(layer, "link"));
      await chmod(outside, 0o555);
      await chmod(layer, 0o555);
      await store[Symbol.asyncDispose]();
      await expect(stat(store.root)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(outside)).mode & 0o777).toBe(0o555);
    } finally {
      await chmod(outside, 0o700);
      await rm(outside, { recursive: true });
      await chmod(layer, 0o700).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rm(store.root, { recursive: true, force: true });
    }
  },
);
