import {
  applyFile,
  existingTarget,
  type FilePlan,
  planFiles,
  planHash,
} from "./files/file-plan.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  type FileDefinition,
  getReportFileDefinitions,
  getUserFileDefinitions,
} from "./files/generated-file-definition.js";
import {
  computeTemplateHashes,
  saveTemplateHashes,
} from "./files/template-hashing.js";
import { setupTools } from "./init-report.js";

interface Options {
  project?: boolean;
  tools?: string[];
  apply?: string;
  files?: string;
}

function describeFile({ id, path, current, replacement }: FilePlan) {
  if (current === replacement) return { id, path, action: "unchanged" };
  return {
    id,
    path,
    action: current === null ? "create" : "replace",
    replacement,
  };
}

function planUpdate(
  project: boolean,
  definitions: FileDefinition[],
  tools: string[],
) {
  const template = {
    toolIds: tools,
    runtime: project ? undefined : detectExistingRuntime(definitions),
  };
  const policy = project
    ? undefined
    : (detectNetworkPolicy(definitions) ?? "balanced");
  const selectedDefinitions = policy
    ? getUserFileDefinitions(policy)
    : definitions;
  const plan = planFiles(selectedDefinitions, template);
  return { plan, template, policy };
}

export async function configUpdateReport(options: Options) {
  const project = Boolean(options.project);
  const scope = project ? "project" : "user";
  const { definitions } = await getReportFileDefinitions(project);
  if (options.files !== undefined && !options.apply)
    throw new Error("Review the plan and pass --apply <hash> with --files.");
  const existing = definitions.filter((def) => existingTarget(def.getPath()));
  if (!existing.length) {
    if (options.apply) throw new Error("Configuration no longer exists.");
    return { scope, files: [], unknownTools: [], configured: false };
  }
  const detected = detectExistingTools(definitions);
  const unknownTools = detected.unknown;
  const { tools, choices } = setupTools(
    project,
    options.tools ?? detected.toolIds,
  );
  const request = {
    type: "selection" as const,
    scope,
    unknownTools,
    default: [],
  };
  if (detected.hasDockerfile && !detected.hasToolComment && !options.tools)
    return {
      ...request,
      id: "config-tools" as const,
      message: "Choose tools for the replacement Dockerfile",
      context: "Retry with --tools before reviewing files.",
      choices,
    };
  const { plan, template, policy } = planUpdate(project, definitions, tools);
  const hash = planHash(plan);
  if (options.apply !== undefined && hash !== options.apply)
    throw new Error("Configuration update changed. Review it again.");
  if (!options.apply && plan.some((f) => f.current !== f.replacement))
    return {
      ...request,
      id: "config-files" as const,
      message: "Choose files to create or replace",
      context:
        "Retry with --apply <hash> and --files <ids>. Omitted files are skipped.",
      files: plan.map(describeFile),
      hash,
    };
  const files = applyPlan(plan, options.files);
  if (
    policy &&
    files.some((f) => f.action === "created" || f.action === "updated") &&
    files.every((f) => f.action !== "failed" && f.action !== "skipped")
  )
    saveTemplateHashes(computeTemplateHashes(template, policy));
  return { scope, files, unknownTools, configured: true };
}

export function applyPlan(plan: FilePlan[], ids: string | undefined) {
  const selected = new Set(ids?.split(",") ?? []);
  for (const id of selected)
    if (!plan.some((f) => f.id === id))
      throw new Error(`Unknown file ID: ${id}`);
  const files = plan.map((file) => applyFile(file, selected.has(file.id)));
  const failed = files.find((f) => f.action === "failed");
  const changed = files.some(
    (f) => f.action === "created" || f.action === "updated",
  );
  if (failed && !changed)
    throw new Error(`Failed to write ${failed.path}: ${failed.error}`);
  return files;
}
