import { selectOne, writeStandardOutput } from "#platform/terminal/index.js";
import type { ToolDefinition } from "../tools/tool-definition.js";

export const NETWORK_POLICIES = ["restricted", "balanced"] as const;

export type NetworkPolicy = (typeof NETWORK_POLICIES)[number];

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
  "*.dev.azure.com:443",
  "ssh.dev.azure.com:22",
  "login.microsoftonline.com:443",
  "packages.microsoft.com:443",
  "mcr.microsoft.com:443",
  "*.data.mcr.microsoft.com:443",
  "playwright.download.prss.microsoft.com:443",
  "dl.google.com:443",
  "github-cloud.s3.amazonaws.com:443",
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

function getToolRuleGroups(
  tools: readonly ToolDefinition[],
): NetworkRuleGroup[] {
  const toolNamesByHost = new Map<string, string[]>();
  for (const tool of tools) {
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
  tools: readonly ToolDefinition[],
  policy?: NetworkPolicy,
): string {
  const groups = getToolRuleGroups(tools);
  if (policy === "balanced") {
    const toolHosts = new Set(groups.flatMap((group) => group.hosts));
    const hosts = BALANCED_HOSTS.filter((host) => !toolHosts.has(host));
    if (hosts.length > 0) {
      groups.push({ label: "Balanced: common development services", hosts });
    }
  }
  const rules = groups
    .map(({ label, hosts }) =>
      [`  # ${label}`, ...hosts.map((host) => `  "${host}",`)].join("\n"),
    )
    .join("\n\n");
  if (policy === "balanced" || !tools.some((tool) => tool.id === "gradle"))
    return rules;
  return [
    rules,
    "",
    "  # The Gradle Wrapper may need GitHub to download distributions.",
    "  # Uncomment both hosts to allow access for all sandbox processes.",
    '  # "github.com:443",',
    '  # "release-assets.githubusercontent.com:443",',
  ].join("\n");
}

export function parseNetworkPolicy(content: string): NetworkPolicy | null {
  const value = /^# Base network policy:[ \t]*(\w+)[ \t]*\r?$/m.exec(
    content,
  )?.[1];
  return NETWORK_POLICIES.find((policy) => policy === value) ?? null;
}

export async function selectNetworkPolicy(
  initial?: NetworkPolicy,
): Promise<NetworkPolicy> {
  writeStandardOutput(
    "Allowed services can receive sandbox data. Edit allow_network in config.toml to change access.",
  );
  return selectOne({
    message: "Choose a network default:",
    default: initial ?? "balanced",
    choices: [
      {
        value: "restricted",
        name: "Restricted: Allow only hosts for selected tools. You may need to add more.",
      },
      {
        value: "balanced",
        name: "Balanced: Also allow common development services such as GitHub, GitLab and Docker.",
      },
    ],
  });
}
