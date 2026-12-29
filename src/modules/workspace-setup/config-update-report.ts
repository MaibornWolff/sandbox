import { createHash } from "node:crypto";
import path from "node:path";
import {
  createFile,
  getPathType,
  readTextFile,
  realPathOrSelf,
} from "#platform/filesystem/index.js";
import { getErrorMessage } from "#shared/errors/index.js";
import { planFile } from "./files/file-updating.js";
import {
  detectExistingRuntime,
  detectExistingTools,
  detectNetworkPolicy,
  type FileDefinition,
  getReportFileDefinitions,
  getUserFileDefinitions,
  type TemplateChoices,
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

function existingTarget(file: string) {
  const type = getPathType(file);
  if (type === null) return false;
  if (type !== "file") throw new Error(`Not a regular file: ${file}`);
  return true;
}

function readTarget(file: string) {
  return existingTarget(file) ? readTextFile(file) : null;
}

function planFiles(definitions: FileDefinition[], choices: TemplateChoices) {
  return definitions.map((def) => {
    const plan = planFile(def, choices, readTarget);
    return { ...plan, parent: realPathOrSelf(path.dirname(plan.path)) };
  });
}

type FilePlan = ReturnType<typeof planFiles>[number];

function describeFile({ id, path, current, replacement }: FilePlan) {
  if (current === replacement) return { id, path, action: "unchanged" };
  return {
    id,
    path,
    action: current === null ? "create" : "replace",
    replacement,
  };
}

function applyFile(plan: FilePlan, selected: Set<string>) {
  const { id, path: file, current, replacement, parent } = plan;
  if (current === replacement) return { id, path: file, action: "unchanged" };
  if (!selected.has(id)) return { id, path: file, action: "skipped" };
  if (
    parent !== realPathOrSelf(path.dirname(file)) ||
    readTarget(file) !== current
  )
    throw new Error(`File changed since review: ${file}`);
  const result = createFile(file, replacement, { force: current !== null });
  if (result.error || result.skipped)
    return {
      id,
      path: file,
      action: "failed",
      error: result.error ?? "File appeared since review.",
    };
  return { id, path: file, action: result.created ? "created" : "updated" };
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
  const hash = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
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
  const files = plan.map((file) => {
    try {
      return applyFile(file, selected);
    } catch (error) {
      return {
        id: file.id,
        path: file.path,
        action: "failed",
        error: getErrorMessage(error),
      };
    }
  });
  const failed = files.find((f) => f.action === "failed");
  const changed = files.some(
    (f) => f.action === "created" || f.action === "updated",
  );
  if (failed && !changed)
    throw new Error(`Failed to write ${failed.path}: ${failed.error}`);
  return files;
}
