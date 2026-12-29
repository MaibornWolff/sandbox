import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";
import { getClock } from "#platform/clock/index.js";
import type {
  SandboxInstanceSpec,
  SandboxInstanceSummary,
  SandboxRuntime,
} from "#platform/container-runtime/index.js";
import { SandboxInstanceNameConflictError } from "#platform/container-runtime/index.js";
import { buildSessionIdleCommand } from "#platform/container-system/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { SANDBOX_HASH_LABEL } from "../container-hashing.js";
import { SANDBOX_PROJECT_LABEL } from "../container-labels.js";
import { getContainerBaseName } from "../container-naming.js";
import { findAvailableName } from "./container-discovery.js";

interface FindOrCreateContainerResult {
  readonly containerName: string;
  readonly containerId: string;
  readonly created: boolean;
}

const NAME_CONFLICT_RETRY_TIMEOUT_MS = 10_000;

const NAME_CONFLICT_RETRY_DELAY_MS = 250;

interface RunningContainer {
  readonly id: string;
  readonly name: string;
  readonly hash: string | null;
  readonly state: SandboxInstanceSummary["state"];
}

async function queryRetainedContainers(
  service: SandboxRuntime,
  projectSlug: string,
): Promise<RunningContainer[]> {
  const logger = getLogger();
  let entries: SandboxInstanceSummary[];
  try {
    entries = await service.instances.list({
      all: true,
      labels: { [SANDBOX_PROJECT_LABEL]: projectSlug },
    });
  } catch (error) {
    logger.warn(
      `Could not establish stopped-container cleanup safety: ${getErrorMessage(error)}`,
    );
    throw error;
  }
  const retained: RunningContainer[] = [];
  for (const entry of entries) {
    const container = {
      id: entry.id,
      name: entry.name,
      hash: entry.labels[SANDBOX_HASH_LABEL] ?? null,
      state: entry.state,
    };
    if (entry.state !== "exited" && entry.state !== "dead") {
      retained.push(container);
      continue;
    }
    try {
      await service.instances.remove(entry.id, { force: true });
      logger.debug(`Removed stopped container: ${entry.id}`);
    } catch (error) {
      logger.warn(
        `Could not remove stopped container ${entry.id}: ${getErrorMessage(error)}`,
      );
      retained.push(container);
    }
  }
  return retained;
}

function pickContainerName(slug: string, takenNames: Set<string>): string {
  return findAvailableName(getContainerBaseName(slug), takenNames);
}

async function isContainerIdle(
  service: SandboxRuntime,
  containerName: string,
): Promise<boolean> {
  const result = await service.instances.exec(containerName, {
    command: buildSessionIdleCommand(),
  });
  return result.exitCode === 0;
}

async function removeIdleObsoleteContainer(
  service: SandboxRuntime,
  container: RunningContainer,
  expectedHash: string,
): Promise<RunningContainer | null> {
  if (
    container.hash === expectedHash ||
    container.state !== "running" ||
    (service.capabilities.kind === "vm" && !container.hash)
  ) {
    return container;
  }
  const logger = getLogger();
  if (!(await isContainerIdle(service, container.id))) {
    logger.debug(
      `Container ${container.name} has a different hash (${container.hash}) and active sessions, leaving it running`,
    );
    return container;
  }
  try {
    if (service.capabilities.kind === "vm") {
      await service.instances.stopAndRemove(container.id);
    } else {
      await service.instances.remove(container.id, { force: true });
    }
    logger.debug(`Removed idle obsolete container: ${container.name}`);
    return null;
  } catch (error) {
    logger.warn(
      `Could not remove idle obsolete container ${container.name}: ${getErrorMessage(error)}`,
    );
    return container;
  }
}

async function removeIdleObsoleteContainers(
  service: SandboxRuntime,
  containers: RunningContainer[],
  expectedHash: string,
): Promise<RunningContainer[]> {
  const retained = await Promise.all(
    containers.map((container) =>
      removeIdleObsoleteContainer(service, container, expectedHash),
    ),
  );
  return retained.filter(
    (container): container is RunningContainer => container !== null,
  );
}

export async function pickFreshContainerName(
  service: SandboxRuntime,
  slug: string,
): Promise<string> {
  const running = await queryRetainedContainers(service, slug);
  return pickContainerName(slug, new Set(running.map((entry) => entry.name)));
}

function withContainerIdentity(
  spec: SandboxInstanceSpec,
  name: string,
  labels: Readonly<Record<string, string>> = {},
): SandboxInstanceSpec {
  return {
    ...spec,
    name,
    labels: { ...spec.labels, ...labels },
  };
}

function identity(
  spec: SandboxInstanceSpec,
  id: string,
  containerName: string,
) {
  return { containerId: spec.vm ? id : containerName, containerName };
}

