import chalk from "chalk";
import {
  type ConfigOverrides,
  getConfigurationService,
  getGlobalConfigPath,
  getProjectConfigPath,
  getProjectSandboxDir,
} from "#modules/configuration/index.js";
import { findSandboxContainers } from "#modules/sandbox-containers/index.js";
import { getClock } from "#platform/clock/index.js";
import { getRuntimeProvider } from "#platform/container-runtime/index.js";
import { pathExists } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  getTerminal,
  selectCheckbox,
  selectOne,
} from "#platform/terminal/index.js";
import { generateProjectSlug } from "#shared/text/index.js";
import { deriveAllowDomainChoices } from "./allow-domain-selection.js";
import { HOST_LOGS_UNAVAILABLE } from "./network-diagnostics.js";
import { collectContainerEntries } from "./network-log-collection.js";

type ConfigTarget = "global" | "project";

async function collectChoices(options: ConfigOverrides) {
  const configuration = getConfigurationService();
  const runtimeProvider = getRuntimeProvider();

  const clock = getClock();
  const { config, projectRoot, runtimeResolution, projectTrustHash } =
    await configuration.load(options);
  const { runtime } = await runtimeProvider.resolve(runtimeResolution);

  const failures: string[] = [];
  const base = {
    projectRoot,
    projectTrustHash,
    failures,
    available: true,
    empty: false,
    choices: [],
  };
  if (runtime.capabilities.networkEnforcement === "host") {
    return { ...base, available: false };
  }
  const containers = await findSandboxContainers(runtime, {
    status: "running",
    projectSlug: generateProjectSlug(projectRoot),
  });
  if (containers.length === 0) {
    return { ...base, empty: true };
  }

  const allEntries = [];
  for (const container of containers) {
    const entries = await collectContainerEntries(
      runtime,
      container,
      true,
      clock.now(),
      (error) => failures.push(error),
    );
    allEntries.push(...entries);
  }

  const choices = deriveAllowDomainChoices(allEntries, config.allowNetwork);
  return { ...base, choices };
}

export async function networkAllowCommand(
  options: ConfigOverrides,
): Promise<void> {
  const configuration = getConfigurationService();
  const logger = getLogger();
  const terminal = getTerminal();
  const { available, empty, choices, projectRoot } =
    await collectChoices(options);
  if (!available) {
    logger.warn(HOST_LOGS_UNAVAILABLE);
    return;
  }
  if (empty) {
    logger.info("No running sandbox containers found.");
    return;
  }
  if (choices.length === 0) {
    logger.info("No blocked network requests found.");
    return;
  }
  if (choices.every((choice) => choice.disabled)) {
    logger.info(
      "All blocked domains are configured. Restart the sandbox to apply the current policy.",
    );
    return;
  }

  const selected = await selectCheckbox({
    message: "Select domains to allow:",
    choices,
    pageSize: 20,
    loop: false,
  });
  if (selected.length === 0) return;

  const targets = targetChoices(projectRoot);
  const targetType =
    targets.length > 1
      ? await selectOne<ConfigTarget>({
          message: "Add to which config?",
          choices: targets,
        })
      : "global";
  const targetPath = configPath(targetType, projectRoot);
  configuration.updateAllowedNetwork({
    target: targetType,
    projectRoot,
    domains: selected,
  });

  terminal.stdout.write(`\nAdded to ${chalk.cyan(targetPath)}:\n`);
  for (const domain of selected) {
    terminal.stdout.write(`  ${chalk.green("+")} ${domain}\n`);
  }
}

export async function networkAllowReport(
  options: ConfigOverrides & { domain?: string[]; target?: ConfigTarget },
) {
  const { available, choices, projectRoot, projectTrustHash, failures } =
    await collectChoices(options);
  const targets = targetChoices(projectRoot).map((t) => t.value);
  const target = options.target;
  if (target && !targets.includes(target))
    throw new Error("Project configuration is not available.");
  const selected = [...new Set(options.domain)];
  const enabled = choices.filter((choice) => !choice.disabled);
  const { added, skipped } = selectDomains(selected, choices);
  if (enabled.length && (!selected.length || !target))
    return {
      type: "selection" as const,
      id: "network-allow" as const,
      message: "Choose domains to allow",
      context: "Retry with --domain and --target.",
      choices: choices.map(({ value, disabled }) => ({ value, disabled })),
      targets,
      default: [],
      failures,
    };
  if (!target || !added.length)
    return {
      available,
      added: [],
      skipped,
      failures,
      target: null,
      path: null,
    };
  const configuration = getConfigurationService();
  configuration.verifyProjectTrust(projectRoot, projectTrustHash);
  configuration.updateAllowedNetwork({ target, projectRoot, domains: added });
  return {
    available,
    added,
    skipped,
    failures,
    target,
    path: configPath(target, projectRoot),
  };
}

function selectDomains(
  selected: string[],
  choices: ReturnType<typeof deriveAllowDomainChoices>,
) {
  const added: string[] = [];
  const skipped: string[] = [];
  for (const value of selected) {
    const choice = choices.find((c) => c.value === value);
    if (!choice || !/^[a-z0-9._-]+(?::(?:\d+|\{[\d,]+\}))?$/iu.test(value))
      throw new Error(
        "Choose an exact domain value from the latest blocked requests.",
      );
    if (choice.disabled) skipped.push(value);
    else added.push(value);
  }
  return { added, skipped };
}

function configPath(target: ConfigTarget, root: string) {
  return target === "project"
    ? getProjectConfigPath(root)
    : getGlobalConfigPath();
}

function targetChoices(root: string) {
  const targets: ConfigTarget[] = ["global"];
  if (pathExists(getProjectSandboxDir(root))) targets.push("project");
  return targets.map((value) => ({
    value,
    name: value === "project" ? "Project config" : "Global config",
    description: configPath(value, root),
  }));
}
