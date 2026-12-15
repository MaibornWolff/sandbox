import { getClock, waitWithTimeout } from "#platform/clock/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  getProcessManager,
  type ProcessResult,
} from "#platform/process/index.js";
import { getErrorMessage } from "#shared/errors/index.js";

export interface GuestLaunch {
  readonly variant: string;
  readonly guestRoot: boolean;
  readonly docker: "rootful" | "rootless" | undefined;
  readonly podman: boolean;
}

function dockerMode(variant: string): GuestLaunch["docker"] {
  if (!variant.startsWith("docker")) return undefined;
  return variant.startsWith("docker-rootful") ? "rootful" : "rootless";
}

export function guestLaunch(variant: string, guestRoot: boolean): GuestLaunch {
  if (
    !/^(?:none|docker(?:-rootful)?(?:-podman(?:-rootful)?)?|podman(?:-rootful)?)$/u.test(
      variant,
    )
  ) {
    throw new Error(`Unknown guest engine variant: ${variant}`);
  }
  if (variant.includes("-rootful") && !guestRoot) {
    throw new Error("Rootful engines require guest_root = true.");
  }
  return {
    variant,
    guestRoot,
    podman: variant.includes("podman"),
    docker: dockerMode(variant),
  };
}

type Operation =
  | "prepare"
  | "start-docker"
  | "probe-docker"
  | "cleanup-docker"
  | "probe-podman"
  | "stop-podman";

function launch(
  guest: GuestLaunch,
  operation: Operation,
  onStderr?: (chunk: Buffer) => void,
) {
  const privilege = guest.guestRoot ? "sudo" : "unprivileged";
  const root =
    operation === "prepare" ||
    ((operation === "start-docker" || operation === "cleanup-docker") &&
      guest.docker === "rootful");
  return getProcessManager().start({
    name: `guest-engine-${operation}`,
    command: "/usr/bin/env",
    args: [
      "-i",
      "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
      `USER=${root ? "root" : "sandbox"}`,
      `HOME=${root ? "/root" : "/home/sandbox"}`,
      ...(root ? [] : ["/usr/sbin/gosu", "sandbox"]),
      "/bin/sh",
      "/usr/local/lib/sandbox/engine.sh",
      guest.variant,
      operation,
      ...(operation === "prepare" ? [privilege] : []),
    ],
    cwd: "/",
    lifetime: "application",
    interaction: { mode: "non-interactive" },
    ...(onStderr ? { stdio: "ignore", onStderr } : {}),
  });
}

function failureMessage(operation: string, result: ProcessResult): string {
  return `Guest engine ${operation} exited with code ${result.exitCode}: ${result.stderr.trim()}`;
}

async function runOperation(
  guest: GuestLaunch,
  operation: Exclude<Operation, "start-docker">,
  failure?: Promise<Error>,
): Promise<void> {
  const clock = getClock();
  const deadline =
    clock.now() + (operation === "probe-docker" ? 30_000 : 10_000);
  const interruptions: Promise<Error>[] = [];
  if (failure) {
    interruptions.push(failure);
  }
  if (operation !== "stop-podman" && operation !== "cleanup-docker") {
    interruptions.push(
      getProcessManager().termination.then(
        (signal) => new Error(`Guest startup interrupted by ${signal}.`),
      ),
    );
  }
  let detail = "";
  do {
    await using child = launch(guest, operation);
    const outcome = await waitWithTimeout(
      Promise.race([child.result, ...interruptions]),
      { clock, milliseconds: deadline - clock.now() },
    );
    if (!outcome.completed) break;
    if (outcome.value instanceof Error) {
      throw outcome.value;
    }
    if (outcome.value.exitCode === 0) return;
    detail = failureMessage(operation, outcome.value);
    if (operation !== "probe-docker") {
      throw new Error(detail);
    }
    const interrupted = await waitWithTimeout(Promise.race(interruptions), {
      clock,
      milliseconds: 200,
    });
    if (interrupted.completed) {
      throw interrupted.value;
    }
  } while (clock.now() < deadline);
  throw new Error(`Guest engine ${operation} timed out. ${detail}`);
}

function startDocker(
  guest: GuestLaunch,
  cleanup: AsyncDisposableStack,
): Promise<Error> {
  cleanup.defer(() => runOperation(guest, "cleanup-docker"));
  let diagnostics = "";
  const daemon = cleanup.use(
    launch(guest, "start-docker", (chunk) => {
      diagnostics = (diagnostics + chunk.toString()).slice(-4096);
    }),
  );
  return daemon.result.then(
    (result) =>
      new Error(
        failureMessage(guest.variant, {
          ...result,
          stderr: result.stderr || diagnostics,
        }),
      ),
    (error: unknown) =>
      new Error(
        `Guest engine ${guest.variant} failed: ${getErrorMessage(error)}`,
      ),
  );
}

export async function startGuestEngines(
  guest: GuestLaunch,
  cleanup: AsyncDisposableStack,
  serviceFailure: Promise<Error>,
): Promise<{ failure: Promise<Error> }> {
  getLogger().debug(`Preparing guest engines: ${guest.variant}`);
  await runOperation(guest, "prepare", serviceFailure);
  let failure = serviceFailure;
  if (guest.docker) {
    failure = Promise.race([serviceFailure, startDocker(guest, cleanup)]);
    await runOperation(guest, "probe-docker", failure);
  }
  if (guest.podman) {
    await runOperation(guest, "probe-podman", failure);
    cleanup.defer(() => runOperation(guest, "stop-podman"));
  }
  return { failure };
}
