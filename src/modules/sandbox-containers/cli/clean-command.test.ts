import { describe, expect, it } from "bun:test";
import { runInHostTestScope } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import {
  buildConfirmationMessage,
  shouldPromptForConfirmation,
} from "./clean-command.js";

describe("shouldPromptForConfirmation", () => {
  it("prompts only for data deletion without force", () => {
    expect(shouldPromptForConfirmation({ data: true, force: false })).toBe(
      true,
    );
    expect(shouldPromptForConfirmation({ data: true, force: true })).toBe(
      false,
    );
    expect(shouldPromptForConfirmation({ data: false })).toBe(false);
    expect(shouldPromptForConfirmation({})).toBe(false);
  });
});

describe("buildConfirmationMessage", () => {
  it.each([
    ["docker", "named volumes"],
    ["podman", "named volumes"],
    ["apple-container", "named directories"],
  ] as const)(
    "describes %s shared storage and project data",
    async (runtime, storage) => {
      const root = createTestDir("clean-confirmation");
      try {
        const { result } = await runInHostTestScope({ root }, () =>
          buildConfirmationMessage({ data: true }, runtime, root),
        );
        expect(result).toContain("containers");
        expect(result).toContain(storage);
        expect(result).toContain("only stopped Sandbox containers");
        expect(result).not.toContain("engine disks");
        expect(result).toContain("persistent data");
        expect(result).toMatch(/[/\\]sandbox[/\\][a-z0-9-]+/);
        expect(result).not.toMatch(/[/\\]sandbox[/\\]default/);
      } finally {
        cleanupTestDir(root);
      }
    },
  );

  it("mentions only containers without data deletion", async () => {
    const root = createTestDir("clean-confirmation");
    try {
      const { result } = await runInHostTestScope({ root }, () =>
        buildConfirmationMessage({ data: false, all: true }, "docker", root),
      );
      expect(result).toContain("stop running Sandbox containers");
      expect(result).not.toContain("volumes");
      expect(result).not.toContain("persistent data");
    } finally {
      cleanupTestDir(root);
    }
  });
});
