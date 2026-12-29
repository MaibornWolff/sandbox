import { RUNTIME_IDS } from "#platform/container-runtime/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { planFileCreation } from "./files/file-updating.js";
import {
  detectNetworkPolicy,
  getReportFileDefinitions,
  getUserFileDefinitions,
} from "./files/generated-file-definition.js";
import { NETWORK_POLICIES } from "./files/network-policy.js";
import {
  computeTemplateHashes,
  saveTemplateHashes,
} from "./files/template-hashing.js";
import { type InitOptions, parseNetworkPreset } from "./init-command.js";
import {
  planProjectContext,
  validateToolIds,
} from "./initialization/build-context-detection.js";
import { setupRegistry } from "./tools/tool-selection.js";

export function setupTools(project: boolean, tools?: string[]) {
  const registry = setupRegistry(project);
  const ids = tools?.length === 1 && tools[0] === "" ? [] : [...new Set(tools)];
  const { unknown: invalid } = validateToolIds(ids, registry);
  if (invalid.length)
    throw new Error(`Unknown tool IDs for this scope: ${invalid.join(", ")}`);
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

export async function initReport(options: InitOptions) {
  const requested = parseNetworkPreset(options);
  const project = Boolean(options.project);
  const scope = project ? "project" : "user";
  const runtimes = project ? [] : [...RUNTIME_IDS, "auto"];
  if (options.runtime !== undefined && !runtimes.includes(options.runtime))
    throw new Error(`Invalid runtime for ${scope} setup: ${options.runtime}`);
  const { tools, choices } = setupTools(project, options.tools);
  const policy = project
    ? undefined
    : (requested ??
      detectNetworkPolicy(getUserFileDefinitions()) ??
      "balanced");
  const { definitions, projectRoot } = await getReportFileDefinitions(
    project,
    policy,
  );
  if (!options.tools || (!project && !options.runtime))
    return {
      type: "selection" as const,
      id: "init" as const,
      message: "Choose tools for Sandbox",
      context:
        "Pass --tools with comma-separated IDs. User setup also needs --runtime.",
      scope,
      choices,
      runtimes,
      ...(policy && {
        networkPresets: [...NETWORK_POLICIES],
        networkPreset: policy,
      }),
      default: [],
      paths: definitions.map((d) => d.getPath()),
    };
  const runtime = RUNTIME_IDS.find((id) => id === options.runtime);
  const template = { toolIds: tools, runtime };
  const operations = definitions.map((def) => planFileCreation(def, template));
  if (projectRoot)
    operations.push(...(await planProjectContext(tools, projectRoot)));
  const result = createMissingFiles(operations);
  if (policy && !result.skipped.length && !result.failures.length)
    saveTemplateHashes(computeTemplateHashes(template, policy));
  return { scope, tools, runtime: options.runtime ?? null, ...result };
}

function createMissingFiles(
  files: { path: string; apply: (mode: "create-only") => boolean }[],
) {
  const created: string[] = [];
  const skipped: string[] = [];
  const failures: { path: string; error: string }[] = [];
  for (const { path, apply } of files) {
    try {
      if (apply("create-only")) created.push(path);
      else skipped.push(path);
    } catch (error) {
      failures.push({ path, error: getErrorMessage(error) });
    }
  }
  return { created, skipped, failures };
}
