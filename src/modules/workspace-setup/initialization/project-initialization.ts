import chalk from "chalk";
import {
  getProjectConfigPath,
  getProjectDockerfilePath,
} from "#modules/configuration/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { getRepoRootPath } from "#platform/git/index.js";
import {
  promptSelectionConfirmation,
  writeStandardOutput,
} from "#platform/terminal/index.js";
import { processFileUpdates } from "../files/file-updating.js";
import {
  detectExistingTools,
  getProjectFileDefinitions,
} from "../files/generated-file-definition.js";
import { reviewInit } from "../init-review.js";
import { detectProjectCapabilities } from "../tools/detection.js";
import type { ToolDefinition } from "../tools/tool-definition.js";
import {
  PROJECT_TOOL_REGISTRY,
  TOOL_REGISTRY,
} from "../tools/tool-registry.js";
import { selectTools } from "../tools/tool-selection.js";
import {
  copyBuildContextFiles,
  planProjectContext,
  validateToolIds,
} from "./build-context-detection.js";
import { displayInitAssistHint } from "./initialization-display.js";

function validateProjectToolIds(toolIds: string[]): string[] {
  const { unknown: invalidIds } = validateToolIds(
    toolIds,
    PROJECT_TOOL_REGISTRY,
  );
  const userOnly = invalidIds.filter((id) =>
    TOOL_REGISTRY.some((tool) => tool.id === id),
  );
  if (userOnly.length > 0) {
    throw new Error(
      `Install ${userOnly.join(", ")} in the user image. Run sandbox init without --project.`,
    );
  }
  if (invalidIds.length > 0) {
    const validIds = PROJECT_TOOL_REGISTRY.map((tool) => tool.id);
    writeStandardOutput(
      chalk.red(`Unknown tool IDs: ${invalidIds.join(", ")}`),
    );
    writeStandardOutput(chalk.dim(`Valid IDs: ${validIds.join(", ")}`));
    throw new Error(`Unknown tool IDs: ${invalidIds.join(", ")}`);
  }
  return toolIds;
}

async function selectProjectTools(
  projectRoot: string,
  registry: ToolDefinition[],
): Promise<string[]> {
  const detectedTools = await detectProjectCapabilities(registry, projectRoot);
  for (const tool of detectedTools) {
    writeStandardOutput(
      chalk.dim(`ℹ Detected project files - ${tool.name} pre-selected`),
    );
  }
  writeStandardOutput(chalk.bold("Configure project capabilities:\n"));
  return selectTools({
    registry,
    projectLevel: true,
    preSelectedIds: detectedTools.map((tool) => tool.id),
  });
}

function displayProjectNextSteps(): void {
  const cwd = getHostEnvironment().currentWorkingDirectory;
  writeStandardOutput(chalk.bold("\nNext steps"));
  writeStandardOutput(`  1. Edit ${chalk.cyan(getProjectConfigPath(cwd))}`);
  writeStandardOutput(
    chalk.dim("     Add project-specific env vars and mounts\n"),
  );
  writeStandardOutput(
    `  2. ${chalk.dim("(Optional)")} Add tools to ${chalk.cyan(getProjectDockerfilePath(cwd))}`,
  );
  writeStandardOutput(`     Then run: ${chalk.dim("sandbox build")}\n`);
  displayInitAssistHint();
}

class ReviewRequired extends Error {
  readonly exitCode = 2;
  readonly reported = true;
}

type Decisions = { overwrite?: string; addMissing?: string };

function applyProjectSetup(
  definitions: ReturnType<typeof getProjectFileDefinitions>,
  selectedToolIds: string[],
  decisions: Decisions,
) {
  const result = reviewInit(
    definitions,
    { toolIds: selectedToolIds },
    true,
    decisions,
    true,
  );
  if ("type" in result) {
    writeStandardOutput(
      `Review changes to ${result.files.map((file) => file.id).join(", ")}. Use --json --review to preview, --add-missing to preserve settings, or --overwrite to regenerate files.`,
    );
    throw new ReviewRequired("Project configuration requires review");
  }
  for (const path of result.created)
    writeStandardOutput(`Created ${chalk.dim(path)}`);
  for (const path of result.updated)
    writeStandardOutput(`Updated ${chalk.dim(path)}`);
  for (const path of result.skipped)
    writeStandardOutput(`Kept ${chalk.dim(path)}`);
  return (
    (!decisions.addMissing && !decisions.overwrite) ||
    decisions.overwrite === "*" ||
    decisions.overwrite?.split(",").includes("dockerfile")
  );
}

export async function initializeProject(
  toolIds?: string[],
  decisions: Decisions = {},
): Promise<void> {
  const definitions = getProjectFileDefinitions();
  const configDefinitions = definitions.filter(
    (definition) => definition.id === "config",
  );
  const nonInteractive = toolIds !== undefined;
  const currentDirectory = getHostEnvironment().currentWorkingDirectory;
  if (!nonInteractive) {
    writeStandardOutput(
      chalk.bold("Initialize project-level sandbox configuration.\n"),
    );
    const customizeImage = await promptSelectionConfirmation({
      message: "Customize the project image?",
      default: false,
    });
    if (!customizeImage) {
      writeStandardOutput();
      const { toolIds } = detectExistingTools(definitions);
      await processFileUpdates(configDefinitions, { toolIds }, "project");
      writeStandardOutput();
      displayProjectNextSteps();
      return;
    }
  }

  const projectRoot = await getRepoRootPath(currentDirectory);
  const selectedToolIds = nonInteractive
    ? validateProjectToolIds(toolIds)
    : await selectProjectTools(projectRoot, PROJECT_TOOL_REGISTRY);

  writeStandardOutput();
  if (nonInteractive) {
    const targets = getProjectFileDefinitions(projectRoot);
    if (!applyProjectSetup(targets, selectedToolIds, decisions)) return;
  } else {
    await processFileUpdates(
      definitions,
      { toolIds: selectedToolIds },
      "project",
    );
    writeStandardOutput();
  }

  const copies = await planProjectContext(
    selectedToolIds,
    projectRoot,
    nonInteractive ? projectRoot : currentDirectory,
  );
  copyBuildContextFiles(copies);
  if (!nonInteractive) displayProjectNextSteps();
}
