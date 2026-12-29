import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { createClipboardCapabilityFactory } from "#modules/clipboard/index.js";
import {
  HOST_BRIDGE_CERTIFICATE_VARIABLE,
  HOST_BRIDGE_TOKEN_VARIABLE,
} from "#modules/host-bridge/__test__/index.js";
import {
  createHostBridgeService,
  HOST_BRIDGE_ENDPOINT_VARIABLE,
  openHostBridgeConnection,
  provideHostBridgeService,
} from "#modules/host-bridge/index.js";
import { createHostCommandCapability } from "#modules/host-command-escape/index.js";
import { createRuntimeExecProcess } from "#platform/container-runtime/__test__/index.js";
import type {
  SandboxExecSpec,
  SandboxInstanceDetails,
} from "#platform/container-runtime/index.js";
import { runWithDependencies } from "#platform/dependency-injection/index.js";
import {
  createNodeWebSocketService,
  provideWebSocketService,
} from "#platform/websocket/index.js";
import { runInHostTestScope } from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import { createHostEndpoints, startVmSession } from "./session-control.js";

const containerId = "local:7";

function instance() {
  const hostEndpoints = createHostEndpoints();
  const details: SandboxInstanceDetails = {
    id: containerId,
    state: "running",
    image: { digest: "test", reference: "test" },
    mounts: [],
    startedAt: null,
    name: "test",
    labels: {},
    vm: {
      hostEndpoints,
      network: { mode: "dns-sni", dnsRebindProtection: false, allow: [] },
      cpus: 1,
      memoryBytes: 1,
      rootDiskBytes: 1,
      bindMountQuotaBytes: 1024 ** 3,
      guestRoot: false,
      nestedVirtualization: false,
      engines: { kinds: [], diskBytes: 1, persistent: false },
    },
  };
  return { hostEndpoints, inspect: async () => details };
}

// The host has no AF_VSOCK. Replace only the dial syscall and keep the guest relay and TLS real.
const relayTest = `import asyncio, runpy, socket, sys
module=runpy.run_path(sys.argv[1])
def dial(port):
    s=socket.socket(socket.AF_UNIX)
    s.connect(sys.argv[2])
    return s
module['main'].__globals__['connect_host']=dial
asyncio.run(module['main'](int(sys.argv[3])))`;

function vm() {
  const { hostEndpoints, inspect } = instance();
  const launches: SandboxExecSpec[] = [];
  const children: ReturnType<typeof spawn>[] = [];
  return {
    inspect,
    hostEndpoints,
    children,
    launches,
    async openExec(id: string, spec: SandboxExecSpec) {
      expect(id).toBe(containerId);
      expect(spec.user).toBe("sandbox");
      const port = spec.command.at(-1) ?? "";
      const route = hostEndpoints.find((r) => r.guestPort === Number(port));
      if (!route) {
        throw new Error("Unknown route");
      }
      const script = spec.command
        .at(-2)
        ?.replace(
          "/opt/sandbox-cli/src/",
          fileURLToPath(new URL("../../../", import.meta.url)),
        );
      if (!script) {
        throw new Error("Missing relay");
      }
      const child = spawn(
        "python3",
        ["-I", "-S", "-u", "-c", relayTest, script, route.socketPath, port],
        { env: { PATH: process.env.PATH, ...spec.environment }, stdio: "pipe" },
      );
      children.push(child);
      launches.push(spec);
      const completion = once(child, "close").then(([code]) => ({
        exitCode: Number(code),
      }));
      return {
        completion,
        stdout: child.stdout,
        stderr: child.stderr,
        async [Symbol.asyncDispose]() {
          child.stdin.end();
          await completion;
        },
      };
    },
  };
}

function services<T>(run: () => Promise<T>) {
  const sockets = createNodeWebSocketService();
  return runWithDependencies(
    [
      provideWebSocketService(sockets),
      provideHostBridgeService(createHostBridgeService(sockets)),
    ],
    run,
  );
}

