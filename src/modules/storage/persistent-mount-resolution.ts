import * as path from "node:path";
import {
  hasGlobChars,
  type PersistPath,
  validateDiskPath,
} from "#modules/configuration/index.js";
import { ensurePath } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { normalizePath, windowsPathToDocker } from "#shared/text/index.js";
import { expandGlob } from "./glob-expansion.js";
import type { PersistentMount } from "./mount.js";
import { getSandboxDataDir } from "./persistence-paths.js";
import { resolvePersistentPaths } from "./persistent-path-mapping.js";

export interface VolumeTarget {
  readonly containerPath: string;
  readonly mode: "rw";
  readonly global: boolean;
  readonly useNamedVolume?: string;
  readonly sizeBytes?: number;
}

async function candidates(projectPath: string, entry: PersistPath) {
  if (!hasGlobChars(entry.path)) return [entry.path];
  const matches = await expandGlob({ cwd: projectPath, pattern: entry.path });
  const data = normalizePath(getSandboxDataDir());
  return matches.filter((match) => {
    if (entry.storage === "disk") {
      const error = validateDiskPath(match);
      if (error) throw new Error(error);
    }
    const source = normalizePath(path.resolve(projectPath, match));
    return source !== data && !source.startsWith(`${data}/`);
  });
}

function conflicts(previous: PersistPath, entry: PersistPath): boolean {
  return (
    previous.useNamedVolume !== entry.useNamedVolume ||
    (previous.storage ?? "bind") !== (entry.storage ?? "bind") ||
    (entry.storage === "disk" &&
      (previous.sizeBytes !== entry.sizeBytes ||
        previous.global !== entry.global))
  );
}

async function resolveTargets(
  projectPath: string,
  entries: readonly PersistPath[],
) {
  const project = windowsPathToDocker(projectPath);
  const targets = new Map<string, { entry: PersistPath; hostPath?: string }>();
  for (const entry of entries) {
    for (const candidate of await candidates(projectPath, entry)) {
      const resolved = await resolvePersistentPaths(
        candidate,
        project,
        projectPath,
        entry,
      );
      if (!resolved) continue;
      const { containerPath, hostPath } = resolved;
      const previous = targets.get(containerPath);
      if (!previous) {
        targets.set(containerPath, { entry, hostPath });
      } else if (conflicts(previous.entry, entry)) {
        throw new Error(
          `Conflicting storage for ${containerPath}. Choose the same storage in user and project persist_paths.`,
        );
      }
    }
  }
  return targets;
}

export async function getPersistentMounts(
  projectPath: string,
  persistPaths: readonly PersistPath[],
) {
  const mounts: PersistentMount[] = [];
  const volumes: VolumeTarget[] = [];
  const targets = await resolveTargets(projectPath, persistPaths);
  for (const [containerPath, { entry, hostPath }] of targets) {
    if (hostPath === undefined) {
      volumes.push({
        containerPath,
        mode: "rw",
        global: entry.global,
        useNamedVolume: entry.useNamedVolume,
        sizeBytes: entry.sizeBytes,
      });
      continue;
    }
    if (await ensurePath(hostPath, entry.default))
      getLogger().debug(`Persist: created ${hostPath}`);
    mounts.push({ hostPath, containerPath, mode: "rw" });
  }
  return { mounts, volumes };
}
