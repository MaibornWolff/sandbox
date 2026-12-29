import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupProject, createTempProject } from "./utils/project.js";
import {
  assertSandboxSuccess,
  createSandbox,
  type SandboxInstance,
} from "./utils/sandbox.js";

let projectDir: string;

let sb: SandboxInstance;

beforeAll(async () => {
  projectDir = await createTempProject("stdin");
  sb = createSandbox({ cwd: projectDir });
  assertSandboxSuccess(await sb.build());
}, 310_000);

afterAll(async () => {
  await cleanupProject(projectDir, sb);
});

describe("stdin forwarding", () => {
  test("forwards piped stdin to sandbox run commands", async () => {
    const result = await sb.exec(["run", "--", "cat"], { stdin: "123\n" });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("123");
  });

  test("exec streams binary data both ways and leaves the original session running", async () => {
    const owner = sb.start(
      [
        "run",
        "--",
        "python3",
        "-c",
        `
import os, socket, time
session = os.environ["SANDBOX_SESSION_ID"]
with socket.socket(socket.AF_UNIX) as server:
    server.bind("/tmp/" + session + ".sock")
    server.listen()
    print(session + " socket-ready", flush=True)
    conn, _ = server.accept()
    with conn:
        while data := conn.recv(4096):
            conn.sendall(data)
    print("disconnected", flush=True)
    while not os.path.exists("/tmp/" + session + ".done"):
        time.sleep(0.05)
`,
      ],
      { timeoutSeconds: 100 },
    );
    try {
      const output = await owner.waitForOutput(" socket-ready", 60);
      const id = output.match(/([a-f0-9-]{36}) socket-ready/)?.[1];
      if (!id) throw new Error(`Missing session ID: ${output}`);
      const args = ["exec", "--session", id, "--"];
      const { binary, cwd, env } = sb.fixtureProcess;
      for (const command of [
        ["cat"],
        ["/usr/bin/socat", "STDIO", `UNIX-CONNECT:/tmp/${id}.sock`],
      ]) {
        const child = Bun.spawn([binary, ...args, ...command], {
          cwd,
          env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15000,
        });
        const stderr = new Response(child.stderr).text();
        const reader = child.stdout.getReader();
        try {
          for (const bytes of [
            Buffer.from([0, 255, 128, 13, 10]),
            Buffer.from([1, 0, 254]),
          ]) {
            child.stdin.write(bytes);
            await child.stdin.flush();
            let received = Buffer.alloc(0);
            while (received.length < bytes.length) {
              const chunk = await reader.read();
              if (chunk.done)
                throw new Error(`Unexpected EOF: ${await stderr}`);
              received = Buffer.concat([received, chunk.value]);
            }
            expect(received).toEqual(bytes);
          }
          await child.stdin.end();
          expect((await reader.read()).done).toBe(true);
          expect(await stderr).toBe("");
          expect(await child.exited).toBe(0);
        } finally {
          if (child.exitCode === null) child.kill();
          await child.exited;
        }
      }
      await owner.waitForOutput("disconnected");
      const result = await sb.exec([
        ...args,
        "sh",
        "-c",
        `id -un; echo separate >&2; touch /tmp/${id}.done; exit 23`,
      ]);
      expect(result).toMatchObject({
        rawStdout: "sandbox\n",
        rawStderr: "separate\n",
        exitCode: 23,
      });
      assertSandboxSuccess(await owner.result);
    } finally {
      owner.sendSignal("SIGTERM");
      await owner.result;
    }
  }, 120_000);

  test("passes the host terminal descriptors to interactive commands", async () => {
    const result = await sb.execTerminal([
      "run",
      "--",
      "sh",
      "-c",
      "test -t 0 && test -t 1 && printf terminal-attached",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("terminal-attached");
    expect(result.stdout + result.stderr).not.toContain(
      "the input device is not a TTY",
    );
  }, 60_000);
});
