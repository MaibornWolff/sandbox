import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { projectDiskKey } from "#modules/storage/index.js";
import { createSystemClock, provideClock } from "#platform/clock/index.js";
import {
  createProductionRuntimeProvider,
  DEFAULT_CONTAINER_RUNTIME_OPTIONS,
  RUNTIME_IDS,
} from "#platform/container-runtime/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "#platform/environment/index.js";
import { createLogger, provideLogger } from "#platform/logging/index.js";
import {
  createNodeProcessManager,
  runWithProcessManager,
} from "#platform/process/index.js";
import { readProcessTerminalStreams } from "#platform/terminal/index.js";
import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import { getE2eRuntime } from "./utils/runtime.js";
import { createSandbox, type SandboxInstance } from "./utils/sandbox.js";

let projectDir: string;

let sb: SandboxInstance;

beforeAll(async () => {
  projectDir = await createTempProject("persistence");
  await writeProjectFile(
    projectDir,
    ".sandbox/config.toml",
    'persist_paths = [{ path = "~/.e2e-state" }]\n',
  );
  sb = createSandbox({
    cwd: projectDir,
    env:
      getE2eRuntime() === "microsandbox"
        ? undefined
        : { XDG_DATA_HOME: `${projectDir}/data` },
  });
});

async function removeTestDisks() {
  const selected = getE2eRuntime();
  const configuredRuntime = RUNTIME_IDS.find((id) => id === selected);
  // The VM runner disposes its private store. Never run host-wide clean in a test.
  if (configuredRuntime === "microsandbox") return;
  const environment = readProcessEnvironment();
  const clock = createSystemClock();
  const manager = createNodeProcessManager({
    environment,
    clock,
    terminal: readProcessTerminalStreams(),
  });
  await runWithDependencies(
    [
      provideHostEnvironment(environment),
      provideClock(clock),
      provideLogger(createLogger(clock, console.error)),
    ],
    () =>
      runWithProcessManager(manager, async () => {
        const { runtime } = await createProductionRuntimeProvider(
          manager,
        ).resolve({
          configuredRuntime,
          options: DEFAULT_CONTAINER_RUNTIME_OPTIONS,
        });
        await runtime.storage.removeProjectDisks(projectDiskKey(projectDir));
      }),
  );
}

let usedDisk = false;

afterAll(async () => {
  await cleanupProject(projectDir, sb);
  if (usedDisk) await removeTestDisks();
});

describe("persistent paths", () => {
  test("preserves bind-mounted data across container recreation", async () => {
    const written = await sb.run(
      "sh",
      "-c",
      "mkdir -p ~/.e2e-state && printf persisted > ~/.e2e-state/value",
    );
    expect(written.exitCode).toBe(0);

    const stopped = await sb.stop();
    expect(stopped.exitCode).toBe(0);

    const restored = await sb.run("cat", "/home/sandbox/.e2e-state/value");
    expect(restored.exitCode).toBe(0);
    expect(restored.stdout.trim()).toBe("persisted");
  }, 120_000);

  test("keeps native links and executable permissions across recreation", async () => {
    await writeProjectFile(
      projectDir,
      ".sandbox/config.toml",
      'persist_paths = [{ path = "./.e2e-disk", storage = "disk" }]\n',
    );
    usedDisk = true;
    const written = await sb.run(
      "sh",
      "-ec",
      `
      cd ./.e2e-disk
      case "$(findmnt -n -o FSTYPE -M "$PWD")" in virtiofs|9p|fuse.*|"") exit 1 ;; esac
      mkdir a b
      printf '#!/bin/sh\\necho persisted\\n' > a/tool
      chmod 755 a/tool
      ln a/tool b/link
      ln -s ../a/tool b/symlink
    `,
    );
    expect(written.exitCode).toBe(0);
    const first = sb.start([
      "run",
      "--",
      "sh",
      "-ec",
      "touch /tmp/active-guest; echo disk-ready; while [ ! -f done ]; do sleep 0.1; done",
    ]);
    try {
      await first.waitForOutput("disk-ready");
      const second = await sb.run(
        "sh",
        "-ec",
        "test -f /tmp/active-guest && ./.e2e-disk/b/link",
      );
      expect(second.exitCode, second.stderr).toBe(0);
      expect(second.stdout.trim()).toBe("persisted");
    } finally {
      await writeProjectFile(projectDir, "done", "");
      const result = await first.result;
      expect(result.exitCode, result.stderr).toBe(0);
    }
    expect((await sb.stop()).exitCode).toBe(0);
    const restored = await sb.run(
      "sh",
      "-ec",
      `
      cd ./.e2e-disk
      test a/tool -ef b/link
      test -L b/symlink
      b/symlink
    `,
    );
    expect(restored.exitCode).toBe(0);
    expect(restored.stdout.trim()).toBe("persisted");
  }, 120_000);
});
