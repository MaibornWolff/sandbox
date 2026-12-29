import { RUNTIME_IDS } from "#platform/container-runtime/index.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  type FileDefinition,
  getReportFileDefinitions,
  getUserFileDefinitions,
} from "./files/generated-file-definition.js";
import { saveMatchingTemplateHashes } from "./files/template-hashing.js";
import {
  hasSettings,
  type InitOptions,
  parseNetworkPreset,
} from "./init-options.js";
import { type FileDecisions, reviewInit } from "./init-review.js";
import { planAgentSettings } from "./initialization/agent-settings-plan.js";
import { validateToolIds } from "./initialization/build-context-detection.js";
import { TOOL_REGISTRY } from "./tools/tool-registry.js";
import { setupRegistry } from "./tools/tool-selection.js";

export function setupTools(project: boolean, tools?: string[]) {
  const registry = setupRegistry(project);
  const ids = tools?.length === 1 && tools[0] === "" ? [] : [...new Set(tools)];
  const { unknown: invalid } = validateToolIds(ids, registry);
  if (invalid.length) {
    const userOnly = invalid.filter((id) =>
      TOOL_REGISTRY.some((tool) => tool.id === id),
    );
    if (project && userOnly.length)
      throw new Error(
        `Install ${userOnly.join(", ")} in the user image. Run sandbox init without --project.`,
      );
    throw new Error(`Unknown tool IDs: ${invalid.join(", ")}`);
  }
  return {
    tools: ids,
    choices: registry.map(({ id, name, description, requires }) => ({
      id,
      name,
      description,
      requires: requires?.map((t) => t.id) ?? [],
    })),
  };
}

function toolSelection(options: InitOptions, definitions: FileDefinition[]) {
  if (!options.configOnly && !options.addTools) return { ids: options.tools };
  const previous = detectExistingTools(definitions);
  if (!options.addTools) return { ids: previous.toolIds, previous };
  if (
    previous.hasDockerfile &&
    (!previous.hasToolComment || previous.unknown.length)
  )
    throw new Error(
      "Cannot infer the current selection. Check the Dockerfile’s # Tools: header or supply the complete list with --tools.",
    );
  return { ids: [...previous.toolIds, ...options.addTools], previous };
}

export async function resolveSetup(options: InitOptions) {
  const requested = parseNetworkPreset(options);
  const project = Boolean(options.project);
  const scope = project ? "project" : "user";
  const runtimes = project ? [] : [...RUNTIME_IDS, "auto"];
  if (options.runtime !== undefined && !runtimes.includes(options.runtime))
    throw new Error(`Invalid runtime for ${scope} setup: ${options.runtime}`);

  const policy = project
    ? undefined
    : (requested ??
      detectNetworkPolicy(getUserFileDefinitions()) ??
      "balanced");
  const { definitions: all, projectRoot } = await getReportFileDefinitions(
    project,
    policy,
  );
  const definitions = options.configOnly
    ? all.filter((file) => file.id === "config")
    : all;
  const { ids, previous } = toolSelection(options, all);
  const { tools, choices } = setupTools(project, ids);
  const runtime =
    options.runtime === undefined && !project
      ? detectExistingRuntime(all)
      : RUNTIME_IDS.find((id) => id === options.runtime);
  const template = { toolIds: tools, runtime };
  return {
    template,
    previous,
    project,
    scope,
    runtimes,
    tools,
    choices,
    policy,
    definitions,
    projectRoot: options.configOnly ? undefined : projectRoot,
  };
}

type Setup = Awaited<ReturnType<typeof resolveSetup>>;

export function applySetup(
  setup: Setup,
  options: InitOptions,
  decisions: FileDecisions,
) {
  const { definitions, template, project, tools, policy } = setup;
  const settings = hasSettings(options)
    ? planAgentSettings(tools, options)
    : undefined;
  const previous = setup.previous ?? detectExistingTools(definitions);
  const result = reviewInit(definitions, template, project, {
    ...decisions,
    previous: previous.toolIds,
    additive: Boolean(options.addTools),
    settings: settings?.fingerprint,
  });
  if ("type" in result) {
    const removedTools = previous.toolIds.filter((id) => !tools.includes(id));
    return { ...result, tools, removedTools, agentSettings: settings?.actions };
  }
  if (
    policy &&
    (result.created.length || result.updated.length) &&
    !result.skipped.length &&
    !result.failures.length &&
    !decisions.addMissing
  )
    saveMatchingTemplateHashes(template, policy);
  if (!result.failures.length) settings?.apply();
  return {
    ...result,
    agentSettings: result.failures.length ? undefined : settings?.actions,
  };
}
