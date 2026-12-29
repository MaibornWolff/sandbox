import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { runWithConfigurationTestScope } from "./__test__/index.js";
import {
  loadTomlConfig as loadTomlConfigInScope,
  parseTomlDocument,
} from "./toml-config-loading.js";

const loadTomlConfig: typeof loadTomlConfigInScope = (...args) =>
  runWithConfigurationTestScope(() => loadTomlConfigInScope(...args));

describe("TOML configuration loading", () => {
  test("returns null for a missing optional file", () => {
    expect(loadTomlConfig("/nonexistent/path/config.toml")).toBeNull();
  });

  test("parses a valid file from a real temporary filesystem", () => {
    const root = createTestDir("toml-loading");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(file, 'runtime = "docker"\nreadonly = true\n');

    expect(loadTomlConfig(file)).toMatchObject({
      runtime: "docker",
      readonly: true,
    });
  });

  test("parses mixed arrays with strings, nested arrays, and inline tables", () => {
    const configPath = "/virtual/mixed-config.toml";
    const parsed = parseTomlDocument(
      `pattern = ['git', ['status', 'diff'], { regex = 'feature-[0-9]+' }]`,
      configPath,
    );

    expect(parsed).toEqual({
      pattern: ["git", ["status", "diff"], { regex: "feature-[0-9]+" }],
    });
  });

  test("preserves existing TOML value forms", () => {
    const parsed = parseTomlDocument(
      `# Existing Sandbox configuration value forms
name = "sandbox"
retries = 3
enabled = true
items = ["one", "two"]
metadata = { owner = "configuration", active = true }
description = """first line
second line"""

[[rules]]
name = "first"

[[rules]]
name = "second"
`,
      "/virtual/value-forms.toml",
    );

    expect(parsed).toEqual({
      name: "sandbox",
      retries: 3,
      enabled: true,
      items: ["one", "two"],
      metadata: { owner: "configuration", active: true },
      description: "first line\nsecond line",
      rules: [{ name: "first" }, { name: "second" }],
    });
  });

  test("rejects unreadable configuration paths", () => {
    const root = createTestDir("toml-read-error");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));

    expect(() => loadTomlConfig(root)).toThrow(
      `Failed to read config at ${root}`,
    );
  });

  test("rejects duplicate keys, malformed TOML, and unsupported values", () => {
    const root = createTestDir("toml-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");

    fs.writeFileSync(file, "readonly = true\nreadonly = false\n");
    expect(() => loadTomlConfig(file)).toThrow(
      `Failed to parse config at ${file}`,
    );

    fs.writeFileSync(file, "readonly = [\n");
    expect(() => loadTomlConfig(file)).toThrow(
      `Failed to parse config at ${file}`,
    );

    fs.writeFileSync(file, "readonly = 1979-05-27\n");
    expect(() => loadTomlConfig(file)).toThrow(`Invalid config at ${file}`);
    expect(() => loadTomlConfig(file)).toThrow("readonly");

    fs.writeFileSync(file, 'runtime = "invalid"\n');
    expect(() => loadTomlConfig(file)).toThrow(file);
    expect(() => loadTomlConfig(file)).toThrow("runtime");
  });

  test("rejects semantic configuration errors but permits warnings", () => {
    const root = createTestDir("toml-semantic-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(file, 'settings = [".claude/settings.json"]\n');

    expect(() => loadTomlConfig(file)).toThrow(`Invalid config at ${file}`);
    expect(() => loadTomlConfig(file)).toThrow("Invalid settings pattern");

    fs.writeFileSync(file, 'persist_paths = [{ path = "relative-path" }]\n');
    expect(loadTomlConfig(file)).toMatchObject({
      persist_paths: [{ path: "relative-path" }],
    });
  });

  test("rejects unsafe disk targets and incompatible options when loading TOML", () => {
    const root = createTestDir("toml-disk-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    for (const fields of [
      ...[
        "/",
        "~/",
        "/home/sandbox",
        "/home/sandbox/",
        "./",
        "./deps//",
        "~other",
        "relative",
        "/../etc",
        "./a/../b",
        "~/a/./b",
        "./{..,app}/deps",
        ".//etc",
        "/a:b",
        "/a\\b",
        "/a\nb",
        "~/*",
      ].map((target) => `path = ${JSON.stringify(target)}`),
      'path = "./deps", global = true',
      'path = "~/cache", default = ""',
      'path = "/nix", use_named_volume = "nix"',
    ]) {
      fs.writeFileSync(
        file,
        `persist_paths = [{ storage = "disk", ${fields} }]`,
      );
      expect(() => loadTomlConfig(file)).toThrow("Invalid config");
    }
    fs.writeFileSync(
      file,
      'persist_paths = [{ path = "/nix", storage = "bind", use_named_volume = "nix" }]',
    );
    expect(() => loadTomlConfig(file)).toThrow("use_named_volume");
    fs.writeFileSync(
      file,
      'persist_paths = [{ path = "/nix", storage = "volume" }]',
    );
    expect(() => loadTomlConfig(file)).toThrow("storage");
  });

  test("loads structured rules with recursive matcher forms and removes no data yet", () => {
    const root = createTestDir("toml-host-command-rules");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      `[[allow_host_commands]]
pattern = ["git", ["status", [{ regex = 'diff-[0-9]+' }]]]
test_match = [["git", "status"], ["git", "diff-12"]]
test_no_match = [["git", "push"]]

[[allow_host_commands]]
pattern = ["open", { repeat = [{ regex = 'https?://\\S+' }, { regex = '[^-].*\\.html?', flags = "i" }], min = 1, max = 2 }]
test_match = [["open", "REPORT.HTML", "https://example.com"]]
`,
    );

    expect(loadTomlConfig(file)?.allow_host_commands).toEqual([
      {
        pattern: ["git", ["status", [{ regex: "diff-[0-9]+" }]]],
        test_match: [
          ["git", "status"],
          ["git", "diff-12"],
        ],
        test_no_match: [["git", "push"]],
      },
      {
        pattern: [
          "open",
          {
            repeat: [
              { regex: "https?://\\S+" },
              { regex: "[^-].*\\.html?", flags: "i" },
            ],
            min: 1,
            max: 2,
          },
        ],
        test_match: [["open", "REPORT.HTML", "https://example.com"]],
      },
    ]);
  });

  test("loads argument wildcards and validates their rule examples", () => {
    const root = createTestDir("toml-host-command-wildcards");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      `[[allow_host_commands]]
pattern = ["tool", "?", "*", "done"]
test_match = [["tool", "one", "done"], ["tool", "one", "two", "three", "done"]]
test_no_match = [["tool", "done"], ["tool", "one", "two"]]
`,
    );

    expect(loadTomlConfig(file)?.allow_host_commands).toEqual([
      {
        pattern: ["tool", "?", "*", "done"],
        test_match: [
          ["tool", "one", "done"],
          ["tool", "one", "two", "three", "done"],
        ],
        test_no_match: [
          ["tool", "done"],
          ["tool", "one", "two"],
        ],
      },
    ]);
  });

  test("rejects invalid regex flags, expressions, and repetition", () => {
    const root = createTestDir("toml-host-command-invalid-matchers");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    const invalidCases = [
      [`pattern = ["tool", { regex = ".+", flags = "g" }]`, 'flag "i"'],
      [`pattern = ["tool", { regex = "(?=unsafe)" }]`, "RE2 engine"],
      [
        `pattern = ["tool", { repeat = "value", min = 2, max = 1 }]`,
        "greater than or equal to min",
      ],
      [
        `pattern = ["tool", { repeat = { repeat = "value", min = 0, max = 1 }, min = 0, max = 1 }]`,
        "nested repetition is not supported",
      ],
      [`pattern = ["tool", ["safe", "*"]]`, "top-level pattern segment"],
    ] as const;

    for (const [rule, expected] of invalidCases) {
      fs.writeFileSync(file, `[[allow_host_commands]]\n${rule}\n`);
      expect(() => loadTomlConfig(file)).toThrow(file);
      expect(() => loadTomlConfig(file)).toThrow(expected);
    }
  });

  test("reports failing rule examples with source locations and argument vectors", () => {
    const root = createTestDir("toml-host-command-test-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      `[[allow_host_commands]]
pattern = ["git", "status"]
test_match = [["git", "diff"]]
test_no_match = [["git", "status"]]
`,
    );

    expect(() => loadTomlConfig(file)).toThrow(file);
    expect(() => loadTomlConfig(file)).toThrow("test_match[1]");
    expect(() => loadTomlConfig(file)).toThrow("rule 1");
    expect(() => loadTomlConfig(file)).toThrow('["git","diff"]');
    expect(() => loadTomlConfig(file)).toThrow("test_no_match[1]");
    expect(() => loadTomlConfig(file)).toThrow('["git","status"]');
  });

  test("rejects legacy string rules with actionable migration guidance", () => {
    const root = createTestDir("toml-host-command-migration");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(file, 'allow_host_commands = ["open *"]\n');

    expect(() => loadTomlConfig(file)).toThrow(file);
    expect(() => loadTomlConfig(file)).toThrow("wildcard strings");
    expect(() => loadTomlConfig(file)).toThrow("[[allow_host_commands]]");
    expect(() => loadTomlConfig(file)).toThrow(
      'pattern = ["bun", "run", "test:e2e"]',
    );
  });

  test("loads strict Apple runtime DNS options for active and inactive sections", () => {
    const root = createTestDir("toml-runtime-options");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");

    fs.writeFileSync(
      file,
      'runtime = "apple-container"\n[runtimes.apple-container]\ndns = "host"\n',
    );
    expect(loadTomlConfig(file)).toEqual({
      runtime: "apple-container",
      runtimes: { "apple-container": { dns: "host" } },
    });

    fs.writeFileSync(
      file,
      'runtime = "docker"\n[runtimes.apple-container]\ndns = "host-ipv6"\n',
    );
    expect(loadTomlConfig(file)).toEqual({
      runtime: "docker",
      runtimes: { "apple-container": { dns: "host-ipv6" } },
    });
  });

  test("rejects unknown runtime names, keys, and Apple DNS values", () => {
    const root = createTestDir("toml-runtime-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    const invalidConfigs = [
      '[runtimes.docker]\ndns = "default"\n',
      "[runtimes.apple-container]\nunexpected = true\n",
      '[runtimes.apple-container]\ndns = "public"\n',
    ];

    for (const content of invalidConfigs) {
      fs.writeFileSync(file, content);
      expect(() => loadTomlConfig(file)).toThrow(`Invalid config at ${file}`);
    }
  });

  const startEvent = 'event = "session.start"';
  const command = 'command = ["run"]';
  const startHook = `${startEvent}\n${command}`;

  test.each<[string, string]>([
    [command, "hooks.0.event"],
    [startEvent, "hooks.0.command"],
    [`event = "project.start"\n${command}`, "hooks.0.event"],
    [`${startEvent}\ncommand = "run"`, "hooks.0.command"],
    [`${startEvent}\ncommand = []`, "hooks.0.command"],
    [`${startEvent}\ncommand = [""]`, "hooks.0.command"],
    [`${startEvent}\ncommand = ["run", 1]`, "hooks.0.command.1"],
    [
      `${startEvent}\ncommand = ["\\u0000run"]`,
      "hooks.0.command.0: Hook arguments must not contain a NUL character.",
    ],
    [
      `${startEvent}\ncommand = ["run", "before\\u0000after"]`,
      "hooks.0.command.1: Hook arguments must not contain a NUL character.",
    ],
    [`${startHook}\nwait = "true"`, "hooks.0.wait"],
    [`${startHook}\non_error = "ignore"`, "hooks.0.on_error"],
    [`${startHook}\ntimeout = 10`, "hooks.0.timeout"],
    ...["0s", "-1s", "Infinitys", "10", "1d", "9007199254740992ms"].map(
      (duration): [string, string] => [
        `${startHook}\ntimeout = "${duration}"`,
        "hooks.0.timeout",
      ],
    ),
    ...["container.stop", "session.end"].map((event): [string, string] => [
      `event = "${event}"\n${command}\non_error = "fail"`,
      "hooks.0.on_error: on_error is only allowed on start events.",
    ]),
    [`${startHook}\ntarget = "host"`, 'hooks.0: Unrecognized key: "target"'],
    [`${startHook}\nuser = "root"`, 'hooks.0: Unrecognized key: "user"'],
  ])("rejects an invalid hook: %j (%s)", (hook, issue) => {
    const root = createTestDir("toml-hook-errors");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(file, `[[hooks]]\n${hook}\n`);

    expect(() => loadTomlConfig(file)).toThrow(`Invalid config at ${file}`);
    expect(() => loadTomlConfig(file)).toThrow(issue);
  });

  test("rejects unknown top-level and nested configuration fields", () => {
    const root = createTestDir("toml-unknown-fields");
    using cleanup = new DisposableStack();
    cleanup.defer(() => cleanupTestDir(root));
    const file = path.join(root, "config.toml");
    fs.writeFileSync(file, "unexpected = true\n");
    expect(() => loadTomlConfig(file)).toThrow("unexpected");

    fs.writeFileSync(
      file,
      'persist_paths = [{ path = "~/.cache", unexpected = true }]\n',
    );
    expect(() => loadTomlConfig(file)).toThrow("unexpected");
    expect(() => loadTomlConfig(file)).toThrow("persist_paths");
  });
});