export async function createFreshContainer(
  service: SandboxRuntime,
  slug: string,
  spec: SandboxInstanceSpec,
): Promise<FindOrCreateContainerResult> {
  const running = await queryRetainedContainers(service, slug);
  const containerName = pickContainerName(
    slug,
    new Set(running.map((entry) => entry.name)),
  );
  getLogger().debug(`Creating fresh container: ${containerName}`);
  const started = await service.instances.startDetached(
    withContainerIdentity(spec, containerName),
  );
  return { ...identity(spec, started.id, containerName), created: true };
}

async function waitForContainerStart(
  service: SandboxRuntime,
  id: string,
): Promise<boolean> {
  const clock = getClock();
  const timeoutMs = 30_000;
  const deadline = clock.now() + timeoutMs;
  getLogger().debug(`Waiting for container ${chalk.cyan(id)} to start`);
  while (clock.now() < deadline) {
    const instance = await service.instances.inspect(id);
    if (instance?.state === "running") return true;
    if (instance?.state !== "created") return false;
    const remaining = deadline - clock.now();
    if (remaining <= 0) break;
    await clock.sleep(Math.min(50, remaining));
  }
  throw new Error(
    `Container ${id} did not finish starting within ${timeoutMs}ms.`,
  );
}

function comparableVm(vm: SandboxInstanceSpec["vm"]) {
  if (!vm) return undefined;
  return {
    ...vm,
    engines: { ...vm.engines, kinds: [...vm.engines.kinds].sort() },
    hostEndpoints: vm.hostEndpoints.map(({ guestPort }) => guestPort),
  };
}

async function verifyVm(
  service: SandboxRuntime,
  matching: RunningContainer,
  spec: SandboxInstanceSpec,
  hash: string,
) {
  const active = await service.instances.inspect(matching.id);
  if (!active) return false;
  if (
    active.id !== matching.id ||
    active.name !== matching.name ||
    active.state !== "running" ||
    !isDeepStrictEqual(active.labels, {
      ...spec.labels,
      [SANDBOX_HASH_LABEL]: hash,
    }) ||
    !isDeepStrictEqual(active.mounts, spec.mounts) ||
    !isDeepStrictEqual(active.ports, spec.ports) ||
    !isDeepStrictEqual(active.image, spec.image) ||
    !isDeepStrictEqual(comparableVm(active.vm), comparableVm(spec.vm))
  ) {
    throw new Error(
      `Cannot verify approved Microsandbox workspace: ${matching.name}.`,
    );
  }
  return true;
}

async function reuseMatching(
  service: SandboxRuntime,
  matching: RunningContainer,
  spec: SandboxInstanceSpec,
  hash: string,
  retryDeadline: number,
): Promise<FindOrCreateContainerResult | undefined> {
  const clock = getClock();
  if (
    matching.state === "created" &&
    !(await waitForContainerStart(service, matching.id))
  ) {
    return;
  }

  if (spec.vm && !(await verifyVm(service, matching, spec, hash))) {
    if (clock.now() >= retryDeadline) {
      throw new Error("Microsandbox workspace disappeared during inspection.");
    }
    await clock.sleep(NAME_CONFLICT_RETRY_DELAY_MS);
    return;
  }
  getLogger().debug(
    `Reusing existing container: ${matching.name} (hash=${hash})`,
  );
  return {
    ...identity(spec, matching.id, matching.name),
    created: !spec.vm && matching.state === "created",
  };
}

export async function findOrCreateContainer(
  service: SandboxRuntime,
  slug: string,
  hash: string,
  spec: SandboxInstanceSpec,
): Promise<FindOrCreateContainerResult> {
  const logger = getLogger();
  const clock = getClock();
  const retryDeadline = clock.now() + NAME_CONFLICT_RETRY_TIMEOUT_MS;
  let conflictAttempt = 0;
  while (true) {
    const running = await removeIdleObsoleteContainers(
      service,
      await queryRetainedContainers(service, slug),
      hash,
    );
    const matching = running.find(
      (container) =>
        container.hash === hash &&
        ["running", "created"].includes(container.state),
    );
    if (matching) {
      const result = await reuseMatching(
        service,
        matching,
        spec,
        hash,
        retryDeadline,
      );
      if (result) return result;
      continue;
    }
    const containerName = pickContainerName(
      slug,
      new Set(running.map((entry) => entry.name)),
    );
    try {
      const started = await service.instances.startDetached(
        withContainerIdentity(spec, containerName, {
          [SANDBOX_HASH_LABEL]: hash,
        }),
      );
      return {
        ...identity(spec, started.id, containerName),
        created: true,
      };
    } catch (error) {
      if (!(error instanceof SandboxInstanceNameConflictError)) throw error;
      if (clock.now() >= retryDeadline) {
        throw new Error(
          `Failed to find or create container within ${NAME_CONFLICT_RETRY_TIMEOUT_MS}ms`,
        );
      }
      conflictAttempt++;
      logger.debug(
        `Name conflict for ${containerName}, waiting for the concurrent container (attempt ${conflictAttempt})...`,
      );
      await clock.sleep(NAME_CONFLICT_RETRY_DELAY_MS);
    }
  }
}
