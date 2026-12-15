import chalk from "chalk";
import { getConfigurationService } from "#modules/configuration/index.js";
import type { RuntimeResolutionRequest } from "#platform/container-runtime/index.js";
import { getLogger } from "#platform/logging/index.js";
import { getTerminal } from "#platform/terminal/index.js";
import { checkRuntime, type RuntimeCheckResult } from "./runtime-check.js";

/** @lintignore Presentation state tested by the owning component. */
export type RuntimeStatus = Omit<
  RuntimeCheckResult,
  "errors" | "warnings" | "version"
>;

function loadRuntimeResolution(): RuntimeResolutionRequest | undefined {
  try {
    return getConfigurationService().loadUserRuntimeResolution();
  } catch (error) {
    getLogger().warn(
      `${error instanceof Error ? error.message : String(error)}\nChecking the auto-detected runtime instead.`,
    );
    return undefined;
  }
}

/**
 * Check the runtime that the user config selects.
 * Auto-detects when the config sets no runtime or cannot be read.
 */
export async function displayEnvironmentCheck(): Promise<void> {
  const status = await checkRuntime(loadRuntimeResolution());
  getTerminal().stdout.write(`${renderEnvironmentStatus(status)}\n`);
}

/** @lintignore Pure owner-local renderer. */
export function renderEnvironmentStatus(status: RuntimeStatus): string {
  const lines = [chalk.bold("\nEnvironment")];
  if (status.available) {
    lines.push(`  Runtime   ${chalk.green("✓")} Available (${status.runtime})`);
  } else {
    lines.push(
      `  Runtime   ${chalk.red("✗")} Not available`,
      chalk.dim(
        status.runtime
          ? `            Run sandbox doctor to check ${status.runtime}.`
          : "            Install Docker, Podman, or Apple container to use sandbox",
      ),
    );
  }
  if (status.available && status.memoryGB !== null) {
    const memory = status.memoryGB.toFixed(1);
    const perInstance = status.memoryScope === "per-instance-default";
    const label = perInstance ? "Per-container memory" : "Memory";
    const recommended = perInstance ? 2 : 4;
    lines.push(
      `  ${label.padEnd(9)} ${status.memoryOk ? chalk.green("✓") : chalk.yellow("⚠")} ${memory} GB (recommended: ${recommended}GB+)`,
    );
  }
  return lines.join("\n");
}
