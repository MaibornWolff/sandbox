import { createHash } from "node:crypto";
import type { Config } from "#modules/configuration/index.js";
import {
  HOOK_BOOT_ENV,
  serializeBootHooks,
} from "#modules/sandbox-hooks/index.js";
import { getFinalImage } from "#modules/sandbox-images/index.js";
import {
  ensureRuntimeStorage,
  getNamedVolumeName,
} from "#modules/sandbox-resources/index.js";
import {
  type CachedSandboxPackage,
  SANDBOX_RUNTIME_LABEL,
} from "#modules/sandbox-runtime/index.js";
import { getSandboxSettings } from "#modules/sandbox-settings/index.js";
import {
  getPersistentMounts,
  projectDiskKey,
  type VolumeTarget,
} from "#modules/storage/index.js";
import type {
  PublishedPort,
  RuntimeId,
  SandboxInstanceSpec,
  SandboxMount,
  SandboxNetworkPolicy,
  SandboxStorageOperations,
  SandboxStorageSpec,
  SandboxVmSpec,
} from "#platform/container-runtime/index.js";
import { runtimeCapabilities } from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { splitColonString, windowsPathToDocker } from "#shared/text/index.js";
import {
  SANDBOX_PROJECT_DIR_LABEL,
  SANDBOX_PROJECT_LABEL,
} from "../container-labels.js";
import {
  validateContainerMountDestinations,
  validateMountPath,
} from "../mount-validation.js";
import {
  addIdeBridgePortEnvironment,
  logEnvironmentVariables,
} from "./environment-arguments.js";
import { logCustomMounts, logMounts } from "./mount-arguments.js";

interface SandboxInstanceSpecRuntime {
  readonly runtime: RuntimeId;
  readonly hostAccessName: string;
  readonly hostNetwork: SandboxNetworkPolicy | undefined;
  readonly storage: SandboxStorageOperations;
}

interface BuildSandboxInstanceSpecOptions {
  readonly runtimePackage: CachedSandboxPackage;
  readonly config: Config;
  readonly projectRoot: string;
  readonly projectSlug: string;
}

function vmMount(mount: SandboxMount): SandboxMount {
  return { ...mount, targetPath: mount.targetPath.replace(/\/+$/u, "") };
}

function vmSpec(
  config: Config,
  network: SandboxNetworkPolicy,
  projectRoot: string,
  mounts: readonly SandboxMount[],
  snapshotSources: ReadonlyMap<string, string>,
): SandboxVmSpec {
  const options = config.runtimes.microsandbox;
  const kinds = [...options.containerEngines].sort();
  const persistent = kinds.length > 0 && options.containerEnginePersist;
  const storageKey = createHash("sha256")
    .update(
      JSON.stringify({
        projectRoot,
        // Editing a copied setting changes the VM snapshot, not the engine disk's access scope.
        mounts: mounts.map((mount) => {
          const sourcePath = snapshotSources.get(mount.targetPath);
          return sourcePath ? { ...mount, sourcePath } : mount;
        }),
        network,
        ports: config.ports,
        settings: config.settings,
        clipboard: config.clipboard,
        commands: config.allowHostCommands,
      }),
    )
    .digest("hex");
  return {
    network,
    cpus: options.cpus,
    memoryBytes: options.memoryBytes,
    rootDiskBytes: options.rootDiskBytes,
    bindMountQuotaBytes: options.bindMountQuotaBytes,
    guestRoot: options.guestRoot,
    nestedVirtualization: options.nestedVirtualization,
    engines: {
      kinds,
      diskBytes: options.containerEngineDiskBytes,
      persistent,
      storageKey,
    },
    hostEndpoints: [],
  };
}

function parseMount(value: string): SandboxMount {
  const parts = splitColonString(value);
  const source = parts[0];
  const target = parts[1];
  if (!source || !target) throw new Error(`Invalid container mount: ${value}`);
  return {
    type: "workspace",
    sourcePath: source,
    targetPath: windowsPathToDocker(target),
    readOnly: parts[2] !== "rw",
  };
}

