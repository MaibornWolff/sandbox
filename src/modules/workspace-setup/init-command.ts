import { RUNTIME_IDS } from "#platform/container-runtime/index.js";
import { writeStandardOutput } from "#platform/terminal/index.js";
import { isPromptCancellation } from "#shared/errors/index.js";
import { NETWORK_POLICIES } from "./files/network-policy.js";
import { initializeProject } from "./initialization/project-initialization.js";
import type { RuntimeSelection } from "./initialization/runtime-selection.js";
import { initializeUser } from "./initialization/user-initialization.js";

export interface InitOptions {
  networkPreset?: string;
  review?: boolean;
  apply?: string;
  overwrite?: string | true;
  addMissing?: string | true;
  project?: boolean;
  tools?: string[];
  runtime?: string;
}

const RUNTIME_SELECTIONS: readonly RuntimeSelection[] = [
  ...RUNTIME_IDS,
  "auto",
];

type InitResult = "user" | "project" | "cancelled";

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

export function parseNetworkPreset({ project, networkPreset }: InitOptions) {
  if (networkPreset === undefined) return undefined;
  if (project)
    throw new Error("--network-preset cannot be used with --project");
  const policy = NETWORK_POLICIES.find((name) => name === networkPreset);
  if (!policy)
    throw new Error(
      `Unknown network preset: ${networkPreset}. Choose ${NETWORK_POLICIES.join(" or ")}.`,
    );
  return policy;
}

function validateDecisions(options: InitOptions) {
  if (options.review || options.apply !== undefined)
    throw new Error("Use --json with --review and --apply.");
  if (
    (options.overwrite || options.addMissing) &&
    !(options.project && options.tools)
  )
    throw new Error(
      "File decisions require --project --tools or a reviewed JSON plan.",
    );
}

export async function initCommand(options: InitOptions): Promise<InitResult> {
  try {
    const networkPreset = parseNetworkPreset(options);
    if (options.project && options.runtime !== undefined) {
      writeStandardOutput("--runtime cannot be used with --project");
      throw new ReportedInitError("Invalid --runtime option");
    }
    validateDecisions(options);
    if (options.project) {
      await initializeProject(options.tools, {
        overwrite: options.overwrite === true ? "*" : options.overwrite,
        addMissing: options.addMissing === true ? "config" : options.addMissing,
      });
      return "project";
    }
    if (options.tools) {
      writeStandardOutput("--tools can only be used with --project");
      throw new ReportedInitError("Invalid --tools option");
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
