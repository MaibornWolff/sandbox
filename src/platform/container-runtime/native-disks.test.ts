import { describe, expect, test } from "bun:test";
import { ExecError } from "#platform/process/index.js";
import { runWithTestLogger } from "#test/host-test-scope.js";
import { createStatefulRuntimeCommandExecutor } from "./__test__/index.js";
import { createAppleContainerOperations } from "./apple/containers.js";
import { AppleContainerService } from "./apple/service.js";
import { resolveAppleMountSource } from "./apple/volumes.js";
import type { ContainerSpec } from "./container-contract.js";
import { createDockerContainerOperations } from "./docker/containers.js";
import { createDockerService } from "./docker/service.js";
import type { RuntimeExecutor } from "./executor.js";
import { createPodmanService } from "./podman/service.js";

const project = "a".repeat(64);

const spec = {
  key: "b".repeat(64),
  scope: "project",
  disk: { project },
} as const;

const name = `sandbox.disk.project.${spec.key}`;

const globalName = `sandbox.disk.global.${spec.key}`;

const projectLabel = `sandbox.disk.project=${project}`;

function appleDisk(id: string, owner: string) {
  return {
    id,
    configuration: {
      format: "ext4",
      labels: { "sandbox.disk.project": owner },
    },
  };
}

function createRuntime(
  command: "container" | "docker" | "podman",
  exec: RuntimeExecutor,
) {
  if (command === "container") return new AppleContainerService(exec);
  return command === "docker"
    ? createDockerService(exec)
    : createPodmanService(exec);
}

describe("native persistent disk lifecycle", () => {
  test.each(["docker", "podman", "container"] as const)(
    "%s labels new project disks and reuses them without recreating storage",
    async (command) => {
      const commands = createStatefulRuntimeCommandExecutor();
      const runtime = createRuntime(command, commands.executor);
      const inspect = { command, args: ["volume", "inspect", name] };
      const create = {
        command,
        args: ["volume", "create", "--label", projectLabel, name],
      };
      commands.givenFailure(
        inspect,
        new ExecError(
          command === "container"
            ? `volume not found: ${name}`
            : `No such volume: ${name}`,
          1,
        ),
      );
      commands.givenOutput(create, name);
      expect(await runtime.storage.ensure(spec)).toEqual({ id: name });
      const inspection = (owner: string) =>
        JSON.stringify([
          command === "container"
            ? appleDisk(name, owner)
            : { Name: name, Labels: { "sandbox.disk.project": owner } },
        ]);
      commands.givenOutput(inspect, inspection(project));
      expect(await runtime.storage.ensure(spec)).toEqual({ id: name });
      expect(commands.events()).toEqual([inspect, create, inspect]);
      commands.givenOutput(inspect, inspection("other"));
      await expect(runtime.storage.ensure(spec)).rejects.toThrow(
        "different project",
      );
    },
  );

  test.each(["docker", "podman", "container"] as const)(
    "%s removes obsolete project disks by label without deleting global or legacy names",
    async (command) => {
      const commands = createStatefulRuntimeCommandExecutor();
      const runtime = createRuntime(command, commands.executor);
      const removed = `sandbox.disk.project.${"c".repeat(64)}`;
      const candidates = [
        name,
        removed,
        globalName,
        "sandbox-cache",
        "sandbox.disk.project.invalid",
      ];
      const apple = command === "container";
      const list = {
        command,
        args: apple
          ? ["volume", "list", "--format", "json"]
          : ["volume", "ls", "--quiet", "--filter", `label=${projectLabel}`],
      };
      commands.givenOutput(
        list,
        apple
          ? JSON.stringify([
              ...candidates.map((id) => appleDisk(id, project)),
              appleDisk(`sandbox.disk.project.${"d".repeat(64)}`, "other"),
            ])
          : candidates.join("\r\n"),
      );
      const removals = [name, removed].map((id) => ({
        command,
        args: ["volume", apple ? "delete" : "rm", id],
      }));
      for (const removal of removals) commands.givenOutput(removal, "");
      await runtime.storage.removeProjectDisks(project);
      expect(commands.events()).toEqual([list, ...removals]);
    },
  );

  test("sets an explicit Apple disk size only at creation and never resizes existing data", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    const { storage } = new AppleContainerService(commands.executor);
    const inspect = {
      command: "container",
      args: ["volume", "inspect", globalName],
    };
    const create = {
      command: "container",
      args: ["volume", "create", "-s", "8388608", globalName],
    };
    commands.givenFailure(
      inspect,
      new ExecError(`volume not found: ${globalName}`, 1),
    );
    commands.givenOutput(create, globalName);
    const sized = (bytes: number) =>
      storage.ensure({
        key: spec.key,
        scope: "global",
        disk: { bytes },
      });
    expect(await sized(8 * 1024 ** 2)).toEqual({ id: globalName });
    commands.givenOutput(
      inspect,
      JSON.stringify([
        {
          id: globalName,
          configuration: { format: "ext4", labels: {}, sizeInBytes: 8388608 },
        },
      ]),
    );
    expect(await sized(16 * 1024 ** 2)).toEqual({ id: globalName });
    expect(commands.events()).toEqual([inspect, create, inspect]);
  });

  test("rejects unexpected Apple volume backing instead of using a host directory", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    commands.givenOutput(
      { command: "container", args: ["volume", "inspect", name] },
      JSON.stringify([{ id: name, configuration: { format: "virtiofs" } }]),
    );
    await expect(
      new AppleContainerService(commands.executor).storage.ensure(spec),
    ).rejects.toThrow("native ext4 volume");
  });
});

