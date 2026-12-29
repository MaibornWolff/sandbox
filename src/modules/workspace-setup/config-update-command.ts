import chalk from "chalk";
import { writeStandardOutput } from "#platform/terminal/index.js";
import { isPromptCancellation } from "#shared/errors/index.js";
import { processFileUpdates } from "./files/file-updating.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  type FileDefinition,
  getProjectFileDefinitions,
  getUserFileDefinitions,
  hasExistingConfig,
} from "./files/generated-file-definition.js";
import { selectNetworkPolicy } from "./files/network-policy.js";
import { saveMatchingTemplateHashes } from "./files/template-hashing.js";
import { selectTools } from "./tools/tool-selection.js";

interface ConfigUpdateOptions {
  project?: boolean;
}

async function resolveToolIds(
  detected: ReturnType<typeof detectExistingTools>,
  options: ConfigUpdateOptions,
): Promise<string[]> {
  if (detected.hasToolComment) {
    for (const id of detected.unknown) {
      writeStandardOutput(
        chalk.yellow(`ℹ Skipping unknown tool: ${id} (no longer available)`),
      );
    }
    return detected.toolIds;
  }

  if (detected.hasDockerfile) {
    writeStandardOutput(
      chalk.dim("ℹ Could not detect tools from Dockerfile.\n"),
    );
    writeStandardOutput(chalk.bold("Select tools to regenerate Dockerfile:\n"));
    const selectOptions = options.project
      ? { excludeCategories: ["ai-agents" as const], projectLevel: true }
      : {};
    const toolIds = await selectTools(selectOptions);
    writeStandardOutput();
    return toolIds;
  }

  return [];
}

async function resolveNetworkPolicy(definitions: FileDefinition[]) {
  const policy = detectNetworkPolicy(definitions);
  if (policy) return policy;
  writeStandardOutput(
    "The config.toml has no valid network policy. Select a default to review the generated config.",
  );
  return selectNetworkPolicy();
}

export async function configUpdateCommand(
  options: ConfigUpdateOptions = {},
): Promise<void> {
  try {
    const definitions = options.project
      ? getProjectFileDefinitions()
      : getUserFileDefinitions();

    if (!hasExistingConfig(definitions)) {
      const command = options.project
        ? "sandbox init --project"
        : "sandbox init";
      writeStandardOutput("No existing configuration found.");
      writeStandardOutput(`Run ${chalk.cyan(command)} first.`);
      return;
    }

    writeStandardOutput("Checking for configuration updates...\n");
    const detected = detectExistingTools(definitions);
    const toolIds = await resolveToolIds(detected, options);
    const policy = options.project
      ? undefined
      : await resolveNetworkPolicy(definitions);
    const choices = {
      toolIds,
      runtime: options.project ? undefined : detectExistingRuntime(definitions),
    };
    const selectedDefinitions = policy
      ? getUserFileDefinitions(policy)
      : definitions;
    const filesToUpdate =
      options.project && !detected.hasDockerfile
        ? definitions.filter((definition) => definition.id !== "dockerfile")
        : selectedDefinitions;
    await processFileUpdates(filesToUpdate, choices);

    if (policy) saveMatchingTemplateHashes(choices, policy);

    writeStandardOutput(
      `Done. Run ${chalk.cyan("sandbox build")} if any Dockerfile changed.`,
    );
  } catch (error) {
    if (isPromptCancellation(error)) {
      writeStandardOutput("\nCancelled.");
      return;
    }
    throw error;
  }
}
