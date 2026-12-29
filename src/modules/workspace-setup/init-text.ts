import chalk from "chalk";
import { writeStandardOutput } from "#platform/terminal/index.js";
import type { InitOptions } from "./init-options.js";
import { canApplyAutomatically, type FileDecisions } from "./init-review.js";
import { applySetup, resolveSetup } from "./init-setup.js";
import {
  copyBuildContextFiles,
  planProjectContext,
} from "./initialization/build-context-detection.js";

class ReviewRequired extends Error {
  readonly exitCode = 2;
  readonly reported = true;
}

function fileDecisions(options: InitOptions, ids: string[]): FileDecisions {
  const { review, skipFiles, overwrite, addMissing } = options;
  if (review && (overwrite || addMissing || skipFiles))
    throw new Error("Preview files with --review before choosing an action.");
  if (skipFiles && (overwrite || addMissing))
    throw new Error(
      "--skip-files cannot be combined with --overwrite or --add-missing.",
    );
  const automatic =
    !skipFiles && overwrite === undefined && addMissing === undefined;
  const selected =
    automatic || overwrite === true ? ids : overwrite?.split(",");
  return {
    mode: "text",
    automatic,
    preview: review,
    overwrite: new Set(selected),
    addMissing: addMissing === true ? "config" : addMissing,
  };
}

type SetupResult = ReturnType<typeof applySetup>;

function showToolChanges(tools: string[], removed: string[]) {
  if (!removed.length) return;
  writeStandardOutput(
    "\n--tools sets the entire selection. Use --add-tools instead to keep existing tools.",
  );
  writeStandardOutput(`  Selected: ${chalk.cyan(tools.join(", ") || "none")}`);
  writeStandardOutput(
    `  Removed from selection: ${chalk.yellow(removed.join(", "))}`,
  );
}

function showReview(
  result: Extract<SetupResult, { type: "selection" }>,
  options: InitOptions,
) {
  const { files } = result;
  const preview = options.review;
  const scope = result.scope === "project" ? "Project" : "User";
  writeStandardOutput(chalk.bold(`${scope} setup: No files changed.`));
  for (const file of files) {
    const action = file.action === "create" ? "Create " : "Replace";
    const warning =
      file.diffBase === "template" ? chalk.yellow(" (local differences)") : "";
    writeStandardOutput(`  ${action}  ${chalk.dim(file.path)}${warning}`);
  }
  showToolChanges(result.tools, result.removedTools);
  if (canApplyAutomatically(files, Boolean(options.addTools))) {
    writeStandardOutput("\nRerun without --review to apply these changes.");
    return;
  }
  writeStandardOutput(
    preview ? "\nReplace --review with:" : "\nRerun the same command with:",
  );
  if (!preview)
    writeStandardOutput(
      `  ${chalk.cyan("--review")}       Show the diff without writing files`,
    );
  if (files.some((file) => file.supplement))
    writeStandardOutput(
      `  ${chalk.cyan("--add-missing")}  Add config entries only. Keep the Dockerfile.`,
    );
  const flag =
    files.length === 1 ? `--overwrite ${files[0]?.id}` : "--overwrite";
  writeStandardOutput(
    `  ${chalk.cyan(flag)}    Regenerate and discard manual edits`,
  );
}

function reportSetup(result: SetupResult, options: InitOptions) {
  for (const agent of result.agentSettings ?? []) {
    const actions = [
      agent.copy && "copy host settings",
      agent.skipPermissions && "skip permission prompts",
      agent.overwrite && "replace existing settings",
    ].filter(Boolean);
    writeStandardOutput(`${chalk.cyan(agent.id)}: ${actions.join(", ")}`);
  }
  if ("type" in result) {
    showReview(result, options);
    throw new ReviewRequired("Setup requires review");
  }
  for (const path of result.created)
    writeStandardOutput(`Created ${chalk.dim(path)}`);
  for (const path of result.updated)
    writeStandardOutput(`Updated ${chalk.dim(path)}`);
  for (const path of result.skipped)
    writeStandardOutput(`Kept ${chalk.dim(path)}`);
}

export async function runTextSetup(options: InitOptions) {
  const setup = await resolveSetup(options);
  const { projectRoot, tools, definitions } = setup;
  const decisions = fileDecisions(
    options,
    definitions.map((file) => file.id),
  );
  const result = applySetup(setup, options, decisions);
  reportSetup(result, options);
  if (projectRoot && !options.review && decisions.overwrite.has("dockerfile"))
    copyBuildContextFiles(await planProjectContext(tools, projectRoot));
}
