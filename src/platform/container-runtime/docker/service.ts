import type { ContainerOperations } from "../container-contract.js";
import type { RuntimeExecutor } from "../executor.js";
import {
  type RuntimeDefinition,
  selectSharedImageStore,
} from "../runtime-definition.js";
import { runtimeCapabilities } from "../runtime-types.js";
import {
  createSandboxImageBuilder,
  createSandboxInstanceOperations,
  createSandboxStorageOperations,
  resolveContentAddressedImage,
} from "../sandbox-adapter.js";
import type {
  SandboxImageBuilder,
  SandboxRuntime,
} from "../sandbox-contract.js";
import { createDockerContainerOperations } from "./containers.js";
import { createDockerHostOperations } from "./host.js";
import { createDockerImageOperations } from "./images.js";
import { createDockerVolumeOperations } from "./volumes.js";

export function createDockerCompatibleRuntime(
  runtime: "docker" | "podman",
  exec: RuntimeExecutor,
  host: ReturnType<typeof createDockerHostOperations>,
  containers: ContainerOperations,
): SandboxRuntime & { readonly imageBuilder: SandboxImageBuilder } {
  const images = createDockerImageOperations(runtime, exec);
  return {
    runtime,
    capabilities: runtimeCapabilities(runtime),
    instances: createSandboxInstanceOperations(
      containers,
      resolveContentAddressedImage,
    ),
    imageBuilder: createSandboxImageBuilder(
      images,
      resolveContentAddressedImage,
    ),
    storage: createSandboxStorageOperations(
      createDockerVolumeOperations(runtime, exec),
    ),
    ensureHostReady: host.ensureReady,
    getDiskSpaceAdvice: host.diskSpaceAdvice,
    getCompatibilityIdentity: async () => runtime,
    withInstanceStartup: (operation) => operation(),
  };
}

export function createDockerService(exec: RuntimeExecutor) {
  return createDockerCompatibleRuntime(
    "docker",
    exec,
    createDockerHostOperations(exec),
    createDockerContainerOperations({ binaryName: "docker", exec }),
  );
}

export const DOCKER_RUNTIME_DEFINITION: RuntimeDefinition = {
  runtime: "docker",
  binaryName: "docker",
  isSupportedOnHost: () => true,
  create: (exec) => selectSharedImageStore(createDockerService(exec)),
};