const launch: ContainerSpec = {
  name: "sandbox-project",
  image: "sandbox-project:latest",
  labels: {},
  environment: {},
  mounts: [
    { type: "bind", sourcePath: "/host", targetPath: "/work", readOnly: false },
    {
      type: "volume",
      volumeName: name,
      targetPath: "/work/node_modules",
      readOnly: false,
    },
    {
      type: "volume",
      volumeName: globalName,
      targetPath: "/opt/shared tools",
      readOnly: false,
    },
  ],
  ports: [],
  init: false,
  removeOnExit: true,
  resources: {},
  security: { capabilities: [], dockerInDocker: false },
};

function appleContainers(exec: RuntimeExecutor) {
  return createAppleContainerOperations({
    exec,
    getVolumeRoot: () => "/unused",
    resolveMountSource: (mount) => resolveAppleMountSource("/unused", mount),
    networking: {
      async prepareBuild() {},
      async prepareRun() {
        return {
          networkName: "default",
          environment: {},
          async [Symbol.asyncDispose]() {},
        };
      },
    },
  });
}

describe("native persistent disk mounts", () => {
  test.each(["docker", "podman", "container"] as const)(
    "%s mounts empty disks directly without an initialization container",
    async (binaryName) => {
      const calls: (readonly string[])[] = [];
      const exec: RuntimeExecutor = async (command, args = []) => {
        expect(command).toBe(binaryName);
        calls.push(args);
        return launch.name;
      };
      const apple = binaryName === "container";
      const operations = apple
        ? appleContainers(exec)
        : createDockerContainerOperations({ binaryName, exec });
      await runWithTestLogger(() => operations.startDetached(launch));
      expect(calls.map(([command]) => command)).toEqual(
        apple ? ["create", "start"] : ["run"],
      );
      const [workspace] = calls;
      const mode = apple ? "rw" : "rw,nocopy";
      expect(workspace).toContain(`${name}:/work/node_modules:${mode}`);
      expect(workspace).toContain(`${globalName}:/opt/shared tools:${mode}`);
      expect(workspace).toContain("/host:/work:rw");
    },
  );

  test.each(["create", "start"])(
    "explains exclusive Apple disk use on %s and cleans up created containers",
    async (step) => {
      const calls: string[] = [];
      const operations = appleContainers(async (_command, args = []) => {
        calls.push(args[0] ?? "");
        if (args[0] === step)
          throw new ExecError("volume is currently in use", 1);
        return launch.name;
      });
      await expect(
        runWithTestLogger(() => operations.startDetached(launch)),
      ).rejects.toThrow("Stop the other container");
      expect(calls).toEqual(
        step === "create" ? ["create"] : ["create", "start", "delete"],
      );
    },
  );
});
