import { RUNTIME_IDS } from "#platform/container-runtime/index.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  getReportFileDefinitions,
  getUserFileDefinitions,
} from "./files/generated-file-definition.js";
import { saveMatchingTemplateHashes } from "./files/template-hashing.js";
import {
  hasSettings,
  type InitOptions,
  parseNetworkPreset,
} from "./init-options.js";
import { type ReviewOptions, reviewInit } from "./init-review.js";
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

export async function resolveSetup(options: InitOptions) {
  const requested = parseNetworkPreset(options);
  const needsSelection =
    !options.configOnly &&
    (!options.tools || (!options.project && !options.runtime));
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
  const ids = options.configOnly
    ? detectExistingTools(all).toolIds
    : options.tools;
  const { tools, choices } = setupTools(project, ids);
  const runtime =
    options.runtime === undefined && !project
      ? detectExistingRuntime(all)
      : RUNTIME_IDS.find((id) => id === options.runtime);
  const template = { toolIds: tools, runtime };
  return {
    template,
    needsSelection,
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
  decisions: ReviewOptions,
  textMode: boolean,
) {
  const { definitions, template, project, tools, policy } = setup;
  const settings = hasSettings(options)
    ? planAgentSettings(tools, options)
    : undefined;
  const result = reviewInit(
    definitions,
    template,
    project,
    { ...decisions, settings: settings?.fingerprint },
    textMode,
  );
  if ("type" in result) return { ...result, agentSettings: settings?.actions };
  if (
    policy &&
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
