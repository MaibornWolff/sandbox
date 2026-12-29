import path from "node:path";
import type { PersistPath } from "#modules/configuration/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { exists } from "#platform/filesystem/index.js";
import { getLogger } from "#platform/logging/index.js";
import { resolveContainerPath } from "#shared/text/index.js";
import {
  getGlobalPersistDir,
  getProjectPersistDir,
} from "./persistence-paths.js";

const CONTAINER_HOME = "/home/sandbox";

function mapPaths(
  input: string,
  containerProjectPath: string,
  projectPath: string,
) {
  if (input.startsWith("./")) {
    const relative = input.slice(2);
    return {
      containerPath: path.posix
        .join(containerProjectPath, relative)
        .replace(/\/$/u, ""),
      persistSubPath: path.join("workdir", relative),
      originHostPath: path.join(projectPath, relative),
    };
  }
  if (!input.startsWith("~/") && !input.startsWith("/")) return null;
  const containerPath = resolveContainerPath(input, CONTAINER_HOME).replace(
    /\/$/u,
    "",
  );
  if (containerPath.startsWith(`${CONTAINER_HOME}/`)) {
    const relative = containerPath.slice(CONTAINER_HOME.length + 1);
    return {
      containerPath,
      persistSubPath: relative,
      originHostPath: path.join(getHostEnvironment().homeDirectory, relative),
    };
  }
  return { containerPath, originHostPath: containerPath };
}

export async function resolvePersistentPaths(
  input: string,
  containerProjectPath: string,
  projectPath: string,
  entry: PersistPath,
) {
  const paths = mapPaths(input, containerProjectPath, projectPath);
  if (!paths?.containerPath) return null;
  const { containerPath, originHostPath, persistSubPath } = paths;
  if (entry.onlyIfExists && !(await exists(originHostPath))) {
    getLogger().debug(`Persist: skipping ${input} (host path not found)`);
    return null;
  }
  if (entry.useNamedVolume || entry.storage === "disk")
    return { containerPath };
  if (persistSubPath === undefined) {
    getLogger().debug(`Persist: skipping unsupported path ${input}`);
    return null;
  }
  const base = entry.global
    ? getGlobalPersistDir()
    : getProjectPersistDir(projectPath);
  return { containerPath, hostPath: path.join(base, persistSubPath) };
}
