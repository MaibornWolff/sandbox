import { describe, expect, test } from "bun:test";
import { runWithTestLogger } from "#test/host-test-scope.js";
import { buildSandboxExecSpec } from "./session-arguments.js";

type ExecOptions = Parameters<typeof buildSandboxExecSpec>[0];

function execSpec(
  options: Partial<ExecOptions> = {},
  variables: Readonly<Record<string, string>> = {},
) {
  return runWithTestLogger(
    () =>
      buildSandboxExecSpec({
        currentDir: "/test/project",
        command: ["zsh"],
        stdin: true,
        tty: true,
        environment: [],
        networkEnforcement: "guest",
        noProxy: true,
        ...options,
      }),
    { variables },
  );
}

function environment(
  result: ReturnType<typeof execSpec>,
): Readonly<Record<string, string>> {
  return result.spec.environment ?? {};
}

describe("buildSandboxExecSpec", () => {
  test.each([
    { stdin: true, tty: true },
    { stdin: true, tty: false },
    { stdin: false, tty: true },
    { stdin: false, tty: false },
  ])("attaches stdin=$stdin and tty=$tty", ({ stdin, tty }) => {
    expect(execSpec({ stdin, tty }).session).toEqual({
      attachStdin: stdin,
      allocateTerminal: tty,
    });
  });

  test("sets the working directory and forwards command arguments unchanged", () => {
    const result = execSpec({
      currentDir: "/test/project/src",
      command: ["echo", "hello", "world"],
    });
    expect(result.spec.workingDirectory).toBe("/test/project/src");
    expect(result.spec.command).toEqual(["echo", "hello", "world"]);
    expect(environment(result)).not.toHaveProperty("SANDBOX");
  });

  test.each([
    ["tmux-256color", "tmux-256color"],
    ["xterm-some-new-terminal", "xterm-256color"],
  ])("normalizes host TERM %s to %s", (host, expected) => {
    expect(environment(execSpec({}, { TERM: host })).TERM).toBe(expected);
  });

  test("keeps the last assignment, empty values, and embedded equals signs", () => {
    expect(
      environment(
        execSpec({
          environment: [
            "DUP=global",
            "EMPTY=",
            "EQUALS=a=b=c",
            "DUP=project",
            "DUP=cli",
          ],
        }),
      ),
    ).toEqual({ DUP: "cli", EMPTY: "", EQUALS: "a=b=c" });
  });

  test("does not resolve configured values again from the host", () => {
    expect(
      environment(
        execSpec(
          { environment: ["HERDR_PANE_ID=resolved"] },
          { HERDR_PANE_ID: "changed" },
        ),
      ),
    ).toEqual({ HERDR_PANE_ID: "resolved" });
  });

  test("available terminal values override configuration but missing or empty host values do not", () => {
    expect(
      environment(
        execSpec(
          {
            environment: [
              "TERM=user",
              "TZ=user-zone",
              "COLORTERM=user-color",
              "TERM_PROGRAM=user-program",
            ],
          },
          { TERM: "xterm-specific", COLORTERM: "truecolor", TERM_PROGRAM: "" },
        ),
      ),
    ).toEqual({
      TERM: "xterm-256color",
      TZ: "user-zone",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "user-program",
    });
  });

  test("managed proxy values override user values", () => {
    const env = environment(
      execSpec({
        noProxy: false,
        environment: [
          "HTTP_PROXY=http://user",
          "NODE_USE_ENV_PROXY=0",
          "NO_PROXY=user",
        ],
      }),
    );
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:8888");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
    expect(env.NO_PROXY).toContain("localhost");
    for (const name of [
      "HTTPS_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "GIT_SSH_COMMAND",
      "JAVA_TOOL_OPTIONS",
    ])
      expect(env[name]).toBeDefined();
  });

  test("host enforcement omits managed SSH, Java and proxy settings", () => {
    expect(
      environment(
        execSpec({
          networkEnforcement: "host",
          noProxy: false,
          environment: [
            "HTTP_PROXY=http://user",
            "https_proxy=bad",
            "ALL_PROXY=bad",
            "NO_PROXY=*",
            "NODE_USE_ENV_PROXY=1",
            "LANG=C",
          ],
        }),
      ),
    ).toEqual({ LANG: "C" });
  });

  test("keeps VM engine settings from boot instead of configured session values", () => {
    const overrides = [
      "DOCKER_HOST=tcp://other",
      "DOCKER_BUILDKIT=0",
      "XDG_RUNTIME_DIR=/tmp",
    ];
    const runtime = { XDG_RUNTIME_DIR: "/run/sandbox-engine/user" };
    const docker = {
      ...runtime,
      DOCKER_HOST: "unix:///run/sandbox-engine/docker.sock",
      DOCKER_BUILDKIT: "1",
    };
    for (const boot of [runtime, docker]) {
      expect(
        environment(
          execSpec({
            networkEnforcement: "host",
            vmBootEnvironment: {
              ...boot,
              SANDBOX_SUPERVISOR_STATUS: "private",
            },
            environment: overrides,
          }),
        ),
      ).toEqual(boot);
    }
    expect(environment(execSpec({ environment: overrides })).DOCKER_HOST).toBe(
      "tcp://other",
    );
  });

  test("disabled proxy mode does not inject overrides", () => {
    expect(environment(execSpec())).toEqual({});
    expect(
      environment(execSpec({ environment: ["HTTP_PROXY=http://user"] })),
    ).toEqual({ HTTP_PROXY: "http://user" });
  });

  test("injects the ready private display without host display or Wayland values", () => {
    const host = {
      DISPLAY: "host:0",
      XAUTHORITY: "/host/auth",
      WAYLAND_DISPLAY: "wayland-0",
      WAYLAND_SOCKET: "7",
    };
    expect(environment(execSpec({}, host))).toEqual({});
    expect(
      environment(
        execSpec(
          {
            sessionEnvironment: {
              DISPLAY: ":123",
              XAUTHORITY: "/tmp/private/auth",
              WAYLAND_DISPLAY: "",
            },
          },
          host,
        ),
      ),
    ).toEqual({
      DISPLAY: ":123",
      XAUTHORITY: "/tmp/private/auth",
      WAYLAND_DISPLAY: "",
    });
  });

  test("injects managed host bridge and debug values at the highest priority", () => {
    const env = environment(
      execSpec({
        environment: ["SANDBOX_HOST_BRIDGE_TOKEN=old", "SANDBOX_DEBUG=0"],
        verbose: true,
        sessionEnvironment: {
          SANDBOX_HOST_BRIDGE_ENDPOINT:
            "wss://host.docker.internal:4321/session",
          SANDBOX_HOST_BRIDGE_TOKEN: "secret-token",
        },
      }),
    );
    expect(env).toEqual({
      SANDBOX_HOST_BRIDGE_ENDPOINT: "wss://host.docker.internal:4321/session",
      SANDBOX_HOST_BRIDGE_TOKEN: "secret-token",
      SANDBOX_DEBUG: "1",
    });
    expect(environment(execSpec()).SANDBOX_DEBUG).toBeUndefined();
  });
});
