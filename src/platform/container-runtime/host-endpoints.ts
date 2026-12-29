import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  claimSocketDirectory,
  releaseSocketDirectory,
  socketOwner,
} from "#platform/filesystem/index.js";
import {
  getCurrentPid,
  getProcessIdentityStatus,
} from "#platform/process/index.js";
import type { SandboxVmSpec } from "./sandbox-contract.js";

type Routes = SandboxVmSpec["hostEndpoints"];

const firstPort = 49152;

const capacity = 16;

const routePattern =
  /^\/tmp\/sb-vsock-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/bridge$/u;

// Routes are fixed at boot. Each attached CLI owns a separate listener.
export function createHostEndpoints(): Routes {
  return Array.from({ length: capacity }, (_, index) => ({
    guestPort: firstPort + index,
    socketPath: `/tmp/sb-vsock-${randomUUID()}/bridge`,
  }));
}

function releaseStale(directory: string) {
  const marker = socketOwner(directory);
  const pid = Number(
    marker?.match(/^owner-([1-9]\d{0,9})-[0-9a-f-]{36}$/u)?.[1],
  );
  if (
    marker &&
    pid > 0 &&
    pid <= 2147483647 &&
    getProcessIdentityStatus(pid) === "missing"
  ) {
    releaseSocketDirectory(directory, marker);
  }
}

export function cleanupHostEndpoints(routes: Routes) {
  for (const { socketPath } of routes) {
    if (routePattern.test(socketPath)) {
      releaseStale(dirname(socketPath));
    }
  }
}

export function claimHostEndpoint(routes: Routes) {
  if (
    routes.length !== capacity ||
    new Set(routes.map((route) => route.socketPath)).size !== capacity ||
    routes.some(
      ({ guestPort, socketPath }, index) =>
        guestPort !== index + firstPort || !routePattern.test(socketPath),
    )
  ) {
    throw new Error("Cannot verify the VM host service routes.");
  }
  const marker = `owner-${getCurrentPid()}-${randomUUID()}`;
  for (const route of routes) {
    const directory = dirname(route.socketPath);
    releaseStale(directory);
    if (claimSocketDirectory(directory, marker)) {
      return {
        ...route,
        [Symbol.dispose]() {
          releaseSocketDirectory(directory, marker);
        },
      };
    }
  }
  throw new Error(
    `All ${capacity} VM host service routes are in use. Close an attached session and retry.`,
  );
}
