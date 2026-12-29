import { expect, test } from "bun:test";
import { updateReport } from "./update-command.js";

test("standalone updates only give manual instructions without a process manager", async () => {
  const result = await updateReport({}, true);
  expect(result).toMatchObject({
    action: "manual",
    next: expect.stringContaining("brew upgrade"),
  });
});
