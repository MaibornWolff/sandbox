import type { ContainerQuery, ContainerState } from "../container-contract.js";
import { createDockerContainerOperations } from "../docker/containers.js";
import { createDockerCompatibleRuntime } from "../docker/service.js";
import type { RuntimeExecutor } from "../executor.js";
import {
  type RuntimeDefinition,
  selectSharedImageStore,
} from "../runtime-definition.js";
import { createPodmanHostOperations } from "./host.js";

function podmanStates(state: ContainerState): string[] {
  if (state === "exited") return ["exited", "stopped"];
  if (state === "dead") return ["unknown"];
  return [state];
}

function createPodmanContainerList(
  exec: RuntimeExecutor,
): (query: ContainerQuery) => Promise<string[]> {
  const list = async (
    query: ContainerQuery,
    state?: string,
  ): Promise<string[]> => {
    const args = ["ps"];
    if (query.all) args.push("-a");
    for (const [key, value] of Object.entries(query.labels ?? {})) {
      args.push("--filter", `label=${key}${value === null ? "" : `=${value}`}`);
    }
    if (state) args.push("--filter", `status=${state}`);
    args.push("--format", "{{.ID}}");
    const output = await exec("podman", args);
    return output.trim() ? output.trim().split("\n") : [];
  };
  return async (query) => {
    if (!query.states?.length) return list(query);
    const states = new Set(query.states.flatMap(podmanStates));
    const identifiers = await Promise.all(
      [...states].map((state) => list(query, state)),
    );
    return [...new Set(identifiers.flat())];
  };
}

// Leave room for other clients when the Podman VM limits SSH handshakes.
const MAX_CONCURRENT_CONTAINER_COMMANDS = 4;

function limitPodmanContainerCommands(exec: RuntimeExecutor): RuntimeExecutor {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (command, args, options) => {
    if (active < MAX_CONCURRENT_CONTAINER_COMMANDS) {
      active++;
    } else {
      const slot = Promise.withResolvers<void>();
      waiting.push(slot.resolve);
      await slot.promise;
    }
    try {
      return await exec(command, args, options);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createPodmanService(exec: RuntimeExecutor) {
  return createDockerCompatibleRuntime(
    "podman",
    exec,
    createPodmanHostOperations(exec),
    createDockerContainerOperations({
      binaryName: "podman",
      exec: limitPodmanContainerCommands(exec),
      listIdentifiers: createPodmanContainerList(exec),
    }),
  );
}

export const PODMAN_RUNTIME_DEFINITION: RuntimeDefinition = {
  runtime: "podman",
  binaryName: "podman",
  isSupportedOnHost: () => true,
  create: (exec) => selectSharedImageStore(createPodmanService(exec)),
};
