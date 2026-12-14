export const AUTOMATIC_RUNTIMES = [
  "docker",
  "podman",
  "apple-container",
] as const;
export type AutomaticRuntimeId = (typeof AUTOMATIC_RUNTIMES)[number];

export const RUNTIME_IDS = [...AUTOMATIC_RUNTIMES, "microsandbox"] as const;
export type RuntimeId = (typeof RUNTIME_IDS)[number];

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