test("keeps pinned command and clipboard sessions independent across loss and slot reuse", async () => {
  const root = createTestDir("vm-services");
  using cleanup = new DisposableStack();
  cleanup.defer(() => cleanupTestDir(root));
  const containers = vm();
  const { stderr, result } = await runInHostTestScope(
    { root, verbose: true },
    ({ processes }) =>
      services(async () => {
        await using command = await createHostCommandCapability({
          runtime: "microsandbox",
          sessionId: "second",
          hostProjectRoot: root,
          containerProjectRoot: "/workspace",
          commandRules: [["tool", "safe"]],
        });
        command.setContainerName(containerId);
        await using clipboard = createClipboardCapabilityFactory({
          async discover() {
            throw new Error("private clipboard error");
          },
          async read() {
            return Buffer.from("hello");
          },
          async publish() {},
          async [Symbol.asyncDispose]() {},
        }).create();
        await using first = await startVmSession({
          containers,
          containerId,
          capabilities: [],
        });
        await using second = await startVmSession({
          containers,
          containerId,
          capabilities: [command, ...clipboard.capabilities],
        });
        const env = second.clientEnvironment;
        expect(env.CLAUDE_CODE_SSE_PORT).toBeUndefined();
        const connect = (
          environment: Readonly<Record<string, string>>,
          capability = "host-command",
        ) => openHostBridgeConnection({ environment, capability });
        await expect(
          connect(first.clientEnvironment, "clipboard-read"),
        ).rejects.toThrow();
        for (const key of [
          HOST_BRIDGE_TOKEN_VARIABLE,
          HOST_BRIDGE_CERTIFICATE_VARIABLE,
        ]) {
          await expect(
            connect({ ...env, [key]: first.clientEnvironment[key] ?? "" }),
          ).rejects.toThrow();
        }
        await using active = await connect(env);
        await first[Symbol.asyncDispose]();
        expect(containers.children[0]?.exitCode).toBe(0);
        const child = processes.expectStart({ match: { command: "tool" } });
        await active.sendText(
          JSON.stringify({
            type: "execute",
            argv: ["tool", "safe"],
            cwd: "/workspace",
          }),
        );
        await child.waitForStart();
        child.exit({ exitCode: 0 });
        const messages = await Array.fromAsync(active.messages);
        expect(messages.at(-1)?.data).toBe('{"type":"exit","exitCode":0}');
        await using denied = await connect(env);
        await denied.sendText(
          JSON.stringify({
            type: "execute",
            argv: ["tool", "other"],
            cwd: "/workspace",
          }),
        );
        expect((await Array.fromAsync(denied.messages)).at(-1)?.data).toBe(
          '{"type":"exit","exitCode":126}',
        );
        expect(processes.requests).toHaveLength(1);
        await using third = await startVmSession({
          containers,
          containerId,
          capabilities: clipboard.capabilities,
        });
        expect(containers.launches[0]?.command).toEqual(
          containers.launches[2]?.command,
        );
        await expect(
          connect(
            {
              ...third.clientEnvironment,
              [HOST_BRIDGE_TOKEN_VARIABLE]:
                first.clientEnvironment[HOST_BRIDGE_TOKEN_VARIABLE] ?? "",
            },
            "clipboard-read",
          ),
        ).rejects.toThrow();
        await using failed = await connect(env, "clipboard-read");
        await failed.sendText('{"type":"discover","id":1}');
        expect((await Array.fromAsync(failed.messages))[0]?.data).toBe(
          '{"type":"error","code":"transfer-failed"}',
        );
        await using probe = await connect(env, "clipboard-write");
        await probe.sendText('{"type":"probe","id":2}');
        expect((await Array.fromAsync(probe.messages))[0]?.data).toBe(
          '{"type":"ready","id":2}',
        );
        await using pending = await connect(
          third.clientEnvironment,
          "clipboard-read",
        );
        containers.children[2]?.kill();
        await pending.closed;
        await third[Symbol.asyncDispose]();
        await expect(
          connect(third.clientEnvironment, "clipboard-read"),
        ).rejects.toThrow();
        return [env, first.clientEnvironment, third.clientEnvironment];
      }),
  );
  for (const route of containers.hostEndpoints) {
    expect(existsSync(path.dirname(route.socketPath))).toBe(false);
  }
  for (const env of result) {
    for (const key of [
      HOST_BRIDGE_TOKEN_VARIABLE,
      HOST_BRIDGE_CERTIFICATE_VARIABLE,
    ]) {
      const value = env[key] ?? "";
      expect(stderr).not.toContain(value);
      expect(
        JSON.stringify(containers.launches.map((x) => x.command)),
      ).not.toContain(value);
    }
  }
  expect(stderr).not.toContain("private clipboard error");
});

