import { describe, expect, test } from "bun:test";
import { parse as parseToml } from "smol-toml";
import {
  injectPersistPaths,
  injectRuntime,
  readActiveRuntime,
} from "./config-template-writing.js";

describe("injectPersistPaths", () => {
  const nixVol = { path: "/nix", storage: "disk" as const };

  test("empty paths returns content unchanged", () => {
    const content = 'runtime = "docker"';
    expect(injectPersistPaths(content, [])).toBe(content);
  });

  test("appends persist_paths block when none exists", () => {
    const result = injectPersistPaths("", [nixVol]);
    expect(result).toContain("persist_paths = [");
    expect(result).toContain('storage = "disk"');
    expect(result).toContain('path = "/nix"');
  });

  test("injects into existing uncommented persist_paths array", () => {
    const content = 'persist_paths = [\n  { path = "~/.gradle" },\n]';
    const result = injectPersistPaths(content, [nixVol]);
    expect(result).toContain("~/.gradle");
    expect(result).toContain('storage = "disk"');
    expect((result.match(/persist_paths\s*=\s*\[/g) ?? []).length).toBe(1);
  });

  test("preserves brackets and hashes inside existing paths", () => {
    const content = 'persist_paths = [{ path = "./app[0-9]/#cache" }]';
    const result = injectPersistPaths(content, [nixVol]);
    expect(parseToml(result).persist_paths).toEqual(
      expect.arrayContaining([{ path: "./app[0-9]/#cache" }, nixVol]),
    );
  });

  test("keeps legacy storage for an existing target", () => {
    const content =
      'persist_paths = [\n  { path = "/nix", use_named_volume = "nix" },\n]';
    const result = injectPersistPaths(content, [nixVol]);
    expect(result).toBe(content);
  });

  test("does not inject into commented-out persist_paths", () => {
    const content = '# persist_paths = [\n#   { path = "~/.gradle" },\n# ]';
    const result = injectPersistPaths(content, [nixVol]);
    expect(result).toContain("persist_paths = [");
    expect(result).toContain('storage = "disk"');
  });

  test("injects multiple volumes", () => {
    const result = injectPersistPaths("", [
      nixVol,
      { path: "/data", storage: "disk", global: true },
    ]);
    expect(result).toContain('storage = "disk"');
    expect(result).toContain('path = "/data", storage = "disk", global = true');
  });
});

describe("injectRuntime", () => {
  const template =
    '# Runtime docs\n# runtime = "docker"\n\n# [runtimes.apple-container]\n';

  test("activates the commented runtime line", () => {
    expect(injectRuntime(template, "podman")).toBe(
      '# Runtime docs\nruntime = "podman"\n\n# [runtimes.apple-container]\n',
    );
  });

  test("leaves the template unchanged without a runtime", () => {
    expect(injectRuntime(template, undefined)).toBe(template);
  });

  test("prepends a runtime line when no commented line exists", () => {
    expect(injectRuntime("[runtimes]\n", "docker")).toBe(
      'runtime = "docker"\n[runtimes]\n',
    );
  });
});

describe("readActiveRuntime", () => {
  test("reads an active top-level runtime", () => {
    expect(readActiveRuntime('# x\nruntime = "podman" # local\n')).toBe(
      "podman",
    );
  });

  test("ignores commented, unknown, and table-scoped values", () => {
    expect(readActiveRuntime('# runtime = "docker"\n')).toBeUndefined();
    expect(readActiveRuntime('runtime = "foo"\n')).toBeUndefined();
    expect(readActiveRuntime('[table]\nruntime = "docker"\n')).toBeUndefined();
  });

  test("reads single-quoted values and quoted keys", () => {
    expect(readActiveRuntime("runtime = 'podman'\n")).toBe("podman");
    expect(readActiveRuntime('"runtime" = "podman"\n')).toBe("podman");
    expect(readActiveRuntime("'runtime' = 'docker'\n")).toBe("docker");
  });

  test("reads the runtime when an unrelated setting is invalid", () => {
    expect(
      readActiveRuntime('runtime = "podman"\nallowed_network = 42\n'),
    ).toBe("podman");
  });

  test("returns undefined for invalid TOML", () => {
    expect(readActiveRuntime('runtime = "podman\n')).toBeUndefined();
  });
});
