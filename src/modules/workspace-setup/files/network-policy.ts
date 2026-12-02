import { selectOne, writeStandardOutput } from "#platform/terminal/index.js";
import { resolveTools } from "../tools/tool-resolution.js";

export type NetworkPolicy = "restricted" | "balanced";

const BALANCED_HOSTS = [
  "*.github.com:{22,80,443}",
  "*.githubusercontent.com",
  "gitlab.com:{22,80,443}",
  "*.gitlab.com",
  "bitbucket.org:{22,80,443}",
  "*.bitbucket.org",
  "*.docker.io",
  "*.docker.com",
  "*.gcr.io",
  "ghcr.io",
  "public.ecr.aws",
  "*.google.com",
  "*.googleapis.com",
  "*.azure.com",
  "*.microsoft.com",
  "*.microsoftonline.com",
  "*.visualstudio.com",
  "*.amazonaws.com",
  "*.api.aws",
  "*.k8s.io",
  "*.hashicorp.com",
  "*.jdx.dev",
  "*.playwright.dev",
  "*.sourceforge.net",
  "*.packagecloud.io",
  "*.json-schema.org",
  "*.schemastore.org",
];

interface NetworkRuleGroup {
  label: string;
  hosts: string[];
}

function getToolRuleGroups(toolIds: readonly string[]): NetworkRuleGroup[] {
  const toolNamesByHost = new Map<string, string[]>();
  for (const tool of resolveTools(toolIds).dependencyClosure) {
    for (const host of tool.allowNetwork ?? []) {
      const names = toolNamesByHost.get(host) ?? [];
      names.push(tool.name);
      toolNamesByHost.set(host, names);
    }
  }

  const toolGroups = Map.groupBy(toolNamesByHost, ([, names]) =>
    names.join(", "),
  );
  return Array.from(toolGroups, ([label, rules]) => ({
    label,
    hosts: rules.map(([host]) => host),
  }));
}

export function formatNetworkRules(
  policy: NetworkPolicy,
  toolIds: readonly string[],
): string {
  const groups = getToolRuleGroups(toolIds);
  if (policy === "balanced") {
    const toolHosts = new Set(groups.flatMap((group) => group.hosts));
    const hosts = BALANCED_HOSTS.filter((host) => !toolHosts.has(host));
    if (hosts.length > 0) {
      groups.push({ label: "Balanced: common development services", hosts });
    }
  }
  return groups
    .map(({ label, hosts }) =>
      [`  # ${label}`, ...hosts.map((host) => `  "${host}",`)].join("\n"),
    )
    .join("\n\n");
}

export function parseNetworkPolicy(content: string): NetworkPolicy | null {
  const match =
    /^# Base network policy:[ \t]*(restricted|balanced)[ \t]*\r?$/m.exec(
      content,
    );
  const value = match?.[1];
  return value === "restricted" || value === "balanced" ? value : null;
}

export async function selectNetworkPolicy(
  initial?: NetworkPolicy,
): Promise<NetworkPolicy> {
  writeStandardOutput(
    "Network access can send data out of the sandbox. Edit allow_network in config.toml later, or review a config update.",
  );
  return selectOne({
    message: "Choose a network default:",
    default: initial ?? "balanced",
    choices: [
      {
        value: "restricted",
        name: "Restricted: By default, all domains are blocked except those essential for the selected tools. Custimozation of the sandbox config will likely be required.",
      },
      {
        value: "balanced",
        name: "Balanced: Allow trusted domains commonly needed during development (Github, Docker, Gitlab, etc.). This provides a more seamless experience, but weakens security.",
      },
    ],
  });
}
