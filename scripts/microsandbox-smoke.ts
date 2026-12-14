import "core-js/stable/disposable-stack/index.js";
import "core-js/stable/async-disposable-stack/index.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadMicrosandbox } from "../src/platform/container-runtime/microsandbox/sdk.js";
import { runWithDependencies } from "../src/platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "../src/platform/environment/index.js";

const host = readProcessEnvironment();
assert(host.variables.MSB_HOME, "Set MSB_HOME to an isolated store.");
const [first, second] = await runWithDependencies(
  [provideHostEnvironment(host)],
  () => Promise.all([loadMicrosandbox(), loadMicrosandbox()]),
);
assert.equal(first, second);
const { sdk, context, version, msbPath, libkrunfwPath } = first;
assert.equal(context.kind, "local");
console.log({ version, msbPath, libkrunfwPath });
const archive = process.argv[2];
if (archive) {
  const image = "sandbox-smoke:local";
  await sdk.Image.load(archive, { tag: image });
  const name = `sandbox-smoke-${randomUUID()}`;
  {
    await using guest = await context.sandboxes
      .builder(name)
      .image(image)
      .pullPolicy("never")
      .nestedVirt(false)
      .disableNetwork()
      .cpus(1)
      .memory(256)
      .ephemeral(true)
      .create();
    await using command = await guest.execStreamWith("/bin/sh", (options) =>
      options.args(["-c", "cat; echo error >&2; exit 37"]).stdinPipe(),
    );
    {
      await using input = await command.takeStdin();
      assert(input);
      await input.write("input\n");
    }
    const result = await command.collect();
    assert.equal(result.stdout(), "input\n");
    assert.equal(result.stderr(), "error\n");
    assert.equal(result.code, 37);
  }
  const page = await context.sandboxes.list();
  assert.equal(page.sandboxes.length, 0);
  console.log(
    "Verified piped stdin, separate output streams, status 37 and VM removal.",
  );
}
