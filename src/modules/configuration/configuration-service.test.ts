import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { createTestClock } from "#platform/clock/__test__/index.js";
import { provideClock } from "#platform/clock/index.js";
import { DEFAULT_CONTAINER_RUNTIME_OPTIONS } from "#platform/container-runtime/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  createHostEnvironment,
  provideHostEnvironment,
} from "#platform/environment/index.js";
import { createLogger, provideLogger } from "#platform/logging/index.js";
import {
  createProcessTerminal,
  provideTerminal,
} from "#platform/terminal/index.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { writeTrustedProjectConfig } from "./__test__/index.js";
import {
  createConfigurationService,
  getConfigurationService,
  provideConfigurationService,
} from "./configuration-service.js";

function withConfiguration<T>(
  root: string,
  callback: (service: ReturnType<typeof createConfigurationService>) => T,
  variables: Readonly<Record<string, string>> = { SANDBOX_TRUST_ALL: "1" },
): T {
  const clock = createTestClock(Date.UTC(2026, 0, 1));
  const stream = new PassThrough();
  return runWithDependencies(
    [
      provideHostEnvironment(
        createHostEnvironment({
          currentWorkingDirectory: path.join(root, "project"),
          homeDirectory: path.join(root, "home"),
          variables: {
            SANDBOX_CONFIG_DIR: path.join(root, "config"),
            ...variables,
          },
          platform: "linux",
          interactive: false,
        }),
      ),
      provideClock(clock.clock),
      provideTerminal(
        createProcessTerminal({
          signal: new AbortController().signal,
          streams: {
            input: new PassThrough(),
            stdout: stream,
            stderr: stream,
          },
        }),
      ),
      provideLogger(createLogger(clock.clock, () => undefined, {})),
    ],
    () => callback(createConfigurationService()),
  );
}

