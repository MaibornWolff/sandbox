import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createTestClock } from "#platform/clock/__test__/index.js";
import { provideClock } from "#platform/clock/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import { ExecError } from "#platform/process/index.js";
import {
  runInHostTestScope,
  runWithTestLogger,
} from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import type { RuntimeExecutor } from "../executor.js";
import {
  DEFAULT_CONTAINER_RUNTIME_OPTIONS,
  type MicrosandboxOptions,
} from "../runtime-options.js";
import type { SandboxImageBuildRequest } from "../sandbox-contract.js";
import { createMicrosandboxImages } from "./images.js";
import { selectBuilder } from "./local-builder.js";

const defaults = DEFAULT_CONTAINER_RUNTIME_OPTIONS.microsandbox;
const id = `sha256:${"a".repeat(64)}`;
const manifest = `sha256:${"b".repeat(64)}`;
function layer(tag: string): SandboxImageBuildRequest {
  return {
    contextDirectory: "/context",
    dockerfilePath: "/context/Dockerfile",
    tag,
    buildArguments: {},
    labels: { "dockerfile.hash": tag, "sandbox.managed": "true" },
    cachePolicy: "use",
    output: "silent",
    secrets: [],
  };
}
const layers = [layer("base"), layer("user"), layer("final")];

function fixture(
  builder: MicrosandboxOptions["builder"],
  failure?: string,
  imageBytes = 32,
  onSave?: () => Promise<void>,
) {
  const commands: string[] = [];
  const tags = new Map<string, SandboxImageBuildRequest>();
  const imported = new Map<string, string>();
  let archive = "";
  let available = 20 * 1024 ** 3;
  let saved = "";
  let loads = 0;
  const exec: RuntimeExecutor = async (engine, args = []) => {
    commands.push(`${engine} ${args.join(" ")}`);
    if (args[0] === "context") return "unix:///local/docker.sock";
    const [command, action, reference] = args.slice(
      engine === "docker" ? 2 : 1,
    );
    const last = args.at(-1) ?? "";
    if (command === "info") return "ready";
    if (command === "image" && action === "ls") return "";
    if (command === "image" && (action === "inspect" || action === "exists")) {
      const image = tags.get(`${engine}:${reference}`);
      if (!image) {
        throw new ExecError("missing", 1);
      }
      return JSON.stringify([
        {
          Id: id,
          Size: imageBytes,
          Architecture:
            failure === "wrong-platform" && engine === "podman"
              ? "incompatible"
              : transfer.architecture,
          Os: "linux",
          Config: { Labels: image.labels },
        },
      ]);
    }
    if (command === "build") {
      if (failure === "build") {
        throw new ExecError("build failed", 77);
      }
      const tag = args[args.indexOf("-t") + 1] ?? "";
      tags.set(`${engine}:${tag}`, layer(tag));
    } else if (command === "tag") {
      expect(action).toBe(id);
      tags.set(`${engine}:${last}`, layer("final"));
    } else if (command === "save") {
      await onSave?.();
      saved = last;
      archive = args[args.indexOf("--output") + 1] ?? "";
      writeFileSync(archive, saved);
      if (failure === "export") {
        throw new ExecError("export failed", 19);
      }
      if (failure === "cancel") {
        throw new DOMException("cancel failed", "AbortError");
      }
    } else if (command === "rmi") {
      tags.delete(`${engine}:${last}`);
    } else {
      throw new Error(`Unexpected command ${args.join(" ")}`);
    }
    return "";
  };
  const store = {
    async list() {
      return [...imported].map(([reference, manifestDigest]) => ({
        reference,
        manifestDigest,
      }));
    },
    async load(file: string) {
      loads++;
      expect(readFileSync(file, "utf8")).toBe(saved);
      expect(statSync(path.dirname(file)).mode & 0o077).toBe(0);
      if (failure === "import") {
        throw new Error("import failed");
      }
      imported.set(saved, manifest);
      return [{ reference: saved, manifestDigest: manifest }];
    },
    async inspect(reference: string) {
      return {
        handle: {
          reference,
          manifestDigest: failure === "stale" ? id : manifest,
          architecture: transfer.architecture,
          os: "linux",
        },
        config: { labels: layer("final").labels },
      };
    },
    async remove(reference: string) {
      imported.delete(reference);
    },
  };
  const { imageTransfer } = createMicrosandboxImages(
    exec,
    { ...defaults, builder },
    {
      store: async () => store,
      space: () => (failure === "space" ? 128 : available),
    },
  );
  if (!imageTransfer) {
    throw new Error("Missing image transfer.");
  }
  const transfer = imageTransfer;
  return {
    transfer,
    tags,
    commands,
    imported,
    setAvailable(bytes: number) {
      available = bytes;
    },
    summary: () => ({ loads, archive, saved }),
  };
}

