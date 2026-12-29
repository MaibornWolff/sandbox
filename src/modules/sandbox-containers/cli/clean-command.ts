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

function storageTargets(persistPaths: readonly PersistPath[]) {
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
  return storageSpecs;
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

const imageAction = { action: "images", resource: "unused managed images" };

interface CleanupStep {
  action: string;
  resource: string;
  run: () => Promise<boolean> | Promise<void>;
  fatal?: boolean;
}

function planCleanup(
  runtime: SandboxRuntime,
  ids: string[],
  data: boolean,
  projectRoot: string,
  paths: PersistPath[],
) {
  const steps: CleanupStep[] = ids.map((resource) => ({
    action: "container",
    resource,
    run: () =>
      runtime.capabilities.kind === "vm"
        ? runtime.instances.stopAndRemove(resource)
        : runtime.instances.remove(resource, { force: true }),
  }));
  if (runtime.instances.reconcileOrphans)
    steps.push({
      action: "reconcile",
      resource: runtime.runtime,
      run: async () => {
        await runtime.instances.reconcileOrphans?.();
      },
      fatal: true,
    });
  if (data) {
    const key = projectDiskKey(projectRoot);
    steps.push({
      action: "project-disks",
      resource: key,
      run: () => runtime.storage.removeProjectDisks(key),
      fatal: true,
    });
    for (const spec of storageTargets(paths))
      steps.push({
        action: "volume",
        resource: spec.key,
        run: () => removeRuntimeStorage(runtime, spec),
      });
    const directory = getProjectPersistDir(projectRoot);
    steps.push({
      action: "persistent-data",
      resource: directory,
      run: async () => {
        if (!pathExists(directory)) return false;
        removeDirectory(directory);
        return true;
      },
    });
  }
  steps.push({
    action: "runtime-cache",
    resource: runtime.runtime,
    run: async () => {
      const failures = await cleanupCurrentSandboxRuntimeCache(runtime);
      if (failures.length) throw new Error(failures.join("\n"));
    },
  });
  return steps;
}

async function applyCleanup(
  steps: CleanupStep[],
  services: SandboxRuntimeSelection,
  json: boolean,
) {
  const completed: { action: string; resource: string }[] = [];
  const skipped: typeof completed = [];
  const failures: { resource: string; action: string; error: string }[] = [];
  const logger = getLogger();
  for (const { action, resource, run, fatal } of steps) {
    try {
      const changed = await run();
      if (changed === false) {
        skipped.push({ action, resource });
        logger.info(`${resource} not found (already removed)`);
        continue;
      }
      completed.push({ action, resource });
      logger.success(`Cleaned ${action}: ${resource}`);
    } catch (error) {
      if (fatal && !json) throw error;
      failures.push({ action, resource, error: getErrorMessage(error) });
      logger.error(
        `Failed to remove ${action} ${resource}: ${getErrorMessage(error)}`,
      );
      if (fatal) return { completed, skipped, failures, images: null };
    }
  }
  logger.success("Cleanup complete!");
  const images = await reportImages(services, json, failures);
  return { completed, skipped, failures, images };
}

async function reportImages(
  services: SandboxRuntimeSelection,
  json: boolean,
  failures: { resource: string; action: string; error: string }[],
) {
  try {
    const images = await cleanImages(services);
    for (const failure of images.failures ?? [])
      failures.push({ ...imageAction, ...failure });
    return { removed: images.removed, freedSpace: images.freedSpace };
  } catch (error) {
    if (!json) throw error;
    failures.push({
      ...imageAction,
      error: getErrorMessage(error),
    });
    return null;
  }
}

export async function cleanCommand(options: CleanOptions, json = false) {
  const { runtimeResolution, config, projectRoot } =
    await getConfigurationService().load(options);
  const services = await getRuntimeProvider().resolve(runtimeResolution);
  const { runtime } = services;
  const logger = getLogger();
  const message = buildConfirmationMessage(
    options,
    runtime.runtime,
    projectRoot,
  );
  if (
    !json &&
    shouldPromptForConfirmation(options) &&
    !(await confirmDestruction(message))
  ) {
    logger.info("Cancelled");
    return {
      runtime: runtime.runtime,
      all: Boolean(options.all),
      data: Boolean(options.data),
      resources: [],
      completed: [],
      skipped: [],
      failures: [],
      images: null,
    };
  }
  const containers = await findSandboxContainers(runtime, {
    status: options.all ? "all" : "exited",
  });
  const steps = planCleanup(
    runtime,
    containers.map((c) => c.id),
    Boolean(options.data),
    projectRoot,
    config.persistPaths,
  );
  const scope = {
    runtime: runtime.runtime,
    all: Boolean(options.all),
    data: Boolean(options.data),
    resources: [
      ...steps.map(({ action, resource }) => ({ action, resource })),
      imageAction,
    ],
  };
  if (shouldPromptForConfirmation(options) && json)
    return {
      ...scope,
      type: "confirmation" as const,
      id: "clean" as const,
      message,
      context: "Retry with --force to continue.",
      default: false as const,
    };
  if (!containers.length) logger.info("No containers to remove");
  return { ...scope, ...(await applyCleanup(steps, services, json)) };
}

async function cleanImages(services: SandboxRuntimeSelection) {
  const logger = getLogger();
  const images = await removeUnusedManagedImages(services);
  if (images.removed) {
    logger.success(`Removed ${images.removed} unused managed images`);
    logger.info(`Freed: ${images.freedSpace}`);
  } else logger.info("No unused managed images to clean");
  return images;
}
