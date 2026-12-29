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
) {
  const logger = getLogger();
  const completed: string[] = [];
  const failures: { resource: string; error: string; action: string }[] = [];
  for (const { container, sessions } of containersWithSessions) {
    try {
      if (service.capabilities.kind === "container") {
        await cancelContainerSessions(service, container.id, sessions ?? []);
      }
    } catch (error) {
      failures.push({
        resource: container.id,
        action: "signal",
        error: getErrorMessage(error),
      });
      logger.warn(
        `Failed to cancel sessions in ${container.name} before stopping it: ${getErrorMessage(error)}`,
      );
    }
    try {
      await service.instances.stopAndRemove(container.id);
      logger.success(`Stopped container: ${container.name}`);
      completed.push(container.id);
    } catch (error) {
      failures.push({
        resource: container.id,
        action: "stop",
        error: getErrorMessage(error),
      });
      logger.error(
        `Failed to stop container ${container.name}: ${getErrorMessage(error)}`,
      );
    }
  }
  return { completed, failures };
}

export async function stopCommand(options: StopOptions, json = false) {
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

  const containersWithSessions = await gatherSessions(runtime, containers);
  const resources = containersWithSessions.map(({ container, sessions }) => ({
    id: container.id,
    name: container.name,
    sessions: sessions?.map(({ id, pid }) => ({ id, pid })) ?? null,
  }));
  const scope = {
    runtime: runtime.runtime,
    all: Boolean(options.all),
    resources,
  };
  if (containers.length === 0) {
    logger.info("No running sandbox containers");
    return { ...scope, completed: [], failures: [] };
  }
  if (!options.force) {
    if (json)
      return {
        ...scope,
        type: "confirmation" as const,
        id: "stop" as const,
        message: "Stop and remove these containers?",
        context:
          "This ends all active sessions. Retry with --force to continue.",
        default: false as const,
      };
    const confirmed = await confirmDestruction(
      buildStopWarning(containersWithSessions),
    );
    if (!confirmed) {
      logger.info("Cancelled");
      return { ...scope, completed: [], failures: [] };
    }
  }

  const outcome = await stopContainers(runtime, containersWithSessions);
  logger.success(`Stopped ${outcome.completed.length} container(s)`);
  return { ...scope, ...outcome };
}
