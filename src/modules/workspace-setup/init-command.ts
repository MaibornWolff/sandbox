import { RUNTIME_IDS } from "#platform/container-runtime/index.js";
import { writeStandardOutput } from "#platform/terminal/index.js";
import { isPromptCancellation } from "#shared/errors/index.js";
import {
  type InitOptions,
  parseNetworkPreset,
  validateScope,
} from "./init-options.js";
import { runTextSetup } from "./init-text.js";
import { initializeProject } from "./initialization/project-initialization.js";
import type { RuntimeSelection } from "./initialization/runtime-selection.js";
import { initializeUser } from "./initialization/user-initialization.js";

const RUNTIME_SELECTIONS: readonly RuntimeSelection[] = [
  ...RUNTIME_IDS,
  "auto",
];

type InitResult = "user" | "project" | "cancelled" | "unattended";

class ReportedInitError extends Error {
  readonly reported = true;
  readonly exitCode = 1;
}

function parseRuntimeSelection(
  value: string | undefined,
): RuntimeSelection | undefined {
  if (value === undefined) return undefined;
  const selection = RUNTIME_SELECTIONS.find((id) => id === value);
  if (selection) return selection;
  writeStandardOutput(`Unknown runtime: ${value}`);
  writeStandardOutput(`Valid runtimes: ${RUNTIME_SELECTIONS.join(", ")}`);
  throw new ReportedInitError(`Invalid --runtime option: ${value}`);
}

export async function initCommand(options: InitOptions): Promise<InitResult> {
  try {
    validateScope(options);
    if (options.project && options.runtime !== undefined) {
      writeStandardOutput("--runtime cannot be used with --project");
      throw new ReportedInitError("Invalid --runtime option");
    }
    if (options.apply !== undefined)
      throw new Error("Use --json with --apply.");
    if (options.tools || options.addTools || options.configOnly) {
      await runTextSetup(options);
      return "unattended";
    }
    if (
      options.review ||
      options.overwrite ||
      options.addMissing ||
      options.skipFiles
    )
      throw new Error(
        "File decisions require --tools, --add-tools or --project --config-only.",
      );
    const networkPreset = parseNetworkPreset(options);
    if (options.project) {
      await initializeProject();
      return "project";
    }
    const runtime = parseRuntimeSelection(options.runtime);
    await initializeUser({ runtime, networkPreset });
    return "user";
  } catch (error) {
    if (isPromptCancellation(error)) {
      writeStandardOutput("\nCancelled.");
      return "cancelled";
    }
    throw error;
  }
}
