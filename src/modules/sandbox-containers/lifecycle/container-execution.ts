import { randomUUID } from "node:crypto";
import { normalize } from "node:path";
import chalk from "chalk";
import { getClipboardCapabilityFactory } from "#modules/clipboard/index.js";
import {
  type Config,
  getConfigurationService,
} from "#modules/configuration/index.js";
import { getHostBridgeService } from "#modules/host-bridge/index.js";
import { createHostCommandCapability } from "#modules/host-command-escape/index.js";
import { compileHostNetworkPolicy } from "#modules/network/index.js";
import type { BuildImagesResult } from "#modules/sandbox-images/index.js";
import {
  cleanupSandboxRuntimeAfterSession,
  prepareSandboxRuntime,
} from "#modules/sandbox-runtime/index.js";
import { getClock, waitWithTimeout } from "#platform/clock/index.js";
import type {
  SandboxInstanceOperations,
  SandboxInstanceSpec,
  SandboxRuntime,
  TerminalSessionOptions,
} from "#platform/container-runtime/index.js";
import { getRuntimeProvider } from "#platform/container-runtime/index.js";
import {
  buildSessionLaunchCommand,
  buildSessionStopCommand,
} from "#platform/container-system/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { readPackageVersion } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  getExitCodeForSignal,
  getProcessManager,
} from "#platform/process/index.js";
import { confirmDestruction, getTerminal } from "#platform/terminal/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import {
  generateProjectSlug,
  normalizePath,
  windowsPathToDocker,
} from "#shared/text/index.js";
import { buildSandboxInstanceSpec } from "../arguments/container-arguments.js";
import { validateConfiguredEnvironment } from "../arguments/environment-arguments.js";
import { buildSandboxExecSpec } from "../arguments/session-arguments.js";
import { computeRuntimeContainerHash } from "../container-hashing.js";
import type { SandboxContext } from "../sandbox-context.js";
import type { SandboxOptions } from "../sandbox-options.js";
import { prepareClipboardSession } from "./clipboard-session.js";
import {
  createFreshContainer,
  findOrCreateContainer,
  pickFreshContainerName,
} from "./container-reuse.js";
import {
  ContainerReadinessError,
  prepareContainerSession,
} from "./container-session.js";
import { resolveRunningSession } from "./container-status.js";
import { readControlLines } from "./control-watchdog.js";
import { resolveHostAgentTitle } from "./host-agent-title.js";
import { prepareSandboxEnvironment } from "./sandbox-preparation.js";
import { createHostEndpoints, startVmSession } from "./session-control.js";
import { runSessionHooks } from "./session-hooks.js";
import { captureStartupLogs } from "./startup-logs.js";

interface ExecutorOptions {
  readonly command: string[];
  readonly stdin: boolean;
  readonly tty: boolean;
  readonly timingLabel?: string;
  readonly beforeSpawn?: (config: Config) => void;
  readonly foreground?: boolean;
  readonly wrapper?: boolean;
}

class SandboxExecutionExitError extends Error {
  readonly reported = true;

  constructor(
    readonly exitCode: number,
    readonly signal?: NodeJS.Signals,
  ) {
    super(`Sandbox child exited with code ${exitCode}`);
  }
}

function writeOutput(message = ""): void {
  getTerminal().stdout.write(`${message}\n`);
}

function throwForChildExit(exitCode: number): void {
  if (exitCode !== 0) throw new SandboxExecutionExitError(exitCode);
}

export async function execInSession(
  session: string,
  command: readonly string[],
): Promise<void> {
  const { runtime, container } = await resolveRunningSession(session);
  const result = await runtime.instances.execAttached(
    container.id,
    { command, user: "sandbox" },
    { attachStdin: true, allocateTerminal: false },
  );
  throwForChildExit(result.exitCode);
}

async function runForegroundContainer(
  service: SandboxRuntime,
  options: {
    readonly containerSpec: SandboxInstanceSpec;
    readonly projectSlug: string;
  },
): Promise<void> {
  const containerName = await pickFreshContainerName(
    service,
    options.projectSlug,
  );
  const spec: SandboxInstanceSpec = {
    ...options.containerSpec,
    name: containerName,
    removeOnExit: Boolean(options.containerSpec.vm),
  };
  getLogger().endTiming("Container setup");
  writeOutput(
    chalk.cyan(
      `Starting container ${chalk.bold(containerName)} in foreground (Ctrl+C to stop)...`,
    ),
  );
  writeOutput(
    chalk.dim(
      spec.vm
        ? "The VM will be removed when the supervisor exits."
        : "Container will NOT be auto-removed. Clean up with: sandbox clean",
    ),
  );
  writeOutput();

  const result = await service.instances.runAttached(spec, {
    attachStdin: false,
    allocateTerminal: false,
  });
  if (!spec.vm && result.exitCode !== 0) {
    writeOutput();
    writeOutput(chalk.yellow("Container stopped. Inspect with:"));
    writeOutput(chalk.dim(`  sandbox logs ${containerName}`));
    writeOutput(chalk.dim("  sandbox status"));
    writeOutput(chalk.dim("  sandbox clean"));
  }
  throwForChildExit(result.exitCode);
}

