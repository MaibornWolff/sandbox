import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";

function fixture(arch = "amd64") {
  const root = createTestDir("guest-installer");
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const key = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");
  for (const dir of [
    "bin",
    "etc/apt/sources.list.d",
    "etc/apt/keyrings",
    "usr/local/bin",
    "usr/local/lib",
    "package/bin",
    "package/lib",
  ]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");
  const write = (file: string, value: string) =>
    writeFileSync(path.join(root, file), value, { mode: 0o755 });
  const source = readFileSync(
    new URL(
      "../../docker/scripts/sandbox-install-engines.cjs",
      import.meta.url,
    ),
    "utf8",
  );
  write(
    "usr/local/bin/sandbox-install-engines",
    source
      .replace("process.getuid()", "0")
      .replaceAll("/etc/apt/", `${root}/etc/apt/`)
      .replaceAll("/usr/local/", `${root}/usr/local/`)
      .replace(/^#!.*$/mu, "#!/usr/bin/env node")
      .replace(/MFkw[A-Za-z0-9+/=]+/u, key)
      .replace(
        /[a-f0-9]{64}/u,
        createHash("sha256").update("docker-key").digest("hex"),
      ),
  );
  write("bin/dpkg", `#!/bin/sh\necho ${arch}\n`);
  write(
    "bin/apt-get",
    `#!/bin/sh
echo "$@" >> apt
exit "\${APT_STATUS:-0}"
`,
  );
  write(
    "bin/apt-cache",
    `#!/bin/sh
case "$2" in
  podman) echo 'podman | 5.4.2+ds1-2+b2 | trixie' ;;
  *) echo "$2 | 5:29.9.3-1~debian.13~trixie | stable" ;;
esac
`,
  );
  write(
    "bin/curl",
    `#!/bin/sh
set -eu
while [ "$1" != --output ]; do shift; done
echo "$3" >> urls
case "$3" in
  */gpg) printf docker-key > "$2" ;;
  *.tgz) cp archive.tgz "$2" ;;
  *) cp release.json "$2" ;;
esac
`,
  );
  return {
    root,
    read,
    write,
    async release(version: string) {
      write("package/bin/msb", "cli");
      write("package/lib/libkrunfw.so.6.1.2", "firmware");
      await Bun.$`tar -czf archive.tgz package`.cwd(root).quiet();
      const integrity = `sha512-${createHash("sha512")
        .update(readFileSync(path.join(root, "archive.tgz")))
        .digest("base64")}`;
      const name = `@superradcompany/microsandbox-linux-${arch === "amd64" ? "x64" : arch}-gnu`;
      const sig = sign(
        "sha256",
        Buffer.from(`${name}@${version}:${integrity}`),
        privateKey,
      ).toString("base64");
      write(
        "release.json",
        JSON.stringify({
          name,
          version,
          dist: { integrity, signatures: [{ sig }] },
        }),
      );
    },
    async run(...args: string[]) {
      const child = Bun.spawn(["sandbox-install-engines", ...args], {
        cwd: root,
        env: {
          PATH: `${root}/usr/local/bin:${root}/bin:${process.env.PATH}`,
          TMPDIR: root,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stderr };
    },
    [Symbol.dispose]() {
      cleanupTestDir(root);
    },
  };
}

test("bare names install stable packages without version constraints and the latest signed Linux archive", async () => {
  using image = fixture();
  await image.release("1.2.3");
  expect(await image.run("docker", "podman", "microsandbox")).toEqual({
    exitCode: 0,
    stderr: "",
  });
  const apt = image.read("apt").split(/\s+/u);
  for (const name of [
    "docker-ce",
    "docker-ce-cli",
    "docker-ce-rootless-extras",
    "docker-buildx-plugin",
    "docker-compose-plugin",
    "containerd.io",
    "podman",
    "uidmap",
    "slirp4netns",
  ]) {
    expect(apt).toContain(name);
  }
  expect(image.read("urls")).toContain("microsandbox-linux-x64-gnu/latest");
  expect(image.read("usr/local/bin/msb")).toBe("cli");
  expect(image.read("usr/local/lib/libkrunfw.so")).toBe("firmware");
});

test("pins Docker packages together, resolves Debian revisions and installs matching arm64 firmware", async () => {
  using image = fixture("arm64");
  await image.release("0.8.5");
  expect(
    await image.run("docker@29.9.3", "podman@5.4.2", "microsandbox@0.8.5"),
  ).toEqual({ exitCode: 0, stderr: "" });
  const apt = image.read("apt");
  for (const name of [
    "docker-ce",
    "docker-ce-cli",
    "docker-ce-rootless-extras",
  ]) {
    expect(apt).toContain(`${name}=5:29.9.3-1~debian.13~trixie`);
  }
  expect(apt).toContain("podman=5.4.2+ds1-2+b2");
  expect(image.read("urls")).toContain("microsandbox-linux-arm64-gnu/0.8.5");
  expect(image.read("usr/local/lib/libkrunfw.so.6")).toBe("firmware");
});

test("rootful engines accept pins without installing rootless helpers", async () => {
  using image = fixture();
  expect(await image.run("docker-rootful", "podman-rootful@5.4.2")).toEqual({
    exitCode: 0,
    stderr: "",
  });
  const apt = image.read("apt").split(/\s+/u);
  expect(apt).toContain("docker-ce");
  expect(apt).toContain("podman=5.4.2+ds1-2+b2");
  for (const helper of ["uidmap", "slirp4netns", "docker-ce-rootless-extras"]) {
    expect(apt).not.toContain(helper);
  }
});

test("mixed modes keep only the rootless Podman helpers", async () => {
  using image = fixture();
  expect((await image.run("docker-rootful", "podman")).exitCode).toBe(0);
  const apt = image.read("apt");
  expect(apt).toContain("uidmap");
  expect(apt).toContain("slirp4netns");
  expect(apt).not.toContain("docker-ce-rootless-extras");
});

test("rejects invalid requests, unavailable pins and missing stable dependencies", async () => {
  using image = fixture();
  expect((await image.run("microsandbox-rootful")).stderr).toContain("Usage:");
  expect((await image.run("docker", "docker-rootful")).stderr).toContain(
    "only once",
  );
  expect((await image.run("podman@5")).stderr).toContain("Usage:");
  expect((await image.run("docker", "docker@29.9.3")).stderr).toContain(
    "only once",
  );
  expect((await image.run("podman@5.4.20")).stderr).toContain(
    "No podman package matches 5.4.20",
  );
  image.write(
    "bin/apt-get",
    '#!/bin/sh\nif [ "$1" = install ]; then echo "missing netavark" >&2; exit 100; fi\n',
  );
  const failed = await image.run("podman");
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("missing netavark");
});

test("rejects mismatched releases and tampered npm metadata or archives", async () => {
  using image = fixture();
  await image.release("1.2.3");
  expect((await image.run("microsandbox@1.2.2")).stderr).toContain(
    "Unexpected release",
  );
  image.write("archive.tgz", "tampered");
  expect((await image.run("microsandbox")).stderr).toContain(
    "integrity check failed",
  );
  image.write(
    "release.json",
    image.read("release.json").replace("1.2.3", "1.2.4"),
  );
  expect((await image.run("microsandbox")).stderr).toContain(
    "Invalid npm signature",
  );
});
