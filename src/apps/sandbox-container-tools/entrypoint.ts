import {
  type ContainerNetworkLifecycle,
  installContainerNetworkSecurity,
  parseGuestHostMappings,
  parseNetworkBootstrapRequest,
} from "#modules/network/index.js";
import { HOOK_BOOT_ENV, parseBootHooks } from "#modules/sandbox-hooks/index.js";
import { type Clock, getClock } from "#platform/clock/index.js";
import {
  clearContainerReady,
  getTcpService,
  inspectSessionActivity,
  markContainerReady,
  markContainerStartHooks,
  markContainerStartupFailed,
  parseIdeBridgePort,
  prepareContainerState,
  repairMountOwnership,
  runSettingsApplyAsSandbox,
  runSettingsSyncAsSandbox,
  startIdeBridge,
  syncGuestStorage,
  terminateContainerSessions,
} from "#platform/container-system/index.js";
import {
  getSandboxEnvironment,
  type SandboxEnvironment,
} from "#platform/environment/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  getExitCodeForSignal,
  getProcessManager,
  type ProcessManager,
} from "#platform/process/index.js";

import { getErrorMessage } from "#shared/errors/index.js";
import { runContainerHooks } from "./container-hooks.js";
import { type GuestLaunch, startGuestEngines } from "./guest-engine.js";

function idleTimeoutMilliseconds(value: string | undefined): number {
  if (value === undefined) return 5_000;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`Invalid SANDBOX_IDLE_TIMEOUT_SECONDS: ${value}`);
  }
  return seconds * 1_000;
}

export async function runContainerEntrypoint(
  guest?: GuestLaunch,
): Promise<number> {
  const environment = getSandboxEnvironment();
  const clock = getClock();
  const logger = getLogger();
  const processes = getProcessManager();
  getTcpService();
  let receivedSignal: NodeJS.Signals | undefined;
  let ready = false;
  let stopPlan: ReturnType<typeof parseBootHooks>;
  const engineCleanup = new AsyncDisposableStack();
  const networkCancellation = new AbortController();
  const signalReceived = processes.termination;
  void signalReceived.then((signal) => {
    receivedSignal = signal;
    networkCancellation.abort(
      new DOMException("Network startup was cancelled", "AbortError"),
    );
  });

  try {
    logger.debug("entrypoint starting");
    prepareContainerState();
    logger.debug("container state prepared");
    const hookPlan = parseBootHooks(environment.variables[HOOK_BOOT_ENV]);
    repairMountOwnership();
    logger.debug("mount ownership repaired");
    const hostAccessName = guest
      ? undefined
      : requireHostAccessName(environment);
    const networkStartup = prepareNetworkStartup({
      environment,
      hostAccessName,
      signal: networkCancellation.signal,
    });
    const startupResult = await Promise.race([
      networkStartup.then((lifecycle) => ({
        type: "started" as const,
        lifecycle,
      })),
      signalReceived.then((signal) => ({ type: "signal" as const, signal })),
    ]);
    if (startupResult.type === "signal") {
      await settleNetworkStartup(
        networkStartup.then((lifecycle) => lifecycle.readiness),
        "network startup stopped after signal",
      );
      return getExitCodeForSignal(startupResult.signal);
    }

    const startupSignal = await completeStartup({
      lifecycle: startupResult.lifecycle,
      cancellation: networkCancellation,
      signalReceived,
    });
    if (startupSignal) return getExitCodeForSignal(startupSignal);
    let ownerFailure = startupResult.lifecycle.failure;
    if (hostAccessName) {
      ownerFailure = monitorIdeBridge(
        environment,
        hostAccessName,
        ownerFailure,
      );
    }
    if (guest) {
      try {
        const engines = await startGuestEngines(
          guest,
          engineCleanup,
          ownerFailure,
        );
        ownerFailure = engines.failure;
      } catch (error) {
        if (receivedSignal) return getExitCodeForSignal(receivedSignal);
        logger.error(getErrorMessage(error));
        markContainerStartupFailed();
        return 1;
      }
    }
    const hookSignal = await waitForContainerStartHooks({
      hookPlan,
      signalReceived,
      ownerFailure,
    });
    if (hookSignal) return getExitCodeForSignal(hookSignal);
    markContainerReady();
    ready = true;
    logger.debug("ready");
    await waitForShutdown(
      environment,
      clock,
      ownerFailure,
      signalReceived,
      guest !== undefined &&
        environment.variables.SANDBOX_SUPERVISOR_STATUS === undefined,
    );
    if (hookPlan?.hooks.some((hook) => hook.event === "container.stop")) {
      stopPlan = hookPlan;
    }
  } finally {
    await finishContainer({
      ready,
      guest,
      stopPlan,
      engineCleanup,
      signal: receivedSignal,
    });
  }
  return receivedSignal ? getExitCodeForSignal(receivedSignal) : 0;
}

