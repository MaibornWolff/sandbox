import { describe, expect, test } from "bun:test";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  createHostEnvironment,
  provideHostEnvironment,
} from "#platform/environment/index.js";
import { createLogger, provideLogger } from "#platform/logging/index.js";
import { ExecError } from "#platform/process/index.js";
import { createStatefulRuntimeCommandExecutor } from "../__test__/index.js";
import type { ImageBuildSpec } from "../image-contract.js";
import { createDockerImageOperations } from "./images.js";

function imageJson(options: {
  readonly id: string;
  readonly references?: readonly string[] | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly size?: number;
}): string {
  return JSON.stringify([
    {
      Id: options.id,
      RepoTags: options.references ?? null,
      Size: options.size ?? 0,
      Config: { Labels: options.labels ?? null },
    },
  ]);
}

function absenceCommand(binary: "docker" | "podman", reference: string) {
  return {
    command: binary,
    args:
      binary === "podman"
        ? ["image", "exists", reference]
        : [
            "image",
            "ls",
            "--all",
            "--digests",
            "--no-trunc",
            "--format",
            "{{json .}}",
          ],
  };
}

function givenImageAbsence(
  commands: ReturnType<typeof createStatefulRuntimeCommandExecutor>,
  binary: "docker" | "podman",
  reference: string,
): void {
  const command = absenceCommand(binary, reference);
  if (binary === "podman") {
    commands.givenFailure(command, new ExecError("", 1));
  } else {
    commands.givenOutput(command, "");
  }
}

function buildSpec(): ImageBuildSpec {
  return {
    contextDirectory: "/tmp/context",
    dockerfilePath: "/tmp/context/Dockerfile",
    tag: "sandbox-base:latest",
    buildArguments: { HOST_UID: "1000" },
    labels: { "sandbox.managed": "true" },
    secrets: [{ id: "GITHUB_TOKEN", environmentVariable: "GITHUB_TOKEN" }],
    cachePolicy: "bypass",
    output: "silent",
  };
}

async function runWithLogger<T>(callback: () => Promise<T>): Promise<{
  readonly result: T;
  readonly output: string;
}> {
  const messages: string[] = [];
  const result = await runWithDependencies(
    [
      provideHostEnvironment(
        createHostEnvironment({
          currentWorkingDirectory: "/project",
          homeDirectory: "/home/test",
          variables: { GITHUB_TOKEN: "ghp_secret" },
          platform: "linux",
          interactive: false,
        }),
      ),
      provideLogger(
        createLogger(
          { now: () => 0, sleep: () => Promise.resolve() },
          (message) => messages.push(message),
          { verbose: true },
        ),
      ),
    ],
    callback,
  );
  return { result, output: messages.join("\n") };
}

const runtimes = [
  {
    name: "Docker",
    binary: "docker",
    loadArgs: ["--load"],
    buildEnvironment: { DOCKER_BUILDKIT: "1" },
  },
  { name: "Podman", binary: "podman", loadArgs: [], buildEnvironment: {} },
] as const;

