import chalk from "chalk";
import {
  computeTemplateHashes,
  detectExistingRuntime,
  detectExistingTools,
  getUserFileDefinitions,
  haveTemplatesChanged,
  saveTemplateHashes,
} from "#modules/workspace-setup/index.js";
import { isStandaloneInstallation } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import {
  fetchLatestVersion,
  updateGlobalPackage,
} from "#platform/npm/index.js";
import {
  promptSelectionConfirmation,
  writeStandardOutput,
} from "#platform/terminal/index.js";
import { getErrorMessage, isPromptCancellation } from "#shared/errors/index.js";
import { getVersion, isNewerVersion } from "./package-version.js";
import { updateInstalledTemplates } from "./template-updating.js";

const PACKAGE_NAME = "@maibornwolff/sandbox";

function printVersionComparison(current: string, latest: string): void {
  writeStandardOutput();
  writeStandardOutput(`  Current version:  ${current}`);
  writeStandardOutput(`  Latest version:   ${latest}`);
  writeStandardOutput();
}

function printNextSteps(): void {
  writeStandardOutput();
  writeStandardOutput("Next steps:");
  writeStandardOutput(
    `  ${chalk.blue("→")} Run ${chalk.cyan("sandbox upgrade")}         to update all sandbox tools`,
  );
  writeStandardOutput(
    `  ${chalk.blue("→")} Run ${chalk.cyan("sandbox upgrade --user")}  to update user + project tools only`,
  );
}

async function planVersion(currentVersion: string) {
  const latestVersion = await fetchLatestVersion(PACKAGE_NAME);
  return {
    currentVersion,
    latestVersion,
    available: isNewerVersion(currentVersion, latestVersion),
  };
}

async function checkForUpdate() {
  const logger = getLogger();
  try {
    const plan = await planVersion(getVersion());
    if (plan.available) return plan;
    writeStandardOutput();
    logger.success(`Already on latest version (${plan.currentVersion})`);
  } catch (error) {
    logger.error(getErrorMessage(error));
  }
  return null;
}

async function performUpdate(): Promise<boolean> {
  const logger = getLogger();
  writeStandardOutput();
  logger.info(`Updating ${PACKAGE_NAME}...`);
  try {
    await updateGlobalPackage(PACKAGE_NAME);
    return true;
  } catch (error) {
    writeStandardOutput();
    logger.error(getErrorMessage(error));
    return false;
  }
}

async function handleTemplateUpdates(): Promise<boolean> {
  const definitions = getUserFileDefinitions();
  const { toolIds } = detectExistingTools(definitions);
  const choices = { toolIds, runtime: detectExistingRuntime(definitions) };
  const changed = haveTemplatesChanged(choices);
  if (changed) {
    writeStandardOutput("\nChecking for configuration updates...");
    await updateInstalledTemplates();
  }
  saveTemplateHashes(computeTemplateHashes(choices));
  return changed;
}

/** Update the installed CLI and then migrate installed configuration templates. */
export async function updateCommand(): Promise<void> {
  if (isStandaloneInstallation()) {
    writeStandardOutput(
      "Update a Homebrew installation with brew upgrade maibornwolff/tap/sandbox.",
    );
    writeStandardOutput(
      "For a standalone download, replace the installation with the latest archive from https://github.com/MaibornWolff/sandbox/releases.",
    );
    return;
  }
  const logger = getLogger();
  try {
    logger.info("Checking for updates...");
    const result = await checkForUpdate();
    if (!result) return;

    printVersionComparison(result.currentVersion, result.latestVersion);
    const shouldUpdate = await promptSelectionConfirmation({
      message: `Update to ${result.latestVersion}?`,
      default: true,
    });
    if (!shouldUpdate || !(await performUpdate())) return;

    writeStandardOutput();
    logger.success(`Updated to ${result.latestVersion}`);
    if (!(await handleTemplateUpdates())) {
      writeStandardOutput();
      logger.success("Configuration already up to date");
    }
    printNextSteps();
  } catch (error) {
    if (isPromptCancellation(error)) {
      writeStandardOutput("\nCancelled.");
      return;
    }
    throw error;
  }
}

export async function updateReport(
  options: {
    install?: string;
    skip?: boolean;
  },
  standalone = isStandaloneInstallation(),
) {
  const currentVersion = getVersion();
  if (standalone)
    return {
      currentVersion,
      latestVersion: null,
      action: "manual",
      next: "Use brew upgrade maibornwolff/tap/sandbox or replace the standalone archive from https://github.com/MaibornWolff/sandbox/releases.",
    };
  const { latestVersion, available } = await planVersion(currentVersion);
  const versions = { currentVersion, latestVersion };
  if (
    latestVersion !== currentVersion &&
    !/^\d+\.\d+\.\d+$/u.test(latestVersion)
  )
    throw new Error("The registry returned an invalid release version.");
  if (options.install !== undefined && options.install !== latestVersion)
    throw new Error(
      "Latest version changed. Review the new release before installing.",
    );
  if (!available) return { ...versions, action: "unchanged", next: null };
  if (options.skip) return { ...versions, action: "skipped", next: null };
  if (!options.install)
    return {
      ...versions,
      type: "confirmation" as const,
      id: "cli-update" as const,
      message: `Update Sandbox to ${latestVersion}?`,
      context: `Retry with --install ${latestVersion}. Review templates separately after installation.`,
      default: false as const,
    };
  await updateGlobalPackage(PACKAGE_NAME, {
    version: latestVersion,
    interactive: false,
  });
  return {
    ...versions,
    action: "updated",
    next: "sandbox config update --json",
  };
}
