import {
  getGlobalConfigPath,
  getGlobalDockerfilePath,
  getProjectConfigPath,
  getProjectDockerfilePath,
} from "#modules/configuration/index.js";
import { BASE_IMAGE, USER_IMAGE } from "#modules/sandbox-resources/index.js";
import type { RuntimeId } from "#platform/container-runtime/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import {
  getPathType,
  pathExists,
  readTextFile,
  realPathOrSelf,
} from "#platform/filesystem/index.js";
import { getRepoRootPath } from "#platform/git/index.js";
import {
  readToolIdsFromDockerfile,
  validateToolIds,
} from "../initialization/build-context-detection.js";
import { generateDockerfile } from "../tools/dockerfile-generation.js";
import { PROJECT_TOOL_REGISTRY } from "../tools/tool-registry.js";
import { resolveTools } from "../tools/tool-resolution.js";
import {
  injectPersistPaths,
  injectRuntime,
  readActiveRuntime,
} from "./config-template-writing.js";
import {
  formatNetworkRules,
  type NetworkPolicy,
  parseNetworkPolicy,
} from "./network-policy.js";
import { loadTemplate } from "./template-loading.js";

/** User choices that shape generated templates. */
export interface TemplateChoices {
  readonly toolIds: readonly string[];
  /** Active runtime for the user config. Unset leaves the runtime line commented out. */
  readonly runtime?: RuntimeId;
}

export interface FileDefinition {
  id: string;
  name: string;
  description?: string;
  getPath: () => string;
  getTemplate: (choices: TemplateChoices) => string;
}

export function detectNetworkPolicy(
  definitions: FileDefinition[],
): NetworkPolicy | null {
  const config = definitions
    .find((definition) => definition.id === "config")
    ?.getPath();
  const target = config && realPathOrSelf(config);
  return target && getPathType(target) === "file"
    ? parseNetworkPolicy(readTextFile(target))
    : null;
}

const NETWORK_RULES = "  # {{network_rules}}";

const AGENT_BLOCK =
  /^ {2}# BEGIN agent:([\w-]+)\r?\n([\s\S]*?)^ {2}# END agent:\1\r?\n(?:\r?\n)?/gm;

function selectAgentConfig(
  template: string,
  toolIds: readonly string[],
): string {
  const selected = new Set(toolIds);
  return template.replace(AGENT_BLOCK, (_, agent: string, content: string) =>
    selected.has(agent) ? `${content}\n` : "",
  );
}

/**
 * User-level file definitions (used by init and config-update).
 */
export function getUserFileDefinitions(
  policy: NetworkPolicy = "balanced",
): FileDefinition[] {
  return [
    {
      id: "config",
      name: "config.toml",
      description: "Global configuration",
      getPath: getGlobalConfigPath,
      getTemplate: ({ toolIds, runtime }) => {
        const template = selectAgentConfig(
          loadTemplate("config.toml"),
          toolIds,
        );
        const { dependencyClosure } = resolveTools(toolIds);
        const content = template
          .replace("# {{network_policy}}", `# Base network policy: ${policy}`)
          .replace(NETWORK_RULES, () =>
            formatNetworkRules(dependencyClosure, policy),
          );
        return injectRuntime(content, runtime);
      },
    },
    {
      id: "dockerfile",
      name: "docker/Dockerfile",
      description: "User-level image template",
      getPath: getGlobalDockerfilePath,
      getTemplate: ({ toolIds }) => {
        const resolved = resolveTools(toolIds);
        return generateDockerfile({
          tools: resolved.dependencyClosure,
          baseImage: BASE_IMAGE,
          toolIds: resolved.directSelections.map((tool) => tool.id),
        });
      },
    },
  ];
}

/**
 * Find the Dockerfile path from a set of file definitions.
 * Returns null if no dockerfile definition exists.
 * @testonly
 */
