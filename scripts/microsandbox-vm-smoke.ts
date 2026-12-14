import "core-js/stable/disposable-stack/index.js";
import "core-js/stable/async-disposable-stack/index.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createSystemClock, provideClock } from "#platform/clock/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  provideHostEnvironment,
  readProcessEnvironment,
} from "#platform/environment/index.js";
import { loadMicrosandbox } from "../src/platform/container-runtime/microsandbox/sdk.js";
import { createMicrosandboxRuntime } from "../src/platform/container-runtime/microsandbox/service.js";
import { DEFAULT_CONTAINER_RUNTIME_OPTIONS } from "../src/platform/container-runtime/runtime-options.js";

const host = readProcessEnvironment();
const archive = process.argv[2];
const home = host.variables.MSB_HOME;
assert(
  archive && home && path.isAbsolute(home),
  "Set MSB_HOME to an empty isolated directory and supply a verified local Alpine Docker archive.",
);
assert.deepEqual(await readdir(home), []);
const fixture = path.join(await realpath(home), "fixture");
const size = 256 * 1024 ** 2;
const clock = createSystemClock();
await runWithDependencies(
  [provideHostEnvironment(host), provideClock(clock)],
  async () => {
    const { sdk, context } = await loadMicrosandbox();
    const runtime = createMicrosandboxRuntime(
      async (cmd, args) =>
        (await promisify(execFile)(cmd, [...(args ?? [])])).stdout,
      DEFAULT_CONTAINER_RUNTIME_OPTIONS.microsandbox,
    );
    await runtime.ensureHostReady();
    const reference = `localhost/sandbox-msb:${randomUUID()}`;
    await sdk.Image.load(archive, { tag: reference });
    const digest = (await sdk.Image.get(reference)).manifestDigest;
    assert(digest);
    const tool = "/usr/local/bin/sandbox-container-tools";
    const script = `#!/bin/sh
trap 'exit 0' TERM INT
echo supervisor "$@"
for n in $(seq 1 30); do sleep 1; done
`;
    await writeFile(fixture, script, { flag: "wx", mode: 0o755 });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => unlink(fixture));
    const { instances } = runtime;
    const spec = {
      name: "smoke",
      image: { reference, digest },
      labels: { "sandbox.project": "smoke" },
      environment: {},
      mounts: [
        {
          type: "workspace",
          sourcePath: fixture,
          targetPath: tool,
          readOnly: true,
        },
      ],
      ports: [],
      init: true,
      removeOnExit: true,
      security: { capabilities: [], nestedContainerRuntime: false },
      resources: {},
      vm: {
        cpus: 1,
        memoryBytes: size,
        rootDiskBytes: size,
        guestRoot: false,
        nestedVirtualization: false,
        engines: {
          kinds: ["podman", "docker"],
          persistent: false,
          diskBytes: size,
        },
        network: { mode: "dns-sni", dnsRebindProtection: false, allow: [] },
        hostEndpoints: [],
      },
    } as const;
    const { id } = await instances.startDetached(spec);
    cleanup.defer(() => instances.remove(id, { force: true }));
    const active = (await instances.inspect(id))?.vm;
    assert.equal(active?.nestedVirtualization, false);
    assert.deepEqual(active.engines.kinds, ["docker", "podman"]);
    await assert.rejects(instances.startDetached(spec), /already in use/);
    const result = await instances.exec(id, {
      command: [
        "/bin/sh",
        "-c",
        `test ! -e /dev/kvm && ! echo bad > ${tool} && grep -q ' /var/lib/sandbox-engine ext4 ' /proc/mounts || exit 1; printf 'GET / HTTP/1.1\\r\\nHost: 1.1.1.1\\r\\nConnection: close\\r\\n\\r\\n' | nc -w 2 1.1.1.1 80; exit 37`,
      ],
      user: "root",
    });
    assert.equal(result.exitCode, 37);
    assert.match(result.stderr, /Read-only file system/);
    assert.match(result.stdout, /network_policy_denied/);
    {
      await using child = await instances.openExec(id, {
        command: ["/bin/sh", "-c", "pwd; id -u >&2; exit 19"],
        workingDirectory: "/tmp",
        user: "nobody",
      });
      assert.equal((await child.completion).exitCode, 19);
      assert.equal((await Array.fromAsync(child.stdout)).join(""), "/tmp\n");
      assert.equal((await Array.fromAsync(child.stderr)).join(""), "65534\n");
    }
    assert.equal(
      await instances.readLogs(id),
      "supervisor microsandbox-entrypoint docker-podman\n",
    );
    await instances.signal(id, "SIGTERM");
    const deadline = clock.now() + 5000;
    while ((await context.sandboxes.list()).sandboxes.length) {
      assert(clock.now() < deadline, "VM survived init exit");
      await clock.sleep(100);
    }
    assert.equal(await instances.inspect(id), null);
    console.log(
      "Verified VM identity, policy denial, read-only file, ext4 disk, exec streams, supervisor log, SIGTERM and ephemeral deletion.",
    );
  },
);
