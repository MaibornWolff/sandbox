import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, statfsSync, statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { getProjectImageName } from "#modules/sandbox-resources/index.js";
import { generateProjectSlug } from "#shared/text/index.js";
import { writeProjectFile } from "../e2e/utils/project.js";
import { getE2eRuntime, stageVmProvider } from "../e2e/utils/runtime.js";

test.skipIf(
  process.env.SANDBOX_E2E_EXTENDED !== "1" ||
    getE2eRuntime() !== "microsandbox",
)(
  "runs simultaneous guest engines with isolated and persistent storage",
  async () => {
    const path = process.env.SANDBOX_BIN;
    assert(path, "Run bun run test:e2e:microsandbox --extended");
    const binary = await realpath(path);
    const socket = process.env.SANDBOX_TEST_ISOLATED_PODMAN_SOCKET;
    const pair = z
      .tuple([
        z.enum(["docker", "docker-rootful"]),
        z.enum(["podman", "podman-rootful"]),
      ])
      .parse((process.env.SANDBOX_TEST_ENGINES ?? "docker podman").split(" "));
    const free = () => {
      const { bavail, bsize } = statfsSync("/tmp");
      return bavail * bsize;
    };
    const baseline = free();
    const node = Bun.which("node");
    assert(node);
    if (socket !== undefined) {
      assert(
        process.platform === "linux" &&
          /^\/[^\s?#]+$/.test(socket) &&
          (await realpath(socket)) === socket &&
          statSync(socket).isSocket(),
        "Supply a dedicated disposable local Podman socket on Linux.",
      );
    }
    const root = await realpath(await mkdtemp("/tmp/sb-engines-"));
    const cwd = join(root, "project");
    const config = join(root, "config");
    const store = join(root, "msb");
    const env = {
      PATH: `${dirname(node)}:/usr/bin:/bin`,
      ...(socket ? { CONTAINER_HOST: `unix://${socket}` } : {}),
      HOME: root,
      TMPDIR: root,
      SANDBOX_CONFIG_DIR: config,
      XDG_CONFIG_HOME: join(root, "xdg"),
      XDG_DATA_HOME: join(root, "data"),
      MSB_HOME: store,
      NO_COLOR: "1",
    };

    async function cli(args: string[], expected = 0) {
      const child = Bun.spawn([binary, ...args], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: args.includes("build") ? 7_200_000 : 240_000,
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(
        code,
        expected,
        `sandbox ${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`,
      );
      return expected ? stderr : stdout;
    }

    const user = (settings: string, builder = "vm") =>
      writeFile(
        join(config, "config.toml"),
        `runtime = "microsandbox"\nclipboard = "disabled"\n[runtimes.microsandbox]\nbuilder = "${builder}"\n${settings}\n`,
      );
    const project = (settings: string) =>
      writeProjectFile(cwd, ".sandbox/config.toml", settings);

    const projectImage = getProjectImageName(generateProjectSlug(cwd));
    function expectMiss(error: string, name: string) {
      assert(
        error.includes(`No matching Microsandbox import for ${name}.`),
        error,
      );
    }
    const fixture = (file: string) =>
      readFile(join(import.meta.dir, "microsandbox", file), "utf8");
    const catalog = join(store, "volumes", "sb-runtime-v1");
    const statusSchema = z.object({
      runtime: z.literal("microsandbox"),
      containers: z.array(
        z.object({
          containerId: z.string(),
          sessions: z.array(z.object({ id: z.string() })),
        }),
      ),
    });
    async function containers() {
      return statusSchema.parse(JSON.parse(await cli(["status", "--json"])))
        .containers;
    }

    async function until(test: () => Promise<boolean>, message: string) {
      const end = Date.now() + 90_000;
      while (!(await test())) {
        assert(Date.now() < end, message);
        await Bun.sleep(250);
      }
    }

    async function idle(persistent: boolean) {
      const guests = join(store, "sandboxes");
      await until(
        async () => (await readdir(guests)).length === 0,
        "Guest storage survived shutdown",
      );
      assert.deepEqual(await containers(), []);
      const routes: string[] = [];
      for (const entry of await readdir(catalog)) {
        if (!/^sb-.*\.json$/.test(entry)) continue;
        const launch = JSON.parse(await readFile(join(catalog, entry), "utf8"));
        const endpoints = z
          .array(z.object({ socketPath: z.string() }))
          .parse(launch.vm.hostEndpoints);
        routes.push(
          ...endpoints.map((endpoint) => dirname(endpoint.socketPath)),
        );
      }
      await cli(["clean"]);
      for (const route of routes)
        assert(!existsSync(route), `Leaked host endpoint ${route}`);
      const records = await readdir(catalog, { recursive: true });
      assert.deepEqual(
        records.filter((name) =>
          /\.json$|candidate-|sb-build-|\/\d+-/.test(name),
        ),
        [],
      );
      const volumes = await readdir(join(store, "volumes"), {
        recursive: true,
      });
      const disks = volumes.filter((name) => name.endsWith("/disk.raw"));
      assert.equal(disks.length, persistent ? 1 : 0, disks.join(", "));
      if (persistent)
        assert.match(disks.join(""), /^sb-engine-[a-f0-9]+\/disk\.raw$/);
    }

    async function concurrentSessions() {
      const jobs: Promise<string>[] = [];
      const ready = async (name: string, code: number) => {
        const job = cli(
          ["--no-build", "run", "--", "sh", "session.sh", name],
          code,
        );
        jobs.push(job);
        const marker = join(cwd, `${name}.ready`);
        const end = Date.now() + 90_000;
        while (!existsSync(marker)) {
          assert(Date.now() < end, `${name} did not attach`);
          if (
            await Promise.race([
              job.then(() => true),
              Bun.sleep(250).then(() => false),
            ])
          )
            break;
        }
        return (await readFile(marker, "utf8")).trim();
      };
      const release = (name: string) =>
        writeFile(join(cwd, `${name}.release`), "");
      try {
        const first = await ready("first", 37);
        const second = await ready("second", 0);
        assert.notEqual(first, second);
        const [guest, ...others] = await containers();
        assert(guest && !others.length);
        assert.match(guest.containerId, /^local:/);
        assert.deepEqual(
          guest.sessions.map((s) => s.id).sort(),
          [first, second].sort(),
        );
        await release("first");
        await jobs[0];
        assert.deepEqual(
          (await containers()).map((vm) => vm.sessions.map((s) => s.id)),
          [[second]],
        );
        await release("second");
        await jobs[1];
        await idle(false);
        assert.deepEqual(
          (await readFile(join(cwd, "events"), "utf8")).trim().split("\n"),
          [
            "container.start:",
            `session.start:${first}`,
            `session.start:${second}`,
            `session.end:${first}`,
            `session.end:${second}`,
            "container.stop:",
          ],
        );
      } finally {
        await Promise.allSettled([
          release("first"),
          release("second"),
          ...jobs,
        ]);
      }
    }

    function engineSettings(
      docker: string,
      podman: string,
      {
        persistent = false,
        strict = false,
        nested = false,
        sudo = docker !== "docker" || podman !== "podman",
      } = {},
    ) {
      return user(
        `
guest_root = ${sudo}
nested_virtualization = ${nested}
container_engine_persist = ${persistent}
container_engine_disk = "12G"
net_strict = ${strict}`,
        socket ? "podman" : "vm",
      );
    }

    async function stageProject() {
      for (const file of [
        "session.sh",
        "identity.sh",
        "nested.sh",
        "engines.sh",
        "workload.sh",
        "compose.yaml",
        "hook.sh",
        "Dockerfile",
      ]) {
        await writeProjectFile(
          cwd,
          file === "Dockerfile" ? ".sandbox/docker/Dockerfile" : file,
          await fixture(file),
        );
      }
      await cli(["--trust", "config"]);
    }

    async function enableHooks() {
      const hooks = [
        "container.start",
        "session.start",
        "session.end",
        "container.stop",
      ]
        .map(
          (event) =>
            `[[hooks]]\nevent = "${event}"\ncommand = ["sh", "hook.sh"]\nwait = true\ntimeout = "20s"`,
        )
        .join("\n");
      await project(
        `allow_network = ["example.org"]\n[[allow_host_commands]]\npattern = ["printenv", "SANDBOX_SESSION_ID"]\n${hooks}\n`,
      );
      await cli(["--trust", "config"]);
    }

    async function verifyCommonImage(docker: string, podman: string) {
      const inspect = async (
        runtime: string,
        sudo: boolean,
        nested = false,
      ) => {
        const output = await cli([
          "--no-build",
          "run",
          "--silent",
          "--",
          "sh",
          "identity.sh",
          runtime,
          sudo ? "sudo" : "unprivileged",
          nested ? "nested" : "disabled",
        ]);
        if (nested) assert.match(output, /^nested-ok$/m);
        return z.uuid().parse(output.trim().split("\n").at(-1));
      };
      const sudo = docker !== "docker" || podman !== "podman";
      const id = await inspect("microsandbox", sudo);
      await idle(false);
      if (!sudo) {
        await engineSettings(docker, podman, { sudo: true });
        assert.equal(await inspect("microsandbox", true), id);
        await idle(false);
      }
      if (process.env.SANDBOX_TEST_NESTED === "1") {
        await engineSettings(docker, podman, { nested: true });
        assert.equal(await inspect("microsandbox", sudo, true), id);
        await idle(false);
      }
      if (socket) {
        await writeFile(
          join(config, "config.toml"),
          'runtime = "podman"\nclipboard = "disabled"',
        );
        try {
          assert.equal(await inspect("podman", false), id);
        } finally {
          await cli(["stop", "--force"]);
          const stopped = JSON.parse(await cli(["status", "--json"]));
          assert.equal(stopped.runtime, "podman");
          assert.deepEqual(stopped.containers, []);
          await engineSettings(docker, podman);
        }
        assert.equal(await inspect("microsandbox", sudo), id);
        await idle(false);
      }
      const file = join(config, "docker/Dockerfile");
      const original = await readFile(file, "utf8");
      await writeFile(
        file,
        `${original}\nRUN echo changed > /etc/pilot-change\n`,
      );
      expectMiss(await cli(["--no-build", "run", "true"], 1), projectImage);
      await writeFile(file, original);
    }

    async function live([docker, podman]: NonNullable<typeof pair>) {
      const dockerfile = await fixture("user.Dockerfile");
      await writeProjectFile(
        config,
        "docker/Dockerfile",
        dockerfile.replace("docker podman", `${docker} ${podman}`),
      );
      await engineSettings(docker, podman);
      const measure = async (label: string, task: () => Promise<unknown>) => {
        const start = performance.now();
        await task();
        console.log({
          label,
          elapsedMs: Math.round(performance.now() - start),
          filesystemGrowthBytes: baseline - free(),
        });
      };
      await measure(
        socket
          ? "cold isolated Podman build and import"
          : "cold VM build and import",
        () => cli(["build"]),
      );
      await verifyCommonImage(docker, podman);
      await engineSettings(docker, podman);
      await enableHooks();
      await measure(
        "warm image, concurrent sessions and idle shutdown",
        concurrentSessions,
      );
      const run = (...args: string[]) =>
        cli(["--no-build", "run", "--", ...args]);
      await run("bash", "engines.sh", "seed", docker, podman);
      await idle(false);
      await writeFile(
        join(root, "fail-podman"),
        '#!/bin/sh\necho "pilot Podman probe failure" >&2\nexit 125\n',
        { mode: 0o755 },
      );
      const before = await readFile(join(cwd, "events"), "utf8");
      const failure = await cli(
        [
          "--no-build",
          "--mount",
          `${root}/fail-podman:/usr/bin/podman:ro`,
          "run",
          "true",
        ],
        1,
      );
      assert.match(failure, /probe-podman/);
      assert.match(failure, /pilot Podman probe failure/);
      await idle(false);
      assert.equal(await readFile(join(cwd, "events"), "utf8"), before);
      await engineSettings(docker, podman, { persistent: true });
      await run("bash", "engines.sh", "seed", docker, podman);
      await idle(true);
      await measure("warm image and persisted engine stores", () =>
        run("bash", "engines.sh", "reuse", docker, podman),
      );
      await idle(true);
      await engineSettings(docker, podman, { strict: true });
      await run(
        "sh",
        "-ec",
        `curl -fsS --max-time 20 -w '%{certs}' -o /dev/null https://example.org/ | grep -i 'issuer:.*microsandbox CA'
# The interceptor closes a verified TLS connection on a mismatched HTTP Host.
code=0
status=$(curl -sS --max-time 20 -H 'Host: example.net' -w '%{http_code}:%{ssl_verify_result}' -o /tmp/response https://example.org/ 2>/tmp/curl-error) || code=$?
if [ "$code" = 56 ]; then
    test "$status" = 000:0 && grep -q 'unexpected eof' /tmp/curl-error
else
    test "$code" = 0 && test "$status" = 403:0 && grep -q network_policy_denied /tmp/response
fi`,
      );
      await idle(true);
      await engineSettings(docker, podman);
      const keys = await cli([
        "--no-build",
        "--allow-network",
        "github.com:22",
        "run",
        "--",
        "ssh-keyscan",
        "-T",
        "10",
        "github.com",
      ]);
      assert.match(keys, /github\.com (ssh-|ecdsa-)/);
      await idle(true);
    }

    let safeToRemove = true;
    try {
      stageVmProvider(env.XDG_DATA_HOME);
      await mkdir(store);
      await mkdir(config);
      await writeProjectFile(
        env.XDG_DATA_HOME,
        "sandbox/update-check/cache.json",
        JSON.stringify({
          checkedAt: Date.now(),
          latestVersion: "0.0.0-development",
          publicVersion: true,
        }),
      );
      await engineSettings(...pair);
      await stageProject();
      console.log({ root, binary, pair });
      safeToRemove = false;
      let lowest = baseline;
      const sample = setInterval(() => {
        lowest = Math.min(lowest, free());
      }, 250);
      try {
        await live(pair);
        safeToRemove = true;
      } finally {
        clearInterval(sample);
        console.log({
          sampledPeakGrowthBytes: baseline - lowest,
          retainedGrowthBytes: baseline - free(),
        });
        if (!safeToRemove) {
          console.error(
            `Engine test failed. Inspect the isolated store before removing ${root}`,
          );
          await cli(["stop", "--force"]);
          await cli(["clean"]);
          assert.deepEqual(await containers(), []);
        }
      }
    } finally {
      if (safeToRemove) await rm(root, { recursive: true, force: true });
    }
  },
  10_800_000,
);
