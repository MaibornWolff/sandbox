import { getClock } from "#platform/clock/index.js";
import {
  type RuntimeResolutionRequest,
  runtimeCapabilities,
} from "#platform/container-runtime/index.js";
import {
  createDependency,
  type DependencyBinding,
} from "#platform/dependency-injection/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  canonicalFileName,
  getPathType,
  type TextFileEntry,
} from "#platform/filesystem/index.js";
import { getRepoRootPath } from "#platform/git/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getTerminal, promptConfirmation } from "#platform/terminal/index.js";
import {
  injectAllowedDomains,
  readNetworkConfigFile,
  writeNetworkConfigFile,
} from "./allowed-network-config-update.js";
import type { ConfigOverrides } from "./config.js";
import { applyCliOptions } from "./config-cli-overrides.js";
import { createConfigFromDefaults } from "./config-defaults.js";
import { applyRuntimeConfig, applyTomlConfig } from "./config-merging.js";
import { formatConfigPath } from "./config-path-display.js";
import {
  getGlobalConfigPath,
  getProjectConfigPath,
  getProjectSandboxDir,
} from "./config-paths.js";
import type { LoadConfigResult } from "./load-config-result.js";
import { userImageEngines } from "./microsandbox-options.js";
import { resolveExistingMounts } from "./mount-path-resolution.js";
import type { ProjectConfirmation, TrustResponse } from "./project-review.js";
import {
  getTrustStorePath,
  inspectProjectTrust,
  readProjectFiles,
  type TrustReason,
} from "./project-trust.js";
import { loadTomlConfig, parseConfig } from "./toml-config-loading.js";
import type { TomlConfig } from "./toml-config-schema.js";
import { formatProjectMountAccess, formatTrustPrompt } from "./trust-prompt.js";

type ConfigTarget = "global" | "project";

interface ConfigurationService {
  reviewProject(approve?: string): Promise<TrustResponse>;
  preview(
    options: ConfigOverrides,
    onDeprecation: (warning: string) => void,
  ): Promise<
    Omit<LoadConfigResult, "projectTrustHash"> & {
      projectTrust: TrustReason;
    }
  >;
  load(
    options: ConfigOverrides,
    onDeprecation?: (warning: string) => void,
  ): Promise<LoadConfigResult>;
  verifyProjectTrust(projectRoot: string, expectedHash: string | null): void;
  /** Read runtime settings from the user config without project config or mounts. */
  loadUserRuntimeResolution(): RuntimeResolutionRequest & {
    readonly fullNetwork: boolean;
  };
  updateAllowedNetwork(options: {
    readonly target: ConfigTarget;
    readonly projectRoot: string;
    readonly domains: readonly string[];
  }): void;
}

const configurationServiceDependency = createDependency<ConfigurationService>(
  "configuration service",
);

export function provideConfigurationService(
  service: ConfigurationService,
): DependencyBinding {
  return configurationServiceDependency.provide(service);
}

export function getConfigurationService(): ConfigurationService {
  return configurationServiceDependency.get();
}

class ConfigurationExitError extends Error {
  readonly exitCode = 1;
}

function resolveTomlMounts(
  toml: TomlConfig | null,
  projectRoot: string,
  isProjectConfig: boolean,
): string[] {
  return resolveExistingMounts(
    toml?.mounts ?? [],
    projectRoot,
    isProjectConfig,
  );
}

function createUserConfig(user: TomlConfig | null) {
  const config = createConfigFromDefaults(user?.runtime ?? "docker");
  if (runtimeCapabilities(config.runtime).kind === "vm") {
    config.runtimes.microsandbox = {
      ...config.runtimes.microsandbox,
      containerEngines: userImageEngines(),
    };
  }
  return config;
}

