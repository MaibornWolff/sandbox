import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LocalContext } from "microsandbox";
import { runWithTestLogger } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import type {
  SandboxInstanceSpec,
  SandboxVmSpec,
} from "../sandbox-contract.js";
import { checkCapacity, preflight } from "./capacity.js";
import { linuxSignal, logCommand } from "./execution.js";
import {
  createBuilder,
  initArgs,
  type Launch,
  loadLaunch,
  record,
  validate,
  verifyActive,
} from "./launch.js";
import { networkPolicy, verifyNetwork } from "./policy.js";
import {
  assertDisksAvailable,
  canonicalVm,
  diskName,
  lock,
  MiB,
  persistentDisks,
  storageHandle,
} from "./storage.js";

const vm: SandboxVmSpec = {
  network: { mode: "dns-sni", dnsRebindProtection: true, allow: [] },
  memoryBytes: 256 * MiB,
  rootDiskBytes: 256 * MiB,
  bindMountQuotaBytes: "unlimited",
  cpus: 1,
  guestRoot: false,
  nestedVirtualization: false,
  engines: { kinds: [], diskBytes: 256 * MiB, persistent: false },
  hostEndpoints: [],
};

const image = {
  reference: "localhost/sandbox-msb:probe",
  digest: `sha256:${"a".repeat(64)}`,
};

const spec: SandboxInstanceSpec = {
  vm,
  name: "alias",
  image,
  mounts: [],
  environment: {},
  labels: {},
  init: true,
  removeOnExit: true,
  ports: [],
  resources: {},
  security: { capabilities: [], nestedContainerRuntime: false },
};

function diskMount(targetPath: string, project?: string) {
  const storage = storageHandle({
    scope: project ? "project" : "global",
    key: targetPath,
    disk: { project },
  });
  return { type: "storage", targetPath, storage, readOnly: false } as const;
}

test("isolates disks by project and target and excludes other writers", () => {
  const first = diskMount("/deps", "one");
  const second = diskMount("/cache", "one");
  const other = diskMount("/deps", "two");
  const shared = diskMount("/deps");
  const disks = persistentDisks([first, second, shared, diskMount("/cache")]);
  expect(disks.size).toBe(4);
  expect(first.storage.id).not.toBe(second.storage.id);
  expect(shared.storage.id).not.toBe(first.storage.id);
  expect(storageHandle({ scope: "global", key: "/deps" }).id).toStartWith(
    "sb-data-",
  );
  assertDisksAvailable(disks, [other], "other project");
  assertDisksAvailable(disks, [diskMount("/new-path", "one")], "other path");
  expect(() => assertDisksAvailable(disks, [first], "busy")).toThrow(
    /busy.*disk for \/deps.*Reuse/,
  );
  expect(() => assertDisksAvailable(disks, [shared], "busy")).toThrow(
    /busy.*disk for \/deps.*wait/,
  );
});

test("refuses unsafe destinations, read-only disks and duplicate attachments", () => {
  const disk = diskMount("/cache");
  const workspace = {
    type: "workspace",
    sourcePath: "/path",
    targetPath: "/cache/sub",
    readOnly: true,
  } as const;
  for (const mounts of [
    [diskMount("/etc/sudoers.d")],
    [{ ...disk, readOnly: true }],
    [disk, { ...disk, targetPath: "/other" }],
  ])
    expect(() => validate({ ...spec, mounts })).toThrow();
  expect(
    validate({
      ...spec,
      mounts: [
        { ...workspace, targetPath: "/project" },
        diskMount("/project/node_modules", "one"),
      ],
    }),
  ).toEqual(vm);
});

test("requires isolated VM settings, a verified local reference and non-overlapping engine storage", () => {
  expect(validate(spec)).toEqual(vm);
  for (const request of [
    { ...spec, removeOnExit: false },
    { ...spec, image: { ...image, reference: "docker.io/library/alpine" } },
    { ...spec, security: { ...spec.security, capabilities: ["NET_ADMIN"] } },
  ]) {
    expect(() => validate(request)).toThrow();
  }
  for (const targetPath of [
    "/var/lib",
    "/var/lib/sandbox-engine/data",
    "/run",
    "/run/sandbox-engine",
    "/run/sb-supervisor.log",
    "/var/run/sandbox-engine",
  ]) {
    expect(() =>
      validate({
        ...spec,
        mounts: [
          {
            type: "workspace",
            sourcePath: "/project",
            readOnly: true,
            targetPath,
          },
        ],
      }),
    ).toThrow("reserved");
  }
});