describe("configuration service", () => {
  test("allows explicit disk sizes above the default in user and trusted project files", async () => {
    const root = createTestDir("configuration-disk-sizes");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    writeTrustedProjectConfig({
      projectRoot: path.join(root, "project"),
      trustStorePath: path.join(root, "config", "trusted-projects.json"),
      content:
        'persist_paths = [{ path = "./deps", storage = "disk", size = "10G" }]',
    });
    fs.writeFileSync(
      path.join(root, "config", "config.toml"),
      `runtime = "microsandbox"
persist_paths = [
  { path = "~/.cache", storage = "disk", size = "512M", global = true },
  { path = "/nix", storage = "disk" },
]
[runtimes.microsandbox]
persist_disk = "256M"`,
    );
    const { config } = await withConfiguration(
      root,
      (service) => service.load({}),
      {},
    );
    expect(config.runtimes.microsandbox.persistDiskBytes).toBe(256 * 1024 ** 2);
    expect(config.persistPaths.map((entry) => entry.sizeBytes)).toEqual([
      512 * 1024 ** 2,
      undefined,
      10 * 1024 ** 3,
    ]);
  });

  test("rejects changed project mounts or revoked trust between approval and VM reuse", async () => {
    const root = createTestDir("vm-trust");
    using resources = new DisposableStack();
    resources.defer(() => cleanupTestDir(root));
    const projectRoot = path.join(root, "project");
    const store = path.join(root, "config", "trusted-projects.json");
    writeTrustedProjectConfig({
      projectRoot,
      trustStorePath: store,
      content: 'mounts = ["./preview:/preview:ro"]\n',
    });
    await withConfiguration(root, async (service) => {
      const { projectTrustHash } = await service.load({});
      const verify = () =>
        service.verifyProjectTrust(projectRoot, projectTrustHash);
      verify();
      fs.mkdirSync(path.join(projectRoot, "preview"));
      expect(verify).toThrow("Project trust or mount access changed");
      fs.rmdirSync(path.join(projectRoot, "preview"));
      fs.unlinkSync(store);
      expect(verify).toThrow("Project trust or mount access changed");
    });
  });

  test("publishes the application-owned service only inside its nested scope", () => {
    const root = createTestDir("configuration-service-scope");
    try {
      withConfiguration(root, (service) => {
        const missingDependencyMessage =
          'Dependency "configuration service" is not registered in the active scope.';
        expect(() => getConfigurationService()).toThrow(
          missingDependencyMessage,
        );
        runWithDependencies([provideConfigurationService(service)], () => {
          expect(getConfigurationService()).toBe(service);
        });
        expect(() => getConfigurationService()).toThrow(
          missingDependencyMessage,
        );
      });
    } finally {
      cleanupTestDir(root);
    }
  });

  test("loads overlays and updates allowed networks below scoped roots", async () => {
    const root = createTestDir("configuration-service");
    const projectRoot = path.join(root, "project");
    const globalPath = path.join(root, "config", "config.toml");
    fs.mkdirSync(path.join(projectRoot, ".sandbox"), { recursive: true });
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });
    fs.writeFileSync(globalPath, 'allow_network = ["existing.example"]\n');
    try {
      await withConfiguration(root, async (service) => {
        const loaded = await service.load({});
        expect(loaded.projectRoot).toBe(projectRoot);
        expect(loaded.config.allowNetwork[0]?.host).toBe("existing.example");
        service.updateAllowedNetwork({
          target: "global",
          projectRoot,
          domains: ["api.example:443"],
        });
      });
      expect(fs.readFileSync(globalPath, "utf8")).toContain(
        '"api.example:443"',
      );
    } finally {
      cleanupTestDir(root);
    }
  });

  test("defaults the shared Microsandbox engine disk to 24 GiB", () => {
    const root = createTestDir("configuration-vm-disk");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const user = withConfiguration(root, (service) =>
      service.loadUserRuntimeResolution(),
    );
    expect(user.options.microsandbox.containerEngineDiskBytes).toBe(
      24 * 1024 ** 3,
    );
  });

  test("only the user Dockerfile selects engines, even with guest sudo enabled", async () => {
    const root = createTestDir("configuration-vm-tools");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const config = path.join(root, "config");
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(config, "docker"), { recursive: true });
    fs.mkdirSync(path.join(project, ".sandbox/docker"), { recursive: true });
    fs.writeFileSync(
      path.join(config, "docker/Dockerfile"),
      "FROM sandbox-base:latest\nRUN sandbox-install-engines podman@5.4.2 microsandbox\n",
    );
    fs.writeFileSync(
      path.join(project, ".sandbox/docker/Dockerfile"),
      "FROM sandbox-user:latest\nRUN sandbox-install-engines docker\n",
    );
    const user =
      'runtime = "microsandbox"\n[runtimes.microsandbox]\nguest_root = true\n';
    const file = path.join(config, "config.toml");
    fs.writeFileSync(file, user);
    await withConfiguration(root, async (service) => {
      expect(
        service.loadUserRuntimeResolution().options.microsandbox
          .containerEngines,
      ).toEqual(["podman"]);
      expect(
        (await service.load({})).config.runtimes.microsandbox.containerEngines,
      ).toEqual(["podman"]);
    });
  });

  test.each([
    ["docker-rootful", "guest_root = true"],
    ["podman-rootful@5.4.2", "guest_root = true"],
    ["docker docker-rootful", "only once"],
  ])("rejects unsafe user Dockerfile selection %s", async (tools, reason) => {
    const root = createTestDir("configuration-vm-invalid-tools");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const config = path.join(root, "config");
    fs.mkdirSync(path.join(config, "docker"), { recursive: true });
    fs.writeFileSync(
      path.join(config, "config.toml"),
      'runtime = "microsandbox"\n',
    );
    fs.writeFileSync(
      path.join(config, "docker/Dockerfile"),
      `RUN sandbox-install-engines ${tools}\n`,
    );
    await withConfiguration(root, async (service) => {
      expect(() => service.loadUserRuntimeResolution()).toThrow(reason);
      await expect(service.load({})).rejects.toThrow(reason);
    });
  });

  test.each([
    ["podman docker", ["docker", "podman"]],
    ["podman-rootful@5.4.2 docker", ["docker", "podman-rootful"]],
    ["podman docker-rootful", ["docker-rootful", "podman"]],
    ["podman-rootful docker-rootful", ["docker-rootful", "podman-rootful"]],
    ["microsandbox", []],
  ] as const)(
    "canonicalizes engine set %s for user and project loads",
    async (input, expected) => {
      const root = createTestDir("configuration-vm");
      using cleanup = new DisposableStack();
      cleanup.defer(() => cleanupTestDir(root));
      fs.mkdirSync(path.join(root, "config/docker"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "config/docker/Dockerfile"),
        `RUN sandbox-install-engines ${input}\n`,
      );
      fs.writeFileSync(
        path.join(root, "config", "config.toml"),
        `runtime = "microsandbox"
[runtimes.microsandbox]
builder = "vm"
guest_root = true
dns_rebind_protection = true
nested_virtualization = true
container_engine_disk = "8G"
persist_disk = "12G"
container_engine_persist = true
memory = "3072M"
`,
      );
      const user = withConfiguration(root, (service) =>
        service.loadUserRuntimeResolution(),
      );
      expect(user.options.microsandbox).toMatchObject({
        builder: "vm",
        dnsRebindProtection: true,
        guestRoot: true,
        nestedVirtualization: true,
        rootDiskBytes: 16 * 1024 ** 3,
        persistDiskBytes: 12 * 1024 ** 3,
        bindMountQuotaBytes: 128 * 1024 ** 3,
        containerEngines: expected,
        containerEngineDiskBytes: 8 * 1024 ** 3,
        containerEnginePersist: true,
        memoryBytes: 3 * 1024 ** 3,
      });
      writeTrustedProjectConfig({
        projectRoot: path.join(root, "project"),
        trustStorePath: path.join(root, "config", "trusted-projects.json"),
        content:
          '[runtimes.microsandbox]\nroot_disk = "2G"\npersist_disk = "512M"\nbind_mount_quota = "16G"\nnested_virtualization = false\nnet_strict = true\n',
      });
      const loaded = await withConfiguration(
        root,
        (service) => service.load({}),
        {},
      );
      expect(loaded.runtimeResolution.configuredRuntime).toBe("microsandbox");
      expect(loaded.config.runtimes.microsandbox).toEqual({
        ...user.options.microsandbox,
        rootDiskBytes: 2 * 1024 ** 3,
        persistDiskBytes: 512 * 1024 ** 2,
        bindMountQuotaBytes: 16 * 1024 ** 3,
        nestedVirtualization: false,
        netStrict: true,
      });
    },
  );

  test.each([
    "cpus = 0",
    "cpus = 2.5",
    'nested_virtualization = "true"',
    'dns_rebind_protection = "false"',
    'memory = "0G"',
    'memory = "1.5G"',
    'root_disk = "-1G"',
    'persist_disk = "0G"',
    'bind_mount_quota = "0M"',
    'bind_mount_quota = "4294967296M"',
    'root_disk = "123456789012345G"',
    'container_engine_disk = "1"',
    'builder = "remote"',
    'container_engine = "docker"',
    'container_engines = ["docker", "podman"]',
  ])(
    "rejects invalid user VM settings before runtime selection: %s",
    async (setting) => {
      const root = createTestDir("configuration-vm-invalid");
      using cleanup = new DisposableStack();
      cleanup.defer(() => cleanupTestDir(root));
      fs.mkdirSync(path.join(root, "config"));
      fs.writeFileSync(
        path.join(root, "config", "config.toml"),
        `runtime = "microsandbox"\n[runtimes.microsandbox]\n${setting}\n`,
      );
      expect(() =>
        withConfiguration(root, (service) =>
          service.loadUserRuntimeResolution(),
        ),
      ).toThrow("microsandbox");
      await expect(
        withConfiguration(root, (service) => service.load({})),
      ).rejects.toThrow("microsandbox");
    },
  );

  test.each([
    ['runtime = "docker"', 'runtime = "microsandbox"'],
    ["", 'runtime = "microsandbox"'],
    ['runtime = "microsandbox"', 'runtime = "podman"'],
    ['runtime = "microsandbox"', "full_network = true"],
    ...[
      'memory = "5G"',
      "cpus = 5",
      'root_disk = "16385M"',
      'persist_disk = "21G"',
      'bind_mount_quota = "1025M"',
      'bind_mount_quota = "unlimited"',
      'container_engine_disk = "25G"',
      'builder = "docker"',
      "guest_root = true",
      "nested_virtualization = true",
      "net_strict = false",
      "dns_rebind_protection = false",
      "container_engine_persist = true",
      'container_engines = ["podman", "docker"]',
    ].map(
      (setting) =>
        [
          'runtime = "microsandbox"\n[runtimes.microsandbox]\nnet_strict = true\ndns_rebind_protection = true\nbind_mount_quota = "1G"',
          `[runtimes.microsandbox]\n${setting}`,
        ] as const,
    ),
  ] as const)(
    "prevents trusted project escalation from %s to %s",
    async (user, project) => {
      const root = createTestDir("configuration-vm-trust");
      using cleanup = new DisposableStack();
      cleanup.defer(() => cleanupTestDir(root));
      fs.mkdirSync(path.join(root, "config"));
      fs.writeFileSync(path.join(root, "config", "config.toml"), user);
      writeTrustedProjectConfig({
        projectRoot: path.join(root, "project"),
        trustStorePath: path.join(root, "config", "trusted-projects.json"),
        content: project,
      });
      await expect(
        withConfiguration(root, (service) => service.load({}), {}),
      ).rejects.toThrow(/microsandbox/i);
    },
  );

  test("applies Apple DNS precedence even when the Apple section is inactive", async () => {
    const root = createTestDir("configuration-runtime-precedence");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const projectRoot = path.join(root, "project");
    const globalPath = path.join(root, "config", "config.toml");
    const projectPath = path.join(projectRoot, ".sandbox", "config.toml");
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });
    fs.mkdirSync(path.dirname(projectPath), { recursive: true });
    fs.writeFileSync(
      globalPath,
      'runtime = "docker"\n[runtimes.apple-container]\ndns = "host-ipv6"\n',
    );
    fs.writeFileSync(
      projectPath,
      '[runtimes.apple-container]\ndns = "default"\n',
    );

    const loaded = await withConfiguration(root, (service) => service.load({}));

    expect(loaded.config.runtime).toBe("docker");
    expect(loaded.config.runtimes["apple-container"].dns).toBe("default");
    expect(loaded.runtimeResolution).toEqual({
      configuredRuntime: "docker",
      options: DEFAULT_CONTAINER_RUNTIME_OPTIONS,
    });
  });

  test("reads the user runtime settings without project config", () => {
    const root = createTestDir("configuration-user-runtime");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const globalPath = path.join(root, "config", "config.toml");
    const projectPath = path.join(root, "project", ".sandbox", "config.toml");
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });
    fs.mkdirSync(path.dirname(projectPath), { recursive: true });
    fs.writeFileSync(
      globalPath,
      'runtime = "podman"\n[runtimes.apple-container]\ndns = "host-ipv6"\n',
    );
    fs.writeFileSync(projectPath, 'runtime = "docker"\n');

    const resolution = withConfiguration(root, (service) =>
      service.loadUserRuntimeResolution(),
    );

    expect(resolution).toEqual({
      configuredRuntime: "podman",
      fullNetwork: false,
      options: {
        ...DEFAULT_CONTAINER_RUNTIME_OPTIONS,
        "apple-container": { dns: "host-ipv6" },
      },
    });
  });

  test("leaves the user runtime unset when the user config has none", () => {
    const root = createTestDir("configuration-user-runtime-unset");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));

    const resolution = withConfiguration(root, (service) =>
      service.loadUserRuntimeResolution(),
    );

    expect(resolution).toEqual({
      fullNetwork: false,
      options: DEFAULT_CONTAINER_RUNTIME_OPTIONS,
    });
  });

  test("defaults to no lifecycle hooks when neither file declares them", async () => {
    const root = createTestDir("configuration-hooks-default");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    fs.mkdirSync(path.join(root, "project"));

    const loaded = await withConfiguration(root, (service) => service.load({}));

    expect(loaded.config.hooks).toEqual([]);
  });

  test("appends trusted project hooks after user hooks and preserves repeats", async () => {
    const root = createTestDir("configuration-hooks-merge");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const projectRoot = path.join(root, "project");
    const configRoot = path.join(root, "config");
    const repeatedHook = `[[hooks]]
event = "session.start"
command = ["./prepare", "$(literal)", ""]
`;
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(
      path.join(configRoot, "config.toml"),
      `${repeatedHook}
[[hooks]]
event = "container.start"
command = ["./prepare-container"]
wait = true
timeout = "2.007s"
on_error = "warn"
`,
    );
    const projectHooks = `${repeatedHook}
[[hooks]]
event = "session.end"
command = ["./cleanup"]
wait = true
timeout = "20ms"

[[hooks]]
event = "container.stop"
command = ["./cleanup-container"]
`;
    writeTrustedProjectConfig({
      projectRoot,
      trustStorePath: path.join(configRoot, "trusted-projects.json"),
      content: projectHooks,
    });

    const loaded = await withConfiguration(
      root,
      (service) => service.load({}),
      {},
    );

    const repeated = {
      event: "session.start",
      command: ["./prepare", "$(literal)", ""],
      wait: false,
      onError: "fail",
    } as const;
    expect(loaded.config.hooks).toStrictEqual([
      repeated,
      {
        event: "container.start",
        command: ["./prepare-container"],
        wait: true,
        timeoutMs: 2_007,
        onError: "warn",
      },
      repeated,
      {
        event: "session.end",
        command: ["./cleanup"],
        wait: true,
        timeoutMs: 20,
      },
      {
        event: "container.stop",
        command: ["./cleanup-container"],
        wait: false,
      },
    ]);

    fs.writeFileSync(
      path.join(projectRoot, ".sandbox", "config.toml"),
      projectHooks.replace('./cleanup"', './changed-cleanup"'),
    );
    await expect(
      withConfiguration(root, (service) => service.load({}), {}),
    ).rejects.toThrow("Project config is not trusted.");
  });

  test("accepts an unchanged trusted config and rejects it after modification", async () => {
    const root = createTestDir("configuration-service-trust");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const projectRoot = path.join(root, "project");
    const configRoot = path.join(root, "config");
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(
      path.join(configRoot, "config.toml"),
      `[[allow_host_commands]]
pattern = ["open", { regex = ".+" }]
test_match = [["open", "report.html"]]

[[allow_host_commands]]
pattern = ["docker", ["compose", "run"]]
`,
    );
    writeTrustedProjectConfig({
      projectRoot,
      trustStorePath: path.join(configRoot, "trusted-projects.json"),
      allowNetwork: [{ host: "all.example", ports: "*", wildcard: false }],
      allowHostCommands: [
        ["bun", "run", "test:e2e"],
        ["open", { regex: ".+" }],
        ["tool", { repeat: ["one", "two"], min: 1, max: 2 }],
      ],
    });
    const configPath = path.join(projectRoot, ".sandbox", "config.toml");
    expect(fs.readFileSync(configPath, "utf8")).toContain('"all.example:*"');
    const loaded = await withConfiguration(
      root,
      (service) => service.load({}),
      {},
    );
    expect(loaded.config.allowNetwork).toContainEqual({
      host: "all.example",
      ports: "*",
      wildcard: false,
    });
    expect(loaded.config.allowHostCommands).toEqual([
      ["open", { regex: ".+" }],
      ["docker", ["compose", "run"]],
      ["bun", "run", "test:e2e"],
      ["tool", { repeat: ["one", "two"], min: 1, max: 2 }],
    ]);
    fs.writeFileSync(
      configPath,
      `readonly = true\n${fs.readFileSync(configPath, "utf8")}`,
    );
    await expect(
      withConfiguration(root, (service) => service.load({}), {}),
    ).rejects.toThrow("Project config is not trusted.");
  });
});
