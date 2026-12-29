import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";

test("clean JSON previews data and applies only on force, reporting mixed outcomes", async () => {
  await using app = await setupSandboxAppTest();
  app.project.givenPersistentData();
  const { id, container } = app.project.givenContainer({ state: "exited" });
  const { run, input } = await contractClient(app);
  const preview = await input("clean", "clean", "--data");
  expect(preview.resources).toContainEqual(
    expect.objectContaining({ action: "persistent-data" }),
  );
  expect(container.snapshot().status).toBe("exited");
  expect(app.project.persistentDataExists()).toBeTrue();
  app.runtime.system.fail("container.remove", new Error("denied"));
  const doc = await run("clean", "--data", "--force");
  expect(doc.failures).toContainEqual({
    action: "container",
    resource: id,
    error: "denied",
  });
  expect(doc.completed).toContainEqual(
    expect.objectContaining({ action: "persistent-data" }),
  );
  expect(app.project.persistentDataExists()).toBeFalse();
});