async function prepareResolvedSession(
  service: SandboxRuntime,
  options: {
    readonly containerId: string;
    readonly containerName: string;
    readonly created: boolean;
    readonly endpoint?: string;
    readonly sessionId?: string;
    readonly signal: AbortSignal;
  },
): Promise<{
  readonly containerId: string;
  readonly containerName: string;
  readonly access: AsyncDisposable;
}> {
  const logger = getLogger();
  if (options.created) logger.info("Creating sandbox container...");
  await using resources = new AsyncDisposableStack();
  let logCapture: ReturnType<typeof captureStartupLogs> | undefined;
  try {
    if (options.created) {
      logCapture = resources.use(
        captureStartupLogs(service, options.containerId),
      );
    }
    resources.use(
      await prepareContainerSession({
        containers: service.instances,
        containerId: options.containerId,
        endpoint: options.endpoint,
        sessionId: options.sessionId,
        timeoutMs: options.created
          ? service.capabilities.startupTimeoutMs
          : 5_000,
        signal: options.signal,
      }),
    );
    await logCapture?.stop();
    logger.debug(`Container ${chalk.cyan(options.containerId)} is ready`);
    return {
      containerId: options.containerId,
      containerName: options.containerName,
      access: resources.move(),
    };
  } catch (error) {
    await logCapture?.stop();
    if (!options.signal.aborted) {
      logCapture?.reportFailure();
    }
    if (options.created && service.capabilities.kind === "vm") {
      try {
        await service.instances.stopAndRemove(options.containerId);
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          `${service.runtime} startup and cleanup failed for ${options.containerId}: ${getErrorMessage(error)}. ${getErrorMessage(cleanup)}`,
        );
      }
    }
    throw error;
  }
}

async function resolveExecutionContainer(
  service: SandboxRuntime,
  options: {
    readonly containerSpec: SandboxInstanceSpec;
    readonly projectSlug: string;
    readonly skipReuse: boolean;
    readonly endpoint?: string;
    readonly sessionId?: string;
    readonly signal: AbortSignal;
  },
): Promise<{
  readonly containerId: string;
  readonly containerName: string;
  readonly access: AsyncDisposable;
}> {
  const logger = getLogger();
  if (options.skipReuse) {
    return prepareResolvedSession(service, {
      ...(await createFreshContainer(
        service,
        options.projectSlug,
        options.containerSpec,
      )),
      endpoint: options.endpoint,
      sessionId: options.sessionId,
      signal: options.signal,
    });
  }

  const imageIdentity = options.containerSpec.image.digest;
  if (!imageIdentity) {
    logger.error(
      `Failed to get immutable image identity. Run 'sandbox build' first.`,
    );
    throw new SandboxExecutionExitError(1);
  }

  const version = readPackageVersion();
  const hash = await computeRuntimeContainerHash({
    version,
    service,
    imageIdentity,
    spec: options.containerSpec,
  });
  logger.debug(
    `Container hash: ${hash} (version=${version}, image=${options.containerSpec.image.digest}, runtime=${service.runtime})`,
  );
  let result = await findOrCreateContainer(
    service,
    options.projectSlug,
    hash,
    options.containerSpec,
  );

  try {
    return await prepareResolvedSession(service, {
      ...result,
      endpoint: options.endpoint,
      sessionId: options.sessionId,
      signal: options.signal,
    });
  } catch (error) {
    if (result.created || !(error instanceof ContainerReadinessError))
      throw error;
    const instance = await service.instances.inspect(result.containerId);
    if (
      instance &&
      instance.state !== "stopping" &&
      instance.state !== "exited" &&
      instance.state !== "dead"
    )
      throw error;
    logger.debug(
      `Reused container ${chalk.cyan(result.containerId)} stopped, creating new one`,
    );
    result = await findOrCreateContainer(
      service,
      options.projectSlug,
      hash,
      options.containerSpec,
    );
    return prepareResolvedSession(service, {
      ...result,
      endpoint: options.endpoint,
      sessionId: options.sessionId,
      signal: options.signal,
    });
  }
}

