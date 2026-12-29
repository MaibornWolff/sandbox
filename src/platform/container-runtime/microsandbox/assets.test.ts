import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hashDirectoryContents } from "#platform/filesystem/index.js";
import {
  runInHostTestScope,
  runWithTestLogger,
} from "#test/host-test-scope.js";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import {
  prepareReleaseProvider,
  resolveLoader,
  resolveMicrosandboxAssets,
} from "./assets.js";
import { loadMicrosandbox } from "./sdk.js";

function fixture() {
  const root = realpathSync(createTestDir("microsandbox-assets"));
  function file(name: string, value = "") {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, value, { mode: 0o755 });
    return target;
  }
  return { root, file, [Symbol.dispose]: () => cleanupTestDir(root) };
}

const provider = "@superradcompany/microsandbox-linux-x64-gnu";

const metadata = JSON.stringify({ name: provider, version: "0.8.5" });

test("resolves the hoisted npm dependency without searching project or ancestor packages", async () => {
  using install = fixture();
  const root = path.join(
    install.root,
    "prefix/node_modules/@maibornwolff/sandbox",
  );
  const base = `prefix/node_modules/${provider}`;
  install.file(`node_modules/${provider}/package.json`, metadata);
  install.file(`project/node_modules/${provider}/package.json`, metadata);
  const resolve = () =>
    resolveMicrosandboxAssets(root, false, "linux", "x64", install.root);
  await expect(resolve()).rejects.toThrow(
    "Missing or unsafe Microsandbox asset",
  );
  install.file(`${base}/package.json`, metadata);
  const msbPath = install.file(`${base}/bin/msb`);
  const addon = install.file(`${base}/microsandbox.linux-x64-gnu.node`);
  await expect(resolve()).rejects.toThrow("libkrunfw.so.5.6.1");
  const libkrunfwPath = install.file(`${base}/lib/libkrunfw.so.5.6.1`);
  expect(await resolve()).toEqual({
    addon,
    msbPath,
    libkrunfwPath,
    version: "0.8.5",
  });
});

test("release builds verify downloads before extraction and recheck cached binaries", async () => {
  using install = fixture();
  const data = path.join(install.root, "data");
  const base = `data/sandbox/microsandbox/0.8.5/node_modules/${provider}`;
  const files = [
    "bin/msb",
    "lib/libkrunfw.so.5.6.1",
    "microsandbox.linux-x64-gnu.node",
  ];
  const manifest = "native/microsandbox/provider.json";
  install.file(manifest, "{}");
  const resolve = () =>
    resolveMicrosandboxAssets(install.root, true, "linux", "x64", data);
  await expect(resolve()).rejects.toThrow(`${provider}@0.8.5`);
  install.file("source/package.json", metadata);
  for (const file of files) {
    install.file(`source/${file}`, file);
  }
  const source = path.join(install.root, "source");
  const spec = `${provider}@0.8.5`;
  install.file(
    manifest,
    JSON.stringify({
      spec,
      integrity: `sha512-${createHash("sha512").update("archive").digest("base64")}`,
      sha256: hashDirectoryContents(source),
    }),
  );
  await runInHostTestScope({ root: install.root }, async ({ processes }) => {
    for (const content of ["tampered", "archive"]) {
      const pack = processes.expectStart({
        match: { command: "npm", args: ["pack", "--ignore-scripts", spec] },
      });
      const pending = prepareReleaseProvider(
        install.root,
        "linux",
        "x64",
        data,
      );
      const { cwd } = await pack.waitForStart();
      if (!cwd) throw new Error("Missing staging directory");
      writeFileSync(
        path.join(cwd, "superradcompany-microsandbox-linux-x64-gnu-0.8.5.tgz"),
        content,
      );
      pack.exit();
      if (content === "tampered") {
        await expect(pending).rejects.toThrow("Checksum mismatch");
      } else {
        const tar = processes.expectStart({ match: { command: "tar" } });
        await tar.waitForStart();
        cpSync(source, path.join(cwd, "package"), { recursive: true });
        tar.exit();
        await pending;
      }
    }
  });
  expect((await resolve()).msbPath).toBe(
    path.join(install.root, base, "bin/msb"),
  );
  install.file(`${base}/bin/msb`, "changed");
  await expect(resolve()).rejects.toThrow("checksum mismatch");
});

test("requires standalone metadata even when npm packages exist", async () => {
  using install = fixture();
  const sdk = JSON.stringify({ name: "microsandbox", version: "0.8.5" });
  install.file("node_modules/microsandbox/package.json", sdk);
  await expect(resolveLoader(install.root, true)).rejects.toThrow(
    "Missing or unsafe",
  );
  install.file("native/microsandbox/package.json", sdk);
  install.file(
    "native/microsandbox/core/package.json",
    JSON.stringify({ name: "@microsandbox/core", version: "0.8.4" }),
  );
  await expect(resolveLoader(install.root, true)).rejects.toThrow("0.8.4");
});

test("rejects unsupported hosts and incompatible native packages before loading code", async () => {
  using install = fixture();
  install.file("native/microsandbox/provider/package.json", metadata);
  await expect(
    resolveMicrosandboxAssets(
      install.root,
      true,
      "darwin",
      "x64",
      install.root,
    ),
  ).rejects.toThrow("does not support darwin-x64");
  await expect(
    resolveMicrosandboxAssets(
      install.root,
      true,
      "darwin",
      "arm64",
      install.root,
    ),
  ).rejects.toThrow("microsandbox-darwin-arm64");
});

test.each(["MSB_PATH", "MSB_LIBKRUNFW_PATH"])(
  "does not accept an external runtime via %s",
  async (key) => {
    await expect(
      runWithTestLogger(loadMicrosandbox, {
        variables: { [key]: "./project-file" },
      }),
    ).rejects.toThrow(`Unset ${key}`);
  },
);
