import { dirname, join, resolve } from "node:path";
import { isDirectoryPath, pathExists } from "#platform/filesystem/index.js";
import { ExecError, getProcessManager } from "#platform/process/index.js";
import { normalizePath } from "#shared/text/index.js";

async function executeGit(args: readonly string[]): Promise<string> {
  const result = await getProcessManager().start({
    command: "git",
    args,
    lifetime: "application",
    interaction: { mode: "non-interactive" },
    stdio: "capture",
  }).result;
  if (result.exitCode !== 0) {
    throw new ExecError(
      `Git exited with code ${result.exitCode}`,
      result.exitCode,
      {
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }
  return result.stdout;
}

export async function getGitRootPath(
  projectPath: string,
): Promise<string | null> {
  const normalizedPath = normalizePath(resolve(projectPath));
  try {
    const result = await executeGit([
      "-C",
      normalizedPath,
      "rev-parse",
      "--show-toplevel",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const lines = result
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== "--path-format=absolute");
    const gitCommonDir = lines.at(-1);
    if (!gitCommonDir) return null;
    return normalizePath(dirname(resolve(normalizedPath, gitCommonDir)));
  } catch {
    return null;
  }
}

function findSandboxRoot(projectPath: string): string | null {
  let currentPath = projectPath;
  let previousPath = "";

  while (currentPath !== previousPath) {
    const markerPath = join(currentPath, ".sandbox");
    if (pathExists(markerPath) && isDirectoryPath(markerPath)) {
      return currentPath;
    }
    previousPath = currentPath;
    currentPath = normalizePath(dirname(currentPath));
  }

  return null;
}

export async function getRepoRootPath(projectPath: string): Promise<string> {
  const normalizedPath = normalizePath(resolve(projectPath));
  return (
    findSandboxRoot(normalizedPath) ??
    (await getGitRootPath(normalizedPath)) ??
    normalizedPath
  );
}