test("only grants TCP for explicit destinations and rejects ambiguous strict ports", () => {
  const policy = networkPolicy({
    mode: "dns-sni",
    dnsRebindProtection: true,
    allow: [
      { kind: "domain", host: "a.test", ports: [80, 443] },
      { kind: "suffix", host: "b.test", ports: "*" },
      { kind: "ip", host: "192.0.2.3", ports: [22] },
      { kind: "ip", host: "2001:db8::1", ports: [80] },
    ],
  });
  expect(policy.defaultEgress).toBe("deny");
  expect(policy.defaultIngress).toBe("deny");
  expect(policy.rules.map((r) => r.destination)).toEqual([
    { kind: "domain", domain: "a.test" },
    { kind: "domainSuffix", suffix: "b.test" },
    { kind: "cidr", cidr: "192.0.2.3/32" },
    { kind: "cidr", cidr: "2001:db8::1/128" },
  ]);
  for (const rule of policy.rules) {
    expect(rule).toMatchObject({
      protocols: ["tcp"],
      action: "allow",
      direction: "egress",
    });
  }
  expect(policy.rules[0]?.ports).toEqual([
    { start: 80, end: 80 },
    { start: 443, end: 443 },
  ]);
  expect(policy.rules[1]?.ports).toEqual([]);
  expect(() =>
    networkPolicy({
      mode: "strict",
      dnsRebindProtection: true,
      interceptedPorts: [443],
      allow: [{ kind: "domain", host: "a.test", ports: [22] }],
    }),
  ).toThrow("Strict");
  expect(() =>
    networkPolicy({
      mode: "dns-sni",
      dnsRebindProtection: true,
      allow: [{ kind: "domain", host: "a.test", ports: [] }],
    }),
  ).toThrow("TCP");
});

test("published ingress only permits the guest port and leaves egress denied", () => {
  const publication = {
    hostAddress: "127.0.0.1",
    hostPort: 49331,
    instancePort: 8090,
    protocol: "tcp",
  } as const;
  const rules = networkPolicy(vm.network, [publication]);
  expect(rules.defaultEgress).toBe("deny");
  expect(rules.rules).toEqual([
    {
      direction: "ingress",
      action: "allow",
      destination: { kind: "any" },
      protocols: ["tcp"],
      ports: [{ start: 8090, end: 8090 }],
    },
  ]);
  expect(() =>
    networkPolicy(vm.network, [{ ...publication, hostPort: 0 }]),
  ).toThrow("fixed");
});

test("scopes one disk to project, trust, engine set, privilege and UID mapping", () => {
  const disk = (
    kinds: SandboxVmSpec["engines"]["kinds"],
    guestRoot = true,
    storageKey = "a",
    uid = "1000",
    nestedVirtualization = false,
  ) =>
    runWithTestLogger(
      () =>
        diskName({
          ...vm,
          guestRoot,
          nestedVirtualization,
          engines: { ...vm.engines, kinds, storageKey, persistent: true },
        }),
      { variables: { SANDBOX_HOST_UID: uid, SANDBOX_HOST_GID: "1000" } },
    );
  expect(disk([])).toBeUndefined();
  expect(disk(["podman-rootful", "docker"])).toBe(
    disk(["docker", "podman-rootful"]),
  );
  const distinct = [
    disk(["docker", "podman"]),
    disk(["docker-rootful", "podman"]),
    disk(["docker", "podman-rootful"]),
    disk(["docker-rootful", "podman-rootful"]),
    disk(["docker"]),
    disk(["docker", "podman"], false),
    disk(["docker", "podman"], true, "b"),
    disk(["docker", "podman"], true, "a", "1010"),
    disk(["docker", "podman"], true, "a", "1000", true),
  ];
  expect(new Set(distinct).size).toBe(distinct.length);
  expect(() => disk(["docker", "podman-rootful"], false)).toThrow("guest_root");
  expect(() => disk(["podman", "podman-rootful"])).toThrow("engine set");
  expect(
    initArgs(
      canonicalVm({
        ...vm,
        guestRoot: true,
        engines: { ...vm.engines, kinds: ["podman-rootful", "docker-rootful"] },
      }),
    ).slice(-3),
  ).toEqual([
    "microsandbox-entrypoint",
    "docker-rootful-podman-rootful",
    "--guest-root",
  ]);
});

