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
  saveMatchingTemplateHashes,
  saveTemplateHashes,
} from "./files/template-hashing.js";
import { type InitOptions, parseNetworkPreset } from "./init-command.js";
import { reviewInit } from "./init-review.js";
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

function reviewOptions(options: InitOptions) {
  const { apply, overwrite, addMissing } = options;
  if (overwrite === true || addMissing === true)
    throw new Error(
      "Specify file IDs with --overwrite or --add-missing in JSON mode.",
    );
  if ((overwrite !== undefined || addMissing !== undefined) && !apply)
    throw new Error(
      "Review changes with --review and pass --apply <hash> before selecting files.",
    );
  if (options.review || apply !== undefined)
    return { apply, overwrite, addMissing };
  return undefined;
}

async function resolveSetup(options: InitOptions) {
  const requested = parseNetworkPreset(options);
  const needsSelection =
    !options.tools || (!options.project && !options.runtime);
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
  return {
    needsSelection,
    project,
    scope,
    runtimes,
    tools,
    choices,
    policy,
    definitions,
    projectRoot,
  };
}

function selection(setup: Awaited<ReturnType<typeof resolveSetup>>) {
  const { scope, choices, runtimes, policy, definitions } = setup;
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
}

export async function initReport(options: InitOptions) {
  const decisions = reviewOptions(options);
  const setup = await resolveSetup(options);
  if (setup.needsSelection) return selection(setup);
  const { scope, project, definitions, tools, policy, projectRoot } = setup;
  const runtime = RUNTIME_IDS.find((id) => id === options.runtime);
  const template = { toolIds: tools, runtime };
  if (decisions) {
    const result = reviewInit(definitions, template, project, decisions, false);
    if ("type" in result) return result;
    if (policy && (result.created.length || result.updated.length))
      saveMatchingTemplateHashes(template, policy);
    return { scope, tools, runtime: options.runtime ?? null, ...result };
  }
  const operations = definitions.map((def) => planFileCreation(def, template));
  if (projectRoot)
    operations.push(...(await planProjectContext(tools, projectRoot)));
  const result = createMissingFiles(operations);
  if (policy && !result.skipped.length && !result.failures.length)
    saveTemplateHashes(computeTemplateHashes(template, policy));
  return { scope, tools, runtime: options.runtime ?? null, ...result };
}

function createMissingFiles(files: { path: string; apply: () => boolean }[]) {
  const created: string[] = [];
  const skipped: string[] = [];
  const failures: { path: string; error: string }[] = [];
  for (const { path, apply } of files) {
    try {
      if (apply()) created.push(path);
      else skipped.push(path);
    } catch (error) {
      failures.push({ path, error: getErrorMessage(error) });
    }
  }
  return { created, skipped, failures };
}
