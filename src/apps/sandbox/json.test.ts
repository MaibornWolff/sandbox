import { expect, test } from "bun:test";
import { z } from "zod";
import { confirmationSchema } from "#modules/configuration/index.js";
import {
  aliases,
  contractClient,
  publishedSchemas,
} from "./__test__/json-contract.js";
import { setupSandboxAppTest } from "./__test__/sandbox-app-test.js";

const projectCommands = [
  "config show",
  "network logs",
  "network allow",
  "stop",
  "clean",
  "build",
  "upgrade",
];

const commands = [
  ...projectCommands,
  "status",
  "trust",
  "version",
  "schemas",
  "config schema",
  "config update",
  "doctor",
  "init",
  "update",
];

test("discovers schemas without loading config or runtime", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig("invalid");
  app.global.writeConfig("invalid");
  const version = JSON.parse((await app.cli.run("version", "--json")).stdout);
  expect((await app.cli.run("--version")).stdout.trim()).toBe(version.version);
  const schemas = await publishedSchemas(app);
  expect(Object.keys(schemas).sort()).toEqual([...commands].sort());
  expect(Object.keys(schemas)).toEqual(version.commands);
  for (const path of version.commands) {
    const schema = JSON.parse(
      (await app.cli.run(...path.split(" "), "--json-schema")).stdout,
    );
    expect(schema.$schema).toContain("2020-12");
    expect(schema).toEqual(schemas[path]);
  }
  expect(await app.cli.run("status", "--json", "--json-schema")).toMatchObject({
    stdout: "",
    exitCode: 1,
  });
  expect(app.runtime.resolvedConfigurations()).toEqual([]);
});

test("v1 schemas accept extra fields but reject a new major version", async () => {
  await using app = await setupSandboxAppTest();
  const schemas = await publishedSchemas(app);
  for (const path of ["version", "status"]) {
    const doc = JSON.parse((await app.cli.run(path, "--json")).stdout);
    const schema = z.fromJSONSchema(schemas[path]);
    expect(schema.safeParse({ ...doc, future: true }).success).toBeTrue();
    expect(schema.safeParse({ ...doc, schemaVersion: 2 }).success).toBeFalse();
  }
});

test.each(commands)(
  "%s returns a result matching its published schema",
  async (path) => {
    await using app = await setupSandboxAppTest();
    if (path === "update") {
      app.updates.givenPackageVersion(
        "@maibornwolff/sandbox",
        (await app.cli.run("--version")).stdout.trim(),
      );
    }
    const { run } = await contractClient(app);
    if (path === "init") await run(path, "--project", "--tools", "node");
    else await run(path);
  },
);

test("native review, explicit approval and retry share one trust contract", async () => {
  await using app = await setupSandboxAppTest({ interactive: true });
  const { run, input } = await contractClient(app);
  app.project.writeConfig(
    'readonly=true\nallow_network=["example.org"]\nenv=["TOKEN=hidden"]\n[[hooks]]\nevent="session.start"\ncommand=["sh","-c","hidden"]',
  );
  const review = confirmationSchema.parse(
    await input("trust", "project-trust"),
  );
  for (const path of projectCommands)
    expect(await input(path, "project-trust"), path).toEqual(review);
  expect(app.runtime.resolvedConfigurations()).toEqual([]);
  expect(app.workspace.configFileExists("trusted-projects.json")).toBeFalse();
  expect(app.tui.output()).not.toContain("Trust this project config?");
  expect((await run("trust", "--approve", review.hash)).reason).toBe(
    "approved",
  );
  expect(await run("config")).toMatchObject({ config: { readonly: true } });
  expect((await run("trust")).reason).toBe("trusted");
});

test("aliases advertise JSON support and return the canonical schema", async () => {
  await using app = await setupSandboxAppTest();
  const { run } = await contractClient(app);
  const { capabilities } = await run("version");
  for (const [alias, path] of Object.entries(aliases)) {
    expect(await run(alias)).toEqual(await run(path));
    expect(capabilities).toMatchObject({ [alias]: "json" });
    expect(await app.cli.run(...alias.split(" "), "--json-schema")).toEqual(
      await app.cli.run(...path.split(" "), "--json-schema"),
    );
  }
});

test("a JSON project operation does not consent through the environment", async () => {
  await using app = await setupSandboxAppTest({
    variables: { SANDBOX_TRUST_ALL: "1" },
  });
  app.project.writeConfig("readonly=true");
  expect(await app.cli.run("config", "--json")).toEqual(
    await app.cli.run("trust", "--json"),
  );
  expect(app.workspace.configFileExists("trusted-projects.json")).toBeFalse();
});

test("redaction includes diagnostics for missing environment expansions", async () => {
  await using app = await setupSandboxAppTest();
  app.global.writeConfig('env=["TOKEN=secret-$UNDEFINED"]');
  const result = await app.cli.run("--verbose", "config", "--json");
  expect(result.exitCode).toBe(0);
  expect(result.stderr + result.stdout).not.toContain("secret-");
});

test("config and logs request the exact project review before runtime resolution", async () => {
  await using app = await setupSandboxAppTest();
  app.project.writeConfig("full_network=true");
  const review = await app.cli.run("trust", "--json");
  for (const args of [["config"], ["network", "l"]])
    expect(await app.cli.run(...args, "--json")).toEqual(review);
  expect(app.runtime.resolvedConfigurations()).toEqual([]);
});
