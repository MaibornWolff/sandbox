const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TERMINAL = /^t[0-9a-z]{1,20}$/;
const ABSOLUTE_PATH = /^\/(?!\/)[^\r\n\0]*$/;
const RECORD = "sandbox-hc";
const ROOT_LABEL = "sandbox-hc.session";
const SHARED_KEY = "sandbox-agents.sandbox-peers.v2";
const MAX_SESSIONS = 64;
const POLL_MS = 3000;
const FRESH_MS = 2 * POLL_MS;

const usable = (pattern, value) =>
  typeof value === "string" && pattern.test(value);
const isAbsolutePath = (value) => usable(ABSOLUTE_PATH, value);
const peerName = (id) => `shc-${id.replaceAll("-", "").slice(0, 28)}`;
const quote = (word) => `'${word.replaceAll("'", "'\\''")}'`;

export function decodeSandboxRecord(record) {
  if (
    record?.app !== RECORD ||
    record.state !== "idle" ||
    typeof record.msg !== "string" ||
    record.msg.length > 200
  ) {
    return null;
  }
  try {
    const { v, id, root } = JSON.parse(record.msg);
    if (v === 1 && usable(UUID, id) && usable(TERMINAL, root)) {
      return { id, root };
    }
    return null;
  } catch {
    return null;
  }
}

