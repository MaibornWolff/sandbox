import { parse } from "smol-toml";
import { CONFIG_FIELD_CATALOG } from "#modules/configuration/index.js";
import { loadTemplate } from "./template-loading.js";

const AGENT_BLOCK =
  /^ {2}# BEGIN agent:([\w-]+)\r?\n([\s\S]*?)^ {2}# END agent:\1\r?\n(?:\r?\n)?/gm;

export function selectAgentConfig(
  template: string,
  toolIds: readonly string[],
): string {
  const selected = new Set(toolIds);
  return template.replace(AGENT_BLOCK, (_, agent: string, content: string) =>
    selected.has(agent) ? `${content}\n` : "",
  );
}

export function agentPersistence(toolIds: readonly string[]) {
  const template = loadTemplate("config.toml");
  const paths = (ids: readonly string[]) =>
    CONFIG_FIELD_CATALOG.persist_paths.schema.parse(
      parse(selectAgentConfig(template, ids)).persist_paths,
    ) ?? [];
  const shared = new Set(paths([]).map((entry) => entry.path));
  return paths(toolIds).filter((entry) => !shared.has(entry.path));
}