for (const runtimeCase of runtimes) {
  const images = (
    executor: Parameters<typeof createDockerImageOperations>[1],
  ) => createDockerImageOperations(runtimeCase.binary, executor);
  describe(`${runtimeCase.name} image operations`, () => {
    test("returns complete image inspection data", async () => {
      const commands = createStatefulRuntimeCommandExecutor();
      commands.givenOutput(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "sha256:managed"],
        },
        imageJson({
          id: "sha256:managed",
          references: [],
          labels: { "sandbox.managed": "true", other: "value" },
          size: 1_500,
        }),
      );
      const service = images(commands.executor);

      await expect(service.inspect("sha256:managed")).resolves.toEqual({
        id: "sha256:managed",
        references: [],
        labels: { "sandbox.managed": "true", other: "value" },
        sizeBytes: 1_500,
      });
      expect(commands.events()).toHaveLength(1);
    });

    test("returns null only for a missing image", async () => {
      const missing = createStatefulRuntimeCommandExecutor();
      missing.givenFailure(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "missing"],
        },
        new ExecError("image lookup failed", 125, {
          stderr: "Error: sandbox-base:latest: image not known",
        }),
      );
      givenImageAbsence(missing, runtimeCase.binary, "missing");
      await expect(
        images(missing.executor).inspect("missing"),
      ).resolves.toBeNull();

      const unavailable = createStatefulRuntimeCommandExecutor();
      const failure = new ExecError("daemon unavailable", 125, {
        stderr: "daemon unavailable",
      });
      unavailable.givenFailure(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "image"],
        },
        failure,
      );
      unavailable.givenFailure(
        absenceCommand(runtimeCase.binary, "image"),
        failure,
      );
      await expect(images(unavailable.executor).inspect("image")).rejects.toBe(
        failure,
      );

      const malformed = createStatefulRuntimeCommandExecutor();
      malformed.givenOutput(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "image"],
        },
        "not-json",
      );
      await expect(images(malformed.executor).inspect("image")).rejects.toThrow(
        "invalid image inspection JSON",
      );
    });

    test("preserves inspection errors for an image confirmed present", async () => {
      const commands = createStatefulRuntimeCommandExecutor();
      const failure = new ExecError("permission denied: image not found", 125);
      commands.givenFailure(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "image:latest"],
        },
        failure,
      );
      commands.givenOutput(
        absenceCommand(runtimeCase.binary, "image:latest"),
        runtimeCase.binary === "podman"
          ? ""
          : JSON.stringify({
              ID: "sha256:abcd",
              Repository: "image",
              Tag: "latest",
              Digest: "<none>",
            }),
      );
      await expect(
        images(commands.executor).inspect("image:latest"),
      ).rejects.toBe(failure);
    });

    test("builds with typed policy and adapter-owned secret transport", async () => {
      const commands = createStatefulRuntimeCommandExecutor();
      const spec = buildSpec();
      const buildArgs = [
        "build",
        ...runtimeCase.loadArgs,
        "--no-cache",
        "--build-arg",
        "HOST_UID=1000",
        "--secret",
        "id=GITHUB_TOKEN,env=GITHUB_TOKEN",
        "--label",
        "sandbox.managed=true",
        "-t",
        spec.tag,
        "-f",
        spec.dockerfilePath,
        spec.contextDirectory,
      ];
      commands.givenOutput(
        { command: runtimeCase.binary, args: buildArgs },
        "",
      );
      commands.givenOutput(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", spec.tag],
        },
        imageJson({
          id: "sha256:built",
          references: [spec.tag],
          labels: spec.labels,
        }),
      );
      const service = images(commands.executor);

      const { result, output } = await runWithLogger(() => service.build(spec));

      expect(result.id).toBe("sha256:built");
      expect(commands.events()[0]?.options).toEqual({
        env: runtimeCase.buildEnvironment,
        interactive: false,
      });
      expect(buildArgs).not.toContain("ghp_secret");
      expect(output).not.toContain("ghp_secret");
    });

    test("preserves the child exit code when a build fails", async () => {
      const commands = createStatefulRuntimeCommandExecutor();
      const spec = buildSpec();
      const failure = new ExecError("build failed", 37);
      commands.givenFailure(
        {
          command: runtimeCase.binary,
          args: [
            "build",
            ...runtimeCase.loadArgs,
            "--no-cache",
            "--build-arg",
            "HOST_UID=1000",
            "--secret",
            "id=GITHUB_TOKEN,env=GITHUB_TOKEN",
            "--label",
            "sandbox.managed=true",
            "-t",
            spec.tag,
            "-f",
            spec.dockerfilePath,
            spec.contextDirectory,
          ],
        },
        failure,
      );

      await expect(
        runWithLogger(() => images(commands.executor).build(spec)),
      ).rejects.toBe(failure);
      expect(failure.exitCode).toBe(37);
    });

    test("removes only untagged, managed, unused candidates", async () => {
      const commands = createStatefulRuntimeCommandExecutor();
      const candidates = ["missing", "unmanaged", "tagged", "used", "remove"];
      commands.givenFailure(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "missing"],
        },
        new ExecError("No such image", 1, { stderr: "No such image" }),
      );
      givenImageAbsence(commands, runtimeCase.binary, "missing");
      for (const candidate of candidates.slice(1)) {
        commands.givenOutput(
          {
            command: runtimeCase.binary,
            args: ["image", "inspect", candidate],
          },
          imageJson({
            id: candidate,
            references: candidate === "tagged" ? ["active:latest"] : [],
            labels:
              candidate === "unmanaged" ? {} : { "sandbox.managed": "true" },
            size: candidate === "remove" ? 2_500 : 100,
          }),
        );
      }
      commands.givenOutput(
        {
          command: runtimeCase.binary,
          args: [
            "ps",
            "-a",
            "--filter",
            "ancestor=used",
            "--format",
            "{{.ID}}",
          ],
        },
        "container-1\n",
      );
      commands.givenOutput(
        {
          command: runtimeCase.binary,
          args: [
            "ps",
            "-a",
            "--filter",
            "ancestor=remove",
            "--format",
            "{{.ID}}",
          ],
        },
        "",
      );
      commands.givenOutput(
        { command: runtimeCase.binary, args: ["rmi", "remove"] },
        "",
      );

      await expect(
        images(commands.executor).removeUnused({
          candidates,
          managedLabel: { key: "sandbox.managed", value: "true" },
        }),
      ).resolves.toEqual({
        removed: [{ id: "remove", estimatedReclaimedBytes: 2_500 }],
        skipped: [
          { id: "missing", reason: "missing" },
          { id: "unmanaged", reason: "unmanaged" },
          { id: "tagged", reason: "tagged" },
          { id: "used", reason: "in-use" },
        ],
        estimatedReclaimedBytes: 2_500,
      });
      expect(
        commands.events().some((event) => event.args.includes("prune")),
      ).toBe(false);
    });

    test("preserves uncertain usage and removal failures", async () => {
      const inspection = imageJson({
        id: "candidate",
        references: [],
        labels: { "sandbox.managed": "true" },
      });
      const usageFailure = createStatefulRuntimeCommandExecutor();
      usageFailure.givenOutput(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "candidate"],
        },
        inspection,
      );
      const unavailable = new ExecError("runtime unavailable", 125);
      usageFailure.givenFailure(
        {
          command: runtimeCase.binary,
          args: [
            "ps",
            "-a",
            "--filter",
            "ancestor=candidate",
            "--format",
            "{{.ID}}",
          ],
        },
        unavailable,
      );
      await expect(
        images(usageFailure.executor).removeUnused({
          candidates: ["candidate"],
          managedLabel: { key: "sandbox.managed", value: "true" },
        }),
      ).rejects.toBe(unavailable);

      const removalFailure = createStatefulRuntimeCommandExecutor();
      removalFailure.givenOutput(
        {
          command: runtimeCase.binary,
          args: ["image", "inspect", "candidate"],
        },
        inspection,
      );
      removalFailure.givenOutput(
        {
          command: runtimeCase.binary,
          args: [
            "ps",
            "-a",
            "--filter",
            "ancestor=candidate",
            "--format",
            "{{.ID}}",
          ],
        },
        "",
      );
      const conflict = new ExecError("image became tagged", 1);
      removalFailure.givenFailure(
        { command: runtimeCase.binary, args: ["rmi", "candidate"] },
        conflict,
      );
      await expect(
        images(removalFailure.executor).removeUnused({
          candidates: ["candidate"],
          managedLabel: { key: "sandbox.managed", value: "true" },
        }),
      ).rejects.toBe(conflict);
    });
  });
}

