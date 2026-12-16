import type { RuntimeResolutionRequest } from "#platform/container-runtime/index.js";
import type { Config } from "./config.js";

export interface LoadConfigResult {
  config: Config;
  readonly projectTrustHash: string | null;
  projectRoot: string;
  runtimeResolution: RuntimeResolutionRequest;
}