async function runFixture(run: () => Promise<void>) {
  using cleanup = new DisposableStack();
  const root = createTestDir("msb-transfer");
  cleanup.defer(() => cleanupTestDir(root));
  await runInHostTestScope({ root }, run);
}

test.each(["podman", "docker"] as const)(
  "%s exports one private tag, verifies the import and removes only obsolete managed tags",
  async (engine) =>
    runFixture(async () => {
      const f = fixture(engine);
      f.tags.set(`${engine}:final`, layer("final"));
      f.tags.set(`${engine}:unrelated`, layer("unrelated"));
      const result = await f.transfer.buildAndImport(layers);
      expect(result.sources).toEqual([
        { tag: "final", reference: id, digest: id },
      ]);
      expect(result.image.digest).toBe(manifest);
      expect(f.summary().loads).toBe(1);
      const save = f.commands.find((command) => command.includes(" save "));
      expect(save).toContain(
        engine === "podman"
          ? "save --format oci-archive --output"
          : "save --output",
      );
      expect(existsSync(path.dirname(f.summary().archive))).toBe(false);
      expect([...f.tags.keys()]).toEqual([
        `${engine}:final`,
        `${engine}:unrelated`,
      ]);
      expect(f.commands.some((c) => c.includes(" build "))).toBe(false);
      expect(await f.transfer.findImported(result.image, "final")).toEqual(
        result.image,
      );
      expect(await f.transfer.findImported(result.image, "stale")).toBeNull();
      expect(
        await f.transfer.removeObsolete({ ...result.image, digest: id }),
      ).toBe(false);
      expect(f.imported.size).toBe(1);
      expect(await f.transfer.removeObsolete(result.image)).toBe(true);
      expect(f.imported.size).toBe(0);
    }),
);

test.each(["build", "export", "import", "stale", "space", "cancel"])(
  "%s failure does not retry or leave an archive or temporary builder tag",
  async (failure) =>
    runFixture(async () => {
      const f = fixture("auto", failure);
      await expect(f.transfer.buildAndImport(layers)).rejects.toThrow(
        failure === "space"
          ? "free space"
          : failure === "stale"
            ? "Cannot verify"
            : `${failure} failed`,
      );
      expect(
        f.commands.filter(
          (c) => c.startsWith("docker") && c.includes(" build "),
        ),
      ).toHaveLength(0);
      expect(
        [...f.tags.keys()].some((t) => t.includes("localhost/sandbox-msb:")),
      ).toBe(false);
      const { archive, loads } = f.summary();
      if (archive) {
        expect(existsSync(path.dirname(archive))).toBe(false);
      }
      if (failure === "space" || failure === "export") {
        expect(loads).toBe(0);
      }
    }),
);

test("a slow image transfer reports both stages and elapsed time on stderr", async () => {
  using cleanup = new DisposableStack();
  const root = createTestDir("msb-progress");
  cleanup.defer(() => cleanupTestDir(root));
  const clock = createTestClock();
  const { stderr, stdout } = await runInHostTestScope({ root }, () =>
    runWithDependencies([provideClock(clock.clock)], async () => {
      const f = fixture("podman", undefined, 2 * 1024 ** 3, async () => {
        await Bun.sleep(0);
        await clock.advanceBy(15_000);
        await Bun.sleep(0);
      });
      await f.transfer.buildAndImport(
        layers.map((request) => ({ ...request, output: "interactive" })),
      );
    }),
  );
  expect(stdout).toBe("");
  expect(stderr).toMatch(/Exporting .*final.*2\.00 GiB.*podman/);
  expect(stderr).toContain("15s elapsed");
  expect(stderr).toMatch(/Importing .*final.*into Microsandbox/);
  expect(clock.pendingSleeps()).toBe(0);
});

test("an export reports the available space, total budget and shortfall before writing", async () =>
  runFixture(async () => {
    const f = fixture("podman", undefined, 6 * 1024 ** 3);
    await expect(f.transfer.buildAndImport(layers)).rejects.toThrow(
      /image export.*23\.00 GiB required.*5 GiB reserve.*20\.00 GiB available.*3\.00 GiB more/,
    );
    expect(f.summary().archive).toBe("");
  }));

test("a small compressed archive still needs space for expanded layers", async () =>
  runFixture(async () => {
    const GiB = 1024 ** 3;
    const f = fixture("podman", undefined, 5 * GiB, async () => {
      f.setAvailable(14 * GiB);
    });
    await expect(f.transfer.buildAndImport(layers)).rejects.toThrow(
      /image import.*15\.00 GiB required.*14\.00 GiB available.*1\.00 GiB more/,
    );
    expect(f.summary().loads).toBe(0);
  }));