test("serializes one project's lookup and launch without holding the allocation or other project locks", async () => {
  const root = createTestDir("msb-workspaces");
  using resources = new DisposableStack();
  resources.defer(() => cleanupTestDir(root));
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await runWithTestLogger(
    async () => {
      const first = await lock(root, "one");
      using _other = await lock(root, "two");
      using _allocator = await lock(root);
      const second = lock(root, "one");
      await waiting.promise;
      first[Symbol.dispose]();
      resume.resolve();
      using _acquired = await second;
    },
    {
      clock: {
        now: () => 0,
        sleep: async () => {
          waiting.resolve();
          await resume.promise;
        },
      },
    },
  );
});

test("recovers a dead writer without deleting the lock of a new owner", async () => {
  const root = createTestDir("msb-lock");
  using _cleanup = { [Symbol.dispose]: () => cleanupTestDir(root) };
  const dir = path.join(root, "launch");
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, "2147483647-00000000-0000-0000-0000-000000000000"),
    "",
  );
  let now = 0;
  await runWithTestLogger(
    async () => {
      using first = await lock(root);
      first[Symbol.dispose]();
      using _second = await lock(root);
      first[Symbol.dispose]();
      await expect(lock(root)).rejects.toThrow("Timed out waiting");
    },
    {
      clock: {
        now: () => now,
        sleep: async () => {
          now += 60000;
        },
      },
    },
  );
});

test("starts with sparse disks larger than the available host space", async () => {
  const home = createTestDir("msb-capacity");
  using _cleanup = { [Symbol.dispose]: () => cleanupTestDir(home) };
  const root = path.join(home, "volumes", "sb-runtime-v1");
  mkdirSync(root, { recursive: true });
  const limit = 1024 ** 5;
  await preflight(
    root,
    {
      ...vm,
      rootDiskBytes: limit,
      engines: { ...vm.engines, kinds: ["docker"], diskBytes: limit },
    },
    null,
  );
});

test("combines setup space only on the same filesystem", () => {
  const GiB = 1024 ** 3;
  const root = {
    device: 1,
    directory: "/sandboxes",
    growth: 4 * GiB,
    available: 5 * GiB,
  };
  const volume = {
    device: 1,
    directory: "/volumes",
    growth: 2 * GiB,
    available: 5 * GiB,
  };
  expect(() => checkCapacity([root, volume])).toThrow(
    /6\.00 GiB required.*5\.00 GiB available.*1\.00 GiB more/,
  );
  checkCapacity([root, { ...volume, device: 2 }]);
  checkCapacity([root, { ...volume, growth: GiB }]);
  expect(() =>
    checkCapacity([root, { ...volume, device: 2, available: GiB }]),
  ).toThrow("/volumes");
});

