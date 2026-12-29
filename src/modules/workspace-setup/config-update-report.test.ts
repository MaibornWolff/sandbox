import { expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { applyPlan } from "./config-update-report.js";

test("a target changed after planning is preserved without losing earlier file outcomes", () => {
  const root = createTestDir("template-plan");
  try {
    const plan = ["config", "dockerfile"].map((id) => ({
      id,
      path: path.join(root, id),
      parent: realpathSync(root),
      current: null,
      replacement: "generated",
    }));
    const changed = path.join(root, "dockerfile");
    writeFileSync(changed, "new");
    expect(() => applyPlan(plan, "dockerfile", true, { toolIds: [] })).toThrow(
      "Failed to write",
    );
    expect(
      applyPlan(plan, "config,dockerfile", true, { toolIds: [] }),
    ).toMatchObject([{ action: "created" }, { action: "failed" }]);
    expect(readFileSync(changed, "utf8")).toBe("new");
  } finally {
    cleanupTestDir(root);
  }
});
