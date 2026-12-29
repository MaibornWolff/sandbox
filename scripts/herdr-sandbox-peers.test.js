import { expect, test } from "bun:test";
import {
  SandboxPeers,
  socketTransport,
} from "../docs/guides/herdr-app-integration/sandbox-agents/sandbox-peers.js";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const binary = "/opt/Sandbox CLI/sandbox";
const json = (value) => ({ code: 0, stdout: JSON.stringify(value) });
function status(session) {
  return {
    schemaVersion: 1,
    runtime: "microsandbox",
    containers: [
      {
        containerId: "local:58",
        ready: true,
        project: { slug: "demo", dir: "/demo" },
        sessions: [{ id: session, pid: 12, startedAt: "2026-01-01T00:00:00Z" }],
      },
    ],
  };
}

function fixture() {
  let now = 0;
  const machines = new Map();
  const blocked = new Map();
  const snapshot = {
    spaces: [{ machine: null, tabs: [{ id: "tab" }] }],
    panes: [],
    terminals: [],
  };
  function attach(session, address) {
    snapshot.panes.push({ tab: "tab", terminal: address, pane: `p${address}` });
    snapshot.terminals.push({
      address,
      state: "live",
      created_ms: 1,
      foreground: { cwd: "/demo", name: "sandbox" },
      records: {
        "sandbox-hc": {
          app: "sandbox-hc",
          state: "idle",
          msg: JSON.stringify({ v: 1, root: "t1", id: session }),
        },
      },
    });
  }
  attach(id, "t9");
  function reply(key, result) {
    const gate = blocked.get(key);
    if (!gate) return result;
    blocked.delete(key);
    gate.started.resolve();
    return gate.reply.promise.then(() => result);
  }
  const f = {
    snapshot,
    attach,
    machines,
    adds: [],
    journal: [],
    inventory: { ...status(id), containers: [] },
    lookup: status,
    stall(key) {
      const gate = {
        started: Promise.withResolvers(),
        reply: Promise.withResolvers(),
      };
      blocked.set(key, gate);
      return {
        started: gate.started.promise,
        release: gate.reply.resolve,
        reject: gate.reply.reject,
      };
    },
    tick(ms = 3000) {
      now += ms;
      return peers.tick();
    },
    view: () => peers.view(snapshot),
    reason: () => f.view().aliases.get("t9")?.reason,
    detach() {
      snapshot.panes.length = snapshot.terminals.length = 0;
      for (const machine of machines.values()) machine.state = "unreachable";
    },
    async connect() {
      await f.tick();
      await f.tick();
      expect(f.view().workers).toHaveLength(1);
    },
  };
  const peers = new SandboxPeers({
    now: () => now,
    ready: () => true,
    snapshot: () => snapshot,
    shared: () => f.journal,
    setShared: (_, value) => {
      f.journal = value;
    },
    async exec(cmd, args, options) {
      if (cmd === "/bin/sh")
        return reply("binary", { code: 0, stdout: binary });
      if (cmd === "/bin/pwd")
        return reply("pwd", { code: 0, stdout: options.cwd });
      if (cmd === "git") return reply("git", { code: 0, stdout: "/demo/.git" });
      if (args.includes("--all")) return reply("inventory", json(f.inventory));
      if (cmd === binary) return reply(args[2], json(f.lookup(args[2])));
      throw new Error("Unexpected command");
    },
    async hc(args) {
      if (args[1] === "ls")
        return reply("ls", json({ machines: [...machines.values()] }));
      if (args[1] === "rm") {
        machines.delete(args[2]);
        return reply("rm", json({}));
      }
      const name = args[5];
      const target = args[7];
      f.adds.push(target);
      machines.set(name, {
        name,
        target,
        via: true,
        temporary: true,
        state: "connected",
      });
      const session = target.includes(id) ? id : other;
      snapshot.terminals.push(
        {
          address: `${name}/t1`,
          state: "live",
          labels: { "sandbox-hc.session": session },
        },
        { address: `${name}/t2`, state: "live", parent: `${name}/t1` },
      );
      return reply("add", json({}));
    },
  });
  return f;
}

