import { isDeepStrictEqual } from "node:util";
import { parse, type TomlTable } from "smol-toml";
import {
  CONFIG_FIELD_CATALOG,
  injectAllowedDomains,
} from "#modules/configuration/index.js";
import { resolveTools } from "../tools/tool-resolution.js";
import { agentPersistence } from "./agent-template.js";
import { injectPersistPaths } from "./config-template-writing.js";

function parseConfig(text: string) {
  try {
    return parse(text);
  } catch {
    return null;
  }
}

function insertEntries(
  content: string,
  key: string,
  block: string,
  present: boolean,
) {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const formatted = block.trim().replaceAll("\n", newline);
  if (!present) return formatted + newline + content;

  const entries = formatted.slice(formatted.indexOf("[") + 1, -1);
  const opening = new RegExp(
    `^([\\t ]*(?:${key}|"${key}"|'${key}')[\\t ]*=[\\t ]*\\[)(?:\\r?\\n)?`,
    "m",
  );
  return content.replace(opening, (_, prefix: string) => prefix + entries);
}

function missingBlocks(
  config: TomlTable,
  toolIds: readonly string[],
  project: boolean,
) {
  const network = CONFIG_FIELD_CATALOG.allow_network.schema.safeParse(
    config.allow_network,
  );
  const paths = CONFIG_FIELD_CATALOG.persist_paths.schema.safeParse(
    config.persist_paths,
  );
  if (!network.success || !paths.success) return null;

  const tools = resolveTools(toolIds).dependencyClosure;
  const hosts = new Set(tools.flatMap((tool) => tool.allowNetwork ?? []));
  for (const host of network.data ?? []) hosts.delete(host);
  const required = project
    ? tools.flatMap((tool) => tool.persistPaths ?? [])
    : agentPersistence(toolIds);
  const missingPaths = new Map(required.map((entry) => [entry.path, entry]));
  for (const entry of paths.data ?? []) missingPaths.delete(entry.path);

  return [
    injectAllowedDomains("", [...hosts]),
    injectPersistPaths("", [...missingPaths.values()]),
  ].filter(Boolean);
}

export function planSupplement(
  existing: string,
  toolIds: readonly string[],
  project: boolean,
): { content: string; additions: string } | null {
  const expected = parseConfig(existing);
  if (!expected) return null;
  const blocks = missingBlocks(expected, toolIds, project);
  if (!blocks) return null;
  if (!blocks.length) return { content: existing, additions: "" };
  let content = existing;
  for (const block of blocks) {
    const [key, entries] = Object.entries(parseConfig(block) ?? {})[0] ?? [];
    if (!key || !Array.isArray(entries)) return null;
    const current = expected[key];
    content = insertEntries(content, key, block, current !== undefined);
    expected[key] = Array.isArray(current) ? [...entries, ...current] : entries;
  }
  if (!isDeepStrictEqual(parseConfig(content), expected)) return null;
  return { content, additions: blocks.join("") };
}