function warnForWrapperConflict(enabled: boolean, conflict: boolean): void {
  if (enabled && conflict) {
    getLogger().warn(
      "The trusted project session wrapper overrides the user wrapper. To use the user wrapper, invoke it manually with sandbox run --no-wrapper -- <user-wrapper> <command>.",
    );
  }
}

async function stopGuestSession(
  containers: SandboxInstanceOperations,
  containerName: string,
  runtimeDirectory: string,
  sessionId: string,
): Promise<void> {
  const logger = getLogger();
  logger.debug(`Stopping guest session ${chalk.cyan(sessionId)}.`);
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        logger.debug(
          `Retrying guest stop for ${chalk.cyan(sessionId)} after timeout.`,
        );
      }
      await using cleanup = await containers.openExec(
        containerName,
        {
          user: "root",
          command: buildSessionStopCommand(runtimeDirectory, sessionId),
        },
        { finalization: true },
      );
      let diagnostic = "";
      const result = await waitWithTimeout(
        Promise.all([
          cleanup.completion,
          readControlLines(cleanup.stdout, () => undefined),
          readControlLines(cleanup.stderr, (line) => {
            diagnostic ||= line;
          }),
        ]),
        { clock: getClock(), milliseconds: 3_000 },
      );
      if (!result.completed) continue;
      const [{ exitCode }] = result.value;
      if (exitCode !== 0) {
        throw new Error(
          diagnostic || `Cleanup exec exited with code ${exitCode}.`,
        );
      }
      return;
    }
    throw new Error("Cleanup exec timed out.");
  } catch (error) {
    logger.warn(
      `Could not stop guest session ${sessionId}: ${getErrorMessage(error)}`,
    );
  }
}

async function runAttachedSession(
  hookSession: Omit<Parameters<typeof runSessionHooks>[0], "event" | "signal">,
  options: {
    readonly session: TerminalSessionOptions;
    readonly signal: AbortSignal;
    readonly runtimeDirectory: string;
    readonly sessionId: string;
  },
) {
  const { containers, containerId, spec } = hookSession;
  const { session, signal, runtimeDirectory, sessionId } = options;
  await runSessionHooks({ ...hookSession, event: "session.start", signal });
  signal.throwIfAborted();
  let guestStop: Promise<void> | undefined;
  const stopGuest = () =>
    (guestStop ??= stopGuestSession(
      containers,
      containerId,
      runtimeDirectory,
      sessionId,
    ));
  const getTermination = () => {
    const reason: unknown = signal.reason;
    return reason instanceof SandboxExecutionExitError &&
      (reason.signal === "SIGHUP" || reason.signal === "SIGTERM")
      ? reason
      : undefined;
  };
  const onTermination = () => {
    if (getTermination()) void stopGuest();
  };
  signal.addEventListener("abort", onTermination, { once: true });
  let attachmentLost = true;
  try {
    const result = await containers.execAttached(containerId, spec, session);
    attachmentLost = result.signal !== undefined;
    const termination = getTermination();
    if (termination) throw termination;
    return result;
  } finally {
    signal.removeEventListener("abort", onTermination);
    if (attachmentLost || signal.aborted) await stopGuest();
    await runSessionHooks({ ...hookSession, event: "session.end" }).catch(
      (error: unknown) =>
        getLogger().warn(`Session end hook failed: ${getErrorMessage(error)}`),
    );
  }
}

async function openWorkspace(
  service: SandboxRuntime,
  ctx: SandboxContext,
  options: {
    readonly containerSpec: SandboxInstanceSpec;
    readonly sessionId: string;
    readonly skipReuse: boolean;
    readonly signal: AbortSignal;
    readonly sessionResources: AsyncDisposableStack;
    readonly endpoint?: string;
  },
) {
  const { config, projectRoot } = ctx;
  const projectSlug = generateProjectSlug(projectRoot);
  const { containerSpec, sessionId, skipReuse, sessionResources, signal } =
    options;
  return service.withInstanceStartup(async () => {
    if (containerSpec.vm) {
      getConfigurationService().verifyProjectTrust(
        projectRoot,
        ctx.projectTrustHash,
      );
    }
    signal.throwIfAborted();
    await service.instances.reconcileOrphans?.();
    const resolved = await resolveExecutionContainer(service, {
      containerSpec: containerSpec.vm
        ? {
            ...containerSpec,
            vm: { ...containerSpec.vm, hostEndpoints: createHostEndpoints() },
          }
        : containerSpec,
      sessionId: containerSpec.vm ? sessionId : undefined,
      projectSlug,
      skipReuse,
      endpoint:
        ctx.hostNetwork || config.noProxy ? undefined : options.endpoint,
      signal,
    });
    sessionResources.use(resolved.access);
    return {
      containerId: resolved.containerId,
      containerName: resolved.containerName,
    };
  }, projectSlug);
}

