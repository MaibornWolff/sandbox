import { describe, expect, it } from "bun:test";
import { parse } from "smol-toml";
import { planSupplement } from "./supplement.js";

const tools = ["composer"];

const cache = "/home/sandbox/.cache/composer";

function plan(existing: string, project = true) {
  const result = planSupplement(existing, tools, project);
  if (!result) throw new Error("Expected a safe supplement");
  return result;
}

describe("planSupplement", () => {
  it("keeps inline arrays, manual settings and comments out of the preview", () => {
    const existing = [
      "# keep me",
      'allow_network = ["internal.example", "repo.packagist.org"] # custom',
      'persist_paths = [{ path = "~/notes]" }] # personal',
      "[env]",
      'TOKEN = "private"',
    ].join("\r\n");
    const { content, additions } = plan(existing);
    expect(content).toContain("# keep me\r\n");
    expect(content).toContain(
      '"internal.example", "repo.packagist.org"] # custom',
    );
    expect(content).toContain('{ path = "~/notes]" }] # personal');
    expect(parse(content).env).toEqual({ TOKEN: "private" });
    expect(additions).not.toContain("private");
    expect(additions).not.toContain("internal.example");
    expect(additions).not.toContain("repo.packagist.org");
    expect(parse(additions).allow_network).toContain("getcomposer.org");
    expect(parse(additions).persist_paths).toEqual([
      { path: cache, storage: "disk" },
    ]);
    expect(plan(content)).toEqual({ content, additions: "" });
  });

  it("places missing fields at the root and only adds project storage in projects", () => {
    const existing = '[env]\nNAME = "unchanged"';
    const user = parse(plan(existing, false).content);
    expect(user.allow_network).toContain("repo.packagist.org");
    expect(user.persist_paths).toBeUndefined();
    expect(parse(plan(existing).content)).toEqual({
      ...user,
      persist_paths: [{ path: cache, storage: "disk" }],
    });
  });

  it("does not count commented rules or replace a customized storage choice", () => {
    const existing = `allow_network = [\n  # "repo.packagist.org",\n]\npersist_paths = [{path = "${cache}", storage = "bind"}]`;
    const { content, additions } = plan(existing);
    expect(content).toContain('# "repo.packagist.org",');
    expect(parse(additions).allow_network).toContain("repo.packagist.org");
    expect(parse(additions).persist_paths).toBeUndefined();
    expect(parse(content).persist_paths).toEqual([
      { path: cache, storage: "bind" },
    ]);
  });

  it("adds only selected agent state and preserves custom storage", () => {
    const existing = 'persist_paths = [{path = "~/.claude", storage = "disk"}]';
    const result = planSupplement(existing, ["claude"], false);
    if (!result) throw new Error("Expected a safe supplement");
    expect(parse(result.content).persist_paths).toEqual([
      { path: "~/.claude.json", global: true, default: "{}" },
      { path: "~/.claude/.credentials.json", global: true, default: "{}" },
      { path: "~/.claude", storage: "disk" },
    ]);
    expect(planSupplement(result.content, ["claude"], false)?.additions).toBe(
      "",
    );
  });

  it.each([
    "allow_network = [",
    "allow_network = [1]",
    "persist_paths = [{}]",
    'note = """\nallow_network = []\n"""\nallow_network = []',
  ])("declines unsafe edits to %s", (existing) => {
    expect(planSupplement(existing, tools, true)).toBeNull();
  });
});
