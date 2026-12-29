import { getNetworkSessionEnvironment } from "#modules/network/index.js";
import type {
  SandboxExecSpec,
  SandboxRuntimeCapabilities,
  TerminalSessionOptions,
} from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { windowsPathToDocker } from "#shared/text/index.js";
import {
  getSessionEnvironmentVariables,
  logEnvironmentVariables,
} from "./environment-arguments.js";

interface BuildSandboxExecSpecOptions {
  readonly currentDir: string;
  readonly command: readonly string[];
  readonly stdin: boolean;
  readonly tty: boolean;
  readonly environment: readonly string[];
  readonly networkEnforcement: SandboxRuntimeCapabilities["networkEnforcement"];
  readonly noProxy: boolean;
  readonly vmBootEnvironment?: Readonly<Record<string, string>>;
  readonly sessionEnvironment?: Readonly<Record<string, string>>;
  readonly verbose?: boolean;
}

function configuredEnvironment(options: BuildSandboxExecSpecOptions) {
  const environment: Record<string, string> = {};
  for (const assignment of options.environment) {
    const separator = assignment.indexOf("=");
    const name = assignment.slice(0, separator);
    if (
      options.networkEnforcement === "host" &&
      /^(?:(?:https?|all|no|ftp)_proxy|node_use_env_proxy)$/iu.test(name)
    ) {
      continue;
    }
    environment[name] = assignment.slice(separator + 1);
  }
  if (options.vmBootEnvironment) {
    for (const name of ["XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_BUILDKIT"]) {
      const value = options.vmBootEnvironment[name];
      if (value === undefined) {
        delete environment[name];
      } else {
        environment[name] = value;
      }
    }
  }
  return environment;
}

export function buildSandboxExecSpec(options: BuildSandboxExecSpecOptions): {
  readonly spec: SandboxExecSpec;
  readonly session: TerminalSessionOptions;
} {
  const environment = configuredEnvironment(options);
  const passthroughVariables = getSessionEnvironmentVariables().filter(
    (entry): entry is { name: string; value: string } =>
      entry.value !== undefined && entry.value !== "",
  );
  for (const { name, value } of passthroughVariables) {
    environment[name] = value;
  }
  Object.assign(
    environment,
    getNetworkSessionEnvironment(
      options.networkEnforcement === "guest" && !options.noProxy,
    ),
    options.sessionEnvironment ?? {},
  );
  if (options.verbose) environment.SANDBOX_DEBUG = "1";
  logEnvironmentVariables(
    "Session",
    Object.entries(environment).map(([name, value]) => `${name}=${value}`),
  );
  const workingDirectory = windowsPathToDocker(options.currentDir);
  getLogger().debug(`Working directory: ${workingDirectory}`);
  getLogger().debug(
    `Exec mode: stdin=${options.stdin ? "attached" : "detached"}, tty=${options.tty}`,
  );
  return {
    spec: {
      command: options.command,
      environment,
      workingDirectory,
    },
    session: {
      attachStdin: options.stdin,
      allocateTerminal: options.tty,
    },
  };
}