async function confirmProjectRoot(
  projectRoot: string,
  homeDirectory: string,
  silent: boolean,
) {
  if (
    normalizePath(normalize(projectRoot)) ===
    normalizePath(normalize(homeDirectory))
  ) {
    if (!silent) {
      const terminal = getTerminal();
      terminal.stderr.write(
        `${chalk.yellow("⚠️  Project root is your home directory!")}\n`,
      );
      terminal.stderr.write(`${chalk.yellow(`   ${projectRoot}`)}\n`);
      terminal.stderr.write(
        `${chalk.yellow("   This will expose your entire home folder inside the sandbox.\n")}\n`,
      );
    }
    const confirmed = await confirmDestruction(
      "Continue with home directory as workspace?",
    );
    if (!confirmed) {
      if (!silent) {
        writeOutput("Aborted. Run sandbox from a project directory instead.");
      }
      throw new SandboxExecutionExitError(1);
    }
  }
}

async function execute(
  service: SandboxRuntime,
  ctx: SandboxContext,
  executorOptions: ExecutorOptions,
  verbose: boolean,
  skipReuse: boolean,
  buildResult: BuildImagesResult,
): Promise<void> {
  const logger = getLogger();
  const environment = getHostEnvironment();
  const { foreground } = executorOptions;
  const { config, projectRoot, repositoryRoots } = ctx;
  const currentDir = environment.currentWorkingDirectory;
  const projectSlug = generateProjectSlug(projectRoot);
  const hostInfo = await service.ensureHostReady();

  logger.startTiming("Container setup");
  await using runtimePackage = await prepareSandboxRuntime();
  await using _runtimeCleanup = cleanupSandboxRuntimeAfterSession(
    service,
    runtimePackage.id,
  );
  const plannedSpec = await buildSandboxInstanceSpec(
    {
      runtime: service.runtime,
      hostAccessName: hostInfo.hostAccessName,
      hostNetwork: ctx.hostNetwork,
      storage: service.storage,
    },
    {
      runtimePackage,
      config,
      projectRoot,
      currentDir,
      projectSlug,
      repositoryRoots,
    },
  );

  const containerSpec: SandboxInstanceSpec = {
    ...plannedSpec,
    image: buildResult.image,
  };

  if (foreground) {
    if (executorOptions.timingLabel && verbose) {
      logger.endTiming(executorOptions.timingLabel);
    }
    if (containerSpec.vm) {
      getConfigurationService().verifyProjectTrust(
        projectRoot,
        ctx.projectTrustHash,
      );
    }
    await runForegroundContainer(service, { containerSpec, projectSlug });
    return;
  }

  await attachWorkspace(service, ctx, executorOptions, {
    verbose,
    skipReuse,
    containerSpec,
    hostAccessName: hostInfo.hostAccessName,
    runtimeDirectory: runtimePackage.mount.containerPath,
  });
}

