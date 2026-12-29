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
import { detectProjectCapabilities } from "../tools/detection.js";
import type { ToolDefinition } from "../tools/tool-definition.js";
import { PROJECT_TOOL_REGISTRY } from "../tools/tool-registry.js";
import { selectTools } from "../tools/tool-selection.js";
import {
  copyBuildContextFiles,
  planProjectContext,
} from "./build-context-detection.js";
import { displayInitAssistHint } from "./initialization-display.js";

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

export async function initializeProject(): Promise<void> {
  const definitions = getProjectFileDefinitions();
  writeStandardOutput(
    chalk.bold("Initialize project-level sandbox configuration.\n"),
  );
  const customizeImage = await promptSelectionConfirmation({
    message: "Customize the project image?",
    default: false,
  });
  if (!customizeImage) {
    const { toolIds } = detectExistingTools(definitions);
    const config = definitions.filter((file) => file.id === "config");
    await processFileUpdates(config, { toolIds }, "project");
  } else {
    const cwd = getHostEnvironment().currentWorkingDirectory;
    const root = await getRepoRootPath(cwd);
    const toolIds = await selectProjectTools(root, PROJECT_TOOL_REGISTRY);
    await processFileUpdates(definitions, { toolIds }, "project");
    copyBuildContextFiles(await planProjectContext(toolIds, root, cwd));
  }
  displayProjectNextSteps();
}
