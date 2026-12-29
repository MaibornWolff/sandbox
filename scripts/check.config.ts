const groups = {
  global: [
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig*.json",
    ".gitignore",
    "scripts/check.ts",
    "scripts/check.config.ts",
    "scripts/check-cache.ts",
    "scripts/check-execution.ts",
  ],
  source: ["src/**"],
  sourceTests: ["src/**/*.test.ts", "src/**/__test__/**"],
  tests: ["tests/**"],
  scripts: ["scripts/**", "architecture.ts"],
  runtime: ["bin/**", "docker/**", "templates/**", "docs/**", "README.md"],
  lint: ["biome.json", ".editorconfig"],
  knip: ["knip.json"],
  project: [
    ".agents/skills/**",
    ".claude/**",
    ".codex/**",
    ".pi/**",
    ".github/**",
    ".husky/**",
    "contributing/**",
    "media/**",
    "renovate.json",
    "AGENTS.md",
    "CLAUDE.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "CODE_OF_CONDUCT.md",
    "SECURITY.md",
    "SUPPORT.md",
    "LICENSE",
  ],
};

export type Group = keyof typeof groups;

const patterns = Object.entries(groups).map(([name, globs]) => ({
  name: name as Group,
  patterns: globs.map((pattern) => new Bun.Glob(pattern)),
}));

export function classify(file: string) {
  const matches = patterns
    .filter((group) => group.patterns.some((pattern) => pattern.match(file)))
    .map((group) => group.name);
  return matches.includes("sourceTests")
    ? matches.filter((group) => group !== "source")
    : matches;
}

const types = ["source", "sourceTests", "scripts", "tests"] as const;

const build = ["source", "scripts", "runtime"] as const;

export const checks = {
  typecheck: types,
  lint: Object.keys(groups) as Group[],
  build,
  architecture: [...types, "runtime"],
  deprecations: types,
  spacing: types,
  test: [...build, "sourceTests", "tests"],
  "test:scripts": build,
  knip: [...build, "knip", "tests", "sourceTests"],
  cpd: ["source"],
} as const satisfies Record<string, readonly Group[]>;

export type Step = keyof typeof checks;

export const stages: Step[][] = [
  ["typecheck"],
  ["lint"],
  ["build"],
  ["test", "test:scripts", "architecture", "deprecations", "spacing"],
  ["knip", "cpd"],
];

export function selectedChecks(filters: string[]) {
  const selected = new Set<Step>();
  for (const name of filters.length ? filters : Object.keys(checks)) {
    if (name === "tests") selected.add("test").add("test:scripts");
    else if (Object.hasOwn(checks, name)) selected.add(name as Step);
    else
      throw new Error(
        `Unknown check: ${name}. Choose ${Object.keys(checks).join(", ")} or tests.`,
      );
  }
  if (selected.has("test") || selected.has("test:scripts"))
    selected.add("build");
  return selected;
}
