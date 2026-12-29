import { expect, test } from "bun:test";
import { contractClient } from "../../__test__/json-contract.js";
import { givenLayeredProject } from "../../__test__/layered-project.js";
import { setupSandboxAppTest } from "../../__test__/sandbox-app-test.js";
import { schema } from "./schema.js";

test("JSON build distinguishes cached execution and upgrade, preserving failures", async () => {
  await using app = await setupSandboxAppTest({
    variables: { SANDBOX_HOST_UID: "1000", SANDBOX_HOST_GID: "1001" },
  });
  await givenLayeredProject(app);
  const { run } = await contractClient(app);
  expect(schema.parse(await run("build")).layers[0]).toMatchObject({
    built: true,
    cache: true,
  });
  expect(schema.parse(await run("build", "--user")).layers[0]).toMatchObject({
    built: false,
    selected: false,
  });
  expect(
    schema.parse(await run("upgrade", "--project")).layers[2],
  ).toMatchObject({
    cache: false,
    selected: true,
    built: true,
  });
  app.runtime.images.givenNextBuild({
    error: Object.assign(new Error("builder failed"), { exitCode: 73 }),
  });
  expect(await app.cli.run("build", "--json", "--no-cache")).toMatchObject({
    exitCode: 73,
    stdout: "",
  });
});
