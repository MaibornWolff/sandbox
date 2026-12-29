import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test("config schema reports the merge strategy for environment variables", async () => {
  await using app = await setupSandboxAppTest();
  const { run } = await contractClient(app);
  const { fields } = await run("config schema");
  expect(fields).toContainEqual(
    expect.objectContaining({ tomlName: "env", mergeStrategy: "accumulate" }),
  );
});
