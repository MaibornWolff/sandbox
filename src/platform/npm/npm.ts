import path from "node:path";
import { getClock, waitWithTimeout } from "#platform/clock/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { fileIntegrity } from "#platform/filesystem/index.js";
import {
  ExecError,
  executeProcessCommand,
  getProcessManager,
  type ManagedProcess,
  type ProcessResult,
} from "#platform/process/index.js";

import { getErrorMessage, isFileNotFoundError } from "#shared/errors/index.js";

const REGISTRY_HINT =
  "Check your network connection and configured npm registry.";

const PERMISSION_HINT =
  "npm cannot update the global package because of insufficient permissions. " +
  "Fix npm global installation permissions or use a Node.js version manager, then retry the update.";

async function boundedResult(
  child: ManagedProcess<ProcessResult>,
  timeout: { milliseconds: number; operation: string },
): Promise<ProcessResult> {
  const result = await waitWithTimeout(child.result, {
    clock: getClock(),
    milliseconds: timeout.milliseconds,
  });
  if (result.completed) return result.value;
  await child.stop({
    gracefulTimeoutMilliseconds: 1_000,
    forceTimeoutMilliseconds: 1_000,
  });
  throw new Error(`npm ${timeout.operation} timed out`);
}

async function executeNpm(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly interactive?: boolean;
  readonly cwd?: string;
  readonly timeout?: { milliseconds: number; operation: string };
}): Promise<string> {
  await using child = getProcessManager().start({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    lifetime: "application",
    interaction: { mode: "non-interactive" },
    stdio: options.interactive ? "inherit" : "capture",
  });
  const result =
    options.timeout === undefined
      ? await child.result
      : await boundedResult(child, options.timeout);
  if (result.exitCode !== 0) {
    throw new ExecError(
      `${options.command} exited with code ${result.exitCode}`,
      result.exitCode,
      { stdout: result.stdout, stderr: result.stderr },
    );
  }
  return result.stdout;
}

function errorDetail(error: unknown): string {
  if (error instanceof ExecError) {
    return error.stderr || error.stdout || error.message;
  }
  return getErrorMessage(error);
}

function classifiedError(message: string, cause: unknown): Error {
  if (cause instanceof ExecError) {
    return new ExecError(message, cause.exitCode, {
      stdout: cause.stdout,
      stderr: cause.stderr,
    });
  }
  return new Error(message);
}

export async function unpackVerifiedPackage(
  name: string,
  version: string,
  integrity: string,
  directory: string,
) {
  const archive = path.join(
    directory,
    `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`,
  );
  const processes = getProcessManager();
  try {
    await executeNpm({
      command: "npm",
      args: ["pack", "--ignore-scripts", `${name}@${version}`],
      cwd: directory,
      timeout: { milliseconds: 120_000, operation: "package download" },
    });
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
    const { variables } = getHostEnvironment();
    const registry =
      variables.npm_config_registry ??
      variables.NPM_CONFIG_REGISTRY ??
      "https://registry.npmjs.org";
    const url = `${registry.replace(/\/$/u, "")}/${name}/-/${path.basename(name)}-${version}.tgz`;
    await executeProcessCommand(processes, "curl", [
      "-q",
      "-fsSL",
      "--proto",
      "=https",
      "--max-time",
      "120",
      "-o",
      archive,
      "--",
      url,
    ]);
  }
  if ((await fileIntegrity(archive)) !== integrity) {
    throw new Error(`Checksum mismatch for ${name}@${version}.`);
  }
  await executeProcessCommand(processes, "tar", [
    "-xzf",
    archive,
    "-C",
    directory,
  ]);
  return path.join(directory, "package");
}

/** Fetch the latest version of a package from the npm registry. */
export async function fetchLatestVersion(packageName: string): Promise<string> {
  try {
    return (
      await executeNpm({
        command: "npm",
        args: ["view", packageName, "version"],
        timeout: { milliseconds: 15_000, operation: "update check" },
      })
    ).trim();
  } catch (error) {
    const message = errorDetail(error);
    const firstLine = message.split("\n")[0];
    if (message.includes("E401") || message.includes("E403")) {
      throw classifiedError(
        `Failed to check for updates\n  ${firstLine}\n  ${REGISTRY_HINT}`,
        error,
      );
    }
    throw classifiedError(`Failed to check for updates\n  ${firstLine}`, error);
  }
}

/** Run a binary installed by the global package manager. */
export async function runGlobalPackageBinary(
  binaryName: string,
  args: readonly string[],
): Promise<void> {
  await executeNpm({ command: binaryName, args, interactive: true });
}

/** Run npm install -g to update a package globally. */
export async function updateGlobalPackage(
  packageName: string,
  options: { version?: string; interactive?: boolean } = {},
): Promise<void> {
  try {
    await executeNpm({
      command: "npm",
      args: ["install", "-g", `${packageName}@${options.version ?? "latest"}`],
      interactive: options.interactive ?? true,
    });
  } catch (error) {
    const message = errorDetail(error);
    if (message.includes("EACCES")) {
      throw classifiedError(
        `Update failed (permission denied)\n  ${PERMISSION_HINT}`,
        error,
      );
    }
    throw classifiedError(`Update failed\n  ${message.split("\n")[0]}`, error);
  }
}
