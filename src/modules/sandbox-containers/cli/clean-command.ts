import {
  getConfigurationService,
  type PersistPath,
} from "#modules/configuration/index.js";
import { removeUnusedManagedImages } from "#modules/sandbox-images/index.js";
import {
  CACHE_VOLUME,
  getNamedVolumeName,
  removeRuntimeStorage,
} from "#modules/sandbox-resources/index.js";
import { cleanupCurrentSandboxRuntimeCache } from "#modules/sandbox-runtime/index.js";
import {
  getProjectPersistDir,
  projectDiskKey,
} from "#modules/storage/index.js";
import {
  getRuntimeProvider,
  type RuntimeId,
  runtimeCapabilities,
  type SandboxRuntime,
  type SandboxRuntimeSelection,
} from "#platform/container-runtime/index.js";
import { pathExists, removeDirectory } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { confirmDestruction } from "#platform/terminal/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { findSandboxContainers } from "../lifecycle/container-discovery.js";
import type { CleanOptions } from "../sandbox-options.js";

/**
 * Remove containers by IDs
 */
async function removeContainers(
  service: SandboxRuntime,
  containerIds: string[],
): Promise<void> {
  const logger = getLogger();
  for (const id of containerIds) {
    try {
      if (service.capabilities.kind === "vm") {
        await service.instances.stopAndRemove(id);
      } else {
        await service.instances.remove(id, { force: true });
      }
      logger.success(`Removed container: ${id.substring(0, 12)}`);
    } catch (err) {
      logger.error(`Failed to remove container ${id}: ${getErrorMessage(err)}`);
    }
  }
}

async function removeVolumes(
  runtime: SandboxRuntime,
  persistPaths: readonly PersistPath[],
): Promise<void> {
  const namedStorage = persistPaths.flatMap((persistPath) =>
    persistPath.useNamedVolume
      ? [
          {
            key: getNamedVolumeName(persistPath.useNamedVolume),
            scope: "global" as const,
          },
        ]
      : [],
  );
  const storageSpecs = [
    { key: CACHE_VOLUME, scope: "global" as const },
    ...namedStorage,
  ];
  const logger = getLogger();

  for (const spec of storageSpecs) {
    try {
      const removed = await removeRuntimeStorage(runtime, spec);
      if (removed) logger.success(`Removed volume: ${spec.key}`);
      else logger.info(`Volume ${spec.key} not found (already removed)`);
    } catch (error) {
      const message = getErrorMessage(error);
      logger.error(`Failed to remove volume ${spec.key}: ${message}`);
    }
  }
}

/**
 * Remove persistent data directory for current project
 */
async function removePersistentData(projectRoot: string): Promise<void> {
  const persistPath = getProjectPersistDir(projectRoot);
  const logger = getLogger();

  if (pathExists(persistPath)) {
    try {
      removeDirectory(persistPath);
      logger.success(`Removed persistent data: ${persistPath}`);
    } catch (err) {
      logger.error(`Failed to remove persistent data: ${getErrorMessage(err)}`);
    }
  } else {
    logger.info("Persistent data directory not found (already removed)");
  }
}

/**
 * Check if confirmation prompt is needed
 * @testonly
 */
export function shouldPromptForConfirmation(options: CleanOptions): boolean {
  return Boolean(options.data && !options.force);
}

/**
 * Build confirmation message
 * @testonly
 */
export function buildConfirmationMessage(
  options: CleanOptions,
  runtime: RuntimeId,
  projectRoot: string,
): string {
  const vm = runtimeCapabilities(runtime).kind === "vm";
  const instances = vm ? "Sandbox VMs" : "Sandbox containers";
  const removal = options.all
    ? `This will stop running ${instances} and remove all ${instances} across projects.`
    : `This will remove only stopped ${instances} across projects.`;
  if (!options.data) return removal;
  const storage =
    vm || runtime === "apple-container" ? "named directories" : "named volumes";
  return [
    removal,
    `It will delete the current project's persistent data from bind mounts at ${getProjectPersistDir(projectRoot)}.`,
    "It will delete this project's persistent disks but keep global disks.",
    `It will also delete the shared cache and configured legacy ${storage}.`,
    "This can affect other projects.",
    ...(vm ? ["Persistent engine disks will be kept."] : []),
  ].join("\n");
}

/**
 * Clean dangling images from previous builds
 */
async function cleanUnusedManagedImages(
  services: SandboxRuntimeSelection,
): Promise<void> {
  const stats = await removeUnusedManagedImages(services);
  const logger = getLogger();

  if (stats.removed === 0) {
    logger.info("No unused managed images to clean");
    return;
  }

  logger.success(`Removed ${stats.removed} unused managed images`);
  logger.info(`Freed: ${stats.freedSpace}`);
}

/**
 * Main clean command with full functionality
 */
export async function cleanCommand(options: CleanOptions): Promise<void> {
  const { runtimeResolution, config, projectRoot } =
    await getConfigurationService().load(options);
  const services = await getRuntimeProvider().resolve(runtimeResolution);
  const { runtime } = services;
  const logger = getLogger();

  if (shouldPromptForConfirmation(options)) {
    const confirmed = await confirmDestruction(
      buildConfirmationMessage(options, runtime.runtime, projectRoot),
    );
    if (!confirmed) {
      logger.info("Cancelled");
      return;
    }
  }

  const status = options.all ? "all" : "exited";
  const containers = await findSandboxContainers(runtime, { status });

  if (containers.length > 0) {
    logger.info(
      options.all
        ? "Removing all sandbox containers..."
        : "Removing stopped sandbox containers...",
    );
    await removeContainers(
      runtime,
      containers.map((container) => container.id),
    );
  } else {
    logger.info("No containers to remove");
  }

  await runtime.instances.reconcileOrphans?.();
  if (options.data) {
    logger.info("Removing volumes...");
    await runtime.storage.removeProjectDisks(projectDiskKey(projectRoot));
    await removeVolumes(runtime, config.persistPaths);

    logger.info("Removing persistent data...");
    await removePersistentData(projectRoot);
  }

  await cleanupCurrentSandboxRuntimeCache(runtime);
  logger.success("Cleanup complete!");
  await cleanUnusedManagedImages(services);
}
