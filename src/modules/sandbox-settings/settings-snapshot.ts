import { createHash, type Hash } from "node:crypto";
import path from "node:path";
import { getProjectPersistDir } from "#modules/storage/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  copyFile,
  createTemporaryDirectoryIn,
  ensureDirectory,
  fileIntegrity,
  getPathType,
  isExecutableFile,
  listDirectory,
  readSymbolicLink,
  removePath,
  renamePath,
  resolveRealPath,
} from "#platform/filesystem/index.js";
import { isPathInside } from "#shared/text/index.js";

async function snapshotPath(
  root: string,
  source: string,
  destination: string,
  hash: Hash,
  ancestors: Set<string>,
): Promise<void> {
  const resolved = await resolveRealPath(source);
  if (
    resolved === root ||
    !isPathInside(resolved, root) ||
    (getPathType(source) === "symbolic-link" &&
      path.isAbsolute(await readSymbolicLink(source)))
  ) {
    throw new Error(
      `Cannot copy setting source ${source}: symbolic link target must be relative and stay inside ${root}`,
    );
  }
  const type = getPathType(resolved);
  if (type === "file") {
    copyFile(resolved, destination);
    hash.update(
      JSON.stringify([
        "file",
        isExecutableFile(destination, getHostEnvironment().platform),
        await fileIntegrity(destination),
      ]),
    );
    return;
  }
  if (type !== "directory" || ancestors.has(resolved)) {
    throw new Error(
      `Cannot copy cyclic or unsupported setting source: ${source}`,
    );
  }
  ancestors.add(resolved);
  ensureDirectory(destination);
  const names = listDirectory(resolved).sort();
  hash.update(JSON.stringify(["directory", names]));
  for (const name of names) {
    await snapshotPath(
      root,
      path.join(resolved, name),
      path.join(destination, name),
      hash,
      ancestors,
    );
  }
  ancestors.delete(resolved);
}

// A content-based path keeps unchanged sessions reusable without replacing a live mount.
export async function snapshotSetting(
  projectRoot: string,
  root: string,
  source: string,
): Promise<string> {
  const projectData = getProjectPersistDir(projectRoot);
  ensureDirectory(projectData);
  const directory = path.join(
    await resolveRealPath(projectData),
    ".settings-snapshots",
  );
  ensureDirectory(directory);
  if (getPathType(directory) !== "directory")
    throw new Error(`Invalid settings snapshot directory: ${directory}`);
  const stage = createTemporaryDirectoryIn(directory, ".stage-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => removePath(stage));
  const hash = createHash("sha256");
  await snapshotPath(root, source, path.join(stage, "value"), hash, new Set());
  const target = path.join(directory, hash.digest("hex"));
  try {
    renamePath(stage, target);
  } catch (error) {
    if (getPathType(target) !== "directory") throw error;
  }
  const value = path.join(target, "value");
  if ((await resolveRealPath(value)) !== value) {
    throw new Error(`Invalid settings snapshot: ${value}`);
  }
  return value;
}
