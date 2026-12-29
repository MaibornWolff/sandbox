import * as path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  ensureDirectory,
  pathExists,
  readTextFile,
  writeTextFile,
} from "#platform/filesystem/index.js";
import type { AgentConfigDef } from "./agent-config-catalog.js";
import type { DetectedConfig } from "./agent-config-copying.js";

export function renderBypassSettings(
  file: string,
  addBypass: NonNullable<AgentConfigDef["addBypassSettings"]>,
  content?: string,
): string {
  const isToml = file.endsWith(".toml");
  let parsed: unknown = {};
  if (content !== undefined) {
    parsed = isToml ? parseToml(content) : JSON.parse(content);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a settings object in ${file}`);
  }
  const settings = parsed as Record<string, unknown>;
  addBypass(settings);
  return isToml ? stringifyToml(settings) : JSON.stringify(settings, null, 2);
}

/**
 * Apply bypass settings to a config's settings file
 */
export function applyBypassSettings(config: DetectedConfig): boolean {
  if (!config.addBypassSettings || !config.settingsFileRelative) {
    return false;
  }

  const targetSettingsPath = path.join(
    config.targetBaseDir,
    config.settingsFileRelative,
  );

  if (!pathExists(targetSettingsPath)) {
    return false;
  }

  try {
    const output = renderBypassSettings(
      targetSettingsPath,
      config.addBypassSettings,
      readTextFile(targetSettingsPath),
    );
    writeTextFile(targetSettingsPath, output);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if config has bypass settings available
 */
export function canAddBypass(config: DetectedConfig): boolean {
  return config.addBypassSettings !== null;
}

/**
 * Check if a config definition supports bypass settings
 */
export function canAddBypassDef(configDef: AgentConfigDef): boolean {
  return configDef.addBypassSettings !== null;
}

/**
 * Create a minimal bypass-only config for an agent
 * Returns true if created successfully, false if no bypass support or error
 */
export function createMinimalBypassConfig(
  configDef: AgentConfigDef,
  targetBaseDir: string,
): boolean {
  if (!configDef.addBypassSettings || !configDef.settingsFile) {
    return false;
  }

  const targetPath = path.join(targetBaseDir, configDef.settingsFile);
  try {
    const content = renderBypassSettings(
      targetPath,
      configDef.addBypassSettings,
    );
    ensureDirectory(path.dirname(targetPath));
    writeTextFile(targetPath, content);

    return true;
  } catch {
    return false;
  }
}
