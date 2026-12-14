#!/usr/local/bin/node
"use strict";

const { execFileSync } = require("node:child_process");
const { createHash, verify } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");

const usage =
  "Usage: sandbox-install-engines docker[-rootful][@X.Y.Z] podman[-rootful][@X.Y.Z] microsandbox[@X.Y.Z] (choose one or more)";
const dockerKeyHash =
  "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570";
const registryKey = Buffer.from(
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==",
  "base64",
);

function parse(args) {
  const engines = new Map();
  for (const arg of args) {
    const match =
      /^((?:docker|podman)(?:-rootful)?|microsandbox)(?:@(\d+\.\d+\.\d+))?$/u.exec(
        arg,
      );
    if (!match) throw new Error(`Invalid engine or version: ${arg}. ${usage}`);
    const [, tool, version] = match;
    const name = tool.replace(/-rootful$/u, "");
    if (engines.has(name)) throw new Error(`Specify ${name} only once.`);
    engines.set(name, version);
  }
  if (!engines.size) throw new Error(usage);
  return engines;
}

function run(command, ...args) {
  execFileSync(command, args, { stdio: "inherit" });
}

function output(command, ...args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function download(url, file) {
  run(
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--proto",
    "=https",
    "--output",
    file,
    url,
  );
}

function addDockerRepository(temp) {
  const key = path.join(temp, "docker.asc");
  download("https://download.docker.com/linux/debian/gpg", key);
  if (
    createHash("sha256").update(fs.readFileSync(key)).digest("hex") !==
    dockerKeyHash
  ) {
    throw new Error("Docker repository signing key verification failed.");
  }
  run("install", "-m", "0644", key, "/etc/apt/keyrings/docker.asc");
  fs.writeFileSync(
    "/etc/apt/sources.list.d/docker.list",
    "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable\n",
  );
}

function deb(name, version) {
  if (!version) return name;
  const available = output("apt-cache", "madison", name)
    .split("\n")
    .map((line) => line.split("|")[1]?.trim())
    .filter(Boolean);
  const match = available.find(
    (release) => release.replace(/^\d+:/u, "").split(/[+-]/u)[0] === version,
  );
  if (!match)
    throw new Error(
      `No ${name} package matches ${version}. Check apt-cache madison ${name} or remove the version pin.`,
    );
  return `${name}=${match}`;
}

function installPackages(engines, temp) {
  if (engines.has("docker")) addDockerRepository(temp);
  process.env.DEBIAN_FRONTEND = "noninteractive";
  run("apt-get", "update", "--error-on=any");
  const packages = ["uidmap", "slirp4netns"];
  if (engines.has("docker")) {
    for (const name of [
      "docker-ce",
      "docker-ce-cli",
      "docker-ce-rootless-extras",
    ]) {
      packages.push(deb(name, engines.get("docker")));
    }
    packages.push(
      "containerd.io",
      "docker-buildx-plugin",
      "docker-compose-plugin",
    );
  }
  if (engines.has("podman")) {
    packages.push(
      deb("podman", engines.get("podman")),
      "crun",
      "netavark",
      "aardvark-dns",
    );
  }
  try {
    run("apt-get", "install", "-y", "--no-install-recommends", ...packages);
  } catch (error) {
    error.message +=
      "\nCheck the Debian trixie and Docker stable package versions and dependencies shown above.";
    throw error;
  }
}

async function installMicrosandbox(architecture, version, temp) {
  const target = `microsandbox-linux-${architecture}-gnu`;
  const name = `@superradcompany/${target}`;
  const registry = "https://registry.npmjs.org";
  const metadata = path.join(temp, "release.json");
  download(
    `${registry}/@superradcompany%2f${target}/${version ?? "latest"}`,
    metadata,
  );
  const release = JSON.parse(fs.readFileSync(metadata, "utf8"));
  if (
    release.name !== name ||
    !/^\d+\.\d+\.\d+$/u.test(release.version) ||
    (version && release.version !== version)
  ) {
    throw new Error(`Unexpected release for ${name}@${version ?? "latest"}.`);
  }
  const { integrity, signatures } = release.dist;
  const message = Buffer.from(`${name}@${release.version}:${integrity}`);
  if (
    !signatures?.some(({ sig }) =>
      verify(
        "sha256",
        message,
        { key: registryKey, format: "der", type: "spki" },
        Buffer.from(sig, "base64"),
      ),
    )
  ) {
    throw new Error(`Invalid npm signature for ${name}@${release.version}.`);
  }
  const archive = path.join(temp, "msb.tgz");
  download(`${registry}/${name}/-/${target}-${release.version}.tgz`, archive);
  const hash = createHash("sha512");
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (`sha512-${hash.digest("base64")}` !== integrity)
    throw new Error("Microsandbox archive integrity check failed.");
  const firmware = output("tar", "-tzf", archive)
    .split("\n")
    .filter((file) =>
      /^package\/lib\/libkrunfw\.so\.\d+\.\d+\.\d+$/u.test(file),
    );
  if (firmware.length !== 1)
    throw new Error(
      `Expected one matching libkrunfw in ${name}@${release.version}.`,
    );
  run("tar", "-xzf", archive, "-C", temp, "package/bin/msb", firmware[0]);
  const library = path.basename(firmware[0]);
  const abi = library.split(".").slice(0, 3).join(".");
  run(
    "install",
    "-m",
    "0755",
    path.join(temp, "package/bin/msb"),
    "/usr/local/bin/msb",
  );
  run(
    "install",
    "-m",
    "0644",
    path.join(temp, firmware[0]),
    `/usr/local/lib/${library}`,
  );
  run("ln", "-sfn", library, `/usr/local/lib/${abi}`);
  run("ln", "-sfn", abi, "/usr/local/lib/libkrunfw.so");
}

async function main(args) {
  const engines = parse(args);
  if (process.getuid() !== 0)
    throw new Error("Run sandbox-install-engines as root in your Dockerfile.");
  const arch = output("dpkg", "--print-architecture");
  if (arch !== "amd64" && arch !== "arm64")
    throw new Error(
      `Unsupported Debian architecture: ${arch}. Use amd64 or arm64.`,
    );
  const temp = fs.mkdtempSync(path.join(tmpdir(), "sandbox-engines-"));
  try {
    if (engines.has("docker") || engines.has("podman"))
      installPackages(engines, temp);
    if (engines.has("microsandbox"))
      await installMicrosandbox(
        arch === "amd64" ? "x64" : arch,
        engines.get("microsandbox"),
        temp,
      );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`sandbox-install-engines: ${error.message}`);
  process.exitCode = error.status || 1;
});
