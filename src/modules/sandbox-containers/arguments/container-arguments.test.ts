import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "#modules/configuration/index.js";
import { compileHostNetworkPolicy } from "#modules/network/index.js";
import type { SandboxStorageSpec } from "#platform/container-runtime/index.js";
import { runWithTestLogger } from "#test/host-test-scope.js";
import {
  cleanupTestDir,
  createTestConfig,
  createTestDir,
} from "#test/utils.js";
import { buildSandboxInstanceSpec } from "./container-arguments.js";

const runtimePackage = {
  id: `1.70.0-${"a".repeat(64)}`,
  mount: {
    hostPath: "/test/data/sandbox/runtime/1.70.0-test",
    containerPath: "/opt/sandbox-cli",
    mode: "ro" as const,
  },
  [Symbol.asyncDispose]: () => Promise.resolve(),
};

function createScope(): Disposable & { readonly root: string } {
  const root = createTestDir("container-arguments");
  return { root, [Symbol.dispose]: () => cleanupTestDir(root) };
}

async function buildSpec(
  config: Config = createTestConfig(),
  options: {
    readonly runtime?: Config["runtime"];
    readonly hostName?: string;
    readonly requests?: SandboxStorageSpec[];
    readonly projectRoot?: string;
    readonly variables?: Readonly<Record<string, string>>;
  } = {},
) {
  using scope = createScope();
  return await runWithTestLogger(
    () =>
      buildSandboxInstanceSpec(
        {
          runtime: options.runtime ?? "docker",
          hostNetwork:
            options.runtime === "microsandbox"
              ? compileHostNetworkPolicy(config)
              : undefined,
          hostAccessName: options.hostName ?? "host.docker.internal",
          storage: {
            ensure: async (spec) => {
              options.requests?.push(spec);
              return { id: spec.key };
            },
            find: async () => null,
            remove: async () => undefined,
            removeProjectDisks: async () => undefined,
          },
        },
        {
          config,
          projectRoot: options.projectRoot ?? "/test/project",
          projectSlug: "test-project-a1b2",
          runtimePackage,
        },
      ),
    { variables: options.variables, homeDirectory: scope.root },
  );
}

