import { describe, expect, test } from "bun:test";
import type {
  SandboxInstanceSpec,
  SandboxVmSpec,
} from "#platform/container-runtime/index.js";
import {
  computeContainerHash,
  computeRuntimeContainerHash,
} from "./container-hashing.js";

function createSpec(
  overrides: Partial<SandboxInstanceSpec> = {},
): SandboxInstanceSpec {
  return {
    name: "sandbox-project",
    image: { reference: "sha256:image", digest: "sha256:image" },
    labels: { "sandbox.project": "project", "sandbox.hash": "excluded" },
    environment: { B: "2", A: "1" },
    mounts: [
      {
        type: "workspace",
        sourcePath: "/host",
        targetPath: "/workspace",
        readOnly: false,
      },
    ],
    ports: [{ hostPort: 3000, instancePort: 3000, protocol: "tcp" }],
    init: true,
    removeOnExit: true,
    resources: { sharedMemorySize: "1g" },
    security: { capabilities: ["NET_ADMIN"], nestedContainerRuntime: false },
    ...overrides,
  };
}

function hash(
  spec: SandboxInstanceSpec,
  overrides: Partial<{
    readonly version: string;
    readonly runtime: "apple-container" | "docker" | "podman";
    readonly runtimeCompatibilityIdentity: string;
    readonly imageIdentity: string;
  }> = {},
) {
  return computeContainerHash({
    version: "1.0.0",
    runtime: "docker",
    runtimeCompatibilityIdentity: "docker",
    imageIdentity: "sha256:image",
    spec,
    ...overrides,
  });
}

describe("computeContainerHash", () => {
  test("normalizes the guest engine set but separates engine modes, policy, trust, VM sizes and imports", () => {
    const vm: SandboxVmSpec = {
      network: { mode: "dns-sni", dnsRebindProtection: false, allow: [] },
      cpus: 2,
      memoryBytes: 2 ** 30,
      rootDiskBytes: 2 ** 31,
      bindMountQuotaBytes: "unlimited",
      guestRoot: true,
      nestedVirtualization: false,
      engines: {
        kinds: ["docker", "podman"],
        diskBytes: 2 ** 32,
        persistent: true,
        storageKey: "approved",
      },
      hostEndpoints: [{ guestPort: 49152, socketPath: "/tmp/a" }],
    };
    const vmHash = (changes: Partial<SandboxVmSpec> = {}) =>
      hash(createSpec({ vm: { ...vm, ...changes } }));
    expect(
      vmHash({
        engines: { ...vm.engines, kinds: ["podman", "docker"] },
        hostEndpoints: [{ guestPort: 49152, socketPath: "/tmp/b" }],
      }),
    ).toBe(vmHash());
    const hashes = [
      vmHash(),
      ...(
        [
          [],
          ["docker"],
          ["podman"],
          ["docker-rootful", "podman"],
          ["docker", "podman-rootful"],
          ["docker-rootful", "podman-rootful"],
        ] as const
      ).map((kinds) => vmHash({ engines: { ...vm.engines, kinds } })),
      vmHash({ engines: { ...vm.engines, persistent: false } }),
      vmHash({ engines: { ...vm.engines, diskBytes: 2 ** 33 } }),
      vmHash({ engines: { ...vm.engines, storageKey: "changed" } }),
      vmHash({ cpus: 4 }),
      vmHash({ memoryBytes: 2 ** 31 }),
      vmHash({ rootDiskBytes: 2 ** 32 }),
      vmHash({ bindMountQuotaBytes: 2 ** 32 }),
      vmHash({ guestRoot: false }),
      vmHash({ nestedVirtualization: true }),
      vmHash({ network: { ...vm.network, dnsRebindProtection: true } }),
      vmHash({ network: { mode: "full", dnsRebindProtection: false } }),
      vmHash({
        network: {
          mode: "strict",
          dnsRebindProtection: false,
          allow: [],
          interceptedPorts: [443],
        },
      }),
      hash(
        createSpec({ vm, image: { reference: "new", digest: "sha256:image" } }),
      ),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  test("is stable for equivalent map order", () => {
    const left = hash(createSpec());
    const right = hash(createSpec({ environment: { A: "1", B: "2" } }));
    expect(left).toBe(right);
  });

  test("excludes generated name and hash label", () => {
    const left = hash(createSpec());
    const right = hash(
      createSpec({
        name: "sandbox-project-2",
        labels: { "sandbox.hash": "different", "sandbox.project": "project" },
      }),
    );
    expect(left).toBe(right);
  });

  test.each([
    ["environment", createSpec({ environment: { A: "changed" } })],
    ["mount", createSpec({ mounts: [] })],
    ["port", createSpec({ ports: [] })],
    ["resource", createSpec({ resources: { sharedMemorySize: "2g" } })],
    [
      "security",
      createSpec({
        security: { capabilities: [], nestedContainerRuntime: false },
      }),
    ],
  ])("changes for a structural %s change", (_name, spec) => {
    expect(hash(spec)).not.toBe(hash(createSpec()));
  });

  test("changes for runtime, compatibility, version, and image identity", () => {
    const spec = createSpec();
    const baseline = hash(spec);
    expect(hash(spec, { runtime: "podman" })).not.toBe(baseline);
    expect(
      hash(spec, { runtimeCompatibilityIdentity: "changed-bridge" }),
    ).not.toBe(baseline);
    expect(hash(spec, { version: "2.0.0" })).not.toBe(baseline);
    expect(hash(spec, { imageIdentity: "sha256:other" })).not.toBe(baseline);
  });

  test("reads a fresh bridge resolver identity without changing image identity", async () => {
    let bridgeResolverIdentity = "bridge-a";
    const service = {
      runtime: "apple-container" as const,
      getCompatibilityIdentity: async () => bridgeResolverIdentity,
    };
    const options = {
      version: "1.0.0",
      service,
      imageIdentity: "sha256:image",
      spec: createSpec(),
    };

    const first = await computeRuntimeContainerHash(options);
    bridgeResolverIdentity = "bridge-b";
    const second = await computeRuntimeContainerHash(options);

    expect(first).not.toBe(second);
    expect(options.imageIdentity).toBe("sha256:image");
    expect(options.spec.image.digest).toBe("sha256:image");
  });

  test("preserves mount order", () => {
    const first = createSpec({
      mounts: [
        {
          type: "workspace",
          sourcePath: "/one",
          targetPath: "/data",
          readOnly: true,
        },
        {
          type: "workspace",
          sourcePath: "/two",
          targetPath: "/data/nested",
          readOnly: false,
        },
      ],
    });
    expect(hash(first)).not.toBe(
      hash({ ...first, mounts: [...first.mounts].reverse() }),
    );
  });
});
