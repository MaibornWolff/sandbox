import path from "node:path";
import {
  hasGlobChars,
  type SettingsEntry,
} from "#modules/configuration/index.js";
import type { Mount } from "#modules/storage/index.js";
import {
  exists,
  globPaths,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { isPathInside } from "#shared/text/index.js";
import {
  createSettingsLinkEscapeError,
  type SettingsMatch,
} from "./settings-link-escape-error.js";
import { getSettingsDir } from "./settings-paths.js";

const CONTAINER_HOME = "/home/sandbox";

/**
 * Check if a path matches any exclusion pattern.
 */
function shouldExclude(filePath: string, excludePatterns: string[]): boolean {
  const basename = path.basename(filePath);
  for (const exclude of excludePatterns) {
    if (filePath === exclude || filePath.startsWith(`${exclude}/`)) {
      return true;
    }
    if (basename === exclude) {
      return true;
    }
  }
  return false;
}

/**
 * Expand a single pattern to matching paths in the settings directory.
 * Returns empty array if nothing matches.
 */
async function expandPattern(
  settingsDir: string,
  pattern: string,
): Promise<string[]> {
  const cleanPattern = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;

  if (hasGlobChars(cleanPattern)) {
    try {
      return await globPaths(cleanPattern, {
        cwd: settingsDir,
        dot: true,
        onlyFiles: false,
        followSymbolicLinks: false,
      });
    } catch (error) {
      getLogger().debug(`Glob "${pattern}" failed: ${getErrorMessage(error)}`);
      return [];
    }
  }

  // Literal path - check existence
  if (await exists(path.join(settingsDir, cleanPattern))) {
    return [cleanPattern];
  }
  getLogger().debug(`Settings path not found: ${cleanPattern}`);
  return [];
}

/**
 * Resolve all links in a matched path.
 * Returns null if the path cannot be resolved.
 */
async function resolveMatchRealPath(
  settingsDir: string,
  match: string,
): Promise<string | null> {
  const hostFullPath = path.join(settingsDir, match);
  try {
    return await resolveRealPath(hostFullPath);
  } catch {
    getLogger().debug(`Cannot resolve real path: ${hostFullPath}`);
    return null;
  }
}

/**
 * Select matched paths in the settings directory together with the pattern
 * that selected each path first.
 */
export async function selectSettingsMatches(
  settingsDir: string,
  entries: readonly SettingsEntry[],
): Promise<SettingsMatch[]> {
  const excludePatterns = entries
    .filter((entry) => entry.path.startsWith("!"))
    .map((entry) => entry.path.slice(1));
  const seen = new Set<string>();
  const selected: SettingsMatch[] = [];
  for (const { path: pattern, readonly } of entries) {
    if (pattern.startsWith("!")) continue;
    for (const match of await expandPattern(settingsDir, pattern)) {
      if (shouldExclude(match, excludePatterns)) {
        getLogger().debug(`Settings excluded: ${match}`);
        continue;
      }
      if (seen.has(match)) continue;
      seen.add(match);
      selected.push({ path: match, pattern, readonly });
    }
  }
  return selected;
}

export async function getSettingsMounts(
  entries: readonly SettingsEntry[],
): Promise<Mount[]> {
  const directory = getSettingsDir();
  if (!entries.length || !(await exists(directory))) return [];
  const settingsDir = await resolveRealPath(directory);
  const mounts: Mount[] = [];
  const escapingMatches: SettingsMatch[] = [];
  for (const match of await selectSettingsMatches(settingsDir, entries)) {
    const hostPath = await resolveMatchRealPath(settingsDir, match.path);
    if (hostPath === null) continue;
    if (hostPath === settingsDir || !isPathInside(hostPath, settingsDir)) {
      getLogger().debug(
        `Rejected settings path ${match.path}: resolves to ${hostPath} outside ${settingsDir}`,
      );
      escapingMatches.push(match);
      continue;
    }
    mounts.push({
      hostPath,
      containerPath: `${CONTAINER_HOME}/${match.path}`,
      mode: match.readonly ? "ro" : "rw",
    });
  }
  if (escapingMatches.length > 0) {
    throw createSettingsLinkEscapeError(settingsDir, escapingMatches);
  }
  return mounts;
}