describe("Docker image inventory fallback", () => {
  test.each([
    ["not-json", "invalid image list JSON"],
    ["null", "invalid image list data"],
    ["{}", "missing identity or reference data"],
  ])(
    "does not treat an invalid list as absence: %s",
    async (output, message) => {
      const commands = createStatefulRuntimeCommandExecutor();
      commands.givenFailure(
        { command: "docker", args: ["image", "inspect", "missing"] },
        new ExecError("lookup failed", 1),
      );
      commands.givenOutput(absenceCommand("docker", "missing"), output);
      const images = createDockerImageOperations("docker", commands.executor);
      await expect(images.inspect("missing")).rejects.toThrow(message);
    },
  );

  test("matches repository digests and untagged full identities in JSON lines", async () => {
    const commands = createStatefulRuntimeCommandExecutor();
    const id = `sha256:${"a".repeat(64)}`;
    const digest = `sha256:${"b".repeat(64)}`;
    const failure = new ExecError("inspection denied", 1);
    commands.givenOutput(
      absenceCommand("docker", id),
      [
        JSON.stringify({
          ID: id,
          Repository: "<none>",
          Tag: "<none>",
          Digest: "<none>",
        }),
        JSON.stringify({
          ID: "sha256:other",
          Repository: "alpine",
          Tag: "latest",
          Digest: digest,
        }),
      ].join("\r\n"),
    );
    const images = createDockerImageOperations("docker", commands.executor);
    for (const reference of [id, `alpine@${digest}`]) {
      commands.givenFailure(
        { command: "docker", args: ["image", "inspect", reference] },
        failure,
      );
      await expect(images.inspect(reference)).rejects.toBe(failure);
    }
  });
});
