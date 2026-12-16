import { z } from "zod/v4";
import type {
  ContainerRuntimeOptions,
  MicrosandboxOptions,
  RuntimeId,
  SandboxContainerEngine,
} from "#platform/container-runtime/index.js";
import { pathExists, readTextFile } from "#platform/filesystem/index.js";
import { getGlobalDockerfilePath } from "./config-paths.js";

const size = z
  .string()
  .regex(/^[1-9]\d*[MG]$/i, 'Use a positive size such as "512M" or "4G".')
  .transform(
    (value) =>
      Number(value.slice(0, -1)) *
      (value.toUpperCase().endsWith("G") ? 1024 ** 3 : 1024 ** 2),
  )
  .pipe(
    z
      .int()
      .positive()
      .max(0xffffffff * 1024 ** 2),
  );

export const microsandboxSchema = z.strictObject({
  builder: z.enum(["auto", "podman", "docker", "vm"]).optional(),
  cpus: z.int().min(1).max(255).optional(),
  memory: size.optional(),
  root_disk: size.optional(),
  bind_mount_quota: z.union([size, z.literal("unlimited")]).optional(),
  net_strict: z.boolean().optional(),
  dns_rebind_protection: z.boolean().optional(),
  guest_root: z.boolean().optional(),
  nested_virtualization: z.boolean().optional(),
  container_engine_disk: size.optional(),
  container_engine_persist: z.boolean().optional(),
});

const installerTool = z.enum([
  "docker",
  "docker-rootful",
  "podman",
  "podman-rootful",
  "microsandbox",
]);

function parseInstallerTool(arg: string, file: string) {
  const tool = installerTool.safeParse(arg.replace(/@\d+\.\d+\.\d+$/u, ""));
  if (!tool.success) {
    throw new Error(
      `Invalid sandbox-install-engines command in ${file}. Use one line with literal tool names and optional @X.Y.Z versions.`,
    );
  }
  return tool.data;
}

export function userImageEngines(): SandboxContainerEngine[] {
  const file = getGlobalDockerfilePath();
  if (!pathExists(file)) return [];
  const engines = new Map<string, SandboxContainerEngine>();
  for (const line of readTextFile(file).split(/\r?\n/u)) {
    const [instruction, command, ...args] = line.trim().split(/\s+/u);
    if (
      instruction?.toUpperCase() !== "RUN" ||
      command !== "sandbox-install-engines"
    ) {
      continue;
    }
    for (const arg of args) {
      const tool = parseInstallerTool(arg, file);
      if (tool === "microsandbox") continue;
      const name = tool.replace(/-rootful$/u, "");
      if (engines.has(name)) {
        throw new Error(`Specify ${name} only once in ${file}.`);
      }
      engines.set(name, tool);
    }
  }
  return [...engines.values()].sort();
}

type VmSettings = z.infer<typeof microsandboxSchema>;

export function mergeMicrosandboxOptions(
  base: MicrosandboxOptions,
  input: VmSettings | undefined,
  source: "global" | "project",
): MicrosandboxOptions {
  function setting<K extends keyof VmSettings>(
    key: K,
    previous: NonNullable<VmSettings[K]>,
    limit: "fixed" | "minimum" | "maximum",
  ): NonNullable<VmSettings[K]> {
    const value = input?.[key] ?? previous;
    if (source === "global" || value === previous) return value;
    if (limit === "minimum" && value > previous) return value;
    if (
      limit === "maximum" &&
      value !== "unlimited" &&
      (previous === "unlimited" || value < previous)
    )
      return value;
    throw new Error(
      `Project runtimes.microsandbox.${key} conflicts with the user settings.`,
    );
  }

  const next = {
    ...base,
    builder: setting("builder", base.builder, "fixed"),
    cpus: setting("cpus", base.cpus, "maximum"),
    memoryBytes: setting("memory", base.memoryBytes, "maximum"),
    rootDiskBytes: setting("root_disk", base.rootDiskBytes, "maximum"),
    bindMountQuotaBytes: setting(
      "bind_mount_quota",
      base.bindMountQuotaBytes,
      "maximum",
    ),
    containerEngineDiskBytes: setting(
      "container_engine_disk",
      base.containerEngineDiskBytes,
      "maximum",
    ),
    netStrict: setting("net_strict", base.netStrict, "minimum"),
    dnsRebindProtection: setting(
      "dns_rebind_protection",
      base.dnsRebindProtection,
      "minimum",
    ),
    guestRoot: setting("guest_root", base.guestRoot, "maximum"),
    nestedVirtualization: setting(
      "nested_virtualization",
      base.nestedVirtualization,
      "maximum",
    ),
    containerEnginePersist: setting(
      "container_engine_persist",
      base.containerEnginePersist,
      "maximum",
    ),
  };
  if (
    next.containerEngines.some((engine) => engine.endsWith("-rootful")) &&
    !next.guestRoot
  ) {
    throw new Error(
      "Rootful engines in the user Dockerfile require guest_root = true under [runtimes.microsandbox]. Use docker or podman for rootless mode.",
    );
  }
  return next;
}

function networkMode(fullNetwork: boolean, strict: boolean) {
  if (fullNetwork) return "full network";
  return strict ? "strict (TLS inspection)" : "DNS/SNI";
}

export function formatRuntimeOptions(
  runtime: RuntimeId | undefined,
  runtimes: ContainerRuntimeOptions,
  fullNetwork: boolean,
): string[] {
  if (runtime !== "microsandbox") return [];
  const options = runtimes.microsandbox;
  const engines = options.containerEngines.map((engine) =>
    engine.endsWith("-rootful") ? engine : `rootless ${engine}`,
  );
  const mode = networkMode(fullNetwork, options.netStrict);
  const persistence = options.containerEnginePersist
    ? "persistent"
    : "disposable";
  const mib = (bytes: number) => `${bytes / 1024 ** 2} MiB`;
  return [
    `Builder: ${options.builder}`,
    `CPUs: ${options.cpus}, memory: ${mib(options.memoryBytes)}, root disk: ${mib(options.rootDiskBytes)}`,
    `Bind mount quota: ${options.bindMountQuotaBytes === "unlimited" ? "unlimited (SDK maximum: just under 4 PiB)" : mib(options.bindMountQuotaBytes)}`,
    `Host network enforcement: ${mode}`,
    `DNS rebinding protection: ${options.dnsRebindProtection ? "enabled" : "disabled"}`,
    "Managed proxy: disabled. Network request logs are unavailable.",
    ...(fullNetwork
      ? ["Outbound access includes private and host destinations."]
      : []),
    `Passwordless sudo: ${options.guestRoot ? "enabled" : "disabled"}`,
    `Nested virtualization: ${options.nestedVirtualization ? "enabled" : "disabled"}`,
    `Container engines: ${engines.join(", ") || "none"}`,
    ...(engines.length === 0
      ? []
      : [
          `Engine disk: ${mib(options.containerEngineDiskBytes)} (${persistence})`,
        ]),
  ];
}
