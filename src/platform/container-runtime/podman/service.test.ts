import { describe, expect, test } from "bun:test";
import { ExecError } from "#platform/process/index.js";
import { createStatefulRuntimeCommandExecutor } from "../__test__/index.js";
import { createPodmanService } from "./service.js";

describe("PodmanService", () => {
  test("returns Podman-owned normalized host readiness", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    commands.givenOutput(
      { command: "podman", args: ["--version"] },
      "podman version 5.0.0\n",
    );
    commands.givenOutput(
      { command: "podman", args: ["info"] },
      "host: fixture\n",
    );
    const service = createPodmanService(commands.executor);

    await expect(service.ensureHostReady()).resolves.toEqual({
      version: "podman version 5.0.0",
      hostAccessName: "host.containers.internal",
      memory: { bytes: null, scope: "unknown" },
    });
  });

  test("reports Podman-owned recovery instructions", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    commands.givenOutput(
      { command: "podman", args: ["--version"] },
      "podman version 5.0.0\n",
    );
    commands.givenFailure(
      { command: "podman", args: ["info"] },
      new Error("machine stopped"),
    );
    const service = createPodmanService(commands.executor);

    await expect(service.ensureHostReady()).rejects.toThrow(
      /Podman is not running[\s\S]*podman machine start/,
    );
    expect(service.getDiskSpaceAdvice()).toContain("podman system prune");
  });

  test("keeps Podman state alternatives in Podman-owned code", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    for (const state of ["exited", "stopped"]) {
      commands.givenOutput(
        {
          command: "podman",
          args: [
            "ps",
            "-a",
            "--filter",
            `status=${state}`,
            "--format",
            "{{.ID}}",
          ],
        },
        "",
      );
    }
    const service = createPodmanService(commands.executor);
    await service.instances.list({ all: true, states: ["exited"] });
    expect(commands.events()).toHaveLength(2);
  });

  test("lists all containers when Podman limits concurrent connections", async () => {
    const ids = Array.from({ length: 14 }, (_, index) => `container-${index}`);
    let connections = 0;
    const service = createPodmanService(async (_command, args) => {
      if (args?.[0] === "ps") return ids.join("\n");
      const [command, id] = args ?? [];
      if (command !== "inspect" || !id) throw new Error("Expected inspect");
      const accepted = ++connections <= 10;
      try {
        await Promise.resolve();
        if (!accepted) throw new Error("SSH handshake failed");
        return JSON.stringify([
          { Id: id, Image: "sha256:image", Config: { Image: "sandbox" } },
        ]);
      } finally {
        connections--;
      }
    });

    const containers = await service.instances.list({ states: ["running"] });
    expect(containers.map(({ id }) => id)).toEqual(ids);
  });

  test("uses Podman volume commands through the grouped adapter", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    commands.givenFailure(
      { command: "podman", args: ["volume", "inspect", "cache"] },
      new ExecError("missing", 1, { stderr: "no such volume" }),
    );
    commands.givenOutput(
      { command: "podman", args: ["volume", "create", "cache"] },
      "cache\n",
    );
    const service = createPodmanService(commands.executor);
    await service.storage.ensure({ key: "cache", scope: "global" });
    expect(commands.events()).toEqual([
      { command: "podman", args: ["volume", "inspect", "cache"] },
      { command: "podman", args: ["volume", "create", "cache"] },
    ]);
  });
});
