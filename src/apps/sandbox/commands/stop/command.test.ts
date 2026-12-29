import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test("stop JSON previews live sessions and reports stop failures", async () => {
  await using app = await setupSandboxAppTest();
  const { id, container } = app.project.givenContainer({
    state: "running",
    sessions: [{ pid: 31 }],
  });
  const { run, input } = await contractClient(app);
  const preview = await input("stop", "stop");
  expect(preview).toMatchObject({
    default: false,
    resources: [{ id, sessions: [{ pid: 31 }] }],
  });
  expect(container.snapshot().status).toBe("running");
  app.runtime.system.fail("container.stop", new Error("denied"));
  const result = await run("stop", "--force");
  expect(result.failures).toContainEqual(
    expect.objectContaining({ resource: id, action: "stop" }),
  );
});
