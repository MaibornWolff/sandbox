import chalk from "chalk";
import {
  getProjectConfigPath,
  getProjectDockerfilePath,
} from "#modules/configuration/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { getPathType, readTextFile } from "#platform/filesystem/index.js";
import { getRepoRootPath } from "#platform/git/index.js";
import {
  promptSelectionConfirmation,
  writeStandardOutput,
} from "#platform/terminal/index.js";
import {
  planFileCreation,
  processFileUpdates,
} from "../files/file-updating.js";
import {
  detectExistingTools,
  type FileDefinition,
  getProjectFileDefinitions,
  type TemplateChoices,
} from "../files/generated-file-definition.js";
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

function createMissingProjectFiles(
  definitions: FileDefinition[],
  choices: TemplateChoices,
) {
  const missing = definitions.filter((definition) => {
    const path = definition.getPath();
    const type = getPathType(path);
    if (type === null) return true;
    if (type !== "file")
      throw new Error(`Failed to read ${path}: not a regular file`);
    if (readTextFile(path) !== definition.getTemplate(choices)) {
      throw new Error(
        "Project configuration already exists. Run sandbox init --project and choose to customize the project image to change tools.",
      );
    }
    return false;
  });
  for (const definition of missing) {
    const file = planFileCreation(definition, choices);
    if (!file.apply("create-only"))
      throw new Error(`File appeared during setup: ${file.path}`);
    writeStandardOutput(`${chalk.green("✓")} Created ${chalk.dim(file.path)}`);
  }
}

export async function initializeProject(toolIds?: string[]): Promise<void> {
  const definitions = getProjectFileDefinitions();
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
      const configDefinitions = definitions.filter(
        (definition) => definition.id === "config",
      );
      writeStandardOutput();
      const { toolIds: existingToolIds } = detectExistingTools(definitions);
      await processFileUpdates(configDefinitions, { toolIds: existingToolIds });
      writeStandardOutput();
      displayProjectNextSteps();
      return;
    }
  }

  const projectRoot = await getRepoRootPath(currentDirectory);
  const selectedToolIds = nonInteractive
    ? validateProjectToolIds(toolIds)
    : await selectProjectTools(projectRoot, PROJECT_TOOL_REGISTRY);

  const choices = { toolIds: selectedToolIds };
  writeStandardOutput();
  if (nonInteractive) {
    createMissingProjectFiles(definitions, choices);
  } else {
    await processFileUpdates(definitions, choices);
    writeStandardOutput();
  }

  const copies = await planProjectContext(
    selectedToolIds,
    projectRoot,
    currentDirectory,
  );
  copyBuildContextFiles(copies, nonInteractive ? "create-only" : "overwrite");
  if (!nonInteractive) displayProjectNextSteps();
}