for (const [operation, reason, timeout] of [
  ["ls", "Herdr machine list", 10000],
  [id, "Sandbox session lookup", 10000],
  ["add", "Herdr machine registration", 10000],
  ["binary", "Sandbox executable lookup", 2500],
  ["pwd", "Project directory validation", 2500],
  ["git", "Git worktree lookup", 2500],
]) {
  test(`${reason} recovers without duplicate peers or late updates`, async () => {
    const f = fixture();
    if (operation === "git")
      f.snapshot.terminals[0].foreground.cwd = "/worktree";
    const gate = f.stall(operation);
    const pending = f.tick();
    await gate.started;
    const expiry = f.tick(timeout);
    await new Promise(setImmediate);
    expect(f.reason()).toBe(`${reason} timed out.`);
    await Promise.all([pending, expiry]);
    await f.connect();
    gate.release();
    await new Promise(setImmediate);
    expect(f.adds).toEqual([socketTransport(id, binary)]);
    expect(f.view().unknown.size).toBe(0);
    expect(f.reason()).toBeUndefined();
    expect(f.view().workers).toHaveLength(1);
  });
}

test("machine polling keeps healthy peers visible during a slow lookup", async () => {
  const f = fixture();
  await f.connect();
  f.attach(other, "t8");
  const gate = f.stall(other);
  const pending = f.tick();
  await gate.started;
  await f.tick(7500);
  expect(f.view().unknown).toEqual(new Set(["t8"]));
  expect(f.view().workers[0].parent).toBe("t9");
  gate.release();
  await pending;
});

test("a stalled inventory resets absence checks and releases discovery", async () => {
  const f = fixture();
  await f.connect();
  f.detach();
  await f.tick();
  const gate = f.stall("inventory");
  const pending = f.tick(6000);
  await gate.started;
  await f.tick(5000);
  await new Promise(setImmediate);
  f.attach(other, "t8");
  await f.tick();
  expect(f.adds).toHaveLength(2);
  expect(f.machines.size).toBe(2);
  await pending;
  await f.tick(6000);
  expect(f.machines.size).toBe(1);
  gate.release();
});

test("a different runtime or incomplete inventory cannot confirm absence", async () => {
  const f = fixture();
  await f.connect();
  expect(f.journal).toEqual([
    { id, binary, runtime: "microsandbox", container: "local:58" },
  ]);
  f.detach();
  const unreadable = status(id);
  unreadable.containers[0].sessions = null;
  for (const inventory of [
    { ...f.inventory, runtime: "docker" },
    unreadable,
    status(null),
  ]) {
    f.inventory = inventory;
    await f.tick(6000);
    await f.tick(6000);
    expect(f.machines.size).toBe(1);
  }
});

test("a lost removal reply releases discovery without removing a replacement", async () => {
  const f = fixture();
  await f.connect();
  const [machine] = f.machines.values();
  f.detach();
  await f.tick();
  const gate = f.stall("rm");
  const pending = f.tick(6000);
  await gate.started;
  f.machines.set(machine.name, { ...machine, target: "another transport" });
  await f.tick(10000);
  await pending;
  f.attach(other, "t8");
  await f.tick();
  await f.tick(6000);
  await f.tick(6000);
  gate.release();
  await new Promise(setImmediate);
  expect(f.view().workers[0].parent).toBe("t8");
  expect(f.machines.get(machine.name)?.target).toBe("another transport");
  expect(f.journal.map((entry) => entry.id)).toContain(id);
});

test("an old registration gains a runtime only after live verification", async () => {
  const f = fixture();
  await f.connect();
  f.journal = [{ id, container: "local:58", binary }];
  await f.tick(30000);
  expect(f.journal[0].runtime).toBe("microsandbox");
  expect(f.adds).toHaveLength(1);
});

test("a different runtime with the same instance ID cannot take over a peer", async () => {
  const f = fixture();
  await f.connect();
  f.lookup = (session) => ({ ...status(session), runtime: "docker" });
  await f.tick(30000);
  expect(f.reason()).toContain("runtime or instance changed");
  expect(f.view().workers).toEqual([]);
});

test("unknown activity explains invalid lineage and clears on recovery", async () => {
  const f = fixture();
  await f.connect();
  const [, root, worker] = f.snapshot.terminals;
  worker.parent = worker.address;
  expect(f.reason()).toContain("no valid path");
  expect(f.view().unknown.has("t9")).toBe(true);
  worker.parent = root.address;
  root.labels = {};
  expect(f.reason()).toContain("label");
  root.labels = { "sandbox-hc.session": id };
  expect(f.reason()).toBeUndefined();
  expect(f.view().unknown.size).toBe(0);
});

test("command errors never expose raw details in tooltips", async () => {
  const f = fixture();
  const gate = f.stall(id);
  const pending = f.tick();
  await gate.started;
  gate.reject(new Error("secret"));
  await pending;
  expect(f.reason()).toBe("Sandbox session lookup failed.");
});
