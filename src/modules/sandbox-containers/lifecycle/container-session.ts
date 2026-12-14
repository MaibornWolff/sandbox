import * as crypto from "node:crypto";
import chalk from "chalk";
import type { SandboxInstanceOperations } from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  CONTAINER_START_FAILED,
  openSessionControl,
} from "./session-control.js";

const IPTABLES = "/usr/sbin/iptables";

// Read the saved numeric rule because DNS can stop before session cleanup.
const REMOVE_SESSION_RULE = `
set -eu
rules=$(/usr/sbin/iptables-save -t filter)
rule=$(printf '%s\\n' "$rules" | awk -v comment="$1" '
  $1 == "-A" && $2 == "OUTPUT" {
    for (i = 3; i < NF; i++) {
      if ($i == "--comment" && ($(i + 1) == comment || $(i + 1) == "\\"" comment "\\"")) {
        sub(/^-A /, "-D ")
        print
      }
    }
  }
')
if [ -n "$rule" ]; then
  printf '*filter\\n%s\\nCOMMIT\\n' "$rule" | /usr/sbin/iptables-restore --noflush
fi
`;

interface HostBridgeFirewallPlan {
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

function parseEndpoint(endpoint: string): {
  readonly host: string;
  readonly port: number;
} {
  const url = new URL(endpoint);
  const port = Number(url.port);
  if (
    (url.protocol !== "ws:" && url.protocol !== "wss:") ||
    !url.hostname ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error("The host bridge endpoint is invalid.");
  }
  return { host: url.hostname, port };
}

/** @testonly */
export function buildHostBridgeFirewallPlan(
  endpoint: string,
  ruleId: string,
): HostBridgeFirewallPlan {
  const { host, port } = parseEndpoint(endpoint);
  const comment = `sandbox-host-bridge-${ruleId}`;
  const add = [
    IPTABLES,
    "-I",
    "OUTPUT",
    "1",
    "-p",
    "tcp",
    "-d",
    host,
    "--dport",
    String(port),
    "-m",
    "owner",
    "--uid-owner",
    "sandbox",
    "-m",
    "comment",
    "--comment",
    comment,
    "-j",
    "ACCEPT",
  ];
  return {
    add,
    remove: [
      "sh",
      "-c",
      REMOVE_SESSION_RULE,
      "sandbox-session-cleanup",
      comment,
    ],
  };
}

function commandFailure(message: string, exitCode: number): Error {
  return Object.assign(new Error(message), { exitCode });
}

async function removeFirewallRule(options: {
  readonly containers: SandboxInstanceOperations;
  readonly containerId: string;
  readonly command: readonly string[];
}): Promise<void> {
  const { containers, containerId, command } = options;
  const result = await containers.exec(containerId, { command, user: "root" });
  if (result.exitCode === 0) return;
  throw commandFailure(
    `Failed to remove host bridge network access with exit code ${result.exitCode}: ${result.stderr.trim() || "no error output"}`,
    result.exitCode,
  );
}

export class ContainerReadinessError extends Error {}

async function reportReadinessFailure(options: {
  readonly containers: SandboxInstanceOperations;
  readonly containerId: string;
  readonly timeoutMs: number;
  readonly failure?: { readonly error: unknown };
}): Promise<never> {
  const { containers, containerId, timeoutMs, failure } = options;
  const logger = getLogger();
  const inspection = await containers
    .inspect(containerId)
    .catch((error: unknown) => {
      logger.warn(
        `Could not inspect failed session: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw failure ? failure.error : error;
    });
  if (
    failure &&
    inspection &&
    inspection.state !== "stopping" &&
    inspection.state !== "exited" &&
    inspection.state !== "dead"
  ) {
    throw failure.error;
  }
  if (inspection) {
    logger.error(`Container status: ${inspection.state}`);
    await containers.readLogs(containerId, { tail: 50 }).then(
      (logs) => logger.error(`Container logs:\n${logs}`),
      (error: unknown) =>
        logger.warn(
          `Could not read startup logs: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
  } else {
    logger.error(
      "Container no longer exists. It probably crashed and was removed.",
    );
  }
  const message =
    inspection?.state === "running"
      ? `readiness timed out after ${timeoutMs}ms`
      : `container state is ${inspection?.state ?? "missing"}`;
  throw new ContainerReadinessError(
    `Container ${containerId} failed during startup: ${message}`,
  );
}

async function cleanFailedSession(
  containers: SandboxInstanceOperations,
  containerId: string,
  plan: HostBridgeFirewallPlan | undefined,
): Promise<void> {
  if (!plan) return;
  await removeFirewallRule({
    containers,
    containerId,
    command: plan.remove,
  }).catch((error: unknown) =>
    getLogger().warn(
      `Could not remove the failed session's firewall rule: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
}

export async function prepareContainerSession(options: {
  readonly containers: SandboxInstanceOperations;
  readonly containerId: string;
  readonly endpoint?: string;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<AsyncDisposable> {
  const { containers, containerId, endpoint, timeoutMs = 30_000 } = options;
  const plan = endpoint
    ? buildHostBridgeFirewallPlan(endpoint, crypto.randomUUID())
    : undefined;
  const logger = getLogger();
  const attempts = Math.max(1, Math.ceil(timeoutMs / 50));
  const ready = "sandbox-session-ready";
  await using resources = new AsyncDisposableStack();
  logger.debug(`Preparing container session for ${chalk.cyan(containerId)}`);
  const failSession = async (failure?: {
    readonly error: unknown;
  }): Promise<never> => {
    await cleanFailedSession(containers, containerId, plan);
    return reportReadinessFailure({
      containers,
      containerId,
      timeoutMs,
      failure,
    });
  };
  const prepared = await openSessionControl({
    containers,
    containerId,
    attempts,
    sessionId: options.sessionId,
    timeoutMs,
    command: plan?.add ?? [],
    signal: options.signal,
  }).catch(async (error: unknown) => {
    if (options.signal?.aborted) {
      await cleanFailedSession(containers, containerId, plan);
      options.signal.throwIfAborted();
    }
    return failSession({ error });
  });
  resources.use(prepared.control);
  const { result } = prepared;
  if (
    result.exitCode === CONTAINER_START_FAILED &&
    !result.stdout.split("\n").includes(ready)
  ) {
    throw new Error(
      `Container ${containerId} failed during ${options.sessionId ? "guest startup" : "startup hooks"}.`,
    );
  }
  if (result.exitCode !== 0) {
    if (result.stdout.split("\n").includes(ready)) {
      await cleanFailedSession(containers, containerId, plan);
      throw commandFailure(
        `Failed to add host bridge network access with exit code ${result.exitCode}.`,
        result.exitCode,
      );
    }
    if (result.exitCode === 124) return failSession();
    const detail =
      result.stderr.trim() || "runtime returned no readiness confirmation";
    return failSession({
      error: commandFailure(
        `Failed to prepare container session with exit code ${result.exitCode}: ${detail}`,
        result.exitCode,
      ),
    });
  }
  if (!plan) return resources.move();
  // Keep the idle marker active until the network exception is removed.
  resources.defer(async () => {
    logger.debug(
      `Removing host bridge network access for ${chalk.cyan(containerId)}`,
    );
    try {
      await removeFirewallRule({
        containers,
        containerId,
        command: plan.remove,
      });
    } catch (error) {
      logger.debug(
        `Session firewall cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      const instance = await containers.inspect(containerId);
      logger.debug(
        `Container state after session firewall cleanup failure: ${instance?.state ?? "missing"}`,
      );
      const namespaceEnding =
        instance === null ||
        instance.state === "stopping" ||
        instance.state === "exited" ||
        instance.state === "dead";
      if (!namespaceEnding) throw error;
      logger.debug(
        `Host bridge network access ended with container ${chalk.cyan(containerId)}`,
      );
    }
  });
  return resources.move();
}