async function promptTrust(
  mounts: readonly string[],
  request: ProjectConfirmation,
): Promise<boolean> {
  const { directory: sandboxDir, reason } = request;
  getLogger().warn(
    reason === "no-entry"
      ? `Found project config at ${formatConfigPath(sandboxDir)}`
      : `Project config or mount access has changed: ${formatConfigPath(sandboxDir)}`,
  );
  getTerminal().stderr.write(`${formatProjectMountAccess(mounts)}\n`);
  const { mounts: _mounts, ...permissions } = request.permissions;
  for (const [name, value] of Object.entries(permissions))
    getTerminal().stderr.write(`  ${name}: ${JSON.stringify(value)}\n`);
  if (request.changes)
    getTerminal().stderr.write(
      `  Changes: ${JSON.stringify(request.changes)}\n`,
    );
  return promptConfirmation(formatTrustPrompt());
}

function projectConfigContent(
  entries: readonly TextFileEntry[] | null,
  configPath: string,
) {
  const exact = entries?.find((file) => file.relativePath === "config.toml");
  if (exact) return exact.content;
  const type = getPathType(configPath);
  if (type === null) return undefined;
  if (type === "file") {
    const name = canonicalFileName(configPath);
    const match = entries?.find((file) => file.relativePath === name);
    if (match) return match.content;
  }
  throw new Error("Project config must be a regular file in .sandbox.");
}

function readProject(
  projectRoot: string,
  onDeprecation?: (message: string) => void,
) {
  const sandboxDir = getProjectSandboxDir(projectRoot);
  const entries = readProjectFiles(sandboxDir);
  const configPath = getProjectConfigPath(projectRoot);
  const content = projectConfigContent(entries, configPath);
  const config =
    content === undefined
      ? null
      : parseConfig(content, configPath, onDeprecation);
  const mounts = resolveTomlMounts(config, projectRoot, true);
  const approval = inspectProjectTrust({
    projectRoot,
    sandboxDir,
    entries,
    config,
    mounts,
    storePath: getTrustStorePath(),
  });
  return { projectRoot, sandboxDir, config, mounts, approval };
}

function save(
  projectRoot: string,
  approval: ReturnType<typeof inspectProjectTrust>,
) {
  const current = loadTomlConfig(getProjectConfigPath(projectRoot));
  approval.approve(
    new Date(getClock().now()).toISOString(),
    resolveTomlMounts(current, projectRoot, true),
  );
}

async function reviewProject(approve?: string): Promise<TrustResponse> {
  const root = await getRepoRootPath(
    getHostEnvironment().currentWorkingDirectory,
  );
  const { approval } = readProject(root);
  const { hash } = approval;
  const directory = getProjectSandboxDir(root);
  if (approve !== undefined) {
    if (hash !== approve)
      throw new Error(
        "Project configuration or mount access changed. Review it again before approving.",
      );
    save(root, approval);
    return {
      schemaVersion: 1,
      type: "result",
      reason: "approved",
      hash,
      directory,
    };
  }
  return (
    approval.confirmation ?? {
      schemaVersion: 1,
      type: "result",
      reason: hash ? "trusted" : "no-config",
      hash,
      directory,
    }
  );
}