function parseJson(result) {
  if (result?.code !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function isValidSessionRow(session) {
  if (!session) return false;
  const idOk = session.id === null || usable(UUID, session.id);
  const pidOk = Number.isSafeInteger(session.pid) && session.pid > 0;
  const startedOk =
    typeof session.startedAt === "string" &&
    Number.isFinite(Date.parse(session.startedAt));
  return idOk && pidOk && startedOk;
}

function isValidContainerRow(container) {
  const idOk =
    typeof container?.containerId === "string" &&
    container.containerId.length > 0;
  const slugOk = typeof container?.project?.slug === "string";
  const dirOk =
    container?.project?.dir === null || isAbsolutePath(container?.project?.dir);
  const readyOk =
    container?.ready === null || typeof container?.ready === "boolean";
  const sessionsOk =
    container?.sessions === null ||
    (Array.isArray(container?.sessions) &&
      container.sessions.every(isValidSessionRow));
  return idOk && slugOk && dirOk && readyOk && sessionsOk;
}

function parseStatusDocument(doc) {
  if (
    doc?.schemaVersion !== 1 ||
    typeof doc.runtime !== "string" ||
    !doc.runtime.trim() ||
    !Array.isArray(doc.containers)
  ) {
    return null;
  }
  return doc.containers.every(isValidContainerRow) ? doc : null;
}

function sessionStatus(result, id) {
  const doc = parseStatusDocument(parseJson(result));
  if (doc?.containers.length !== 1)
    return { reason: "Sandbox session lookup failed." };
  const [container] = doc.containers;
  const validSession =
    container.sessions?.length === 1 && container.sessions[0].id === id;
  const validProject =
    isAbsolutePath(container.project.dir) && container.project.dir !== "/";
  if (container.ready !== true)
    return { reason: "Sandbox session is not ready." };
  if (!validSession)
    return { reason: "Could not verify the Sandbox session ID." };
  if (!validProject)
    return { reason: "Sandbox project directory is unavailable." };
  return {
    runtime: doc.runtime,
    container: container.containerId,
    project: container.project.dir,
  };
}

export function parseSessionStatus(result, id) {
  if (!usable(UUID, id)) return null;
  const status = sessionStatus(result, id);
  return status.reason ? null : status;
}

export function socketTransport(id, binary) {
  if (!usable(UUID, id) || !isAbsolutePath(binary)) return null;
  const argv = [
    binary,
    "exec",
    "--session",
    id,
    "--",
    "/usr/bin/socat",
    "STDIO",
    `UNIX-CONNECT:/tmp/shc-${id}/core.sock`,
  ];
  // hc appends its own shell line as $1. The fixed body never evaluates it.
  return `/bin/sh -c ${quote(`exec ${argv.map(quote).join(" ")}`)} hc-socket-only`;
}

function sandboxForeground(terminal) {
  const { name, argv } = terminal.foreground ?? {};
  if (name === "sandbox") return true;
  if (!Array.isArray(argv)) return false;
  return argv
    .slice(0, 3)
    .some(
      (arg) => typeof arg === "string" && /(?:^|\/)sandbox(?:\.js)?$/.test(arg),
    );
}

function claimSnapshot({ panes, spaces, terminals }) {
  const tabs = new Map(
    spaces
      .filter((s) => s.machine === null)
      .flatMap((s) => s.tabs.map((tab) => [tab.id, { space: s, tab }])),
  );
  const alive = new Map(
    terminals
      .filter((t) => t.state === "live" && usable(TERMINAL, t.address))
      .map((t) => [t.address, t]),
  );
  const claims = new Map();
  const roots = [];
  for (const pane of panes) {
    const context = tabs.get(pane.tab);
    const terminal = alive.get(pane.terminal);
    if (!context || !terminal) continue;
    const hasRecord = Object.hasOwn(terminal.records ?? {}, RECORD);
    if (!hasRecord && !sandboxForeground(terminal)) continue;
    const signal = decodeSandboxRecord(terminal.records?.[RECORD]);
    const cwd = terminal.foreground?.cwd;
    const valid =
      signal !== null &&
      isAbsolutePath(cwd) &&
      Number.isSafeInteger(terminal.created_ms) &&
      terminal.created_ms >= 0;
    const claim = {
      id: signal?.id,
      rootId: signal?.root,
      ...context,
      pane,
      terminal,
      cwd,
      binding: [
        context.space.id,
        pane.tab,
        pane.pane,
        terminal.address,
        terminal.created_ms,
      ],
      valid,
    };
    roots.push(claim);
    if (signal) {
      claims.set(signal.id, [...(claims.get(signal.id) ?? []), claim]);
    }
  }
  return { claims, roots };
}

function sameClaim(a, b) {
  return (
    Boolean(b?.valid) &&
    a.id === b.id &&
    a.rootId === b.rootId &&
    a.cwd === b.cwd &&
    a.binding.every((value, i) => value === b.binding[i])
  );
}

function isOwnedMachine(machine, entry) {
  if (!entry?.container || !machine) return false;
  return (
    machine.name === peerName(entry.id) &&
    machine.temporary === true &&
    machine.via === true &&
    machine.target === socketTransport(entry.id, entry.binary)
  );
}

function hasValidLineage(tree, rootAddress, prefix) {
  for (const row of tree.values()) {
    if (!usable(TERMINAL, row.address.slice(prefix.length))) return false;
    const visited = new Set();
    let current = row.address;
    while (current !== rootAddress) {
      if (visited.has(current) || !tree.has(current)) return false;
      visited.add(current);
      current = tree.get(current).parent;
    }
  }
  return true;
}

function guestTree(rows, root, id) {
  const prefix = `${peerName(id)}/`;
  const rootAddress = prefix + root;
  const live = rows.filter(
    (row) => row.state === "live" && row.address?.startsWith(prefix),
  );
  const tree = new Map(live.map((row) => [row.address, row]));
  const parent = tree.get(rootAddress);
  if (!parent) return { reason: "Guest root terminal is missing." };
  if (parent.labels?.[ROOT_LABEL] !== id)
    return { reason: "Guest root session label does not match." };
  const invalidRoot =
    tree.size !== live.length ||
    parent.parent ||
    live.some(
      (row) => row !== parent && Object.hasOwn(row.labels ?? {}, ROOT_LABEL),
    );
  if (invalidRoot) return { reason: "Guest root terminal is not unique." };
  if (!hasValidLineage(tree, rootAddress, prefix))
    return { reason: "A worker has no valid path to the guest root." };
  return { root: parent, children: live.filter((row) => row !== parent) };
}

function persistedEntries(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => {
      if (!usable(UUID, entry?.id)) return false;
      if (!entry.container && !entry.binary) return true;
      return Boolean(
        entry.container && socketTransport(entry.id, entry.binary),
      );
    })
    .slice(0, MAX_SESSIONS);
}

// Repository worktrees may share Sandbox's main-repo project.
async function projectMatches(watcher, cwd, project) {
  const options = { on: null, timeout: 2500 };
  const physical = async (dir) => {
    const result = await watcher.exec(
      "Project directory validation",
      "/bin/pwd",
      ["-P"],
      { ...options, cwd: dir },
    );
    const resolved = result.stdout.trimEnd();
    return result.code === 0 && isAbsolutePath(resolved) ? resolved : null;
  };
  const [actual, expected] = await Promise.all([
    physical(cwd),
    physical(project),
  ]);
  if (!actual || !expected || expected === "/") return false;
  if (actual === expected || actual.startsWith(`${expected}/`)) return true;
  const git = await watcher.exec(
    "Git worktree lookup",
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { ...options, cwd: actual },
  );
  const common = git.stdout.trimEnd();
  if (git.code !== 0 || !isAbsolutePath(common) || !common.endsWith("/.git")) {
    return false;
  }
  return (await physical(common.slice(0, -5))) === expected;
}

class DiscoveryError extends Error {}

function diagnostic(error) {
  return error instanceof DiscoveryError
    ? error.message
    : "Sandbox discovery failed.";
}

export class SandboxPeers {
  constructor(api) {
    this.api = api;
    this.resolved = new Map();
    this.retry = new Map();
    this.misses = new Map();
    this.machines = null;
    this.pending = new Set();
  }

  async bounded(operation, timeout, start) {
    const request = { until: this.api.now() + timeout };
    const deadline = new Promise((_, reject) => {
      request.expire = () =>
        reject(new DiscoveryError(`${operation} timed out.`));
    });
    this.pending.add(request);
    try {
      return await Promise.race([start(), deadline]);
    } catch (error) {
      if (error instanceof DiscoveryError) throw error;
      throw new DiscoveryError(`${operation} failed.`);
    } finally {
      this.pending.delete(request);
    }
  }

  exec(operation, command, args, options) {
    return this.bounded(operation, options.timeout, () =>
      this.api.exec(command, args, options),
    );
  }

  hc(operation, args) {
    return this.bounded(operation, 10_000, () => this.api.hc(args));
  }

  async resolveBinary() {
    const result = await this.exec(
      "Sandbox executable lookup",
      "/bin/sh",
      ["-c", 'command -v "$1"', "_", "sandbox"],
      {
        timeout: 2500,
        on: null,
      },
    );
    const binary = result.stdout.trim();
    return result.code === 0 && isAbsolutePath(binary) ? binary : null;
  }

  entries() {
    return persistedEntries(this.api.shared(SHARED_KEY));
  }

  save(entry, remove = false) {
    const others = this.entries().filter((e) => e.id !== entry.id);
    this.api.setShared(SHARED_KEY, remove ? others : [...others, entry]);
  }

  hasEvidence(snapshot) {
    return (
      claimSnapshot(snapshot).roots.length > 0 || this.entries().length > 0
    );
  }

  unique(id) {
    const group = claimSnapshot(this.api.snapshot()).claims.get(id);
    return group?.length === 1 ? group[0] : null;
  }

  resolveClaimTree(claim, claims, entries, machines, snapshot) {
    if (!claim.id)
      return { reason: "Waiting for the Sandbox session announcement." };
    if (!claim.valid) return { reason: "Could not verify the Sandbox pane." };
    if (claims.get(claim.id)?.length !== 1)
      return { reason: "Multiple panes claim this Sandbox session." };
    if (this.machineError) return { reason: this.machineError };
    const verified = this.resolved.get(claim.id);
    if (!verified)
      return {
        reason:
          this.retry.get(claim.id)?.reason ??
          "Waiting for Sandbox session discovery.",
      };
    if (!sameClaim(claim, verified.claim))
      return { reason: "Sandbox pane changed. Waiting for verification." };
    if (
      verified.until <= this.api.now() ||
      this.api.now() - this.machineSeen > FRESH_MS
    )
      return { reason: "Session verification expired." };
    const entry = entries.find((e) => e.id === claim.id);
    const machine = machines?.get(peerName(claim.id));
    if (machine?.state !== "connected")
      return { reason: "Guest peer is unreachable." };
    if (!isOwnedMachine(machine, entry))
      return { reason: "Guest peer transport does not match." };
    return guestTree(snapshot.terminals, claim.rootId, claim.id);
  }

  view(snapshot, machines = this.machines) {
    const { claims, roots } = claimSnapshot(snapshot);
    const entries = this.entries();
    const aliases = new Map();
    const workers = [];
    const unknown = new Set();
    for (const claim of roots) {
      const tree = this.resolveClaimTree(
        claim,
        claims,
        entries,
        machines,
        snapshot,
      );
      aliases.set(claim.terminal.address, {
        ...claim,
        root: tree.root,
        reason: tree.reason,
      });
      if (tree.reason) {
        unknown.add(claim.terminal.address);
      } else {
        workers.push(
          ...tree.children.map((row) =>
            row.parent === tree.root.address
              ? { ...row, parent: claim.terminal.address }
              : row,
          ),
        );
      }
    }
    if (entries.some((entry) => !claims.has(entry.id))) {
      unknown.add("unattached");
    }
    const peers = new Set(
      entries
        .filter((e) => isOwnedMachine(machines?.get(peerName(e.id)), e))
        .map((e) => peerName(e.id)),
    );
    const ownsAddress = (address) =>
      typeof address === "string" && peers.has(address.split("/")[0]);
    return {
      aliases,
      workers,
      unknown,
      ownsAddress,
      terminals: [
        ...snapshot.terminals.filter((t) => !ownsAddress(t.address)),
        ...workers,
      ],
    };
  }

  async machineList() {
    const list = parseJson(
      await this.hc("Herdr machine list", ["machine", "ls", "--json"]),
    )?.machines;
    if (
      !Array.isArray(list) ||
      list.some((m) => typeof m?.name !== "string") ||
      new Set(list.map((m) => m.name)).size !== list.length
    ) {
      throw new DiscoveryError("Herdr machine list failed.");
    }
    return new Map(list.map((m) => [m.name, m]));
  }

  tick() {
    for (const request of this.pending) {
      if (request.until <= this.api.now()) request.expire();
    }
    if (!this.api.ready() || !this.hasEvidence(this.api.snapshot())) {
      return null;
    }
    if (this.polling || (this.nextTick ?? 0) > this.api.now()) {
      return this.inFlight ?? this.polling ?? null;
    }
    this.nextTick = this.api.now() + POLL_MS;
    const poll = this.machineList()
      .then((machines) => {
        this.machines = machines;
        this.machineError = undefined;
        this.machineSeen = this.api.now();
      })
      .catch((error) => {
        this.machineError = diagnostic(error);
        this.machines = null;
      })
      .finally(() => {
        this.polling = null;
      });
    this.polling = poll;
    if (this.inFlight) return poll;
    this.inFlight = poll
      .then(() => this.reconcile())
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  async reconcile() {
    const { claims } = claimSnapshot(this.api.snapshot());
    const entries = this.entries();
    for (const [id, group] of claims) {
      const skip =
        entries.length >= MAX_SESSIONS ||
        entries.some((e) => e.id === id) ||
        !group.some((c) => c.valid);
      if (skip) continue;
      const entry = { id };
      this.save(entry);
      entries.push(entry);
    }
    if (!this.machines) return;
    await this.resolveDueEntries(entries, claims);
    await this.cleanupDetached(this.entries());
  }

  async resolveDueEntries(entries, claims) {
    const due = entries.filter((entry) => {
      const group = claims.get(entry.id);
      return (
        group?.length === 1 &&
        group[0].valid &&
        (this.retry.get(entry.id)?.at ?? 0) <= this.api.now()
      );
    });
    await Promise.all(
      due.slice(0, 4).map(async (entry) => {
        const [claim] = claims.get(entry.id);
        let reason;
        try {
          reason = await this.resolve(entry, claim);
        } catch (error) {
          reason = diagnostic(error);
        }
        const attempts = reason
          ? (this.retry.get(entry.id)?.attempts ?? 0) + 1
          : 0;
        const delay = reason
          ? Math.min(30_000, POLL_MS * 2 ** Math.min(4, attempts - 1))
          : 30_000;
        this.retry.set(entry.id, {
          reason,
          attempts,
          at: this.api.now() + delay,
        });
        if (reason) this.resolved.delete(entry.id);
      }),
    );
  }

  async cleanupDetached(entries) {
    const current = claimSnapshot(this.api.snapshot()).claims;
    const detached = entries.filter((entry) => !current.has(entry.id));
    for (const entry of detached) this.resolved.delete(entry.id);
    if (!detached.length || this.api.now() < (this.nextCleanup ?? 0)) return;
    this.nextCleanup = this.api.now() + 6000;
    try {
      await this.cleanup(detached);
    } catch {
      for (const entry of detached) this.misses.delete(entry.id);
    }
  }

  async resolve(entry, claim) {
    const { api } = this;
    const stillCurrent = () =>
      api.ready() && sameClaim(claim, this.unique(entry.id));
    const binary = await this.resolveBinary();
    if (!binary) return "Sandbox executable lookup failed.";
    if (entry.binary && entry.binary !== binary)
      return "Sandbox executable changed.";
    const status = sessionStatus(
      await this.exec(
        "Sandbox session lookup",
        binary,
        ["status", "--session", entry.id, "--json"],
        {
          timeout: 10_000,
          on: null,
        },
      ),
      entry.id,
    );
    if (status.reason) return status.reason;
    if (
      (entry.runtime && entry.runtime !== status.runtime) ||
      (entry.container && entry.container !== status.container)
    ) {
      return "The Sandbox runtime or instance changed.";
    }
    if (!(await projectMatches(this, claim.cwd, status.project)))
      return "Could not match the pane directory to the Sandbox project.";
    const target = socketTransport(entry.id, binary);
    if (!this.machines) return "Herdr machine list is unavailable.";
    if (!target || !stillCurrent())
      return "Sandbox pane changed during discovery.";
    return this.ensureMachine(entry, claim, status, binary, target);
  }

  async ensureMachine(entry, claim, status, binary, target) {
    const name = peerName(entry.id);
    const machine = this.machines?.get(name);
    if (
      machine &&
      (!isOwnedMachine(machine, entry) || machine.target !== target)
    ) {
      return "Guest peer transport does not match.";
    }
    if (!entry.runtime) {
      // Journal before adding the peer so cleanup still knows it if the app exits.
      this.save({
        id: entry.id,
        runtime: status.runtime,
        container: status.container,
        binary,
      });
    }
    if (!machine) {
      const result = await this.hc("Herdr machine registration", [
        "machine",
        "add",
        "--json",
        "--temp",
        "--name",
        name,
        "--via",
        target,
      ]);
      if (result.code !== 0) return "Herdr machine registration failed.";
      if (!this.api.ready() || !sameClaim(claim, this.unique(entry.id))) {
        return "Sandbox pane changed during registration.";
      }
    }
    this.resolved.set(entry.id, { claim, until: this.api.now() + 36_000 });
    return undefined;
  }

  async cleanup(entries) {
    const doc = parseStatusDocument(
      parseJson(
        await this.exec(
          "Sandbox session inventory",
          "sandbox",
          ["status", "--all", "--json"],
          {
            timeout: 5000,
            on: null,
          },
        ),
      ),
    );
    const containers = doc?.containers ?? null;
    for (const entry of entries) {
      const stillActive =
        !containers ||
        (entry.container && entry.runtime !== doc.runtime) ||
        containers.some(
          (c) =>
            c.sessions === null ||
            c.sessions.some((s) => s.id === null || s.id === entry.id),
        ) ||
        claimSnapshot(this.api.snapshot()).claims.has(entry.id);
      if (stillActive) {
        this.misses.delete(entry.id);
        continue;
      }
      const misses = (this.misses.get(entry.id) ?? 0) + 1;
      this.misses.set(entry.id, misses);
      if (misses < 2) continue;
      if (!this.machines) return;
      if (!(await this.removeStalePeer(entry))) continue;
      this.save(entry, true);
      this.misses.delete(entry.id);
      this.retry.delete(entry.id);
    }
  }

  async removeStalePeer(entry) {
    const machine = this.machines.get(peerName(entry.id));
    if (!machine || !entry.container) return true;
    if (!isOwnedMachine(machine, entry)) return false;
    if (
      machine.state !== "unreachable" ||
      entry.binary !== (await this.resolveBinary())
    )
      return false;
    const latest = (await this.machineList()).get(machine.name);
    const snapshot = this.api.snapshot();
    const stillGone =
      isOwnedMachine(latest, entry) &&
      latest.state === "unreachable" &&
      !claimSnapshot(snapshot).claims.has(entry.id) &&
      !snapshot.terminals.some(
        (t) => t.state === "live" && t.address?.startsWith(`${machine.name}/`),
      );
    if (!stillGone) return false;
    const result = await this.hc("Herdr machine removal", [
      "machine",
      "rm",
      machine.name,
      "--json",
    ]);
    return result.code === 0;
  }
}