export function getDockerfilePath(
  definitions: FileDefinition[],
): string | null {
  const def = definitions.find((d) => d.id === "dockerfile");
  return def ? def.getPath() : null;
}

/**
 * Check if any file from the definitions already exists on disk.
 */
export function hasExistingConfig(definitions: FileDefinition[]): boolean {
  return definitions.some((def) => pathExists(def.getPath()));
}

/**
 * Detect and validate tool IDs from the Dockerfile referenced in definitions.
 * Provides all info callers need to decide how to handle missing/present tools:
 * - config-update: if !hasToolComment && hasDockerfile -> prompt interactively
 * - init: use toolIds as pre-selection for selectTools (always prompts)
 * - update: just use toolIds directly (never prompts)
 */
export function detectExistingTools(definitions: FileDefinition[]): {
  toolIds: string[];
  unknown: string[];
  hasDockerfile: boolean;
  hasToolComment: boolean;
} {
  const dockerfilePath = getDockerfilePath(definitions);
  if (!dockerfilePath || !pathExists(dockerfilePath)) {
    return {
      toolIds: [],
      unknown: [],
      hasDockerfile: false,
      hasToolComment: false,
    };
  }
  const raw = readToolIdsFromDockerfile(dockerfilePath);
  if (raw === null) {
    return {
      toolIds: [],
      unknown: [],
      hasDockerfile: true,
      hasToolComment: false,
    };
  }
  const { valid, unknown } = validateToolIds(raw);
  return { toolIds: valid, unknown, hasDockerfile: true, hasToolComment: true };
}

/**
 * Read the active runtime from the config file in the definitions.
 * Callers that do not ask the user keep this runtime in regenerated templates.
 */
export function detectExistingRuntime(
  definitions: FileDefinition[],
): RuntimeId | undefined {
  const configPath = definitions.find((d) => d.id === "config")?.getPath();
  if (!configPath || !pathExists(configPath)) return undefined;
  return readActiveRuntime(readTextFile(configPath));
}

/**
 * Project-level file definitions (used by init --project).
 */
function getProjectBaseImage(): string {
  const userDockerfilePath = getGlobalDockerfilePath();
  return pathExists(userDockerfilePath) ? USER_IMAGE : BASE_IMAGE;
}

export async function getReportFileDefinitions(
  project: boolean,
  policy?: NetworkPolicy,
) {
  if (!project)
    return {
      definitions: getUserFileDefinitions(policy),
      projectRoot: undefined,
    };
  const projectRoot = await getRepoRootPath(
    getHostEnvironment().currentWorkingDirectory,
  );
  return { definitions: getProjectFileDefinitions(projectRoot), projectRoot };
}

export function getProjectFileDefinitions(
  projectRoot = getHostEnvironment().currentWorkingDirectory,
): FileDefinition[] {
  return [
    {
      id: "config",
      name: "config.toml",
      description: "Project configuration",
      getPath: () => getProjectConfigPath(projectRoot),
      getTemplate: ({ toolIds }) => {
        const { dependencyClosure } = resolveTools(
          toolIds,
          PROJECT_TOOL_REGISTRY,
        );
        const content = loadTemplate("project-config.toml").replace(
          NETWORK_RULES,
          () => formatNetworkRules(dependencyClosure),
        );
        const toolPaths = dependencyClosure.flatMap(
          (tool) => tool.persistPaths ?? [],
        );
        return injectPersistPaths(content, toolPaths);
      },
    },
    {
      id: "dockerfile",
      name: "docker/Dockerfile",
      description: "Project-specific image",
      getPath: () => getProjectDockerfilePath(projectRoot),
      getTemplate: ({ toolIds }) => {
        const resolved = resolveTools(toolIds, PROJECT_TOOL_REGISTRY);
        return generateDockerfile({
          tools: resolved.dependencyClosure,
          baseImage: getProjectBaseImage(),
          toolIds: resolved.directSelections.map((tool) => tool.id),
        });
      },
    },
  ];
}
