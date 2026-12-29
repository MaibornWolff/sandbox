import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assignConfiguredHostOwnership,
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import {
  assertSandboxSuccess,
  createSandbox,
  type SandboxInstance,
} from "./utils/sandbox.js";

const IDE_PORT = "23456";

let projectDir: string;

let mountedFile: string;

let copiedFile: string;

let sb: SandboxInstance;

beforeAll(async () => {
  projectDir = await createTempProject("container-settings");
  await writeProjectFile(
    projectDir,
    ".sandbox/config.toml",
    `settings = [
  { path = "~/.phase11/shared/", readonly = false },
  "~/.phase11/*.txt",
  { path = "~/.phase11/editable", readonly = false },
  { path = "~/.phase11-copy/snapshot", mode = "copy" },
  { path = "~/.phase11-copy/config.toml", mode = "copy", readonly = false },
]
`,
  );
  sb = createSandbox({
    cwd: projectDir,
    env: { CLAUDE_CODE_SSE_PORT: IDE_PORT },
  });
  const settingsRoot = join(sb.configDir, "settings");
  const mountedDirectory = join(settingsRoot, ".phase11");
  const copiedDirectory = join(settingsRoot, ".phase11-copy");
  await Promise.all([
    mkdir(join(mountedDirectory, "shared"), { recursive: true }),
    mkdir(copiedDirectory, { recursive: true }),
  ]);
  mountedFile = join(mountedDirectory, "editable");
  copiedFile = join(copiedDirectory, "config.toml");
  await Promise.all([
    writeFile(mountedFile, "from-host", "utf8"),
    writeFile(join(mountedDirectory, "seeded.txt"), "mounted"),
    writeFile(join(copiedDirectory, "snapshot"), "copied"),
    writeFile(join(settingsRoot, "unselected"), "private"),
    writeFile(copiedFile, 'model = "host-model"\n', "utf8"),
  ]);
  await chmod(mountedFile, 0o600);
  await assignConfiguredHostOwnership(settingsRoot);
});

afterAll(async () => {
  await cleanupProject(projectDir, sb);
});

describe("container settings lifecycle", () => {
  test("shares new files immediately inside a writable directory", async () => {
    const result = await sb.run(
      "sh",
      "-ec",
      "printf new > ~/.phase11/shared/new.txt",
    );
    assertSandboxSuccess(result);
    expect(
      await readFile(
        join(sb.configDir, "settings/.phase11/shared/new.txt"),
        "utf8",
      ),
    ).toBe("new");
  }, 120_000);

  test("mounts an existing host file read-write", async () => {
    const result = await sb.run(
      "sh",
      "-ec",
      [
        'test "$(cat ~/.phase11/editable)" = "from-host"',
        'printf updated-from-container > "$HOME/.phase11/editable"',
      ].join("\n"),
    );

    assertSandboxSuccess(result);
    expect(await readFile(mountedFile, "utf8")).toBe("updated-from-container");
  }, 120_000);

  test("protects mounts and snapshots by default and exposes only selected settings", async () => {
    const result = await sb.run(
      "sh",
      "-ec",
      `test "$(cat ~/.phase11/seeded.txt)" = mounted
       test "$(cat ~/.phase11-copy/snapshot)" = copied
       test ! -e /etc/sandbox/settings/unselected
       for file in ~/.phase11/seeded.txt ~/.phase11-copy/snapshot; do
         if echo changed > "$file" || rm "$file"; then exit 1; fi
       done
       nc -z 127.0.0.1 "$CLAUDE_CODE_SSE_PORT"
       echo local > ~/.phase11/generated.txt`,
    );
    assertSandboxSuccess(result);
    assertSandboxSuccess(await sb.stop());
    await expect(
      readFile(join(sb.configDir, "settings/.phase11/generated.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 120_000);

  test("copies an existing host file and restores it after atomic replacement", async () => {
    const replacement = await sb.run(
      "sh",
      "-ec",
      [
        'test "$(cat ~/.phase11-copy/config.toml)" = \'model = "host-model"\'',
        "printf 'model = \"container-model\"\\n' > ~/.phase11-copy/config.toml.tmp",
        "mv ~/.phase11-copy/config.toml.tmp ~/.phase11-copy/config.toml",
        "cat ~/.phase11-copy/config.toml",
      ].join("\n"),
    );

    assertSandboxSuccess(replacement);
    expect(replacement.stdout).toContain('model = "container-model"');
    expect(await readFile(copiedFile, "utf8")).toBe('model = "host-model"\n');

    assertSandboxSuccess(await sb.stop());
    const restarted = await sb.run(
      "cat",
      "/home/sandbox/.phase11-copy/config.toml",
    );
    assertSandboxSuccess(restarted);
    expect(restarted.stdout).toBe('model = "host-model"\n');
  }, 120_000);
});
