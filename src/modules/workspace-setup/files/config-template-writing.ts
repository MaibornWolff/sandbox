import { parse as parseToml } from "smol-toml";
import {
  CONFIG_FIELD_CATALOG,
  type PersistPathInput,
} from "#modules/configuration/index.js";
import type { RuntimeId } from "#platform/container-runtime/index.js";

export function injectPersistPaths(
  content: string,
  paths: PersistPathInput[],
): string {
  if (paths.length === 0) return content;

  const configured = CONFIG_FIELD_CATALOG.persist_paths.schema.parse(
    parseToml(content).persist_paths,
  );
  const existing = new Set(configured?.map(({ path }) => path));
  const toInject = paths.filter(({ path }) => !existing.has(path));
  if (toInject.length === 0) return content;

  const entries = toInject
    .map((p) => {
      const parts = Object.entries(p).map(
        ([field, value]) => `${field} = ${JSON.stringify(value)}`,
      );
      return `  { ${parts.join(", ")} },`;
    })
    .join("\n");

  if (configured) {
    return content.replace(
      /^\s*persist_paths\s*=\s*\[\n?/m,
      (prefix) => `${prefix.trimEnd()}\n${entries}\n`,
    );
  }

  return `${content}\npersist_paths = [\n${entries}\n]`;
}

const COMMENTED_RUNTIME_LINE = /^#\s*runtime\s*=\s*"[^"]*"[ \t]*$/m;

/**
 * Activate the commented runtime line in a TOML config template.
 * Leaves the template unchanged when no runtime is given.
 */
export function injectRuntime(content: string, runtime?: RuntimeId): string {
  if (!runtime) return content;
  const line = `runtime = "${runtime}"`;
  if (COMMENTED_RUNTIME_LINE.test(content)) {
    return content.replace(COMMENTED_RUNTIME_LINE, line);
  }
  return `${line}\n${content}`;
}

/**
 * Read the top-level runtime from TOML config text.
 * Returns undefined for invalid TOML, a missing runtime, or an unknown ID.
 * Validates only the runtime field, so config updates keep the runtime of
 * files that the full config loader rejects.
 */
export function readActiveRuntime(content: string): RuntimeId | undefined {
  let runtime: unknown;
  try {
    runtime = parseToml(content).runtime;
  } catch {
    return undefined;
  }
  const result = CONFIG_FIELD_CATALOG.runtime.schema.safeParse(runtime);
  return result.success ? result.data : undefined;
}