function parsePortRange(value: string): number[] {
  const [firstText, lastText] = value.split("-", 2);
  const first = Number(firstText);
  const last = lastText ? Number(lastText) : first;
  if (
    !Number.isInteger(first) ||
    !Number.isInteger(last) ||
    first < 1 ||
    last > 65_535 ||
    first > last
  ) {
    throw new Error(`Invalid published port range: ${value}`);
  }
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

function parsePublishedPorts(value: string): PublishedPort[] {
  const [mapping, protocolText] = value.split("/", 2);
  const protocol = protocolText ?? "tcp";
  if (protocol !== "tcp" && protocol !== "udp") {
    throw new Error(`Invalid published port protocol: ${value}`);
  }
  const parts = mapping?.split(":") ?? [];
  const containerRange = parsePortRange(parts.at(-1) ?? "");
  const hostRange = parsePortRange(parts.at(-2) ?? parts.at(-1) ?? "");
  if (hostRange.length !== containerRange.length) {
    throw new Error(`Published port ranges must have equal lengths: ${value}`);
  }
  const hostAddress =
    parts.length > 2 ? parts.slice(0, -2).join(":") : undefined;
  return hostRange.map((hostPort, index) => ({
    ...(hostAddress ? { hostAddress } : {}),
    hostPort,
    instancePort: containerRange[index] as number,
    protocol,
  }));
}

function bootEnvironment(runtime: SandboxInstanceSpecRuntime, config: Config) {
  const environment: Record<string, string> = {
    SANDBOX: "1",
    SANDBOX_RUNTIME: runtime.runtime,
  };
  if (runtime.hostNetwork) {
    const engines = config.runtimes.microsandbox.containerEngines;
    environment.XDG_RUNTIME_DIR = "/run/sandbox-engine/user";
    if (engines.includes("docker") || engines.includes("docker-rootful")) {
      environment.DOCKER_HOST = engines.includes("docker-rootful")
        ? "unix:///run/sandbox-engine/docker.sock"
        : "unix:///run/sandbox-engine/user/docker.sock";
      environment.DOCKER_BUILDKIT = "1";
    }
  } else {
    environment.SANDBOX_HOST_ACCESS_NAME = runtime.hostAccessName;
    const idePort = addIdeBridgePortEnvironment([]);
    if (idePort) {
      environment.CLAUDE_CODE_SSE_PORT = idePort;
    }
    environment.SANDBOX_FIREWALL = JSON.stringify({
      enabled: true,
      fullNetwork: config.fullNetwork,
      noProxy: config.noProxy,
      allowNetwork: config.allowNetwork,
    });
    if (config.noProxy) {
      environment.SANDBOX_NO_PROXY = "1";
    }
  }

  return environment;
}

function diskTargets(runtime: RuntimeId, volumes: readonly VolumeTarget[]) {
  if (runtime === "docker" || runtime === "podman") {
    const sized = volumes.find((volume) => volume.sizeBytes !== undefined);
    if (sized)
      throw new Error(
        `${runtime} cannot enforce a disk size for ${sized.containerPath}. Remove size from persist_paths.`,
      );
  }
  return volumes
    .filter((volume) => !volume.useNamedVolume)
    .map((volume) => volume.containerPath);
}

function diskSpec(
  projectRoot: string,
  { containerPath: target, global, sizeBytes }: VolumeTarget,
): SandboxStorageSpec {
  const project = global ? undefined : projectDiskKey(projectRoot);
  return {
    key: createHash("sha256")
      .update(JSON.stringify([project, target]))
      .digest("hex"),
    scope: global ? "global" : "project",
    disk: { project, bytes: sizeBytes },
  };
}

export async function buildSandboxInstanceSpec(
  runtime: SandboxInstanceSpecRuntime,
  options: BuildSandboxInstanceSpecOptions,
): Promise<SandboxInstanceSpec> {
  const { config, projectRoot, projectSlug } = options;
  const logger = getLogger();
  logger.startTiming("Build container specification");

  if (
    (runtimeCapabilities(runtime.runtime).networkEnforcement === "host") !==
    Boolean(runtime.hostNetwork)
  ) {
    throw new Error("The network policy does not match the selected runtime.");
  }
  validateMountPath(projectRoot);
  if (!projectRoot.startsWith("/") && !/^[A-Za-z]:/u.test(projectRoot)) {
    throw new Error(
      `Project root must be an absolute path, got: "${projectRoot}".\n` +
        "This is a bug. Please report it with your project's git configuration.",
    );
  }

  const targetProjectRoot = windowsPathToDocker(projectRoot);
  const workspaceReadOnly = config.readonly;
  const mounts: SandboxMount[] = [
    {
      type: "workspace",
      sourcePath: projectRoot,
      targetPath: targetProjectRoot,
      readOnly: workspaceReadOnly,
    },
  ];
  const environment = bootEnvironment(runtime, config);
  logger.startTiming("Fetch mounts");
  const persistentResult = await getPersistentMounts(
    projectRoot,
    config.persistPaths,
  );
  const { volumes } = persistentResult;
  const disks = diskTargets(runtime.runtime, volumes);
  if (disks.length) environment.SANDBOX_DISK_MOUNTS = JSON.stringify(disks);
  const customMounts = config.mounts.map(parseMount);
  const preparedSettings = await getSandboxSettings().createContainerSetup({
    projectRoot,
    entries: config.settings,
    persistentMounts: persistentResult.mounts,
    directMounts: [
      ...volumes,
      ...customMounts.map((mount) => ({
        containerPath: mount.targetPath,
        mode: mount.readOnly ? ("ro" as const) : ("rw" as const),
      })),
      {
        containerPath: options.runtimePackage.mount.containerPath,
        mode: "ro",
      },
    ],
  });
  logger.endTiming("Fetch mounts");

  validateContainerMountDestinations(
    options.runtimePackage.mount.containerPath,
    [
      targetProjectRoot,
      ...persistentResult.mounts.map((mount) => mount.containerPath),
      ...preparedSettings.mounts.map((mount) => mount.containerPath),
      ...volumes.map((mount) => mount.containerPath),
      ...customMounts.map((mount) => mount.targetPath),
    ],
  );
  Object.assign(environment, preparedSettings.environment);

  logMounts(persistentResult.mounts, "Persistent mounts");
  logMounts([...preparedSettings.mounts], "Settings mounts");
  for (const mount of [
    ...persistentResult.mounts,
    ...preparedSettings.mounts,
  ]) {
    mounts.push({
      type: "workspace",
      sourcePath: mount.hostPath,
      targetPath: mount.containerPath,
      readOnly: mount.mode === "ro",
    });
  }
  for (const volume of volumes) {
    const { containerPath: targetPath, useNamedVolume } = volume;
    const storage = useNamedVolume
      ? await ensureRuntimeStorage(runtime, {
          key: getNamedVolumeName(useNamedVolume),
          scope: "global",
        })
      : await runtime.storage.ensure(diskSpec(projectRoot, volume));
    mounts.push({ type: "storage", storage, targetPath, readOnly: false });
  }
  logCustomMounts(config.mounts, "Custom mounts");
  mounts.push(...customMounts);
  const instanceMounts = runtime.hostNetwork ? mounts.map(vmMount) : mounts;
  const vm = runtime.hostNetwork
    ? vmSpec(
        config,
        runtime.hostNetwork,
        projectRoot,
        instanceMounts,
        preparedSettings.snapshotSources,
      )
    : undefined;
  const packageMount = options.runtimePackage.mount;
  const runtimeMount = {
    type: "workspace" as const,
    sourcePath: packageMount.hostPath,
    targetPath: packageMount.containerPath,
    readOnly: true,
  };

  logEnvironmentVariables(
    "Startup",
    Object.entries(environment).map(([name, value]) => `${name}=${value}`),
  );
  const hookBootPlan = serializeBootHooks(config.hooks, targetProjectRoot);
  if (hookBootPlan !== undefined) environment[HOOK_BOOT_ENV] = hookBootPlan;
  const spec: SandboxInstanceSpec = {
    vm,
    name: "",
    image: { reference: getFinalImage(projectRoot), digest: "" },
    labels: {
      [SANDBOX_PROJECT_LABEL]: projectSlug,
      [SANDBOX_PROJECT_DIR_LABEL]: projectRoot,
      [SANDBOX_RUNTIME_LABEL]: options.runtimePackage.id,
    },
    environment,
    mounts: [...instanceMounts, runtimeMount],
    ports: config.ports.flatMap(parsePublishedPorts),
    init: true,
    removeOnExit: true,
    resources: {
      ...(config.shmSize ? { sharedMemorySize: config.shmSize } : {}),
    },
    security: {
      capabilities: runtime.hostNetwork ? [] : ["NET_ADMIN"],
      nestedContainerRuntime: false,
    },
  };
  logger.endTiming("Build container specification");
  return spec;
}
