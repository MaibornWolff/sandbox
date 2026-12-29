export const AUTOMATIC_RUNTIMES = [
  "docker",
  "podman",
  "apple-container",
] as const;

export type AutomaticRuntimeId = (typeof AUTOMATIC_RUNTIMES)[number];

export const VM_RUNTIMES = ["microsandbox"] as const;

export const RUNTIME_IDS = [...AUTOMATIC_RUNTIMES, ...VM_RUNTIMES] as const;

export type RuntimeId = (typeof RUNTIME_IDS)[number];

const container = {
  kind: "container",
  networkEnforcement: "guest",
  hostServices: "tcp",
  startupTimeoutMs: 30_000,
} as const;

const vm = {
  kind: "vm",
  networkEnforcement: "host",
  hostServices: "vsock",
  startupTimeoutMs: 90_000,
} as const;

export function runtimeCapabilities(runtime: RuntimeId) {
  return VM_RUNTIMES.some((id) => id === runtime) ? vm : container;
}

/** Whether a runtime is installed and whether its host accepts commands. */
type RuntimeProbeStatus = "running" | "not-running" | "not-installed";

/** The status of one container runtime on the current host. */
export interface RuntimeProbe {
  readonly runtime: AutomaticRuntimeId;
  readonly status: RuntimeProbeStatus;
  /** Version reported by the runtime CLI when it is installed. */
  readonly version?: string;
  /** Plain-text start hint from the runtime host when status is "not-running". */
  readonly hint?: string;
}