async function waitForContainerStartHooks(options: {
  readonly hookPlan: ReturnType<typeof parseBootHooks>;
  readonly signalReceived: Promise<NodeJS.Signals>;
  readonly ownerFailure: Promise<Error>;
}): Promise<NodeJS.Signals | undefined> {
  const { hookPlan, signalReceived, ownerFailure } = options;
  if (!hookPlan?.hooks.some((hook) => hook.event === "container.start")) return;
  markContainerStartHooks();
  const cancellation = new AbortController();
  const running = runContainerHooks({
    plan: hookPlan,
    event: "container.start",
    signal: cancellation.signal,
  });
  try {
    const signal = await Promise.race([
      running.then(() => undefined),
      signalReceived,
      ownerFailure.then((error) => {
        throw error;
      }),
    ]);
    if (signal) markContainerStartupFailed();
    return signal;
  } catch (error) {
    getLogger().error(getErrorMessage(error));
    markContainerStartupFailed();
    throw error;
  } finally {
    cancellation.abort();
    await Promise.allSettled([running]);
  }
}

async function finishContainer({
  ready,
  guest,
  stopPlan,
  engineCleanup,
  signal,
}: {
  ready: boolean;
  guest: GuestLaunch | undefined;
  stopPlan: ReturnType<typeof parseBootHooks>;
  engineCleanup: AsyncDisposableStack;
  signal: NodeJS.Signals | undefined;
}) {
  await using shutdown = new AsyncDisposableStack();
  if (guest && guest.variant !== "none") {
    shutdown.defer(syncGuestStorage);
  }
  shutdown.defer(syncSettings);

  const services = new AsyncDisposableStack();
  services.defer(() => shutdownManagedChildren(getProcessManager(), signal));
  services.use(engineCleanup);
  if (stopPlan) {
    services.defer(() =>
      runContainerHooks({ plan: stopPlan, event: "container.stop" }),
    );
  }

  const terminate = () => terminateContainerSessions(signal ?? "SIGTERM");
  if (ready && (guest || stopPlan)) {
    shutdown.use(services);
    shutdown.defer(terminate);
  } else {
    // Let pending session controls report the startup failure before shutdown signals them.
    shutdown.defer(terminate);
    shutdown.use(services);
  }
  if (ready) {
    clearContainerReady();
  }
}

async function syncSettings() {
  const logger = getLogger();
  logger.debug("syncing settings");
  try {
    await runSettingsSyncAsSandbox();
  } catch (error) {
    logger.debug(`settings sync failed (non-fatal): ${getErrorMessage(error)}`);
  }
}

function requireHostAccessName(environment: SandboxEnvironment): string {
  const name = environment.variables.SANDBOX_HOST_ACCESS_NAME;
  if (!name) {
    throw new Error("SANDBOX_HOST_ACCESS_NAME is required");
  }
  return name;
}

function monitorIdeBridge(
  environment: SandboxEnvironment,
  hostAccessName: string,
  networkFailure: Promise<Error>,
): Promise<Error> {
  const port = parseIdeBridgePort(environment.variables.CLAUDE_CODE_SSE_PORT);
  if (port === undefined) return networkFailure;
  return Promise.race([
    networkFailure,
    startIdeBridge(port, hostAccessName).failure,
  ]);
}