describe("active inspection", () => {
  const plan: Launch = {
    physicalName: "sb-physical",
    name: "alias",
    labels: {},
    vm,
    image,
    ports: [],
    mounts: [],
    shm: undefined,
    owner: { uid: 1000, gid: 1000 },
    status: undefined,
    env: {},
  };
  test.each([
    [128 * 1024 * MiB, 131072],
    ["unlimited", 0xffffffff],
    [16 * 1024 * MiB, 16384],
  ] as const)(
    "sets the writable bind quota for %s without granting write access",
    async (bindMountQuotaBytes, quotaMib) => {
      const mounts = [false, true].map((readOnly) => ({
        mount: {
          type: "workspace" as const,
          sourcePath: "/project",
          targetPath: readOnly ? "/ro" : "/rw",
          readOnly,
        },
        source: "/project",
        mirror: !readOnly,
      }));
      const config = await runWithTestLogger(() =>
        createBuilder(
          new LocalContext(),
          { ...plan, vm: { ...vm, bindMountQuotaBytes }, mounts },
          {},
        ).build(),
      );
      expect(config.mounts).toContainEqual(
        expect.objectContaining({ guest: "/rw", quotaMib }),
      );
      expect(config.mounts).toContainEqual(
        expect.objectContaining({
          guest: "/ro",
          quotaMib: null,
          options: expect.objectContaining({ readonly: true }),
        }),
      );
    },
  );

  test("disables periodic metrics sampling in the VM configuration", async () => {
    const config = await runWithTestLogger(() =>
      createBuilder(new LocalContext(), plan, {}).build(),
    );
    expect(config.runtime).toMatchObject({ disableMetricsSample: true });
  });

  test("publishes the assigned SDK identity without accepting a different physical name", () => {
    const root = createTestDir("msb-record");
    using _cleanup = { [Symbol.dispose]: () => cleanupTestDir(root) };
    const physicalName = "sb-00000000-0000-0000-0000-000000000001";
    const launch = { ...plan, physicalName };
    record(root, launch);
    record(root, { ...launch, id: "local:2" });
    expect(loadLaunch(root, physicalName).id).toBe("local:2");
    expect(() => loadLaunch(root, "../other")).toThrow("physical name");
  });
  const active = {
    name: plan.physicalName,
    labels: { "sb.managed": "v1", "sb.alias": "alias" },
    manifest_digest: image.digest,
    pull_policy: "Never",
    security_profile: "default",
    external_mount_policy: "strict",
    runtime: { user: "root" },
    lifecycle: { ephemeral: true },
    patches: [],
    init: { cmd: "/bin/sh", args: initArgs(vm), env: [] },
    env: [],
    resources: {
      cpus: 1,
      max_cpus: 1,
      memory_mib: 256,
      max_memory_mib: 256,
      nested_virt: false,
    },
    image: {
      Oci: {
        reference: image.reference,
        root_disk: { kind: "managed", size_mib: 256 },
      },
    },
    mounts: [],
    network: {
      enabled: true,
      strict: false,
      trust_host_cas: false,
      interface: {},
      max_connections: null,
      nat64_prefixes: ["64:ff9b::/96"],
      secrets: { secrets: [], violation_action: "block-and-log" },
      http: { deny_response: true, deny_response_format: "json" },
      ports: [],
      policy: { default_egress: "deny", default_ingress: "deny", rules: [] },
      dns: { rebind_protection: true, nameservers: [], query_timeout_ms: 5000 },
      tls: {
        enabled: false,
        block_quic_on_intercept: true,
        cache: { capacity: 1000, validity_hours: 24 },
        intercept_ca: { cert_path: null, key_path: null },
        verify_upstream: true,
        intercepted_ports: [443],
        bypass: [],
        scoped_verify_upstream: [],
        upstream_ca_cert: [],
        scoped_upstream_ca_cert: [],
      },
    },
  };
  const identity = { home: "/store", id: "local:42" };
  test("mounts each named disk directly at its target without guest setup", async () => {
    const logical = [
      diskMount("/work/node_modules", "one"),
      diskMount("/project with spaces/deps", "one"),
      diskMount("/nix"),
    ];
    const launch = {
      ...plan,
      mounts: logical.map((mount) => ({
        mount,
        source: mount.storage.id,
        mirror: false,
      })),
    };
    const config = await runWithTestLogger(() =>
      createBuilder(new LocalContext(), launch, {}).build(),
    );
    const options = {
      nodev: true,
      nosuid: true,
      readonly: false,
      noexec: false,
    };
    const mounts = logical.map(({ storage, targetPath }) => ({
      name: storage.id,
      type: "Named",
      guest: targetPath,
      options,
      stat_virtualization: "strict",
      host_permissions: "private",
      follow_root_symlinks: false,
    }));
    expect(config.mounts).toHaveLength(logical.length);
    for (const { name, guest, type } of mounts) {
      expect(config.mounts).toContainEqual(
        expect.objectContaining({ name, guest, type, options }),
      );
    }
    expect(config.init).toEqual(active.init);
    const check = (changes: Record<string, unknown>) =>
      verifyActive(
        launch,
        JSON.stringify({
          name: plan.physicalName,
          status: "Running",
          pending_changes: [],
          active_config: { ...active, mounts, ...changes },
        }),
        identity,
      );
    check({});
    expect(() => check({ mounts: mounts.slice(1) })).toThrow("mounts");
    expect(() =>
      check({
        mounts: mounts.map((m) => ({
          ...m,
          options: { ...options, nosuid: false },
        })),
      }),
    ).toThrow("mounts");
  });

  test("requires explicit active QUIC blocking for strict TLS interception", () => {
    const strict = {
      mode: "strict",
      dnsRebindProtection: true,
      interceptedPorts: [443],
      allow: [],
    } as const;
    const tls = {
      ...active.network.tls,
      enabled: true,
      intercept_ca: {
        cert_path: path.join(identity.home, "sandbox-tls", "42", "ca.crt"),
        key_path: path.join(identity.home, "sandbox-tls", "42", "ca.key"),
      },
    };
    const check = (fields: Record<string, unknown>) =>
      verifyNetwork(
        { ...active.network, strict: true, tls: { ...tls, ...fields } },
        strict,
        [],
        identity,
      );
    check({});
    for (const change of [
      { block_quic_on_intercept: false },
      { block_quic_on_intercept: undefined },
      { block_quic_on_intercept: undefined, block_quic: false },
      { block_quic: false },
      { intercept_ca: undefined },
      { intercept_ca: { ...tls.intercept_ca, key_path: "/other" } },
      { verify_upstream: undefined },
      { bypass: ["example.org"] },
      { intercepted_ports: [] },
    ]) {
      expect(() => check(change)).toThrow("network policy");
    }
  });
  const verify = (
    changes: Record<string, unknown>,
    nestedVirtualization = false,
  ) =>
    verifyActive(
      { ...plan, vm: { ...vm, nestedVirtualization } },
      JSON.stringify({
        name: plan.physicalName,
        status: "Running",
        pending_changes: [],
        config: active,
        active_config: { ...active, ...changes },
      }),
      identity,
    );
  test.each([true, false])(
    "requires explicit active nesting to match %s without guest root or engines",
    (enabled) => {
      const resources = (nested_virt: boolean | undefined) => ({
        resources: { ...active.resources, nested_virt },
      });
      verify(resources(enabled), enabled);
      expect(() => verify(resources(!enabled), enabled)).toThrow(
        "Cannot verify",
      );
      expect(() => verify(resources(undefined), enabled)).toThrow(
        "Cannot verify",
      );
    },
  );

  test("accepts inherited image metadata but requires the exact Sandbox labels", () => {
    const labels = {
      ...active.labels,
      "dockerfile.hash": "abc",
      "io.buildah.version": "1.42",
    };
    verify({ labels });
    expect(() =>
      verify({ labels: { ...labels, "sb.alias": "other" } }),
    ).toThrow("labels");
    expect(() =>
      verify({ labels: { ...labels, "sb.label.extra": "other" } }),
    ).toThrow("labels");
  });

  test("identifies a mismatched section without printing configuration values", () => {
    expect(() => verify({ mounts: [{ guest: "/private" }] })).toThrow(
      /Cannot verify .*: mounts\.$/,
    );
  });

  test("refuses drift even when saved labels and desired configuration still match", () => {
    verify({});
    for (const change of [
      { manifest_digest: "other" },
      { mounts: [{ guest: "/unknown" }] },
      { vsock: { routes: [{}] } },
      { resources: { ...active.resources, cpus: 2 } },
      { init: null },
      { network: { ...active.network, ports: [{}] } },
      {
        network: { ...active.network, interface: { ipv4_pool: "10.0.0.0/8" } },
      },
      { network: { ...active.network, nat64_prefixes: [] } },
      { network: { ...active.network, secrets: { secrets: [{}] } } },
      { network: { ...active.network, outbound_proxy: {} } },
      { network: { ...active.network, tls: undefined } },
      { network: { ...active.network, trust_host_cas: true } },
      {
        network: {
          ...active.network,
          policy: { ...active.network.policy, default_egress: "allow" },
        },
      },
      {
        network: {
          ...active.network,
          tls: { ...active.network.tls, verify_upstream: false },
        },
      },
      {
        network: {
          ...active.network,
          dns: { ...active.network.dns, rebind_protection: false },
        },
      },
    ]) {
      expect(() => verify(change)).toThrow();
    }
  });
});

test("uses Linux guest signals and limits log requests to supervisor output", () => {
  expect(linuxSignal("SIGUSR1")).toBe(10);
  expect(linuxSignal("SIGTERM")).toBe(15);
  expect(logCommand(4, true).command).toEqual([
    "/usr/bin/tail",
    "-f",
    "--sleep-interval=0.02",
    "-n",
    "4",
    "/run/sb-supervisor.log",
  ]);
  expect(() => logCommand(-1, false)).toThrow();
});
