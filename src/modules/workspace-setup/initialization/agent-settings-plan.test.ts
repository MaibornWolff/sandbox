import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { runInHostTestScope } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { planAgentSettings } from "./agent-settings-plan.js";

function write(file: string, value: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

describe("explicit agent settings", () => {
  let root: string;
  let home: string;
  let settings: string;
  const claude = ".claude/settings.json";
  const pi = ".pi/agent/themes/test.json";
  beforeEach(() => {
    root = createTestDir("agent-settings");
    home = path.join(root, "home");
    settings = path.join(root, "config/settings");
  });
  afterEach(() => cleanupTestDir(root));

  it("reviews and applies only explicit copies and permission changes without output", async () => {
    write(path.join(home, claude), '{"theme":"dark"}');
    write(path.join(home, pi), "theme");
    write(path.join(home, ".pi/agent/node_modules/excluded"), "excluded");
    write(path.join(home, ".codex/config.toml"), 'model = "private"');
    const { stdout } = await runInHostTestScope({ root }, () => {
      const plan = planAgentSettings(["claude", "pi", "codex"], {
        copySettings: ["claude", "pi"],
        skipPermissions: ["claude", "codex"],
      });
      expect(plan.actions).toEqual([
        { id: "claude", copy: true, skipPermissions: true, overwrite: false },
        { id: "pi", copy: true, skipPermissions: false, overwrite: false },
        { id: "codex", copy: false, skipPermissions: true, overwrite: false },
      ]);
      expect(fs.existsSync(settings)).toBe(false);
      plan.apply();
    });
    expect(stdout).toBe("");
    expect(
      JSON.parse(fs.readFileSync(path.join(settings, claude), "utf8")),
    ).toEqual({
      theme: "dark",
      permissions: { defaultMode: "bypassPermissions" },
    });
    expect(fs.readFileSync(path.join(settings, pi), "utf8")).toBe("theme");
    expect(fs.existsSync(path.join(settings, ".pi/agent/node_modules"))).toBe(
      false,
    );
    const codex = fs.readFileSync(
      path.join(settings, ".codex/config.toml"),
      "utf8",
    );
    expect(codex).toContain('approval_policy = "never"');
    expect(codex).not.toContain("private");
    expect(fs.existsSync(path.join(settings, ".gitignore"))).toBe(true);
  });

  it("requires overwrite consent and preserves unrelated sandbox settings", async () => {
    const file = path.join(settings, claude);
    write(file, '{"permissions":{"allow":["Read"]}}');
    await runInHostTestScope({ root }, () => {
      const options = { skipPermissions: ["claude"] };
      expect(() => planAgentSettings(["claude"], options)).toThrow(
        "--overwrite-settings",
      );
      const plan = planAgentSettings(["claude"], {
        ...options,
        overwriteSettings: true,
      });
      expect(plan.actions[0]?.overwrite).toBe(true);
      plan.apply();
    });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).permissions).toEqual({
      allow: ["Read"],
      defaultMode: "bypassPermissions",
    });
  });

  it("rejects unsupported, unselected, missing and malformed settings before writing", async () => {
    write(path.join(home, claude), '{"permissions":[]}');
    await runInHostTestScope({ root }, () => {
      const tools = ["claude", "opencode", "pi"];
      expect(() =>
        planAgentSettings(tools, { skipPermissions: ["codex"] }),
      ).toThrow("Select codex");
      expect(() =>
        planAgentSettings(tools, { copySettings: ["invalid"] }),
      ).toThrow("invalid");
      expect(() =>
        planAgentSettings(tools, { skipPermissions: ["opencode"] }),
      ).toThrow("does not support");
      expect(() => planAgentSettings(tools, { copySettings: ["pi"] })).toThrow(
        "No host settings",
      );
      expect(() =>
        planAgentSettings(tools, {
          copySettings: ["claude"],
          skipPermissions: ["claude"],
        }),
      ).toThrow("Cannot enable");
    });
    expect(fs.existsSync(settings)).toBe(false);
  });

  it("binds overwrite consent even before targets exist", async () => {
    await runInHostTestScope({ root }, () => {
      const skipPermissions = ["pi"];
      const first = planAgentSettings(["pi"], { skipPermissions });
      const second = planAgentSettings(["pi"], {
        skipPermissions,
        overwriteSettings: true,
      });
      expect(first.fingerprint).not.toBe(second.fingerprint);
    });
  });

  it("keeps settings content out of parse errors", async () => {
    write(path.join(home, claude), "secret-token");
    await runInHostTestScope({ root }, () => {
      const plan = () =>
        planAgentSettings(["claude"], {
          copySettings: ["claude"],
          skipPermissions: ["claude"],
        });
      expect(plan).toThrow("Check the settings file format");
      expect(plan).not.toThrow("secret-token");
    });
  });

  it("rejects changed nested sources and targets before any writes", async () => {
    write(path.join(home, pi), "theme");
    write(path.join(settings, pi), "old");
    await runInHostTestScope({ root }, () => {
      const review = () =>
        planAgentSettings(["pi", "codex"], {
          copySettings: ["pi"],
          skipPermissions: ["codex"],
          overwriteSettings: true,
        });
      const first = review();
      write(path.join(home, pi), "changed theme");
      expect(first.apply).toThrow("changed since review");
      const second = review();
      write(path.join(settings, pi), "new theme");
      expect(second.apply).toThrow("changed since review");
    });
    expect(fs.existsSync(path.join(settings, ".gitignore"))).toBe(false);
    expect(fs.readFileSync(path.join(settings, pi), "utf8")).toBe("new theme");
  });

  it("refuses symlink destinations even with overwrite consent", async () => {
    write(path.join(home, claude), "{}");
    fs.mkdirSync(settings, { recursive: true });
    fs.symlinkSync(
      path.join(home, ".claude"),
      path.join(settings, ".claude"),
      "junction",
    );
    await runInHostTestScope({ root }, () => {
      expect(() =>
        planAgentSettings(["claude"], {
          copySettings: ["claude"],
          skipPermissions: ["claude"],
          overwriteSettings: true,
        }),
      ).toThrow("symbolic-link");
    });
  });
});
