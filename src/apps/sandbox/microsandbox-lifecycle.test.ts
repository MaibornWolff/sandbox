import { expect, test } from "bun:test";
import { createRuntimeExecProcess } from "#platform/container-runtime/__test__/index.js";
import type {
  SandboxExecSpec,
  SandboxInstanceDetails,
  SandboxInstanceSpec,
} from "#platform/container-runtime/index.js";
import { setupSandboxAppTest } from "./__test__/sandbox-app-test.js";

const image = {
  reference: "localhost/sandbox-msb:verified",
  digest: `sha256:${"a".repeat(64)}`,
};
const ok = { exitCode: 0, stdout: "", stderr: "" };

async function workspace(app: Awaited<ReturnType<typeof setupSandboxAppTest>>) {
  const launched: SandboxInstanceSpec[] = [];
  const sessions: SandboxExecSpec[] = [];
  const stopped: string[] = [];
  const guests = new Map<string, SandboxInstanceDetails>();
  const selection = await app.runtime.provider.resolve();
  const { instances } = selection.runtime;
  app.runtime.provider.resolve = async () => ({
    ...selection,
    imageOwnershipKey: "microsandbox:arm64:docker-podman",
    imageTransfer: {
      architecture: "arm64",
      withExclusiveAccess: (operation) => operation(),
      async findImported(candidate) {
        return candidate.digest === image.digest ? image : null;
      },
      async buildAndImport() {
        return { image, builder: "vm", sources: [] };
      },
      async removeObsolete() {
        return false;
      },
    },
  });
  instances.list = async (query) =>
    [...guests.values()].filter(
      (g) => !query?.states || query.states.includes(g.state),
    );
  instances.inspect = async (id) => guests.get(id) ?? null;
  instances.startDetached = async (spec) => {
    launched.push(spec);
    const id = `local:${launched.length}`;
    const physicalName = `sb-${launched.length}`;
    guests.set(id, {
      ...spec,
      id,
      physicalName,
      state: "running",
      startedAt: null,
    });
    return { id, physicalName };
  };
  instances.stopAndRemove = async (id) => {
    stopped.push(id);
    guests.delete(id);
  };
  instances.exec = async (id) => {
    if (!guests.has(id)) {
      throw new Error("Wrong physical ID");
    }
    return { ...ok, stdout: "ready 1\n" };
  };
  instances.followLogs = (id, request) => {
    if (!guests.has(id)) {
      throw new Error("Wrong supervisor ID");
    }
    request.onOutput(Buffer.from("initializing engines\n"));
    return {
      completion: Promise.resolve(ok),
      async stop() {},
      async [Symbol.asyncDispose]() {},
    };
  };
  instances.openExec = async (id, spec) => {
    if (!guests.has(id)) {
      throw new Error("Wrong session ID");
    }
    const relay = spec.command.some((arg) => arg.endsWith("/vsock-relay.py"));
    return createRuntimeExecProcess({
      keepOpen: true,
      result: {
        ...ok,
        stdout: relay
          ? "42345 0\n"
          : "sandbox-session-ready\nsandbox-session-control-ready\n",
      },
    });
  };
  instances.execAttached = async (id, spec) => {
    if (!guests.has(id)) {
      throw new Error("Wrong attached ID");
    }
    sessions.push(spec);
    return { ...ok, exitCode: 37 };
  };
  app.global.writeConfig(`runtime = "microsandbox"
clipboard = "disabled"
[runtimes.microsandbox]
container_engine_persist = true
`);
  app.global.writeDockerfile(
    "FROM sandbox-base:latest\nRUN sandbox-install-engines podman docker\n",
  );
  return { launched, sessions, stopped, guests, instances };
}

