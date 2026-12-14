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
  let graceful = false;
  let hookPlan: ReturnType<typeof parseBootHooks>;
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
    hookPlan = parseBootHooks(environment.variables[HOOK_BOOT_ENV]);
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
      () => receivedSignal !== undefined,
      guest !== undefined &&
        environment.variables.SANDBOX_SUPERVISOR_STATUS === undefined,
    );
    graceful = true;
  } finally {
    await finishContainer({
      processes,
      engineCleanup,
      ready,
      signal: receivedSignal,
      hookPlan: graceful ? hookPlan : undefined,
      guest,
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

async function finishContainer(options: {
  readonly processes: ProcessManager;
  readonly engineCleanup: AsyncDisposableStack;
  readonly ready: boolean;
  readonly guest: GuestLaunch | undefined;
  readonly signal: NodeJS.Signals | undefined;
  readonly hookPlan: ReturnType<typeof parseBootHooks>;
}): Promise<void> {
  const { ready, processes, signal, hookPlan } = options;
  const stopPlan = hookPlan?.hooks.some(
    (hook) => hook.event === "container.stop",
  )
    ? hookPlan
    : undefined;
  await using shutdown = new AsyncDisposableStack();
  if (options.guest && options.guest.variant !== "none")
    shutdown.defer(syncGuestStorage);
  shutdown.defer(syncSettings);
  const terminate = () => terminateContainerSessions(signal ?? "SIGTERM");
  // Let pending session controls report the startup failure before shutdown signals them.
  const terminateFirst =
    ready && (stopPlan !== undefined || options.guest !== undefined);
  if (!terminateFirst) shutdown.defer(terminate);
  shutdown.defer(() => shutdownManagedChildren(processes, signal));
  shutdown.use(options.engineCleanup);
  if (stopPlan)
    shutdown.defer(() =>
      runContainerHooks({ plan: stopPlan, event: "container.stop" }),
    );
  if (terminateFirst) shutdown.defer(terminate);
  if (ready) clearContainerReady();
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
  if (!name) throw new Error("SANDBOX_HOST_ACCESS_NAME is required");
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

interface IdleState {
  hadSessions: boolean;
  lastActivityAt: number;
}

function updateIdleState(
  state: IdleState,
  activity: ReturnType<typeof inspectSessionActivity>,
  now: number,
): void {
  if (activity.active || activity.markerSeen) {
    state.hadSessions = true;
    state.lastActivityAt = now;
  }
}

function shouldShutdownForIdle(options: {
  readonly state: IdleState;
  readonly detachedGuest: boolean;
  readonly timeout: number;
  readonly now: number;
}): boolean {
  if (
    !options.state.hadSessions ||
    options.now - options.state.lastActivityAt < options.timeout
  ) {
    return false;
  }
  if (options.detachedGuest) clearContainerReady();
  const finalActivity = inspectSessionActivity();
  if (!finalActivity.active && !finalActivity.markerSeen) return true;
  if (options.detachedGuest) markContainerReady();
  options.state.lastActivityAt = options.now;
  return false;
}

async function waitForShutdownEvent(
  clock: Clock,
  ownerFailure: Promise<Error>,
  signalReceived: Promise<NodeJS.Signals>,
): Promise<"signal" | "tick"> {
  const tickCancellation = new AbortController();
  try {
    const event = await Promise.race([
      ownerFailure.then((failure) => ({ type: "failure" as const, failure })),
      signalReceived.then(() => ({ type: "signal" as const })),
      clock
        .sleep(1_000, { signal: tickCancellation.signal })
        .then(() => ({ type: "tick" as const }))
        .catch((error: unknown) => {
          if (tickCancellation.signal.aborted) {
            return { type: "cancelled" as const };
          }
          throw error;
        }),
    ]);
    if (event.type === "failure") throw event.failure;
    return event.type === "tick" ? "tick" : "signal";
  } finally {
    tickCancellation.abort();
  }
}

async function waitForShutdown(
  environment: SandboxEnvironment,
  clock: Clock,
  ownerFailure: Promise<Error>,
  signalReceived: Promise<NodeJS.Signals>,
  signalWasReceived: () => boolean,
  detachedGuest: boolean,
): Promise<void> {
  const timeout = idleTimeoutMilliseconds(
    environment.variables.SANDBOX_IDLE_TIMEOUT_SECONDS,
  );
  const state: IdleState = {
    hadSessions: detachedGuest,
    lastActivityAt: clock.now(),
  };

  while (true) {
    const now = clock.now();
    const activity = inspectSessionActivity();
    updateIdleState(state, activity, now);
    if (shouldShutdownForIdle({ state, timeout, now, detachedGuest })) return;
    const event = await waitForShutdownEvent(
      clock,
      ownerFailure,
      signalReceived,
    );
    if (event === "signal" || signalWasReceived()) return;
  }
}
