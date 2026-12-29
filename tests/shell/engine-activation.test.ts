import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";

function guest() {
  const root = createTestDir("guest-activation");
  for (const dir of [
    "etc/sudoers.d",
    "usr/bin",
    "usr/local/bin",
    "usr/local/lib/sandbox",
    "var/lib/sandbox-engine",
    "run",
  ]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  const write = (target: string, value: string) =>
    writeFileSync(path.join(root, target), value, { mode: 0o755 });
  function script(name: string) {
    return readFileSync(
      new URL(`../../docker/scripts/${name}`, import.meta.url),
      "utf8",
    )
      .replaceAll("/usr/bin/cat", "cat")
      .replaceAll("/usr/bin/env", "env")
      .replaceAll(/\/(?:etc|usr|run|var)\//gu, (prefix) => `${root}${prefix}`)
      .replace("sed -i", "sed -i.bak");
  }
  for (const command of [
    "cat",
    "env",
    "mkdir",
    "cp",
    "sed",
    "touch",
    "chmod",
    "rm",
  ]) {
    const binary = Bun.which(command);
    if (!binary) {
      throw new Error(`Missing test command ${command}`);
    }
    symlinkSync(binary, path.join(root, "usr/bin", command));
  }
  write("engine.sh", script("engine.sh"));
  write("usr/local/lib/sandbox/podman.sh", script("podman.sh"));
  for (const name of [
    "newuidmap",
    "newgidmap",
    "slirp4netns",
    "rootlesskit",
    "findmnt",
    "chown",
    "visudo",
  ]) {
    write(`usr/bin/${name}`, "#!/bin/sh\nexit 0\n");
  }
  write("usr/bin/id", "#!/bin/sh\necho 1000\n");
  write("usr/bin/gosu", '#!/bin/sh\nshift\nexec "$@"\n');
  write(
    "usr/bin/install",
    `#!/bin/sh
if [ "$1" = -d ]; then
    shift 3
    if [ "$1" = -o ]; then shift 4; fi
    mkdir -p "$@"
else
    cp "$3" "$4"
fi
`,
  );
  write(
    "usr/bin/sudo",
    `#!/bin/sh
shift 2
export AS_ROOT=yes
exec "$@"
`,
  );
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["/bin/sh", "engine.sh", ...args], {
      cwd: root,
      env: {
        PATH: `${root}/usr/bin`,
        SANDBOX_GUEST_ROOT: "true",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
  return {
    run,
    has: (file: string) => existsSync(path.join(root, file)),
    install() {
      for (const name of ["docker", "dockerd", "dockerd-rootless.sh"]) {
        write(`usr/bin/${name}`, '#!/bin/sh\necho "$0 $@"\n');
      }
      write(
        "usr/bin/podman",
        '#!/bin/sh\necho "$AS_ROOT $TMPDIR $XDG_RUNTIME_DIR $@"\ncat "$CONTAINERS_STORAGE_CONF"\n',
      );
    },
    [Symbol.dispose]() {
      cleanupTestDir(root);
    },
  };
}

test("missing selected binaries fail before disk setup with installation guidance", async () => {
  using vm = guest();
  for (const name of ["docker", "podman"]) {
    const result = await vm.run(name, "prepare", "unprivileged");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`RUN sandbox-install-engines ${name}`);
    expect(result.stderr).toContain("sandbox build");
  }
  expect(vm.has("run/sandbox-engine/variant")).toBe(false);
});

test("installed tools do not select an engine or enable sudo", async () => {
  using vm = guest();
  vm.install();
  expect((await vm.run("none", "prepare", "unprivileged")).exitCode).toBe(0);
  for (const file of [
    "usr/local/bin/podman",
    "etc/sudoers.d/sandbox-guest",
    "etc/subuid",
    "run/sandbox-engine/daemon.json",
    "var/lib/sandbox-engine/docker",
  ]) {
    expect(vm.has(file)).toBe(false);
  }
  expect(
    (await vm.run("docker-rootful", "prepare", "unprivileged")).exitCode,
  ).toBe(1);
});

for (const docker of ["docker", "docker-rootful"]) {
  for (const podman of ["podman", "podman-rootful"]) {
    const variant = `${docker}-${podman}`;
    test(`activation sets separate runtime paths for ${variant}`, async () => {
      using vm = guest();
      vm.install();
      const sudo = variant.includes("rootful");
      expect(
        await vm.run(variant, "prepare", sudo ? "sudo" : "unprivileged"),
      ).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(vm.has("etc/sudoers.d/sandbox-guest")).toBe(sudo);
      expect(vm.has("etc/subuid")).toBe(
        docker === "docker" || podman === "podman",
      );
      const daemon = await vm.run(variant, "start-docker");
      expect(daemon.stdout).toContain(
        docker === "docker" ? "/dockerd-rootless.sh " : "/dockerd ",
      );
      expect(daemon.stdout).toContain(
        docker === "docker"
          ? "/user/docker.sock"
          : "/sandbox-engine/docker.sock",
      );
      expect(daemon.stdout).toContain("/var/lib/sandbox-engine/docker");
      const info = await vm.run(variant, "probe-podman");
      expect(info.exitCode).toBe(0);
      expect(info.stdout.startsWith("yes ")).toBe(podman === "podman-rootful");
      expect(info.stdout).toContain(
        podman === "podman" ? "/user/podman info" : "/root-podman info",
      );
      expect(info.stdout).toContain("/var/lib/sandbox-engine/podman/tmp");
      expect(info.stdout).toContain("/var/lib/sandbox-engine/podman/storage");
    });
  }
}