export function createConfigurationService(
  onReview?: (request: ProjectConfirmation) => never,
): ConfigurationService {
  const environment = getHostEnvironment();
  const logger = getLogger();

  const globalConfigPath = getGlobalConfigPath();

  async function checkProjectTrust(
    project: ReturnType<typeof readProject>,
    trust: boolean,
  ) {
    const { projectRoot, sandboxDir, mounts, approval } = project;
    logger.debug(
      `Project trust: ${approval.reason} for ${formatConfigPath(projectRoot)}`,
    );
    if (
      trust ||
      (!onReview && environment.variables.SANDBOX_TRUST_ALL === "1")
    ) {
      save(projectRoot, approval);
      return approval.hash;
    }
    if (!approval.confirmation) return approval.hash;
    if (onReview) return onReview(approval.confirmation);
    if (!environment.interactive) {
      logger.error(
        `Untrusted project config at ${formatConfigPath(sandboxDir)}.\n  Use --trust or set SANDBOX_TRUST_ALL=1 to bypass.`,
      );
      throw new ConfigurationExitError("Project config is not trusted.");
    }
    const accepted = await promptTrust(mounts, approval.confirmation);
    if (!accepted) {
      logger.error("Project config not trusted. Exiting.");
      throw new ConfigurationExitError("Project config is not trusted.");
    }
    save(projectRoot, approval);
    logger.success("Project config trusted");
    return approval.hash;
  }

  async function readInputs(onDeprecation?: (warning: string) => void) {
    logger.startTiming("Load configuration");
    const projectRoot = await getRepoRootPath(
      environment.currentWorkingDirectory,
    );
    const globalConfig = loadTomlConfig(globalConfigPath, onDeprecation);
    const project = readProject(projectRoot, onDeprecation);
    return { globalConfig, project };
  }

  function merge(
    { globalConfig, project }: Awaited<ReturnType<typeof readInputs>>,
    options: ConfigOverrides,
  ) {
    const {
      projectRoot,
      config: projectConfig,
      mounts: projectMounts,
    } = project;
    const configuredRuntime = projectConfig?.runtime ?? globalConfig?.runtime;
    const config = createUserConfig(globalConfig);
    if (globalConfig) {
      applyTomlConfig({
        config,
        toml: globalConfig,
        source: "global",
        mounts: resolveTomlMounts(globalConfig, projectRoot, false),
        variables: environment.variables,
      });
    }
    if (projectConfig) {
      applyTomlConfig({
        config,
        toml: projectConfig,
        source: "project",
        mounts: projectMounts,
        variables: environment.variables,
      });
    }
    applyCliOptions(config, options, projectRoot, environment.variables);
    if (config.noProxy && !config.fullNetwork) {
      logger.error("--no-proxy requires --full-network to be enabled.");
      throw new ConfigurationExitError("Invalid network configuration.");
    }
    logger.endTiming("Load configuration");
    return {
      config,
      projectRoot,
      runtimeResolution: {
        ...(configuredRuntime ? { configuredRuntime } : {}),
        options: config.runtimes,
      },
    };
  }

  return {
    reviewProject,
    async preview(options, onDeprecation) {
      const inputs = await readInputs(onDeprecation);
      return {
        ...merge(inputs, options),
        projectTrust: inputs.project.approval.reason,
      };
    },
    async load(options, onDeprecation) {
      const inputs = await readInputs(onDeprecation);
      const projectTrustHash = await checkProjectTrust(
        inputs.project,
        options.trust ?? false,
      );
      return { ...merge(inputs, options), projectTrustHash };
    },
    verifyProjectTrust(projectRoot, expectedHash) {
      const current = readProject(projectRoot).approval;
      if (!current.trusted || current.hash !== expectedHash) {
        throw new ConfigurationExitError(
          "Project trust or mount access changed. Run the command again to review it.",
        );
      }
    },
    loadUserRuntimeResolution() {
      const globalConfig = loadTomlConfig(globalConfigPath);
      const configuredRuntime = globalConfig?.runtime;
      const config = createUserConfig(globalConfig);
      if (globalConfig) {
        applyRuntimeConfig(config, globalConfig, "global");
      }
      logger.debug(
        `Runtime from user config: ${configuredRuntime ?? "auto-detect"}`,
      );
      return {
        ...(configuredRuntime ? { configuredRuntime } : {}),
        fullNetwork: globalConfig?.full_network ?? false,
        options: config.runtimes,
      };
    },
    updateAllowedNetwork(options) {
      const targetPath =
        options.target === "project"
          ? getProjectConfigPath(options.projectRoot)
          : globalConfigPath;
      const content = readNetworkConfigFile(targetPath);
      const updated = injectAllowedDomains(content, [...options.domains]);
      const parsed = parseConfig(updated, targetPath);
      if (
        !options.domains.every((domain) =>
          parsed.allow_network?.includes(domain),
        )
      )
        throw new Error(`Could not add network rules to ${targetPath}`);
      writeNetworkConfigFile(targetPath, updated);
    },
  };
}
