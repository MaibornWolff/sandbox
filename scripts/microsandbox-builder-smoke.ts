import "core-js/stable/disposable-stack/index.js";
import "core-js/stable/async-disposable-stack/index.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createSystemClock, provideClock } from "#platform/clock/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "#platform/environment/index.js";
import { createLogger, provideLogger } from "#platform/logging/index.js";
import {
  createNodeProcessManager,
  provideProcessManager,
} from "#platform/process/index.js";
import {
  createProcessTerminal,
  provideTerminal,
  readProcessTerminalStreams,
} from "#platform/terminal/index.js";
import { createMicrosandboxImages } from "../src/platform/container-runtime/microsandbox/images.js";
import { loadMicrosandbox } from "../src/platform/container-runtime/microsandbox/sdk.js";
import { DEFAULT_CONTAINER_RUNTIME_OPTIONS } from "../src/platform/container-runtime/runtime-options.js";
import type { SandboxImageBuildRequest } from "../src/platform/container-runtime/sandbox-contract.js";

const host = readProcessEnvironment();
const home = host.variables.MSB_HOME;
const rootfs = process.argv[2];
assert(
  home && path.isAbsolute(home) && rootfs,
  "Set MSB_HOME to an empty isolated store and supply a verified Alpine minirootfs tar.gz for this architecture.",
);
assert.deepEqual(await readdir(home), []);
const dir = await mkdtemp(path.join(home, "context-"));
await using cleanup = new AsyncDisposableStack();
cleanup.defer(() => rm(dir, { recursive: true }));
await copyFile(rootfs, path.join(dir, "rootfs.tar.gz"));
const environment = {
  ...host,
  variables: { ...host.variables, TEST_SECRET: randomUUID() },
};
const clock = createSystemClock();
const terminal = createProcessTerminal({
  signal: new AbortController().signal,
  streams: readProcessTerminalStreams(),
});
const logger = createLogger(clock, console.error, { verbose: true });
await using manager = createNodeProcessManager({
  environment,
  clock,
  terminal,
  logger,
});
async function layer(
  i: number,
  tag: string,
  content: string,
): Promise<SandboxImageBuildRequest> {
  const dockerfilePath = path.join(dir, `Dockerfile${i}`);
  await writeFile(dockerfilePath, content);
  return {
    contextDirectory: dir,
    dockerfilePath,
    tag,
    buildArguments: {},
    labels: { "dockerfile.hash": String(i), "sandbox.managed": "true" },
    secrets:
      i === 2 ? [{ id: "probe", environmentVariable: "TEST_SECRET" }] : [],
    cachePolicy: "use",
    output: "interactive",
  };
}
await runWithDependencies(
  [
    provideHostEnvironment(environment),
    provideClock(clock),
    provideTerminal(terminal),
    provideProcessManager(manager),
    provideLogger(logger),
  ],
  async () => {
    const { context } = await loadMicrosandbox();
    const { imageTransfer } = createMicrosandboxImages(
      async () => {
        throw new Error("Unexpected host engine call.");
      },
      {
        ...DEFAULT_CONTAINER_RUNTIME_OPTIONS.microsandbox,
        builder: "vm",
        cpus: 1,
        memoryBytes: 768 * 1024 ** 2,
        rootDiskBytes: 256 * 1024 ** 2,
        containerEngineDiskBytes: 768 * 1024 ** 2,
      },
    );
    assert(imageTransfer);
    const layers = [
      await layer(
        1,
        "probe-base:latest",
        "FROM scratch\nADD rootfs.tar.gz /\n",
      ),
      await layer(
        2,
        "localhost/probe-final:latest",
        `FROM probe-base:latest AS first
RUN --mount=type=secret,id=probe,required=true test -s /run/secrets/probe && echo ok >/marker
FROM probe-base:latest
COPY --from=first /marker /marker
`,
      ),
    ];
    const result = await imageTransfer.buildAndImport(layers);
    assert.equal(result.builder, "vm");
    assert.deepEqual((await context.sandboxes.list()).sandboxes, []);
    assert.deepEqual(
      await imageTransfer.findImported(result.image, "2"),
      result.image,
    );
    {
      await using vm = await context.sandboxes
        .builder("builder-proof")
        .image(result.image.reference)
        .pullPolicy("never")
        .nestedVirt(false)
        .disableNetwork()
        .cpus(1)
        .memory(256)
        .rootDisk(256)
        .ephemeral(true)
        .create();
      const status = await vm.execWith("/bin/sh", (b) =>
        b.args([
          "-ec",
          "test ! -e /run/secrets/probe; test ! -e /var/run/docker.sock; cat /marker",
        ]),
      );
      assert.equal(status.stdout().trim(), "ok");
      assert.equal(status.code, 0);
    }
    assert.deepEqual((await context.sandboxes.list()).sandboxes, []);
    console.log(
      "Verified multistage VM build, warm lookup, offline boot and VM removal.",
    );
  },
);
