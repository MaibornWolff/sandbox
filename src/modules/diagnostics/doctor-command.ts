import chalk from "chalk";
import {
  formatRuntimeOptions,
  getConfigurationService,
} from "#modules/configuration/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { checkConfigurationDiagnostics } from "./configuration-diagnostics.js";
import {
  displayConfigurationDiagnostics,
  displayDoctorSummary,
  displaySettingsDiagnostics,
} from "./doctor-display.js";
import { checkRuntime, displayRuntimeStatus } from "./runtime-check.js";
import { checkSettingsDiagnostics } from "./settings-diagnostics.js";

async function collectDoctor() {
  const resolution = getConfigurationService().loadUserRuntimeResolution();
  const runtimeResult = await checkRuntime(resolution);
  const configurationResult = checkConfigurationDiagnostics();
  const settingsResult = await checkSettingsDiagnostics();
  const checks = [
    { id: "runtime", ...runtimeResult },
    { id: "configuration", ...configurationResult },
    { id: "settings", errors: [], ...settingsResult },
  ];
  const summary = {
    errors: checks.flatMap((c) => c.errors).length,
    warnings: checks.flatMap((c) => c.warnings).length,
  };
  return {
    resolution,
    runtimeResult,
    configurationResult,
    settingsResult,
    summary,
    checks,
  };
}

export async function doctorReport() {
  const { summary, checks } = await collectDoctor();
  return { summary, checks };
}

export async function doctorCommand() {
  const {
    resolution,
    runtimeResult,
    settingsResult,
    configurationResult,
    summary,
  } = await collectDoctor();
  getTerminal().stdout.write(`${chalk.bold("Sandbox Doctor\n")}\n`);

  displayRuntimeStatus(runtimeResult);
  for (const line of formatRuntimeOptions(
    resolution.configuredRuntime,
    resolution.options,
    resolution.fullNetwork,
  )) {
    getTerminal().stdout.write(`  ${line}\n`);
  }

  getTerminal().stdout.write(
    "Clipboard access is automatic for attached sessions. Host clipboard access is not checked.\n\n",
  );

  displayConfigurationDiagnostics(configurationResult);

  displaySettingsDiagnostics(settingsResult);

  displayDoctorSummary(summary);
}