function inactiveNetwork(): ContainerNetworkLifecycle {
  return {
    readiness: Promise.resolve(),
    failure: new Promise<Error>(() => undefined),
  };
}

async function prepareNetworkStartup(options: {
  readonly environment: SandboxEnvironment;
  readonly hostAccessName: string | undefined;
  readonly signal: AbortSignal;
}): Promise<ContainerNetworkLifecycle> {
  const { environment, hostAccessName, signal } = options;
  if (!hostAccessName) return inactiveNetwork();
  const hostMappings = parseGuestHostMappings(
    environment.variables.SANDBOX_GUEST_HOST_MAPPINGS,
  );
  const serializedNetwork = environment.variables.SANDBOX_FIREWALL;
  if (!serializedNetwork) return inactiveNetwork();
  const lifecycle = await installContainerNetworkSecurity(
    parseNetworkBootstrapRequest(serializedNetwork),
    { signal, hostMappings, hostAccessName },
  );
  getLogger().debug("managed network security installed");
  return lifecycle;
}

async function completeStartup(options: {
  readonly lifecycle: ContainerNetworkLifecycle;
  readonly cancellation: AbortController;
  readonly signalReceived: Promise<NodeJS.Signals>;
}): Promise<NodeJS.Signals | undefined> {
  const { lifecycle, cancellation, signalReceived } = options;
  const settings = runSettingsApplyAsSandbox(cancellation.signal).then(() => {
    getLogger().debug("copied settings applied");
  });
  const pending = [lifecycle.readiness, settings];
  try {
    const result = await Promise.race([
      Promise.all(pending).then(() => undefined),
      lifecycle.failure.then((error) => {
        throw error;
      }),
      signalReceived,
    ]);
    if (result) cancellation.abort();
    return result;
  } catch (error) {
    cancellation.abort(error);
    throw error;
  } finally {
    await Promise.allSettled(pending);
  }
}

async function shutdownManagedChildren(
  processes: ProcessManager,
  receivedSignal: NodeJS.Signals | undefined,
): Promise<void> {
  try {
    await processes.stopAll({ signal: receivedSignal ?? "SIGTERM" });
  } catch (error) {
    if (receivedSignal === undefined) throw error;
    const message = getErrorMessage(error);
    getLogger().error(message);
  }
}

async function settleNetworkStartup(
  startup: Promise<unknown>,
  failureContext: string,
): Promise<void> {
  try {
    await startup;
  } catch (error) {
    getLogger().debug(`${failureContext}: ${getErrorMessage(error)}`);
  }
}

async function waitForShutdown(
  environment: SandboxEnvironment,
  clock: Clock,
  ownerFailure: Promise<Error>,
  signalReceived: Promise<NodeJS.Signals>,
  detachedGuest: boolean,
): Promise<void> {
  const timeout = idleTimeoutMilliseconds(
    environment.variables.SANDBOX_IDLE_TIMEOUT_SECONDS,
  );
  const cancellation = new AbortController();
  const idle = waitForIdle(clock, timeout, detachedGuest, cancellation.signal);
  try {
    const result = await Promise.race([idle, ownerFailure, signalReceived]);
    if (result instanceof Error) {
      throw result;
    }
  } finally {
    cancellation.abort();
    await Promise.allSettled([idle]);
  }
}

function confirmIdle(detachedGuest: boolean) {
  if (detachedGuest) {
    clearContainerReady();
  }
  const { active, markerSeen } = inspectSessionActivity();
  if (!active && !markerSeen) return true;
  if (detachedGuest) {
    markContainerReady();
  }
  return false;
}

async function waitForIdle(
  clock: Clock,
  timeout: number,
  detachedGuest: boolean,
  signal: AbortSignal,
) {
  let lastActivity = detachedGuest ? clock.now() : undefined;
  while (!signal.aborted) {
    const now = clock.now();
    const activity = inspectSessionActivity();
    if (activity.active || activity.markerSeen) {
      lastActivity = now;
    }
    if (lastActivity !== undefined && now - lastActivity >= timeout) {
      if (confirmIdle(detachedGuest)) return;
      lastActivity = now;
    }
    await clock.sleep(1_000, { signal });
  }
}