test("uses the verified image, approved routes and physical ID while keeping credentials and session settings out of init", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  const vm = await workspace(app);
  for (const value of ["one", "two"]) {
    app.project.writeConfig(`env = ["TOKEN=${value}"]\n`, { trusted: true });
    const result = await app.cli.run("run", "true");
    expect(result.exitCode, result.stderr).toBe(37);
    expect(vm.sessions.at(-1)?.environment?.TOKEN).toBe(value);
    expect(vm.sessions.at(-1)?.environment?.SANDBOX_SESSION_ID).toBeDefined();
  }
  expect(vm.launched).toHaveLength(1);
  const spec = vm.launched[0];
  expect(spec?.image).toEqual(image);
  expect(spec?.vm?.hostEndpoints).toHaveLength(16);
  expect(spec?.vm?.engines).toMatchObject({
    kinds: ["docker", "podman"],
    persistent: true,
  });
  expect(spec?.environment).not.toHaveProperty("TOKEN");
  expect(spec?.environment).not.toHaveProperty("SANDBOX_SESSION_ID");
  expect(spec?.environment).not.toHaveProperty("SANDBOX_HOST_BRIDGE_ENDPOINT");
  const status = await app.cli.run("status", "--json");
  expect(status.exitCode, status.stderr).toBe(0);
  expect(status.stdout).toContain("local:1");
  expect(status.stdout).toContain(spec?.name ?? "missing alias");
  expect((await app.cli.run("clean")).exitCode).toBe(0);
  expect(vm.stopped).toEqual([]);
  expect((await app.cli.run("stop", "--force")).exitCode).toBe(0);
  expect(vm.stopped).toEqual(["local:1"]);
});

test("cleans a newly failed guest and captures startup logs before retrying", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  const vm = await workspace(app);
  vm.instances.openExec = async () =>
    createRuntimeExecProcess({ result: { ...ok, exitCode: 78 } });
  const result = await app.cli.run("run", "true");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("initializing engines");
  expect(vm.stopped).toEqual(["local:1"]);
  expect(vm.guests.size).toBe(0);
  await app.cli.run("run", "true");
  expect(vm.stopped).toEqual(["local:1", "local:2"]);
});

test("rechecks the approved project after waiting for the launch lock", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  const vm = await workspace(app);
  app.project.writeConfig('env = ["TOKEN=first"]\n', { trusted: true });
  const { runtime } = await app.runtime.provider.resolve();
  let calls = 0;
  runtime.withInstanceStartup = async (operation) => {
    if (++calls === 2) {
      app.project.writeConfig('env = ["TOKEN=changed"]\n', { trusted: true });
    }
    return operation();
  };
  const result = await app.cli.run("run", "true");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Project trust or mount access changed");
  expect(vm.launched).toHaveLength(0);
});

test("clean removes dead VM rows but leaves live sessions intact", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  const vm = await workspace(app);
  const started = await app.cli.run("run", "true");
  expect(started.exitCode, started.stderr).toBe(37);
  const live = vm.guests.get("local:1");
  if (!live) {
    throw new Error("Missing VM");
  }
  vm.guests.set("local:2", { ...live, id: "local:2", state: "dead" });
  let reconciled = false;
  vm.instances.reconcileOrphans = async () => {
    reconciled = true;
  };
  const result = await app.cli.run("clean");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(vm.stopped).toEqual(["local:2"]);
  expect(reconciled).toBe(true);
  expect(vm.guests.get("local:1")).toBe(live);
});

test("keeps foreground VM init ephemeral and reports its own exit code", async () => {
  await using app = await setupSandboxAppTest({ runtime: "microsandbox" });
  const vm = await workspace(app);
  vm.instances.runAttached = async (spec) => {
    vm.launched.push(spec);
    return { ...ok, exitCode: 28 };
  };
  const result = await app.cli.run("container", "start");
  expect(result.exitCode, result.stderr).toBe(28);
  expect(vm.launched[0]).toMatchObject({
    removeOnExit: true,
    init: true,
    vm: { hostEndpoints: [] },
  });
  expect(result.stdout).not.toContain("NOT be auto-removed");
});
