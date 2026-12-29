import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTestDir, createTestDir } from "#test/utils.js";
import {
  claimHostEndpoint,
  cleanupHostEndpoints,
  createHostEndpoints,
} from "./host-endpoints.js";

test("reserves independent private routes, fails on exhaustion and reuses only released slots", () => {
  const routes = createHostEndpoints();
  using holders = new DisposableStack();
  const slots = Array.from({ length: 16 }, () =>
    holders.use(claimHostEndpoint(routes)),
  );
  expect(new Set(slots.map((s) => s.guestPort)).size).toBe(16);
  for (const slot of slots) {
    expect(statSync(dirname(slot.socketPath)).mode & 0o777).toBe(0o700);
  }
  expect(() => claimHostEndpoint(routes)).toThrow("All 16");
  const first = slots[0];
  if (!first) {
    throw new Error("Missing route");
  }
  first[Symbol.dispose]();
  const replacement = holders.use(claimHostEndpoint(routes));
  expect(replacement.socketPath).toBe(first.socketPath);
  first[Symbol.dispose]();
  cleanupHostEndpoints(routes);
  expect(() => claimHostEndpoint(routes)).toThrow("All 16");
  holders.dispose();
  for (const slot of slots) {
    expect(existsSync(dirname(slot.socketPath))).toBe(false);
  }
});

test("reclaims the Unix socket after its owning CLI dies", async () => {
  const routes = createHostEndpoints();
  const first = routes[0];
  if (!first) {
    throw new Error("Missing route");
  }
  const dir = dirname(first.socketPath);
  using cleanup = new DisposableStack();
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn("node", [
    "-e",
    `const fs=require('node:fs');
 const [dir,socket]=process.argv.slice(1);
 fs.mkdirSync(dir,{mode:0o700});
 fs.writeFileSync(dir+'/owner-'+process.pid+'-${randomUUID()}','');
 require('node:net').createServer().listen(socket,()=>process.kill(process.pid,'SIGKILL'));`,
    dir,
    first.socketPath,
  ]);
  await once(child, "close");
  expect(statSync(first.socketPath).isSocket()).toBe(true);
  using slot = claimHostEndpoint(routes);
  expect(slot.socketPath).toBe(first.socketPath);
  expect(existsSync(slot.socketPath)).toBe(false);
});

test("preserves a symlink posing as a stale owner marker during cleanup and allocation", () => {
  const routes = createHostEndpoints();
  const [first, second] = routes;
  if (!first || !second) {
    throw new Error("Missing route");
  }
  using cleanup = new DisposableStack();
  const root = createTestDir("linked-owner");
  cleanup.defer(() => cleanupTestDir(root));
  const target = join(root, "file");
  writeFileSync(target, "");
  const dir = dirname(first.socketPath);
  mkdirSync(dir, { mode: 0o700 });
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, `owner-2147483647-${randomUUID()}`);
  symlinkSync(target, marker);

  cleanupHostEndpoints(routes);
  expect(lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(
    true,
  );
  using selected = claimHostEndpoint(routes);
  expect(selected.socketPath).toBe(second.socketPath);
  expect(lstatSync(marker).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(true);
});

test("reaps dead leases without following symlinks or deleting unrelated files", () => {
  const routes = createHostEndpoints();
  const [first, second, third] = routes;
  if (!first || !second || !third) {
    throw new Error("Missing route");
  }
  using cleanup = new DisposableStack();
  const root = createTestDir("stale-route");
  cleanup.defer(() => cleanupTestDir(root));
  const marker = `owner-2147483647-${randomUUID()}`;
  writeFileSync(join(root, marker), "");
  symlinkSync(root, dirname(first.socketPath));
  cleanup.defer(() => rmSync(dirname(first.socketPath)));
  for (const route of [second, third]) {
    const dir = dirname(route.socketPath);
    mkdirSync(dir, { mode: 0o700 });
    cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, marker), "");
  }
  writeFileSync(second.socketPath, "unrelated");
  cleanupHostEndpoints(routes);
  expect(existsSync(join(root, marker))).toBe(true);
  expect(existsSync(second.socketPath)).toBe(true);
  expect(existsSync(dirname(third.socketPath))).toBe(false);
  using selected = claimHostEndpoint(routes);
  expect(selected.socketPath).toBe(third.socketPath);
  expect(() => claimHostEndpoint([...routes.slice(1), first])).toThrow(
    "Cannot verify",
  );
});
