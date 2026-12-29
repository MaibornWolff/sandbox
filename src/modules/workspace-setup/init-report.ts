import { getErrorMessage } from "#shared/errors/index.js";
import { planFileCreation } from "./files/file-updating.js";
import { NETWORK_POLICIES } from "./files/network-policy.js";
import {
  computeTemplateHashes,
  saveTemplateHashes,
} from "./files/template-hashing.js";
import {
  hasSettings,
  type InitOptions,
  validateScope,
} from "./init-options.js";
import type { FileDecisions } from "./init-review.js";
import { applySetup, resolveSetup } from "./init-setup.js";
import { planProjectContext } from "./initialization/build-context-detection.js";

function reviewOptions(options: InitOptions): FileDecisions | undefined {
  const { apply, overwrite, addMissing } = options;
  if (options.skipFiles)
    throw new Error(
      "For JSON setup, omit file IDs when applying the plan instead of using --skip-files.",
    );
  if (hasSettings(options) && !options.review && apply === undefined)
    throw new Error(
      "Use --review before applying agent settings with --apply <hash>.",
    );
  if (overwrite === true || addMissing === true)
    throw new Error(
      "Specify file IDs with --overwrite or --add-missing in JSON mode.",
    );
  if ((overwrite !== undefined || addMissing !== undefined) && !apply)
    throw new Error(
      "Review changes with --review and pass --apply <hash> before selecting files.",
    );
  if (options.review || options.addTools || apply !== undefined)
    return {
      mode: "json",
      apply,
      overwrite: new Set(overwrite?.split(",")),
      addMissing,
    };
  return undefined;
}

function selection(
  setup: Awaited<ReturnType<typeof resolveSetup>>,
  options: InitOptions,
) {
  const requiredFlags = [];
  const hints = [];
  if (!options.tools && !options.configOnly && !options.addTools) {
    requiredFlags.push("--tools");
    hints.push("Pass --tools with comma-separated IDs.");
  }
  if (!setup.project && !options.runtime && !options.addTools) {
    requiredFlags.push("--runtime");
    hints.push("Pass --runtime auto or select a listed runtime.");
  }
  if (!requiredFlags.length) return undefined;
  const { scope, choices, runtimes, policy, definitions } = setup;
  return {
    type: "selection" as const,
    id: "init" as const,
    message: `Specify ${requiredFlags.join(" and ")} for ${scope} setup`,
    requiredFlags,
    context: hints.join(" "),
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
  validateScope(options);
  const decisions = reviewOptions(options);
  const setup = await resolveSetup(options);
  const missing = selection(setup, options);
  if (missing) return missing;
  const { scope, definitions, tools, policy, projectRoot, template } = setup;
  const runtime = setup.project ? null : (template.runtime ?? "auto");
  if (decisions) {
    const result = applySetup(setup, options, decisions);
    if ("type" in result) return result;
    return {
      mode: decisions.apply ? ("apply" as const) : ("review" as const),
      scope,
      tools,
      runtime,
      ...result,
    };
  }
  const operations = definitions.map((def) => planFileCreation(def, template));
  if (projectRoot)
    operations.push(...(await planProjectContext(tools, projectRoot)));
  const result = createMissingFiles(operations);
  if (policy && !result.skipped.length && !result.failures.length)
    saveTemplateHashes(computeTemplateHashes(template, policy));
  const context = result.skipped.length
    ? "Existing files were kept. Repeat the same options with --review to inspect proposed changes to generated files."
    : undefined;
  return {
    mode: "create-only" as const,
    context,
    scope,
    tools,
    runtime,
    ...result,
  };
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