async function attachWorkspace(
  service: SandboxRuntime,
  ctx: SandboxContext,
  executorOptions: ExecutorOptions,
  options: {
    readonly verbose: boolean;
    readonly skipReuse: boolean;
    readonly containerSpec: SandboxInstanceSpec;
    readonly hostAccessName: string;
    readonly runtimeDirectory: string;
  },
) {
  const {
    verbose,
    skipReuse,
    containerSpec,
    hostAccessName,
    runtimeDirectory,
  } = options;
  const { config, projectRoot } = ctx;
  const { command, stdin, tty } = executorOptions;
  const currentDir = getHostEnvironment().currentWorkingDirectory;
  const logger = getLogger();
  const sessionId = randomUUID();
  await using commandCapability = await createHostCommandCapability({
    sessionId,
    runtime: service.runtime,
    commandRules: config.allowHostCommands,
    hostProjectRoot: projectRoot,
    containerProjectRoot: windowsPathToDocker(projectRoot),
  });
  await using clipboardCapabilities =
    config.clipboard === "enabled"
      ? getClipboardCapabilityFactory().create()
      : undefined;
  const capabilities = [
    commandCapability,
    ...(clipboardCapabilities?.capabilities ?? []),
  ];
  await using bridgeSession =
    service.capabilities.hostServices === "tcp"
      ? await getHostBridgeService().startSession({
          containerHostName: hostAccessName,
          capabilities,
        })
      : undefined;
  await using sessionResources = new AsyncDisposableStack();
  const beforeCommand = new AbortController();
  void getProcessManager().termination.then((signal) =>
    beforeCommand.abort(
      new SandboxExecutionExitError(getExitCodeForSignal(signal), signal),
    ),
  );
  const { containerId, containerName } = await openWorkspace(service, ctx, {
    containerSpec,
    sessionId,
    skipReuse,
    signal: beforeCommand.signal,
    sessionResources,
    endpoint: bridgeSession?.endpoint,
  });
  commandCapability.setContainerName(containerName);
  const attachedBridge =
    bridgeSession ??
    sessionResources.use(
      await startVmSession({
        containers: service.instances,
        containerId,
        capabilities,
      }),
    );
  const sessionEnvironment = {
    ...attachedBridge.clientEnvironment,
    SANDBOX_SESSION_ID: sessionId,
  };
  if (clipboardCapabilities) {
    const clipboard = sessionResources.use(
      await prepareClipboardSession({
        containers: service.instances,
        containerId,
        bridgeEnvironment: attachedBridge.clientEnvironment,
      }),
    );
    Object.assign(sessionEnvironment, clipboard.environment);
  } else {
    logger.debug("Clipboard access is disabled by configuration.");
  }
  logger.endTiming("Container setup");
  if (executorOptions.timingLabel && verbose) {
    logger.endTiming(executorOptions.timingLabel);
  }
  warnForWrapperConflict(
    executorOptions.wrapper !== false,
    config.session.wrapperConflict,
  );
  const execution = buildSandboxExecSpec({
    currentDir,
    command: buildSessionLaunchCommand(runtimeDirectory, sessionId, [
      ...(executorOptions.wrapper === false
        ? []
        : config.session.commandWrapper),
      ...command,
    ]),
    stdin,
    tty,
    environment: config.env,
    vmBootEnvironment: containerSpec.vm ? containerSpec.environment : undefined,
    networkEnforcement: service.capabilities.networkEnforcement,
    noProxy: config.noProxy,
    sessionEnvironment,
    verbose,
  });

  const hookSession = {
    containers: service.instances,
    containerId,
    spec: execution.spec,
    hooks: config.hooks,
  };
  const title = resolveHostAgentTitle(command);
  if (title) logger.debug(`Host agent title: ${chalk.cyan(title)}`);
  try {
    const result = await runAttachedSession(hookSession, {
      session: {
        ...execution.session,
        ...(title ? { title } : {}),
        forwardSignal: (signal) => commandCapability.forwardSignal(signal),
      },
      signal: beforeCommand.signal,
      runtimeDirectory,
      sessionId,
    });
    throwForChildExit(result.exitCode);
  } finally {
    await sessionResources
      .disposeAsync()
      .catch((error: unknown) =>
        logger.warn(`Session cleanup failed: ${getErrorMessage(error)}`),
      );
  }
}

export async function executeInSandbox(
  cliOptions: SandboxOptions,
  executorOptions: ExecutorOptions,
): Promise<void> {
  const logger = getLogger();
  const environment = getHostEnvironment();
  const { timingLabel, beforeSpawn } = executorOptions;
  const useVerboseTiming = cliOptions.verbose === true;
  const silent = cliOptions.silent === true;

  if (timingLabel && useVerboseTiming) logger.startTiming(timingLabel);
  if (useVerboseTiming) logger.startTiming("Load config");
  const {
    config,
    projectRoot,
    repositoryRoots,
    runtimeResolution,
    projectTrustHash,
  } = await getConfigurationService().load(cliOptions);
  validateConfiguredEnvironment(config.env);
  if (executorOptions.foreground && config.env.length > 0) {
    logger.warn(
      `${chalk.cyan("sandbox container start")} does not start a session and does not apply env`,
    );
  }
  const runtimeSelection =
    await getRuntimeProvider().resolve(runtimeResolution);
  const { runtime } = runtimeSelection;
  config.runtime = runtime.runtime;
  if (useVerboseTiming) logger.endTiming("Load config");
  const ctx: SandboxContext = {
    config,
    projectRoot,
    repositoryRoots,
    projectTrustHash,
    hostNetwork:
      runtime.capabilities.networkEnforcement === "host"
        ? compileHostNetworkPolicy(config)
        : undefined,
  };
  await confirmProjectRoot(projectRoot, environment.homeDirectory, silent);
  const buildResult = await prepareSandboxEnvironment(
    runtimeSelection,
    ctx,
    cliOptions,
    useVerboseTiming,
    silent,
  );

  beforeSpawn?.(config);
  await execute(
    runtime,
    ctx,
    executorOptions,
    useVerboseTiming,
    cliOptions.containerReuse === false,
    buildResult,
  );
}
