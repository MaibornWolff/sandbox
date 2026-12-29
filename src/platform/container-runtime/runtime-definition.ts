import type { RuntimeExecutor } from "./executor.js";
import type { ContainerRuntimeOptions } from "./runtime-options.js";
import type { AutomaticRuntimeId } from "./runtime-types.js";
import type {
  SandboxImageBuilder,
  SandboxRuntime,
  SandboxRuntimeSelection,
} from "./sandbox-contract.js";

export function selectSharedImageStore(
  runtime: SandboxRuntime & { readonly imageBuilder: SandboxImageBuilder },
): SandboxRuntimeSelection {
  return {
    runtime,
    imageBuilder: runtime.imageBuilder,
    imageOwnershipKey: runtime.runtime,
  };
}

/** Static facts and the factory for one container runtime. */
export interface RuntimeDefinition {
  readonly runtime: AutomaticRuntimeId;
  /** Executable that the runtime CLI uses. */
  readonly binaryName: string;
  /** Whether the runtime can run on the current host platform. */
  isSupportedOnHost(): boolean;
  create(
    exec: RuntimeExecutor,
    options: ContainerRuntimeOptions,
  ): SandboxRuntimeSelection;
}
