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
import { applySetup, resolveSetup } from "./init-setup.js";
import { planProjectContext } from "./initialization/build-context-detection.js";

function reviewOptions(options: InitOptions) {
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
  if (options.review || apply !== undefined)
    return { apply, overwrite, addMissing };
  return undefined;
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
  validateScope(options);
  const decisions = reviewOptions(options);
  const setup = await resolveSetup(options);
  if (setup.needsSelection) return selection(setup);
  const { scope, definitions, tools, policy, projectRoot, template } = setup;
  if (decisions) {
    const result = applySetup(setup, options, decisions, false);
    if ("type" in result) return result;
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
