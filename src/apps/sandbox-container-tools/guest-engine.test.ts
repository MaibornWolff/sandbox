import { describe, expect, test } from "bun:test";
import {
  type ContainerToolsAppTest,
  setupContainerToolsAppTest,
} from "./__test__/index.js";

const command = "microsandbox-entrypoint";
const sessionVariables = {
  SANDBOX_GUEST_ROOT: "true",
  SANDBOX_CONTAINER_ENGINES: "docker-rootful,podman-rootful",
  DOCKER_HOST: "tcp://example.org:2375",
};

function operation(app: ContainerToolsAppTest, name: string) {
  if (name === "prepare") {
    app.processes.expectStart({ match: { command: "/usr/bin/sync" } }).exit();
  }
  return app.processes.expectStart({
    match: { command: "/usr/bin/env", name: `guest-engine-${name}` },
  });
}

function success(app: ContainerToolsAppTest, name: string) {
  const child = operation(app, name);
  child.exit();
  return child;
}

function docker(app: ContainerToolsAppTest) {
  const daemon = operation(app, "start-docker");
  daemon.exitOnSignal();
  const probe = operation(app, "probe-docker");
  probe.exitOnSignal();
  const cleanup = success(app, "cleanup-docker");
  return { daemon, probe, cleanup };
}

