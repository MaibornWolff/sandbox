import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cleanupProject,
  createTempProject,
  writeProjectFile,
} from "./utils/project.js";
import { getE2eRuntime } from "./utils/runtime.js";
import {
  assertSandboxSuccess,
  createSandbox,
  type SandboxInstance,
} from "./utils/sandbox.js";

const vm = getE2eRuntime() === "microsandbox";

let projectDir: string;

let sb: SandboxInstance;

function hostname(output: string): string {
  const value = output.trim().split("\n").at(-1);
  if (!value)
    throw new Error(`Missing container hostname in output: ${output}`);
  return value;
}

function sessionFirewallRules(output: string): string[] {
  return output
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("-A OUTPUT ") && line.includes("sandbox-host-bridge-"),
    );
}

async function waitForStatus(
  predicate: (output: string) => boolean,
  failureMessage: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  let latestStatus:
    | { exitCode: number; stdout: string; stderr: string }
    | undefined;
  while (Date.now() < deadline) {
    const status = await sb.exec(["status"]);
    latestStatus = status;
    if (status.exitCode === 0 && predicate(status.stdout)) return;
    await Bun.sleep(250);
  }
  throw new Error(
    `${failureMessage}\nLatest sandbox status (exit code ${latestStatus?.exitCode ?? "unavailable"}):\nstdout:\n${latestStatus?.stdout ?? ""}\nstderr:\n${latestStatus?.stderr ?? ""}`,
  );
}

async function waitForNoActiveContainers(): Promise<void> {
  await waitForStatus(
    (output) => output.includes("No active containers"),
    "Timed out waiting for the idle container to stop",
  );
}

beforeAll(async () => {
  projectDir = await createTempProject("pid1-lifecycle");
  await writeProjectFile(
    projectDir,
    ".sandbox/docker/Dockerfile",
    "FROM sandbox-base:latest\nENV SANDBOX_IDLE_TIMEOUT_SECONDS=2\n",
  );
  sb = createSandbox({ cwd: projectDir, timeoutSeconds: 45 });
  if (vm) {
    assertSandboxSuccess(await sb.build());
  }
});

afterAll(async () => {
  await cleanupProject(projectDir, sb);
});

describe("container PID 1 lifecycle", () => {
  test("tracks concurrent and short sessions until final idle shutdown", async () => {
    const longSession = sb.start([
      "run",
      "--",
      "sh",
      "-c",
      "touch /tmp/pid1-session-marker; printf 'session-active\\n'; hostname; while [ ! -f /tmp/pid1-session-done ]; do sleep 0.05; done",
    ]);
    await longSession.waitForOutput("session-active");
    const activeSession = async () => {
      if (!vm) {
        const logs = await sb.networkLogs("--raw");
        assertSandboxSuccess(logs);
        return sessionFirewallRules(logs.stdout);
      }
      const status = await sb.exec(["status", "--json"]);
      assertSandboxSuccess(status);
      const { containers } = JSON.parse(status.stdout);
      expect(containers).toHaveLength(1);
      return containers[0].sessions;
    };
    const original = await activeSession();
    expect(original).toHaveLength(1);

    const shortSession = await sb.run(
      "sh",
      "-c",
      "test -f /tmp/pid1-session-marker && hostname",
    );
    expect(shortSession.exitCode).toBe(0);
    expect(await activeSession()).toEqual(original);

    expect((await sb.run("touch", "/tmp/pid1-session-done")).exitCode).toBe(0);
    const longResult = await longSession.result;
    expect(longResult.exitCode).toBe(0);
    expect(hostname(shortSession.stdout)).toBe(hostname(longResult.stdout));

    await waitForNoActiveContainers();
    const afterIdle = await sb.run(
      "sh",
      "-c",
      "test ! -e /tmp/pid1-session-marker",
    );
    expect(afterIdle.exitCode).toBe(0);
  }, 120_000);

  test("reaps an orphaned child after its session exits", async () => {
    const parent = sb.start([
      "run",
      "--",
      "sh",
      "-c",
      `set -eu
      (while [ ! -f orphan-child-release ]; do sleep 0.05; done) </dev/null >/dev/null 2>&1 &
      echo $! > /tmp/sandbox-orphan.pid
      printf 'parent-active\\n'
      while [ ! -f orphan-parent-release ]; do sleep 0.05; done`,
    ]);
    await parent.waitForOutput("parent-active");
    const observer = sb.start([
      "run",
      "--",
      "sh",
      "-c",
      `set -eu
      printf 'observer-active\\n'
      while [ ! -f orphan-parent-complete ]; do sleep 0.05; done
      pid="$(cat /tmp/sandbox-orphan.pid)"
      test -e "/proc/$pid"
      touch orphan-child-release
      i=0
      while [ -e "/proc/$pid" ]; do i=$((i + 1)); test "$i" -lt 200; sleep 0.05; done
      printf 'orphan-reaped\\n'`,
    ]);
    await observer.waitForOutput("observer-active");
    await writeProjectFile(projectDir, "orphan-parent-release", "ready");
    const parentResult = await parent.result;
    expect(parentResult.exitCode, parentResult.stderr).toBe(0);
    await writeProjectFile(projectDir, "orphan-parent-complete", "ready");
    const reaped = await observer.result;
    expect(reaped.exitCode, reaped.stderr).toBe(0);
    expect(reaped.stdout).toContain("orphan-reaped");
  });

  test("forwards sandbox stop to an active container session", async () => {
    const session = sb.start([
      "run",
      "--",
      "sh",
      "-c",
      "printf 'session-active\\n'; exec sleep 30",
    ]);
    await session.waitForOutput("session-active");
    const stopped = await sb.stop();
    const sessionResult = await session.result;

    expect(stopped.exitCode).toBe(0);
    expect(sessionResult.exitCode, sessionResult.stderr).toBe(143);
    expect(sessionResult.stderr).not.toContain("suppressed during disposal");
  }, 60_000);
});
