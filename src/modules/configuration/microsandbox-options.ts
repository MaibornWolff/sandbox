import { z } from "zod/v4";
import type {
  MicrosandboxOptions,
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
  if (!tool.success)
    throw new Error(
      `Invalid sandbox-install-engines command in ${file}. Use one line with literal tool names and optional @X.Y.Z versions.`,
    );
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
    )
      continue;
    for (const arg of args) {
      const tool = parseInstallerTool(arg, file);
      if (tool === "microsandbox") continue;
      const name = tool.replace(/-rootful$/u, "");
      if (engines.has(name))
        throw new Error(`Specify ${name} only once in ${file}.`);
      engines.set(name, tool);
    }
  }
  return [...engines.values()].sort();
}

function checkProjectOptions(
  user: MicrosandboxOptions,
  next: MicrosandboxOptions,
): void {
  const conflicts = {
    builder: next.builder !== user.builder,
    cpus: next.cpus > user.cpus,
    memory: next.memoryBytes > user.memoryBytes,
    root_disk: next.rootDiskBytes > user.rootDiskBytes,
    container_engine_disk:
      next.containerEngineDiskBytes > user.containerEngineDiskBytes,
    net_strict: user.netStrict && !next.netStrict,
    dns_rebind_protection:
      user.dnsRebindProtection && !next.dnsRebindProtection,
    guest_root: !user.guestRoot && next.guestRoot,
    nested_virtualization:
      !user.nestedVirtualization && next.nestedVirtualization,
    container_engine_persist:
      !user.containerEnginePersist && next.containerEnginePersist,
  };
  for (const [field, conflict] of Object.entries(conflicts)) {
    if (conflict)
      throw new Error(
        `Project runtimes.microsandbox.${field} conflicts with the user settings.`,
      );
  }
}

export function mergeMicrosandboxOptions(
  base: MicrosandboxOptions,
  input: z.infer<typeof microsandboxSchema>,
  source: "global" | "project",
): MicrosandboxOptions {
  const next = {
    builder: input.builder ?? base.builder,
    cpus: input.cpus ?? base.cpus,
    memoryBytes: input.memory ?? base.memoryBytes,
    rootDiskBytes: input.root_disk ?? base.rootDiskBytes,
    netStrict: input.net_strict ?? base.netStrict,
    dnsRebindProtection:
      input.dns_rebind_protection ?? base.dnsRebindProtection,
    guestRoot: input.guest_root ?? base.guestRoot,
    nestedVirtualization:
      input.nested_virtualization ?? base.nestedVirtualization,
    containerEngines: base.containerEngines,
    containerEngineDiskBytes:
      input.container_engine_disk ?? base.containerEngineDiskBytes,
    containerEnginePersist:
      input.container_engine_persist ?? base.containerEnginePersist,
  };
  if (source === "project") checkProjectOptions(base, next);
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

export function formatMicrosandboxOptions(
  options: MicrosandboxOptions,
  fullNetwork: boolean,
): string[] {
  const engines = options.containerEngines.map((engine) =>
    engine.endsWith("-rootful") ? engine : `rootless ${engine}`,
  );
  const mode = fullNetwork
    ? "full network"
    : options.netStrict
      ? "strict (TLS inspection)"
      : "DNS/SNI";
  const mib = (bytes: number) => `${bytes / 1024 ** 2} MiB`;
  return [
    `Builder: ${options.builder}`,
    `CPUs: ${options.cpus}, memory: ${mib(options.memoryBytes)}, root disk: ${mib(options.rootDiskBytes)}`,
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
          `Engine disk: ${mib(options.containerEngineDiskBytes)} (${options.containerEnginePersist ? "persistent" : "disposable"})`,
        ]),
  ];
}
