import { deduplicateCommandPatterns } from "#modules/host-command-escape/index.js";
import { runtimeCapabilities } from "#platform/container-runtime/index.js";
import { parseEnvList } from "#platform/environment/index.js";
import { getLogger } from "#platform/logging/index.js";
import type { Config } from "./config.js";
import { parseAllowedNetworks, parsePort } from "./config-value-parsing.js";
import { mergeMicrosandboxOptions } from "./microsandbox-options.js";
import {
  normalizePersistPath,
  normalizeSettingsEntry,
  type TomlConfig,
} from "./toml-config-schema.js";

export function applyRuntimeConfig(
  config: Config,
  toml: TomlConfig,
  source: "global" | "project",
): void {
  const runtime = toml.runtime ?? config.runtime;
  if (source === "project") {
    const capabilities = runtimeCapabilities(runtime);
    if (capabilities.kind !== runtimeCapabilities(config.runtime).kind) {
      throw new Error(
        "Only the user config can switch to or from Microsandbox.",
      );
    }
    if (
      capabilities.networkEnforcement === "host" &&
      toml.full_network &&
      !config.fullNetwork
    ) {
      throw new Error(
        "Project full_network cannot disable Microsandbox network enforcement.",
      );
    }
  }
  config.runtime = runtime;
  const { runtimes } = config;
  const dns = toml.runtimes?.["apple-container"]?.dns;
  if (dns) {
    runtimes["apple-container"] = { dns };
  }
  runtimes.microsandbox = mergeMicrosandboxOptions(
    runtimes.microsandbox,
    toml.runtimes?.microsandbox,
    source,
  );
}

function applySessionWrapperOverride(
  config: Config,
  toml: TomlConfig,
  isProject: boolean,
): void {
  const wrapper = toml.session?.command_wrapper;
  // ignore empty wrapper
  if (!wrapper?.length) return;

  // check if user and project wrappers differ
  config.session.wrapperConflict =
    isProject &&
    config.session.commandWrapper.length > 0 &&
    JSON.stringify(config.session.commandWrapper) !== JSON.stringify(wrapper);
  config.session.commandWrapper = [...wrapper];
}

/** Project mounts must be resolved and approved before merging. */
export function applyTomlConfig(options: {
  readonly config: Config;
  readonly toml: TomlConfig;
  readonly source: "global" | "project";
  readonly mounts: readonly string[];
  readonly variables: Readonly<Record<string, string>>;
}): void {
  const { config, toml, source, mounts, variables } = options;
  getLogger().debug(
    `${source === "global" ? "Global" : "Project"} config contributions:`,
  );

  applyRuntimeConfig(config, toml, source);

  // Mounts (accumulate)
  config.mounts.push(...mounts);
  getLogger().debug(`  Mounts: ${mounts.length} added`);

  applySessionWrapperOverride(config, toml, source === "project");

  if (toml.hooks?.length) {
    config.hooks = [...config.hooks, ...toml.hooks];
    getLogger().debug(`  Lifecycle hooks: ${toml.hooks.length} added`);
  }

  // Environment variables (accumulate)
  if (toml.env !== undefined) {
    const envVars = parseEnvList(toml.env, variables);
    config.env.push(...envVars);
    getLogger().debug(`  Environment variables: ${envVars.length} added`);
  }

  // Readonly (override)
  if (toml.readonly !== undefined) {
    config.readonly = toml.readonly;
    getLogger().debug(`  Readonly mode: ${toml.readonly}`);
  }

  if (toml.clipboard !== undefined) {
    config.clipboard = toml.clipboard;
    getLogger().debug(`  Clipboard: ${toml.clipboard}`);
  }

  // Settings (accumulate, normalize paths and default mode)
  if (toml.settings !== undefined) {
    const normalizedSettings = toml.settings.map(normalizeSettingsEntry);
    config.settings.push(...normalizedSettings);
    getLogger().debug(
      `  Settings patterns: ${normalizedSettings.length} added`,
    );
  }

  // Persist paths (accumulate, normalize to PersistPath format)
  if (toml.persist_paths !== undefined) {
    const normalizedPaths = toml.persist_paths.map(normalizePersistPath);
    config.persistPaths.push(...normalizedPaths);
    getLogger().debug(`  Persist paths: ${normalizedPaths.length} added`);
  }

  // Ports (accumulate)
  if (toml.ports !== undefined) {
    const ports = toml.ports.map(parsePort);
    config.ports.push(...ports);
    getLogger().debug(`  Ports: ${ports.length} added`);
  }

  // Allowed networks (accumulate)
  if (toml.allow_network !== undefined) {
    const networks = parseAllowedNetworks(toml.allow_network, config.runtime);
    config.allowNetwork.push(...networks);
    getLogger().debug(`  Allowed networks: ${networks.length} added`);
  }

  // Allowed host commands (accumulate)
  if (toml.allow_host_commands !== undefined) {
    const patterns = toml.allow_host_commands.map((rule) => rule.pattern);
    config.allowHostCommands = deduplicateCommandPatterns([
      ...config.allowHostCommands,
      ...patterns,
    ]);
    getLogger().debug(`  Allowed host command rules: ${patterns.length} added`);
  }

  // Full network (override)
  if (toml.full_network !== undefined) {
    config.fullNetwork = toml.full_network;
    getLogger().debug(`  Full network: ${toml.full_network}`);
  }

  // No proxy (override)
  if (toml.no_proxy !== undefined) {
    config.noProxy = toml.no_proxy;
    getLogger().debug(`  No proxy: ${toml.no_proxy}`);
  }

  // Shared memory size (override)
  if (toml.shm_size !== undefined) {
    config.shmSize = toml.shm_size;
    getLogger().debug(`  SHM size: ${toml.shm_size}`);
  }
}
