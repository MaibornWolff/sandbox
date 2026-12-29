import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runWithTestLogger } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { createContainerSettingsSetup } from "./container-settings-setup.js";

function createFixture(name: string) {
  const configDirectory = createTestDir(name);
  const run = (
    entries: Parameters<typeof createContainerSettingsSetup>[0]["entries"],
  ) =>
    runWithTestLogger(
      () =>
        createContainerSettingsSetup({
          projectRoot: configDirectory,
          entries,
          persistentMounts: [],
        }),
      {
        variables: { SANDBOX_CONFIG_DIR: configDirectory },
        homeDirectory: configDirectory,
      },
    );
  return { configDirectory, run };
}

describe("createContainerSettingsSetup", () => {
  test("rejects a mount-mode setting that covers a copy destination", async () => {
    const fixture = createFixture("settings-mode-conflict");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(fixture.configDirectory));
    const codexDirectory = path.join(
      fixture.configDirectory,
      "settings",
      ".codex",
    );
    fs.mkdirSync(codexDirectory, { recursive: true });
    fs.writeFileSync(path.join(codexDirectory, "config.toml"), "host");

    await expect(
      fixture.run([
        { path: ".codex/", mode: "mount", readonly: true },
        { path: ".codex/config.toml", mode: "copy", readonly: true },
      ]),
    ).rejects.toThrow("mount-mode setting /home/sandbox/.codex");
  });

  test("reuses unchanged snapshots and keeps active copies stable across edits", async () => {
    const fixture = createFixture("settings-snapshot");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(fixture.configDirectory));
    const directory = path.join(fixture.configDirectory, "settings", "tool");
    fs.mkdirSync(directory, { recursive: true });
    const source = path.join(directory, "config");
    fs.writeFileSync(source, "original");
    fs.symlinkSync("config", path.join(directory, "link"));
    const prepare = () =>
      fixture.run([{ path: "tool/", mode: "copy", readonly: true }]);
    const first = await prepare();
    const snapshot = first.mounts[0];
    if (!snapshot) throw new Error("Missing settings snapshot");
    expect(snapshot.mode).toBe("ro");
    expect((await prepare()).mounts).toEqual(first.mounts);
    fs.writeFileSync(source, "updated");
    const next = await prepare();
    expect(next.mounts).not.toEqual(first.mounts);
    expect(next.snapshotSources).toEqual(first.snapshotSources);
    expect(fs.readFileSync(path.join(snapshot.hostPath, "link"), "utf8")).toBe(
      "original",
    );
  });

  test("rejects links that cannot be followed inside the container", async () => {
    const fixture = createFixture("settings-copy-link");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(fixture.configDirectory));
    const sourceDirectory = path.join(
      fixture.configDirectory,
      "settings",
      "tool",
    );
    fs.mkdirSync(sourceDirectory, { recursive: true });
    const external = path.join(fixture.configDirectory, "external.txt");
    fs.writeFileSync(external, "external");
    fs.symlinkSync(external, path.join(sourceDirectory, "linked.txt"));

    await expect(
      fixture.run([{ path: "tool/", mode: "copy", readonly: true }]),
    ).rejects.toThrow("symbolic link target must be relative and stay inside");
  });
});
