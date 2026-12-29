import type {
  PersistPathInput,
  SettingsEntryInput,
} from "#modules/configuration/index.js";
import {
  getGlobalConfigPath,
  loadTomlConfig,
  validateConfig,
} from "#modules/configuration/index.js";
import { pathExists } from "#platform/filesystem/index.js";

export interface ConfigurationDiagnostics {
  exists: boolean;
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/** @testonly */
export function checkMountConflicts(
  persistPaths: PersistPathInput[],
  settings: SettingsEntryInput[],
): string[] {
  const warnings: string[] = [];
  const hasHomePersist = persistPaths.some(
    ({ path }) => path === "/home/sandbox" || path.startsWith("/home/sandbox/"),
  );

  if (!hasHomePersist) return warnings;

  const deprecatedPatterns = [".claude.json", ".codex/*.toml"];
  for (const setting of settings) {
    const settingPath = typeof setting === "string" ? setting : setting.path;
    if (
      deprecatedPatterns.some(
        (pattern) =>
          settingPath === pattern || settingPath.startsWith(`${pattern}/`),
      )
    ) {
      warnings.push(
        `Settings pattern "${settingPath}" is now auto-persisted via /home/sandbox`,
      );
    }
  }

  return warnings;
}

export function checkConfigurationDiagnostics(): ConfigurationDiagnostics {
  const result: ConfigurationDiagnostics = {
    exists: false,
    valid: true,
    errors: [],
    warnings: [],
  };
  const globalConfigPath = getGlobalConfigPath();

  if (!pathExists(globalConfigPath)) {
    result.warnings.push(
      "No global config found. Run 'sandbox init' to create one.",
    );
    return result;
  }

  result.exists = true;
  const config = loadTomlConfig(globalConfigPath, (warning) => {
    result.warnings.push(warning);
  });
  if (!config) {
    result.valid = false;
    result.errors.push("Failed to parse config.toml");
    return result;
  }

  const validation = validateConfig(config);
  result.warnings.push(...validation.warnings);
  result.errors.push(...validation.errors);
  result.valid = validation.valid;

  if (validation.suggestRegenerate) {
    result.warnings.push(
      'Run "sandbox init" and select "config.toml" to regenerate with updated defaults.',
    );
  }

  result.warnings.push(
    ...checkMountConflicts(config.persist_paths ?? [], config.settings ?? []),
  );
  return result;
}
