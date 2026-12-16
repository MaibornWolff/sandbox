import { describe, expect, test } from "bun:test";
import { parseSettingsManifest } from "./settings-manifest.js";

describe("settings manifest parsing", () => {
  test("accepts empty settings and relative copy paths", () => {
    expect(parseSettingsManifest(undefined)).toEqual({ copyPaths: [] });
    expect(
      parseSettingsManifest('{"copyPaths":[".codex/config.toml"]}'),
    ).toEqual({ copyPaths: [".codex/config.toml"] });
  });

  test.each([
    "{",
    '["valid", 1]',
    '{"copyPaths":["../escape"]}',
    '{"copyPaths":["/absolute"]}',
    '{"copyPaths":[1]}',
  ])("rejects invalid manifest %s", (value) => {
    expect(() => parseSettingsManifest(value)).toThrow(
      "Invalid SANDBOX_SETTINGS",
    );
  });
});
