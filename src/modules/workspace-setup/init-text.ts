import chalk from "chalk";
import { writeStandardOutput } from "#platform/terminal/index.js";
import type { InitOptions } from "./init-options.js";
import { applySetup, resolveSetup } from "./init-setup.js";
import {
  copyBuildContextFiles,
  planProjectContext,
} from "./initialization/build-context-detection.js";

class ReviewRequired extends Error {
  readonly exitCode = 2;
  readonly reported = true;
}

function fileDecisions(options: InitOptions) {
  const { review, skipFiles, overwrite, addMissing } = options;
  if (review && (overwrite || addMissing || skipFiles))
    throw new Error("Preview files with --review before choosing an action.");
  if (skipFiles && (overwrite || addMissing))
    throw new Error(
      "--skip-files cannot be combined with --overwrite or --add-missing.",
    );
  return {
    preview: review,
    skipFiles,
    overwrite: overwrite === true ? "*" : overwrite,
    addMissing: addMissing === true ? "config" : addMissing,
  };
}

function reportSetup(result: ReturnType<typeof applySetup>) {
  for (const agent of result.agentSettings ?? []) {
    const actions = [
      agent.copy && "copy host settings",
      agent.skipPermissions && "skip permission prompts",
      agent.overwrite && "replace existing settings",
    ].filter(Boolean);
    writeStandardOutput(`${chalk.cyan(agent.id)}: ${actions.join(", ")}`);
  }
  if ("type" in result) {
    if (result.files.length)
      writeStandardOutput(
        `Review changes to ${result.files.map((file) => file.id).join(", ")}. Use --review to preview, --add-missing to preserve settings, or --overwrite to regenerate files.`,
      );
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
  const decisions = fileDecisions(options);
  const setup = await resolveSetup(options);
  const { projectRoot, tools } = setup;
  const result = applySetup(setup, options, decisions, true);
  reportSetup(result);
  if (!projectRoot || options.skipFiles || options.review) return;
  const explicit = decisions.overwrite || decisions.addMissing;
  if (
    explicit &&
    decisions.overwrite !== "*" &&
    !decisions.overwrite?.split(",").includes("dockerfile")
  )
    return;
  copyBuildContextFiles(await planProjectContext(tools, projectRoot));
}
