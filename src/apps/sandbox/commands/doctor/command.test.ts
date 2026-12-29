import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";
import { schema } from "./schema.js";

test("doctor reports counts and stable checks", async () => {
  await using app = await setupSandboxAppTest();
  app.runtime.system.fail("resolve", new Error("offline"));
  const { run } = await contractClient(app);
  const result = schema.parse(await run("doctor"));
  expect(result.summary.errors).toBe(1);
  expect(result.checks.map((c) => c.id)).toEqual([
    "runtime",
    "configuration",
    "settings",
  ]);
});

test("doctor distinguishes memory scope", async () => {
  await using app = await setupSandboxAppTest();
  const { run } = await contractClient(app);
  const { checks } = schema.parse(await run("doctor"));
  expect(checks[0]).toMatchObject({
    memoryScope: expect.any(String),
    memoryOk: expect.any(Boolean),
  });
});