test("forwards IDE streams only to the independently authorized host loopback port", async () => {
  const root = createTestDir("vm-ide");
  using cleanup = new DisposableStack();
  cleanup.defer(() => cleanupTestDir(root));
  const host = createServer((s) => {
    s.on("error", () => s.destroy());
    s.pipe(s);
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  await using lifetime = new AsyncDisposableStack();
  lifetime.defer(async () => {
    const closed = once(host, "close");
    host.close();
    await closed;
  });
  const address = host.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing IDE address");
  }
  const containers = vm();
  const { stderr } = await runInHostTestScope(
    {
      root,
      variables: { CLAUDE_CODE_SSE_PORT: String(address.port) },
      verbose: true,
    },
    () =>
      services(async () => {
        await using session = await startVmSession({
          containers,
          containerId,
          capabilities: [],
        });
        const env = session.clientEnvironment;
        const ideToken =
          containers.launches[0]?.environment?.SANDBOX_IDE_TOKEN ?? "";
        expect(ideToken).not.toBe("");
        expect(Object.values(env)).not.toContain(ideToken);
        expect(env[HOST_BRIDGE_TOKEN_VARIABLE]).not.toBe(ideToken);
        const endpoint = new URL(env[HOST_BRIDGE_ENDPOINT_VARIABLE] ?? "");
        for (const token of [
          env[HOST_BRIDGE_TOKEN_VARIABLE],
          "bad-token",
          undefined,
        ]) {
          const attempt = tlsConnect({
            host: "127.0.0.1",
            port: Number(endpoint.port),
            ca: env[HOST_BRIDGE_CERTIFICATE_VARIABLE],
            servername: "localhost",
          });
          await once(attempt, "secureConnect");
          const response = once(attempt, "data");
          attempt.write(
            `GET /ide HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: sandbox-stream\r\n${token ? `Authorization: Bearer ${token}\r\n` : ""}\r\n`,
          );
          expect(String((await response)[0])).toStartWith("HTTP/1.1 401");
          attempt.destroy();
        }
        await expect(
          openHostBridgeConnection({
            capability: "host-command",
            environment: { ...env, [HOST_BRIDGE_TOKEN_VARIABLE]: ideToken },
          }),
        ).rejects.toThrow("401");
        const client = createConnection({
          host: "127.0.0.1",
          port: Number(env.CLAUDE_CODE_SSE_PORT),
        });
        client.on("error", () => client.destroy());
        await once(client, "connect");
        const reply = once(client, "data");
        client.write("hello");
        expect(String((await reply)[0])).toBe("hello");
        const closed = once(client, "close");
        await session[Symbol.asyncDispose]();
        await closed;
      }),
  );
  expect(stderr).not.toContain(
    containers.launches[0]?.environment?.SANDBOX_IDE_TOKEN ?? "",
  );
});

test("removes a bound route after malformed guest readiness without logging guest output", async () => {
  const root = createTestDir("vm-bad-relay");
  using cleanup = new DisposableStack();
  cleanup.defer(() => cleanupTestDir(root));
  const { hostEndpoints, inspect } = instance();
  let stopped = false;
  const { stderr } = await runInHostTestScope({ root, verbose: true }, () =>
    services(async () => {
      const containers = {
        inspect,
        openExec: async () =>
          createRuntimeExecProcess({
            result: {
              exitCode: 1,
              stdout: "private-output\n",
              stderr: "private-output\n",
            },
            onDispose: () => {
              stopped = true;
            },
          }),
      };
      await expect(
        startVmSession({ containers, containerId, capabilities: [] }),
      ).rejects.toThrow("failed to start");
    }),
  );
  expect(stopped).toBe(true);
  expect(stderr).not.toContain("private-output");
  for (const route of hostEndpoints) {
    expect(existsSync(path.dirname(route.socketPath))).toBe(false);
  }
});