describe("buildSandboxInstanceSpec", () => {
  test("builds structural labels and environment", async () => {
    const spec = await buildSpec(createTestConfig(), {
      runtime: "apple-container",
      hostName: "host.container.internal",
    });
    expect(spec.name).toBe("");
    expect(spec.labels).toMatchObject({
      "sandbox.project": "test-project-a1b2",
      "sandbox.project-dir": "/test/project",
      "sandbox.runtime": runtimePackage.id,
    });
    expect(spec.environment).toMatchObject({
      SANDBOX: "1",
      SANDBOX_RUNTIME: "apple-container",
      SANDBOX_HOST_ACCESS_NAME: "host.container.internal",
    });
    expect(spec.security).toEqual({
      capabilities: ["NET_ADMIN"],
      nestedContainerRuntime: false,
    });
  });

  test("keeps configured values out of the startup environment", async () => {
    const spec = await buildSpec(
      { ...createTestConfig(), env: ["TOKEN=resolved", "MODE=test"] },
      { variables: { TOKEN: "secret", CLAUDE_CODE_SSE_PORT: "23456" } },
    );
    expect(spec.environment).not.toHaveProperty("TOKEN");
    expect(spec.environment).not.toHaveProperty("MODE");
    expect(spec.environment.CLAUDE_CODE_SSE_PORT).toBe("23456");
  });

  test.each(["docker", "podman", "apple-container"] as const)(
    "%s keeps host display and sockets out of persistent containers",
    async (runtime) => {
      const spec = await buildSpec(createTestConfig(), {
        runtime,
        variables: { DISPLAY: ":2", X11_AVAILABLE: "true" },
      });
      expect(spec.environment).not.toHaveProperty("DISPLAY");
      expect(spec.environment).not.toHaveProperty("X11_AVAILABLE");
      expect(
        spec.mounts.some((mount) => mount.targetPath === "/tmp/.X11-unix"),
      ).toBe(false);
    },
  );

  test("preserves native Windows sources and Linux targets", async () => {
    const spec = await buildSpec(
      {
        ...createTestConfig(),
        mounts: ["C:\\Users\\test:/data:ro"],
      },
      { projectRoot: "C:\\project" },
    );
    expect(spec.mounts).toContainEqual({
      type: "workspace",
      sourcePath: "C:\\Users\\test",
      targetPath: "/data",
      readOnly: true,
    });
    expect(spec.mounts[0]).toEqual({
      type: "workspace",
      sourcePath: "C:\\project",
      targetPath: "/mnt/c/project",
      readOnly: false,
    });
  });

  test("Microsandbox treats a trailing slash as the same read-only directory mount", async () => {
    const spec = (target: string) =>
      buildSpec(createTestConfig({ mounts: [`/host/bun:${target}:ro`] }), {
        runtime: "microsandbox",
      });
    const target = "/home/sandbox/.config/bun";
    const directory = await spec(`${target}/`);
    expect(directory.mounts).toContainEqual({
      type: "workspace",
      sourcePath: "/host/bun",
      targetPath: target,
      readOnly: true,
    });
    const plain = await spec(target);
    expect(directory.mounts).toEqual(plain.mounts);
    expect(directory.vm?.engines.storageKey).toBe(plain.vm?.engines.storageKey);
  });

  test("prevents custom mounts from replacing protected lifecycle markers", async () => {
    await expect(
      buildSpec({ ...createTestConfig(), mounts: ["/data:/run:rw"] }),
    ).rejects.toThrow("overlaps the managed Sandbox runtime state");
  });

  test("preserves mount order and nested writable mounts", async () => {
    const spec = await buildSpec({
      ...createTestConfig(),
      mounts: ["/data:/workspace/data:ro", "/cache:/workspace/data/cache:rw"],
    });
    const custom = spec.mounts.filter(
      (mount) =>
        mount.type === "workspace" &&
        ["/data", "/cache"].includes(mount.sourcePath),
    );
    expect(custom).toEqual([
      {
        type: "workspace",
        sourcePath: "/data",
        targetPath: "/workspace/data",
        readOnly: true,
      },
      {
        type: "workspace",
        sourcePath: "/cache",
        targetPath: "/workspace/data/cache",
        readOnly: false,
      },
    ]);
  });

  test("expands port ranges and preserves addresses and protocols", async () => {
    const spec = await buildSpec({
      ...createTestConfig(),
      ports: ["127.0.0.1:8000-8001:9000-9001/udp", "3000:3000"],
    });
    expect(spec.ports).toEqual([
      {
        hostAddress: "127.0.0.1",
        hostPort: 8000,
        instancePort: 9000,
        protocol: "udp",
      },
      {
        hostAddress: "127.0.0.1",
        hostPort: 8001,
        instancePort: 9001,
        protocol: "udp",
      },
      { hostPort: 3000, instancePort: 3000, protocol: "tcp" },
    ]);
  });

  test("isolates disk targets by project unless shared and normalizes home paths", async () => {
    async function disk(projectRoot: string, path: string, global = false) {
      const spec = await buildSpec(
        createTestConfig({
          persistPaths: [
            { path, global, storage: "disk", onlyIfExists: false },
          ],
        }),
        { projectRoot },
      );
      const mount = spec.mounts.find((entry) => entry.type === "storage");
      if (!mount) throw new Error("Missing disk mount");
      return mount.storage.id;
    }
    const local = await disk("/first", "/nix");
    expect(await disk("/first", "/nix")).toBe(local);
    expect(await disk("/second", "/nix")).not.toBe(local);
    expect(await disk("/first", "/data")).not.toBe(local);
    expect(await disk("/first", "/nix", true)).not.toBe(local);
    expect(await disk("/first", "~/.cache", true)).toBe(
      await disk("/second", "/home/sandbox/.cache", true),
    );
  });

  test("sizes Microsandbox disks independently for each path", async () => {
    const requests: SandboxStorageSpec[] = [];
    const local = {
      global: false,
      onlyIfExists: false,
      storage: "disk" as const,
    };
    const gib = 1024 ** 3;
    const config = createTestConfig({
      persistPaths: [
        { ...local, path: "/one" },
        { ...local, path: "/two", sizeBytes: 3 * gib },
        { ...local, path: "/shared", global: true, sizeBytes: gib },
      ],
    });
    await buildSpec(config, { runtime: "microsandbox", requests });
    expect(requests.map((spec) => spec.disk?.bytes)).toEqual([
      undefined,
      3 * gib,
      gib,
    ]);
    expect(requests[0]?.disk?.project).toBe(requests[1]?.disk?.project);
    expect(requests[2]?.disk?.project).toBeUndefined();
  });

  test("rejects unsupported sizes before creating any disks", async () => {
    const requests: SandboxStorageSpec[] = [];
    const config = createTestConfig({
      persistPaths: [1, 2].map((n) => ({
        global: false,
        onlyIfExists: false,
        path: `/disk${n}`,
        storage: "disk",
        sizeBytes: n * 1024 ** 3,
      })),
    });
    for (const runtime of ["podman", "docker"] as const) {
      await expect(buildSpec(config, { runtime, requests })).rejects.toThrow(
        "cannot enforce",
      );
    }
    expect(requests).toEqual([]);
    await buildSpec(config, { runtime: "apple-container", requests });
    expect(requests.map((spec) => spec.disk?.bytes)).toEqual([
      1024 ** 3,
      2 * 1024 ** 3,
    ]);
  });

  test("represents shared memory and named volumes", async () => {
    const spec = await buildSpec({
      ...createTestConfig(),
      shmSize: "2g",
      persistPaths: [
        {
          path: "/nix",
          global: false,
          onlyIfExists: false,
          useNamedVolume: "nix",
        },
      ],
    });
    expect(spec.resources).toEqual({ sharedMemorySize: "2g" });
    expect(spec.mounts).toContainEqual({
      type: "storage",
      storage: { id: "sandbox-nix" },
      targetPath: "/nix",
      readOnly: false,
    });
  });

  test.each([true, false])(
    "host enforcement skips guest networking with fullNetwork=%s",
    async (fullNetwork) => {
      const spec = await buildSpec(
        createTestConfig({ fullNetwork, ports: ["127.0.0.1:8080:80"] }),
        {
          runtime: "microsandbox",
          variables: { CLAUDE_CODE_SSE_PORT: "23456" },
        },
      );
      expect(spec.security.capabilities).toEqual([]);
      expect(spec.ports).toEqual([
        {
          hostAddress: "127.0.0.1",
          hostPort: 8080,
          instancePort: 80,
          protocol: "tcp",
        },
      ]);
      for (const key of [
        "SANDBOX_FIREWALL",
        "SANDBOX_HOST_ACCESS_NAME",
        "SANDBOX_GUEST_HOST_MAPPINGS",
        "CLAUDE_CODE_SSE_PORT",
        "SANDBOX_NO_PROXY",
      ]) {
        expect(spec.environment).not.toHaveProperty(key);
      }
    },
  );

  test.each([
    [[], undefined],
    [["podman"], undefined],
    [
      ["docker", "podman-rootful"],
      "unix:///run/sandbox-engine/user/docker.sock",
    ],
    [["docker-rootful", "podman"], "unix:///run/sandbox-engine/docker.sock"],
  ] as const)(
    "sets VM boot environment for %j independently of nesting",
    async (containerEngines, socket) => {
      const defaults = createTestConfig();
      const spec = await buildSpec(
        {
          ...defaults,
          runtimes: {
            ...defaults.runtimes,
            microsandbox: {
              ...defaults.runtimes.microsandbox,
              containerEngines,
              guestRoot: socket !== undefined,
              nestedVirtualization: true,
            },
          },
        },
        { runtime: "microsandbox" },
      );
      expect(spec.vm?.nestedVirtualization).toBe(true);
      expect(spec.environment.XDG_RUNTIME_DIR).toBe("/run/sandbox-engine/user");
      expect(spec.environment.DOCKER_HOST).toBe(socket);
      expect(spec.environment.DOCKER_BUILDKIT).toBe(socket ? "1" : undefined);
    },
  );

  test("scopes storage by project and granted access but not session credentials, flags or hooks", async () => {
    const defaults = createTestConfig();
    const key = async (
      overrides: Partial<Config> = {},
      projectRoot = "/test/project",
    ) => {
      const spec = await buildSpec(
        { ...defaults, ...overrides },
        { runtime: "microsandbox", projectRoot },
      );
      return spec.vm?.engines.storageKey;
    };
    const first = await key();
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      await key({
        env: ["SECRET=one"],
        hooks: [{ event: "session.start", command: ["test"], wait: true }],
      }),
    ).toBe(first);
    expect(await key({}, "/test/sibling")).not.toBe(first);
    expect(await key({ readonly: true })).not.toBe(first);
    expect(await key({ fullNetwork: true })).not.toBe(first);
    expect(await key({ mounts: ["/data:/work:ro"] })).not.toBe(
      await key({ mounts: ["/data:/work:rw"] }),
    );
  });

  test("a copied setting refreshes the VM without switching engine disks", async () => {
    using scope = createScope();
    const source = join(scope.root, "settings", "tool");
    mkdirSync(join(scope.root, "settings"));
    const spec = (readonly: boolean) =>
      buildSpec(
        createTestConfig({
          settings: [{ path: "tool", mode: "copy", readonly }],
        }),
        {
          runtime: "microsandbox",
          variables: {
            SANDBOX_CONFIG_DIR: scope.root,
            XDG_DATA_HOME: scope.root,
          },
        },
      );
    writeFileSync(source, "first");
    const first = await spec(true);
    writeFileSync(source, "second");
    const second = await spec(true);
    expect(second.mounts).not.toEqual(first.mounts);
    expect(second.vm?.engines.storageKey).toBe(first.vm?.engines.storageKey);
    expect((await spec(false)).vm?.engines.storageKey).not.toBe(
      first.vm?.engines.storageKey,
    );
  });

  test("stores normalized network policy", async () => {
    const spec = await buildSpec({
      ...createTestConfig(),
      fullNetwork: true,
      noProxy: true,
    });
    expect(JSON.parse(spec.environment.SANDBOX_FIREWALL ?? "")).toMatchObject({
      enabled: true,
      fullNetwork: true,
      noProxy: true,
    });
    expect(spec.environment.SANDBOX_NO_PROXY).toBe("1");
  });
});
