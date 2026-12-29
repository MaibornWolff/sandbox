import {
  getGlobalConfigPath,
  getGlobalDockerfilePath,
  getProjectConfigPath,
  getProjectDockerfilePath,
  injectAllowedDomains,
  type PersistPathInput,
} from "#modules/configuration/index.js";
import { BASE_IMAGE, USER_IMAGE } from "#modules/sandbox-resources/index.js";
import type { RuntimeId } from "#platform/container-runtime/index.js";
import { getHostEnvironment } from "#platform/environment/index.js";
import { pathExists, readTextFile } from "#platform/filesystem/index.js";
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

/**
 * Collect all network domains from selected tools that declare allowNetwork.
 */
function collectNetworkDomains(toolIds: readonly string[]): string[] {
  return resolveTools(toolIds).dependencyClosure.flatMap(
    (tool) => tool.allowNetwork ?? [],
  );
}

function collectToolPersistPaths(
  toolIds: readonly string[],
): PersistPathInput[] {
  return resolveTools(toolIds).dependencyClosure.flatMap(
    (tool) => tool.persistPaths ?? [],
  );
}

/**
 * User-level file definitions (used by init and config-update).
 */
export function getUserFileDefinitions(): FileDefinition[] {
  return [
    {
      id: "config",
      name: "config.toml",
      description: "Global configuration",
      getPath: getGlobalConfigPath,
      getTemplate: ({ toolIds, runtime }) => {
        const domains = collectNetworkDomains(toolIds);
        const content = injectRuntime(loadTemplate("config.toml"), runtime);
        return injectAllowedDomains(content, domains);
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

export async function getReportFileDefinitions(project: boolean) {
  if (!project)
    return { definitions: getUserFileDefinitions(), projectRoot: undefined };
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
        const domains = collectNetworkDomains(toolIds);
        const toolPaths = collectToolPersistPaths(toolIds);
        const content = injectAllowedDomains(
          loadTemplate("project-config.toml"),
          domains,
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
