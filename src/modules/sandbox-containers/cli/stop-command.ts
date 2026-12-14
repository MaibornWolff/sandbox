import chalk from "chalk";
import { getConfigurationService } from "#modules/configuration/index.js";
import {
  getRuntimeProvider,
  type SandboxRuntime,
} from "#platform/container-runtime/index.js";
import type { ContainerSession } from "#platform/container-system/index.js";
import { getLogger } from "#platform/logging/index.js";
import { confirmDestruction } from "#platform/terminal/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { generateProjectSlug } from "#shared/text/index.js";
import type { SandboxContainer } from "../lifecycle/container-discovery.js";
import { findSandboxContainers } from "../lifecycle/container-discovery.js";
import { readContainerSessionStatus } from "../lifecycle/container-status.js";
import type { StopOptions } from "../sandbox-options.js";

type StoppableContainer = Pick<SandboxContainer, "id" | "name" | "image">;

interface ContainerWithSessions {
  container: StoppableContainer;
  /**
   * `null` if the status probe failed. These sessions get no signal, but the
   * removal of the container still ends them.
   */
  sessions: readonly ContainerSession[] | null;
}

async function gatherSessions(
  service: SandboxRuntime,
  containers: StoppableContainer[],
): Promise<ContainerWithSessions[]> {
  return Promise.all(
    containers.map(async (container) => ({
      container,
      sessions:
        (await readContainerSessionStatus(service, container))?.sessions ??
        null,
    })),
  );
}

function formatSessionLabel(
  sessions: readonly ContainerSession[] | null,
): string {
  if (sessions === null) return "sessions unknown";
  if (sessions.length === 0) return "no sessions";
  return `${sessions.length} session${sessions.length === 1 ? "" : "s"}`;
}

/** @testonly */
export function buildStopWarning(
  containersWithSessions: ContainerWithSessions[],
): string {
  const totalSessions = containersWithSessions.reduce(
    (sum, candidate) => sum + (candidate.sessions?.length ?? 0),
    0,
  );
  const hasUnknownSessions = containersWithSessions.some(
    (candidate) => candidate.sessions === null,
  );
  const lines: string[] = [];
  const sessionSuffix =
    totalSessions > 0 ? ` with ${totalSessions} active session(s)` : "";
  lines.push(
    `This will stop and remove ${containersWithSessions.length} container(s)${sessionSuffix}:`,
    "",
  );

  for (const { container, sessions } of containersWithSessions) {
    lines.push(
      `  ${chalk.cyan(container.name)}  ${chalk.dim(formatSessionLabel(sessions))}`,
    );
  }

  lines.push(
    "",
    totalSessions > 0 || hasUnknownSessions
      ? "This will cancel all open sessions. Continue?"
      : "Continue?",
  );
  return lines.join("\n");
}

async function cancelContainerSessions(
  service: SandboxRuntime,
  containerId: string,
  sessions: readonly ContainerSession[],
): Promise<void> {
  if (sessions.length === 0) return;
  const result = await service.instances.exec(containerId, {
    command: ["kill", "-TERM", "--", ...sessions.map(({ pid }) => String(pid))],
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to stop container sessions with exit code ${result.exitCode}: ${result.stderr}`,
    );
  }
}

/** @testonly */
export async function stopContainers(
  service: SandboxRuntime,
  containersWithSessions: readonly ContainerWithSessions[],
): Promise<number> {
  const logger = getLogger();
  let removed = 0;
  for (const { container, sessions } of containersWithSessions) {
    try {
      if (service.capabilities.kind === "container") {
        await cancelContainerSessions(service, container.id, sessions ?? []);
      }
    } catch (error) {
      logger.warn(
        `Failed to cancel sessions in ${container.name} before stopping it: ${getErrorMessage(error)}`,
      );
    }
    try {
      await service.instances.stopAndRemove(container.id);
      logger.success(`Stopped container: ${container.name}`);
      removed++;
    } catch (error) {
      logger.error(
        `Failed to stop container ${container.name}: ${getErrorMessage(error)}`,
      );
    }
  }
  return removed;
}

export async function stopCommand(options: StopOptions): Promise<void> {
  const logger = getLogger();
  const { projectRoot, runtimeResolution } =
    await getConfigurationService().load(options);
  const { runtime } = await getRuntimeProvider().resolve(runtimeResolution);
  const projectSlug = options.all
    ? undefined
    : generateProjectSlug(projectRoot);
  const containers = await findSandboxContainers(runtime, {
    status: "running",
    projectSlug,
  });

  if (containers.length === 0) {
    logger.info("No running sandbox containers");
    return;
  }

  const containersWithSessions = await gatherSessions(runtime, containers);
  if (!options.force) {
    const confirmed = await confirmDestruction(
      buildStopWarning(containersWithSessions),
    );
    if (!confirmed) {
      logger.info("Cancelled");
      return;
    }
  }

  const removed = await stopContainers(runtime, containersWithSessions);
  logger.success(`Stopped ${removed} container(s)`);
}