test("a matching tag with the wrong architecture is not a cache hit", async () =>
  runFixture(async () => {
    const f = fixture("auto", "wrong-platform");
    f.tags.set("podman:final", layer("final"));
    f.tags.set("docker:final", layer("final"));
    const result = await f.transfer.buildAndImport(layers);
    expect(result.builder).toBe("docker");
    expect(f.commands.some((command) => command.includes(" build "))).toBe(
      false,
    );
  }));

test("an unmanaged ordinary tag cannot be imported or overwritten", async () =>
  runFixture(async () => {
    const f = fixture("podman");
    f.tags.set("podman:final", {
      ...layer("final"),
      labels: { "dockerfile.hash": "final" },
    });
    f.tags.set("podman:user", layer("user"));
    await expect(f.transfer.buildAndImport(layers)).rejects.toThrow(
      "Refusing to replace unmanaged image",
    );
    expect(f.commands.some((command) => command.includes(" build "))).toBe(
      false,
    );
    expect(f.summary().loads).toBe(0);
  }));

test("a matching final image beats a cached parent and a stale label", async () =>
  runFixture(async () => {
    const f = fixture("auto");
    f.tags.set("podman:user", layer("user"));
    f.tags.set("podman:final", layer("outdated"));
    f.tags.set("docker:final", layer("final"));
    const result = await f.transfer.buildAndImport(layers);
    expect(result.builder).toBe("docker");
    expect(f.commands.filter((c) => c.includes(" build "))).toEqual([]);
  }));
test("auto prefers matching parents, reuses them, and keeps forced descendants on the same builder", async () =>
  runFixture(async () => {
    const f = fixture("auto");
    f.tags.set("podman:base", layer("base"));
    f.tags.set("docker:user", layer("user"));
    f.tags.set("docker:final", layer("final"));
    const result = await f.transfer.buildAndImport([
      layer("base"),
      layer("user"),
      { ...layer("final"), cachePolicy: "bypass" },
    ]);
    expect(result.builder).toBe("docker");
    expect(f.commands.filter((c) => c.includes(" build "))).toEqual([
      expect.stringContaining("--no-cache"),
    ]);
    expect(f.commands.some((c) => c.includes("machine start"))).toBe(false);
  }));

test("remote endpoints are never contacted and explicit unavailability is not VM fallback", async () =>
  runWithTestLogger(
    async () => {
      const commands: string[] = [];
      const exec: RuntimeExecutor = async (command) => {
        commands.push(command);
        return "";
      };
      expect(await selectBuilder(exec, "auto", "arm64", layers)).toEqual({
        kind: "unavailable",
      });
      expect(await selectBuilder(exec, "vm", "arm64", layers)).toEqual({
        kind: "vm",
      });
      await expect(
        selectBuilder(exec, "docker", "arm64", layers),
      ).rejects.toThrow("not ready locally");
      expect(commands).toEqual([]);
    },
    {
      variables: {
        DOCKER_HOST: "tcp://remote:123",
        CONTAINER_HOST: "ssh://remote",
      },
    },
  ));

test("stopped machines and remote Docker contexts only trigger local metadata reads", async () =>
  runWithTestLogger(
    async () => {
      const commands: string[] = [];
      const result = await selectBuilder(
        async (command, args) => {
          commands.push(`${command} ${args?.slice(0, 2).join(" ")}`);
          return command === "docker" ? "ssh://remote" : "stopped /tmp/socket";
        },
        "auto",
        "arm64",
        layers,
      );
      expect(result.kind).toBe("unavailable");
      expect(commands).toEqual([
        "podman machine inspect",
        "docker context inspect",
      ]);
    },
    { platform: "darwin" },
  ));

test("engine activation, privilege and builder choice do not select a different import", () => {
  const keys = [
    [],
    ["docker"],
    ["docker-rootful", "podman"],
    ["podman-rootful"],
  ] as const;
  const owners = keys.map(
    (containerEngines) =>
      createMicrosandboxImages(async () => "", {
        ...defaults,
        containerEngines,
        guestRoot: true,
        builder: "vm",
      }).imageOwnershipKey,
  );
  const ordinary = createMicrosandboxImages(async () => "", defaults);
  expect(new Set(owners)).toEqual(new Set([ordinary.imageOwnershipKey]));
  expect(ordinary.imageOwnershipKey).toBe(
    `microsandbox:${ordinary.imageTransfer?.architecture}`,
  );
});
