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
  if (doc?.schemaVersion !== 1 || !Array.isArray(doc.containers)) {
    return null;
  }
  return doc.containers.every(isValidContainerRow) ? doc : null;
}

export function parseSessionStatus(result, id) {
  if (!usable(UUID, id)) return null;
  const doc = parseStatusDocument(parseJson(result));
  if (doc?.containers.length !== 1) return null;
  const [container] = doc.containers;
  const validSession =
    container.ready === true &&
    container.sessions?.length === 1 &&
    container.sessions[0].id === id;
  const validProject =
    isAbsolutePath(container.project.dir) && container.project.dir !== "/";
  if (!validSession || !validProject) return null;
  return {
    container: container.containerId,
    project: container.project.dir,
  };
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
  const invalidRoot =
    tree.size !== live.length ||
    !parent ||
    parent.parent ||
    parent.labels?.[ROOT_LABEL] !== id ||
    live.some(
      (row) => row !== parent && Object.hasOwn(row.labels ?? {}, ROOT_LABEL),
    );
  if (invalidRoot || !hasValidLineage(tree, rootAddress, prefix)) return null;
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
async function projectMatches(exec, cwd, project) {
  const options = { on: null, timeout: 2500 };
  const physical = async (dir) => {
    const result = await exec("/bin/pwd", ["-P"], { ...options, cwd: dir });
    const resolved = result.stdout.trimEnd();
    return result.code === 0 && isAbsolutePath(resolved) ? resolved : null;
  };
  const [actual, expected] = await Promise.all([
    physical(cwd),
    physical(project),
  ]);
  if (!actual || !expected || expected === "/") return false;
  if (actual === expected || actual.startsWith(`${expected}/`)) return true;
  const git = await exec(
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

async function resolveBinary(exec, name) {
  const result = await exec("/bin/sh", ["-c", 'command -v "$1"', "_", name], {
    timeout: 2500,
    on: null,
  });
  const binary = result.stdout.trim();
  return result.code === 0 && isAbsolutePath(binary) ? binary : null;
}

export class SandboxPeers {
  constructor(api) {
    this.api = api;
    this.resolved = new Map();
    this.retry = new Map();
    this.misses = new Map();
    this.machines = null;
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
    if (!claim.valid || claims.get(claim.id)?.length !== 1) return null;
    const entry = entries.find((e) => e.id === claim.id);
    const verified = this.resolved.get(claim.id);
    const machine = entry ? machines?.get(peerName(entry.id)) : null;
    const fresh =
      sameClaim(claim, verified?.claim) &&
      verified.until > this.api.now() &&
      this.api.now() - this.machineSeen <= FRESH_MS;
    if (!fresh || machine?.state !== "connected") return null;
    if (!isOwnedMachine(machine, entry)) return null;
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
      aliases.set(claim.terminal.address, { ...claim, root: tree?.root });
      if (!tree) {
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
      await this.api.hc(["machine", "ls", "--json"]),
    )?.machines;
    if (
      !Array.isArray(list) ||
      list.some((m) => typeof m?.name !== "string") ||
      new Set(list.map((m) => m.name)).size !== list.length
    ) {
      return null;
    }
    return new Map(list.map((m) => [m.name, m]));
  }

  tick() {
    if (!this.api.ready() || !this.hasEvidence(this.api.snapshot())) {
      return null;
    }
    if (this.polling || (this.nextTick ?? 0) > this.api.now()) {
      return this.inFlight ?? this.polling ?? null;
    }
    this.nextTick = this.api.now() + POLL_MS;
    const poll = this.machineList()
      .catch(() => null)
      .then((machines) => {
        this.machines = machines;
        this.machineSeen = this.api.now();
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
    await this.cleanupDetached(entries);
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
        let ok = false;
        try {
          ok = await this.resolve(entry, claim);
        } catch {
          // Retry with backoff.
        }
        const attempts = ok ? 0 : (this.retry.get(entry.id)?.attempts ?? 0) + 1;
        const delay = ok
          ? 30_000
          : Math.min(30_000, 3000 * 2 ** Math.min(4, attempts - 1));
        this.retry.set(entry.id, { attempts, at: this.api.now() + delay });
        if (!ok) this.resolved.delete(entry.id);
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
    const binary = await resolveBinary(api.exec, "sandbox");
    if (!binary || (entry.binary && entry.binary !== binary)) return false;
    const status = parseSessionStatus(
      await api.exec(binary, ["status", "--session", entry.id, "--json"], {
        timeout: 10_000,
        on: null,
      }),
      entry.id,
    );
    if (
      !status ||
      !stillCurrent() ||
      !(await projectMatches(api.exec, claim.cwd, status.project))
    ) {
      return false;
    }
    if (entry.container && entry.container !== status.container) return false;
    const target = socketTransport(entry.id, binary);
    if (!target || !this.machines || !stillCurrent()) return false;
    return this.ensureMachine(entry, claim, status, binary, target);
  }

  async ensureMachine(entry, claim, status, binary, target) {
    const name = peerName(entry.id);
    const machine = this.machines?.get(name);
    if (
      machine &&
      (!isOwnedMachine(machine, entry) || machine.target !== target)
    ) {
      return false;
    }
    if (!machine) {
      // Journal before adding the peer so cleanup still knows it if the app exits.
      this.save({ id: entry.id, container: status.container, binary });
      const result = await this.api.hc([
        "machine",
        "add",
        "--json",
        "--temp",
        "--name",
        name,
        "--via",
        target,
      ]);
      if (result.code !== 0) return false;
      if (!this.api.ready() || !sameClaim(claim, this.unique(entry.id))) {
        return false;
      }
    }
    this.resolved.set(entry.id, { claim, until: this.api.now() + 36_000 });
    return true;
  }

  async cleanup(entries) {
    const doc = parseStatusDocument(
      parseJson(
        await this.api.exec("sandbox", ["status", "--all", "--json"], {
          timeout: 5000,
          on: null,
        }),
      ),
    );
    const containers = doc?.containers ?? null;
    for (const entry of entries) {
      const stillActive =
        !containers ||
        containers.some(
          (c) =>
            c.sessions === null || c.sessions.some((s) => s.id === entry.id),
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
      entry.binary !== (await resolveBinary(this.api.exec, "sandbox"))
    )
      return false;
    const latest = (await this.machineList())?.get(machine.name);
    const snapshot = this.api.snapshot();
    const stillGone =
      isOwnedMachine(latest, entry) &&
      latest.state === "unreachable" &&
      !claimSnapshot(snapshot).claims.has(entry.id) &&
      !snapshot.terminals.some(
        (t) => t.state === "live" && t.address?.startsWith(`${machine.name}/`),
      );
    if (!stillGone) return false;
    const result = await this.api.hc(["machine", "rm", machine.name, "--json"]);
    return result.code === 0;
  }
}
