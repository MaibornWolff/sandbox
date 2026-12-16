import type {
  SettingsEntry,
  SettingsMode,
} from "#modules/configuration/index.js";
import {
  exists,
  pathExists,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { selectSettingsMatches } from "./settings-mount-resolution.js";
import { getSettingsDir } from "./settings-paths.js";

export interface InspectedSetting {
  readonly path: string;
  readonly mode: SettingsMode;
  readonly readonly: boolean;
}

export interface SettingsInspection {
  readonly directory: string;
  readonly directoryExists: boolean;
  readonly settings: readonly InspectedSetting[];
  readonly missingPaths: readonly string[];
}

export async function inspectHostSettings(
  entries: readonly SettingsEntry[],
): Promise<SettingsInspection> {
  const directory = getSettingsDir();
  if (!(await exists(directory))) {
    return {
      directory,
      directoryExists: false,
      settings: [],
      missingPaths: entries
        .filter((entry) => !entry.path.startsWith("!"))
        .map((entry) => entry.path),
    };
  }
  const resolvedDirectory = await resolveRealPath(directory);
  const mountEntries = entries.filter((entry) => entry.mode === "mount");
  const matches = await selectSettingsMatches(resolvedDirectory, mountEntries);
  const settings: InspectedSetting[] = matches.map(({ path, readonly }) => ({
    path,
    readonly,
    mode: "mount",
  }));
  const missingPaths: string[] = [];

  for (const entry of entries.filter(
    (candidate) => candidate.mode === "copy",
  )) {
    const cleanPath = entry.path.replace(/\/$/, "");
    if (pathExists(`${resolvedDirectory}/${cleanPath}`)) {
      settings.push({ ...entry, path: cleanPath });
    } else {
      missingPaths.push(entry.path);
    }
  }
  for (const entry of mountEntries) {
    if (
      !entry.path.startsWith("!") &&
      !matches.some((match) => match.pattern === entry.path)
    )
      missingPaths.push(entry.path);
  }
  return { directory, directoryExists: true, settings, missingPaths };
}
