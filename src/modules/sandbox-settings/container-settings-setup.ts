import path from "node:path";
import type { SettingsEntry } from "#modules/configuration/index.js";
import type { Mount } from "#modules/storage/index.js";
import { exists, resolveRealPath } from "#platform/filesystem/index.js";
import { getSettingsMounts } from "./settings-mount-resolution.js";
import { getSettingsDir } from "./settings-paths.js";
import { snapshotSetting } from "./settings-snapshot.js";
import { cleanStaleSettingsSymlinks } from "./stale-settings-symlink-cleanup.js";

export interface PreparedSettings {
  readonly mounts: readonly Mount[];
  readonly snapshotSources: ReadonlyMap<string, string>;
  readonly environment: Readonly<Record<string, string>>;
}

interface DirectMount {
  readonly containerPath: string;
  readonly mode: "ro" | "rw";
}

export interface CreateSettingsContainerSetupOptions {
  readonly projectRoot: string;
  readonly entries: readonly SettingsEntry[];
  readonly persistentMounts: readonly Mount[];
  readonly directMounts?: readonly DirectMount[];
}

function destinationPath(relativePath: string): string {
  return `/home/sandbox/${relativePath.replace(/\/$/, "")}`;
}

function isPathAtOrBelow(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}/`);
}

function assertNoDirectMountConflicts(
  copyPaths: readonly string[],
  mounts: readonly DirectMount[],
): void {
  for (const copyPath of copyPaths) {
    const destination = destinationPath(copyPath);
    for (const mount of mounts) {
      const mountPath = mount.containerPath.replace(/\/$/, "");
      if (isPathAtOrBelow(mountPath, destination)) {
        throw new Error(
          `Cannot copy setting ~/${copyPath.replace(/\/$/, "")}: destination ${destination} is a direct mount point`,
        );
      }
      if (mount.mode === "ro" && isPathAtOrBelow(destination, mountPath)) {
        throw new Error(
          `Cannot copy setting ~/${copyPath.replace(/\/$/, "")}: read-only mount ${mountPath} covers destination ${destination}`,
        );
      }
    }
  }
}

function assertNoSettingsMountConflicts(
  copyPaths: readonly string[],
  mounts: readonly Mount[],
): void {
  for (const copyPath of copyPaths) {
    const destination = destinationPath(copyPath);
    const conflict = mounts.find(
      (mount) =>
        isPathAtOrBelow(mount.containerPath, destination) ||
        isPathAtOrBelow(destination, mount.containerPath.replace(/\/$/, "")),
    );
    if (conflict) {
      throw new Error(
        `Cannot copy setting ~/${copyPath.replace(/\/$/, "")}: mount-mode setting ${conflict.containerPath} covers destination ${destination}`,
      );
    }
  }
}

export async function createContainerSettingsSetup(
  options: CreateSettingsContainerSetupOptions,
): Promise<PreparedSettings> {
  const entries = options.entries.filter((entry) => entry.mode === "mount");
  const copies = options.entries.filter((entry) => entry.mode === "copy");
  const destinations = copies.map((entry) => entry.path.replace(/\/$/, ""));
  assertNoDirectMountConflicts(destinations, [
    ...options.persistentMounts,
    ...(options.directMounts ?? []),
  ]);
  const mounts = await getSettingsMounts(entries);
  assertNoSettingsMountConflicts(destinations, mounts);
  const copyPaths: string[] = [];
  const snapshotSources = new Map<string, string>();
  const directory = getSettingsDir();
  for (const [index, entry] of copies.entries()) {
    const relative = entry.path.replace(/\/$/, "");
    if (
      destinations
        .slice(0, index)
        .some(
          (other) =>
            isPathAtOrBelow(relative, other) ||
            isPathAtOrBelow(other, relative),
        )
    ) {
      throw new Error(
        `Overlapping copy settings at ~/${relative}. Select each path once.`,
      );
    }
    const source = path.join(directory, relative);
    if (!(await exists(source))) continue;
    const hostPath = await snapshotSetting(
      options.projectRoot,
      await resolveRealPath(directory),
      source,
    );
    const containerPath = entry.readonly
      ? destinationPath(relative)
      : `/etc/sandbox/settings/${relative}`;
    snapshotSources.set(containerPath, await resolveRealPath(source));
    mounts.push({
      hostPath,
      containerPath,
      mode: "ro",
    });
    if (!entry.readonly) copyPaths.push(relative);
  }
  await cleanStaleSettingsSymlinks(
    [...options.persistentMounts],
    options.entries.map((entry) => entry.path),
  );
  return {
    mounts,
    snapshotSources,
    environment: { SANDBOX_SETTINGS: JSON.stringify({ copyPaths }) },
  };
}