describe("Microsandbox guest engines", () => {
  const status = "/run/sb-supervisor.status";

  test("foreground init stays alive without clients and writes the signal status to the existing bind", async () => {
    await using app = await setupContainerToolsAppTest({
      variables: { SANDBOX_SUPERVISOR_STATUS: status },
    });
    app.files.write(status, "");
    success(app, "prepare");
    const execution = app.cli.run(command, "none");
    await app.entrypoint.waitForReady();
    await app.idle.advanceBy(10_000);
    expect(app.entrypoint.isReady()).toBe(true);
    expect(app.files.read(status)).toBe("");
    app.signals.send("SIGTERM");
    expect((await execution).exitCode).toBe(143);
    expect(app.files.read(status)).toBe("143");
  });

  test.each([undefined, "42"])(
    "rejects a missing or stale status file (%s)",
    async (value) => {
      await using app = await setupContainerToolsAppTest({
        variables: { SANDBOX_SUPERVISOR_STATUS: status },
      });
      if (value !== undefined) {
        app.files.write(status, value);
      }
      success(app, "prepare");
      const execution = app.cli.run(command, "none");
      await app.entrypoint.waitForReady();
      app.signals.send("SIGTERM");
      const result = await execution;
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        "Cannot report Microsandbox supervisor status",
      );
      if (value === undefined) {
        expect(app.files.exists(status)).toBe(false);
      } else {
        expect(app.files.read(status)).toBe(value);
      }
    },
  );

  test("reports a failed storage flush before foreground exit", async () => {
    await using app = await setupContainerToolsAppTest({
      variables: { SANDBOX_SUPERVISOR_STATUS: status },
    });
    app.files.write(status, "");
    app.processes
      .expectStart({ match: { name: "guest-engine-prepare" } })
      .exit();
    success(app, "probe-podman");
    success(app, "stop-podman");
    const sync = app.processes.expectStart({
      match: { command: "/usr/bin/sync" },
    });
    const execution = app.cli.run(command, "podman");
    await app.entrypoint.waitForReady();
    app.signals.send("SIGTERM");
    await sync.waitForStart();
    expect(app.files.read(status)).toBe("");
    sync.exit({ exitCode: 8, stderr: "disk error" });
    const result = await execution;
    expect(result.exitCode).toBe(8);
    expect(result.stderr).toContain("disk error");
    expect(app.files.read(status)).toBe("8");
  });

  test("detached init exits after idle grace even if the first client died before control setup", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const execution = app.cli.run(command, "none");
    await app.entrypoint.waitForReady();
    await app.idle.advanceBy(4_000);
    expect(app.entrypoint.isReady()).toBe(true);
    await app.idle.advanceBy(1_000);
    expect((await execution).exitCode).toBe(0);
    expect(app.settings.finalSyncRequests()).toBe(1);
  });

  test("keeps the surviving session and resets idle grace when a new one joins", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const execution = app.cli.run(command, "none");
    await app.entrypoint.waitForReady();
    app.sessions.givenActive(21);
    app.sessions.givenActive(22);
    await app.idle.advanceBy(1_000);
    app.sessions.end(21);
    await app.idle.advanceBy(7_000);
    expect(app.entrypoint.isReady()).toBe(true);
    app.sessions.end(22);
    await app.idle.advanceBy(4_000);
    app.sessions.givenActive(23);
    await app.idle.advanceBy(2_000);
    expect(app.settings.finalSyncRequests()).toBe(0);
    await app.idle.waitForTick();
    app.sessions.end(23);
    for (let tick = 0; tick < 6; tick++) {
      await app.idle.waitForTick();
      await app.idle.advanceToNextTick();
    }
    expect((await execution).exitCode).toBe(0);
    expect(app.settings.finalSyncRequests()).toBe(1);
  });

  for (const [variant, dockerMode, podman, guestRoot] of [
    ["docker", "rootless", false, false],
    ["none", undefined, false, false],
    ["none", undefined, false, true],
    ["podman", undefined, true, false],
    ["podman-rootful", undefined, true, true],
    ["docker-rootful", "rootful", false, true],
    ["docker-podman", "rootless", true, false],
    ["docker-rootful-podman", "rootful", true, true],
    ["docker-podman-rootful", "rootless", true, true],
    ["docker-rootful-podman-rootful", "rootful", true, true],
  ] as const) {
    test(`starts ${variant} with guest_root=${guestRoot} and stops only selected engines`, async () => {
      await using app = await setupContainerToolsAppTest({
        variables: sessionVariables,
      });
      const prepare = success(app, "prepare");
      const service = dockerMode ? docker(app) : undefined;
      const podmanProbe = podman ? operation(app, "probe-podman") : undefined;
      const podmanStop = podman ? success(app, "stop-podman") : undefined;
      const execution = app.cli.run(
        command,
        variant,
        ...(guestRoot ? ["--guest-root"] : []),
      );
      expect((await prepare.waitForStart()).args?.slice(-3)).toEqual([
        variant,
        "prepare",
        guestRoot ? "sudo" : "unprivileged",
      ]);
      if (service) {
        const start = await service.daemon.waitForStart();
        expect(start.args?.includes("/usr/sbin/gosu")).toBe(
          dockerMode === "rootless",
        );
        expect(start.args).not.toContain(sessionVariables.DOCKER_HOST);
        expect((await service.probe.waitForStart()).args).toContain(
          "HOME=/home/sandbox",
        );
        expect(app.entrypoint.isReady()).toBe(false);
        service.probe.exit();
      }
      if (podmanProbe) {
        const probe = await podmanProbe.waitForStart();
        expect(probe.args).toContain("HOME=/home/sandbox");
        expect(probe.args).toContain("/usr/sbin/gosu");
        expect(probe.args?.slice(-2)).toEqual([variant, "probe-podman"]);
        expect(app.entrypoint.isReady()).toBe(false);
        podmanProbe.exit();
      }
      await app.entrypoint.waitForReady();
      app.signals.send("SIGTERM");
      expect((await execution).exitCode).toBe(143);
      if (service) {
        expect(service.daemon.signals).toEqual(["SIGTERM"]);
        expect(service.cleanup.pid).toBeDefined();
      }
      if (podmanStop) {
        expect(podmanStop.pid).toBeDefined();
      }
      expect(app.children.pending()).toBe(0);
      expect(app.clock.pendingSleeps()).toBe(0);
    });
  }

  for (const variant of [
    "docker-rootful",
    "podman-rootful",
    "docker-podman-rootful",
    "docker-rootful-podman",
    "docker-rootful-podman-rootful",
  ]) {
    test(`session variables cannot grant ${variant}`, async () => {
      await using app = await setupContainerToolsAppTest({
        variables: sessionVariables,
      });
      const result = await app.cli.run(command, variant);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("guest_root = true");
      expect(app.processes.requests).toHaveLength(0);
    });
  }

  for (const variant of [
    "docker-docker-rootful",
    "podman-podman-rootful",
    "none-docker",
    "unexpected",
  ]) {
    test(`rejects invalid variant ${variant} before startup`, async () => {
      await using app = await setupContainerToolsAppTest();
      const result = await app.cli.run(command, variant, "--guest-root");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Unknown guest engine variant");
      expect(app.processes.requests).toHaveLength(0);
    });
  }

  test("reports a rootless daemon failure and cancels its pending probe without retrying as root", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const service = docker(app);
    const execution = app.cli.run(command, "docker");
    await service.probe.waitForStart();
    service.daemon.exit({ exitCode: 23, stderr: "newuidmap failed" });
    const result = await execution;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("code 23: newuidmap failed");
    expect(service.probe.signals).toEqual(["SIGTERM"]);
    expect(service.cleanup.pid).toBeDefined();
    expect(app.entrypoint.isReady()).toBe(false);
    expect(app.children.pending()).toBe(0);
  });

  test("bounds a hanging Docker readiness probe and stops its daemon", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const service = docker(app);
    const execution = app.cli.run(command, "docker");
    await service.probe.waitForStart();
    await app.clock.advanceBy(30_000);
    expect((await execution).stderr).toContain("probe-docker timed out");
    expect(service.probe.signals).toEqual(["SIGTERM"]);
    expect(service.daemon.signals).toEqual(["SIGTERM"]);
    expect(app.children.pending()).toBe(0);
  });

  test("stops a ready daemon when its second engine fails before hooks", async () => {
    await using app = await setupContainerToolsAppTest({
      variables: {
        SANDBOX_HOOK_BOOT: JSON.stringify({
          version: 1,
          projectRoot: "/work/project",
          hooks: [
            {
              event: "container.start",
              command: ["./script"],
              wait: true,
              onError: "fail",
            },
          ],
        }),
      },
    });
    success(app, "prepare");
    const service = docker(app);
    service.probe.exit();
    operation(app, "probe-podman").exit({
      exitCode: 125,
      stderr: "overlay mount failed",
    });
    const result = await app.cli.run(command, "docker-podman");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("overlay mount failed");
    expect(
      app.processes.requests.some((request) =>
        request.args?.includes("__run-hook"),
      ),
    ).toBe(false);
    expect(service.daemon.signals).toEqual(["SIGTERM"]);
    expect(service.cleanup.pid).toBeDefined();
    expect(app.children.pending()).toBe(0);
  });

  test("closes readiness when Docker exits after startup", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const service = docker(app);
    service.probe.exit();
    const execution = app.cli.run(command, "docker");
    await app.entrypoint.waitForReady();
    service.daemon.exit({ exitCode: 7, stderr: "daemon lost storage" });
    expect((await execution).stderr).toContain("daemon lost storage");
    expect(app.entrypoint.isReady()).toBe(false);
    expect(service.cleanup.pid).toBeDefined();
  });

  test("interrupts startup while waiting for Docker", async () => {
    await using app = await setupContainerToolsAppTest();
    success(app, "prepare");
    const service = docker(app);
    const execution = app.cli.run(command, "docker");
    await service.probe.waitForStart();
    app.signals.send("SIGTERM");
    expect((await execution).exitCode).toBe(143);
    expect(service.probe.signals).toEqual(["SIGTERM"]);
    expect(service.daemon.signals).toEqual(["SIGTERM"]);
    expect(service.cleanup.pid).toBeDefined();
    expect(app.children.pending()).toBe(0);
  });

  test("reports disk preparation errors before starting an engine", async () => {
    await using app = await setupContainerToolsAppTest();
    operation(app, "prepare").exit({
      exitCode: 1,
      stderr: "Expected a writable ext4 engine disk",
    });
    const result = await app.cli.run(command, "docker");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("writable ext4 engine disk");
    expect(app.files.exists("/run/sandbox/start-failed")).toBe(true);
    expect(app.entrypoint.isReady()).toBe(false);
  });
});
