// Minimal Herdr App Agents sidebar mod with Sandbox guest hc peer discovery.
// Based on Herdr App's shipped agents mod (Apache-2.0, herdrdev/herdr-app).

import { h_flex, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  agents,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  layout,
  machines,
  openOverlay,
  panes,
  props,
  run,
  setAgentOrder,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";
import { SandboxPeers } from "./sandbox-peers.js";

let sharedPeers;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  const collapsedWidth = window()?.platform === "macos" ? 76 : 44;
  const px = narrow() ? (shared("sidebar.width") ?? 268) : collapsedWidth;
  run("layout.resize", { id: "sidebar", px });
}

const clean = (s) =>
  (s ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    const replace =
      !current ||
      (!current.program?.agent &&
        (p.program?.agent || (!current.focused && p.focused)));
    if (replace) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, lead) {
  const prog = lead?.program?.name;
  const live = clean(lead?.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test(
    (lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""),
  );
  const telling =
    live &&
    live !== (lead?.terminal ?? lead?.address) &&
    live !== prog &&
    !path &&
    !live.includes("@") &&
    live.toLowerCase() !== lead?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () =>
  SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  if (p.tint) return svg(p.icon).size(size).flex_none().text_color(color);
  return image(p.icon).w(size).h(size).flex_none();
}

function terminalSnapshot() {
  return { panes: panes(), spaces: spaces(), terminals: terminals() };
}

function readLocalJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

function verifiedSandboxAddresses(native) {
  const guestTerminals = native?.workers ?? [];
  const verifiedSandboxPanes = [...(native?.aliases.values() ?? [])].filter(
    (claim) => claim.root,
  );
  return new Set([
    ...guestTerminals.map((terminal) => terminal.address),
    ...verifiedSandboxPanes.map((claim) => claim.terminal.address),
  ]);
}

function mergeSandboxAliases(rawAgents, native) {
  const list = rawAgents.filter((agent) => !native?.ownsAddress(agent.address));
  for (const claim of native?.aliases.values() ?? []) {
    const { pane, terminal, root, space, tab } = claim;
    const index = list.findIndex((agent) => agent.address === terminal.address);
    const original = list[index];
    const rootStatus = root?.status === "error" ? "blocked" : root?.status;
    const alias = {
      address: terminal.address,
      pane: pane.pane,
      space: space.id,
      space_name: space.name,
      tab: tab.id,
      focused: pane.focused,
      seq: terminal.created_ms ?? 0,
      ...original,
      title: root?.title || original?.title || "Sandbox",
      program: root?.program ?? original?.program ?? pane.program,
      pinned: original?.pinned ?? Boolean(terminal.labels?.["herdr.pinned"]),
      status: original?.status ?? rootStatus,
    };
    if (original) list[index] = alias;
    else list.push(alias);
  }
  return list;
}

function buildRowDetails(list, tabCounts, allPanes, allSpaces) {
  const leads = leadPanes(allPanes);
  const tabs = new Map(
    allSpaces.flatMap((s) => s.tabs).map((tab) => [tab.id, tab]),
  );
  const labels = new Map(
    list.map((a) => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      const computed = tab
        ? title(
            many ? { ...tab, named: false } : tab,
            many ? a : leads.get(a.tab),
          )
        : a.title || a.program?.name || "";
      return [a.address, computed];
    }),
  );
  const detail = new Map(
    list.map((a) => {
      const label = labels.get(a.address);
      return [a.address, /^\d+$/.test(label) ? null : label];
    }),
  );
  const seen = {};
  for (const a of list) {
    const key = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`;
    seen[key] = (seen[key] ?? 0) + 1;
  }
  for (const a of list) {
    if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) {
      detail.set(a.address, labels.get(a.address));
    }
  }
  return { labels, detail };
}

function groupRows(list, byPriority, rankOf) {
  const pinned = list.filter((a) => a.pinned);
  const rest = list.filter((a) => !a.pinned);
  const groups = pinned.length
    ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }]
    : [];
  for (const a of rest) {
    const r = rankOf(a) || RANK.idle;
    const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
    if (groups.at(-1)?.id === id) {
      groups.at(-1).members.push(a);
    } else {
      groups.push({
        id,
        label: byPriority ? SECTION[r] : a.space_name || "",
        status: byPriority ? SECTION_STATUS[r] : null,
        members: [a],
      });
    }
  }
  return groups;
}

export default class Agents extends View {
  timers = new Set();

  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    const changed = readLocalJson("changed", {});
    this.changed =
      changed && typeof changed === "object" && !Array.isArray(changed)
        ? changed
        : {};
    const pendingPins = readLocalJson("pins", []);
    this.pendingPins = Array.isArray(pendingPins) ? pendingPins : [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    if (!checking()) {
      sharedPeers ??= new SandboxPeers({
        snapshot: terminalSnapshot,
        shared,
        setShared,
        exec,
        hc,
        now: Date.now,
        ready: () =>
          machines().some((m) => m.name === null && m.layout === "ready"),
      });
      this.peers = sharedPeers;
      this.timers.add(cx.timer.every(3000, (c) => this.refreshPeers(c)));
      this.timers.add(cx.timer.every(30000, (c) => c.notify()));
    }
  }

  close() {
    this.closed = true;
    for (const timer of this.timers) timer.cancel();
    this.timers.clear();
  }

  refreshPeers(cx) {
    const task = this.peers?.tick();
    if (!task || this.peerNotifying) return;
    this.peerNotifying = true;
    cx.spawn(async (c) => {
      try {
        await task;
      } finally {
        this.peerNotifying = false;
        if (!this.closed) c.notify();
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) {
      if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    }
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  migratePins(all) {
    const listed = new Map(
      all.filter((t) => t.state === "live").map((t) => [t.address, t]),
    );
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(
        div()
          .px(8)
          .pt(4)
          .pb(6)
          .text_size(11)
          .text_color(t.dim)
          .child("Sort agents"),
      )
      .children(
        SORTS.map((s) =>
          h_flex()
            .id(`sort-${s.id}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .text_color(t.foreground)
            .hover((el) => el.bg(t.hover))
            .on_click(() => {
              setShared("agents.sort", s.id);
              closeOverlay(props().overlay);
            })
            .child(
              svg(`mods/workspace-chrome/${s.icon}.svg`)
                .size(14)
                .flex_none()
                .text_color(t.muted),
            )
            .child(div().flex_1().child(s.label))
            .when(s.id === on, (el) =>
              el.child(
                svg("mods/workspace-chrome/check.svg")
                  .size(14)
                  .flex_none()
                  .text_color(t.foreground),
              ),
            ),
        ),
      );
  }

  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((el) => el.bg(t.hover))
      .on_click(() =>
        this.listed.has(k.address)
          ? run("pane.focus", { terminal: k.address })
          : run("terminal.peek", { terminal: k.address }),
      )
      .children(
        s.lines.map((l) =>
          div()
            .self_start()
            .mt(-4)
            .w(9)
            .h(17)
            .mr(4)
            .flex_none()
            .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))
            .when(l === "└" || l === "├", (el) =>
              el.border_b(1.5).rounded_bl(6),
            ),
        ),
      )
      .when(Boolean(pic), (el) => el.child(div().mr(8).child(pic)))
      .child(
        div()
          .flex_1()
          .truncate()
          .text_color(on ? t.foreground : t.muted)
          .child(k.name || k.template || k.program?.name || k.address),
      )
      .when(this.sandboxed.has(k.address), (el) =>
        el.child(this.sandboxBadge(k.address).mr(6)),
      )
      .child(this.status(t, { status: st }, compact));
  }

  sandboxBadge(address) {
    return div()
      .id(`sandbox-${address}`)
      .flex_none()
      .tooltip("Runs in Sandbox")
      .child(image("mods/sandbox-agents/sandbox.svg").w(13).h(16));
  }

  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") {
      return svg("mods/workspace-chrome/spinner.svg")
        .size(12)
        .mx(1)
        .flex_none()
        .text_color(t.working)
        .spin(900);
    }
    if (a.status === "blocked" && compact) {
      return div()
        .size(14)
        .flex_none()
        .rounded(4)
        .bg(`${t.blocked}26`)
        .text_size(10.5)
        .font_bold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .justify_center()
        .child("!");
    }
    if (a.status === "blocked") {
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .rounded(5)
        .bg(`${t.blocked}26`)
        .text_size(10.5)
        .font_semibold()
        .text_color(t.blocked)
        .flex()
        .items_center()
        .child("Needs you");
    }
    if (a.status === "idle") {
      return div()
        .size(7)
        .mx(3)
        .flex_none()
        .rounded(4)
        .border(1.5)
        .border_color(t.idle ?? t.dim);
    }
    return div()
      .size(7)
      .mx(3)
      .flex_none()
      .rounded(4)
      .bg(a.status === "done" ? color : `${t.dim}00`);
  }

  foldButton(t, a, subs) {
    const sts = subs.map((s) => kidStatus(s.t, this.listed));
    const top = sts.reduce(
      (m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m),
      null,
    );
    const open = !this.folded.has(a.address);
    return div()
      .id(`fold-${a.address}`)
      .h(18)
      .px(3)
      .gap(3)
      .flex()
      .items_center()
      .rounded(4)
      .text_size(11)
      .text_color(open ? t.dim : (t[top] ?? t.dim))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, c) => {
        c.stop_propagation();
        if (open) this.folded.add(a.address);
        else this.folded.delete(a.address);
        c.notify();
      })
      .child(
        svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`)
          .size(11)
          .flex_none(),
      )
      .when(!open, (el) => el.child(String(subs.length)));
  }

  pinButton(t, a) {
    const isPinned = a.pinned;
    return div()
      .id(`pin-${a.address}`)
      .flex_none()
      .p(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(isPinned ? "Unpin" : "Pin to the top")
      .on_click((_e, c) => {
        c.stop_propagation();
        run("terminal.pin", { terminal: a.address, pinned: !isPinned });
        this.hovered = null;
        c.notify();
      })
      .child(
        svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(
          13,
        ),
      );
  }

  collapsedAgentRow(t, a, i) {
    return h_flex()
      .id(`ag-${a.address}`)
      .h(26)
      .mx(6)
      .px(2)
      .rounded(6)
      .flex_none()
      .items_center()
      .gap(4)
      .when(a.focused, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .whitespace_nowrap()
          .text_right()
          .text_color(a.focused ? t.foreground : t.muted)
          .child(String(i + 1)),
      )
      .child(
        h_flex()
          .w(14)
          .flex_none()
          .items_center()
          .justify_center()
          .child(this.status(t, a, true)),
      );
  }

  agentRow(t, a, i, subs, state) {
    const { collapsed, byPriority, now, labels, detail } = state;
    if (collapsed) return this.collapsedAgentRow(t, a, i);
    const pic = icon(a.program, 16, t.foreground);
    const label = labels.get(a.address);
    const more = detail.get(a.address);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const when = this.since(a);
    const idle = a.status === "idle" && !a.focused;
    const full = byPriority || a.pinned;
    const fallbackName = /^\d+$/.test(label) ? a.program?.name || label : label;
    const name = full ? a.space_name || label : (more ?? fallbackName);
    return h_flex()
      .id(`ag-${a.address}`)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .when(a.focused, (el) => el.bg(t.selected))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((on, c) => {
        if (on) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        c.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(Boolean(pic), (el) =>
        el.child(
          div()
            .id(`agent-fold-${a.address}`)
            .when(subs.length > 0, (d) =>
              d.on_click((_e, c) => {
                c.stop_propagation();
                if (this.folded.has(a.address)) this.folded.delete(a.address);
                else this.folded.add(a.address);
                c.notify();
              }),
            )
            .child(pic),
        ),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(5)
          .items_center()
          .child(
            div()
              .min_w(0)
              .max_w(full && more ? 120 : 200)
              .truncate()
              .text_color(idle ? t.muted : t.foreground)
              .child(name),
          )
          .when(full && Boolean(more), (el) =>
            el.child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_color(t.dim)
                .child(`\u00b7 ${more}`),
            ),
          ),
      )
      .when(this.sandboxed.has(a.address), (el) =>
        el.child(this.sandboxBadge(a.address)),
      )
      .when(Boolean(machine), (el) =>
        el.child(div().text_size(10).text_color(t.dim).child(machine)),
      )
      .when(subs.length > 0, (el) => el.child(this.foldButton(t, a, subs)))
      .when(this.hovered === a.address, (el) => el.child(this.pinButton(t, a)))
      .when(this.hovered !== a.address && Boolean(when), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(t.dim)
            .child(duration(now - when)),
        ),
      )
      .child(this.status(t, a, byPriority && !a.pinned));
  }

  groupHeader(t, g, byPriority) {
    const open = !this.folded.has(g.id);
    const top = g.members.reduce(
      (m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m),
      null,
    );
    return h_flex()
      .id(g.id)
      .px(8)
      .pt(8)
      .h(30)
      .flex_none()
      .gap(6)
      .items_center()
      .text_size(11)
      .font_medium()
      .cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, c) => {
        if (open) this.folded.add(g.id);
        else this.folded.delete(g.id);
        c.notify();
      })
      .child(
        div()
          .truncate()
          .text_color(t[g.status] ?? t.dim)
          .child(g.label),
      )
      .when(byPriority || !open, (el) =>
        el.child(div().text_color(t.dim).child(String(g.members.length))),
      )
      .child(div().flex_1())
      .when(!open, (el) =>
        el
          .when(!byPriority && top && top !== "idle", (inner) =>
            inner.child(this.status(t, { status: top }, true)),
          )
          .child(
            svg("mods/workspace-chrome/chevron-right.svg")
              .size(11)
              .flex_none()
              .text_color(t.dim),
          ),
      );
  }

  sidebarHeader(t, sort) {
    return h_flex()
      .px(16)
      .h(41)
      .pt(14)
      .pb(5)
      .flex_none()
      .items_center()
      .justify_between()
      .child(
        div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"),
      )
      .child(
        div()
          .id("ag-sort")
          .text_size(11)
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(() =>
            openOverlay({
              mod: "sandbox-agents",
              kind: "popup",
              width: 200,
              height: 140,
              props: { sortMenu: true },
            }),
          )
          .tooltip(`Sort agents: ${sort.label}`)
          .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
      );
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const snapshot = terminalSnapshot();
    this.refreshPeers(cx);
    const native = this.peers?.view(snapshot);
    this.sandboxed = verifiedSandboxAddresses(native);
    const all = native?.terminals ?? snapshot.terminals;
    const collapsed = narrow();
    const sort = sortOf();
    let list = mergeSandboxAliases(agents(), native);
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(snapshot.terminals);
    const shown = focused()?.shown ?? focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    const nested = new Set(
      collapsed
        ? []
        : list.flatMap((a) =>
            this.tree(all, a.address).map((s) => s.t.address),
          ),
    );
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const kidRank = (k) => {
      const s = kidStatus(k, this.listed);
      return RANK[s === "done" ? "idle" : s] ?? 0;
    };
    const urgency = new Map(
      list.map((a) => [
        a.address,
        Math.max(
          this.rank(a),
          ...this.tree(all, a.address).map((s) => kidRank(s.t)),
        ),
      ]),
    );
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) {
      list = [...list].sort(
        (x, y) =>
          rankOf(y) - rankOf(x) ||
          this.since(y) - this.since(x) ||
          y.seq - x.seq,
      );
    }
    const ordered = [
      ...list.filter((a) => a.pinned),
      ...list.filter((a) => !a.pinned),
    ];
    setAgentOrder(ordered.map((a) => a.address));
    const { labels, detail } = buildRowDetails(
      ordered,
      tabCounts,
      snapshot.panes,
      snapshot.spaces,
    );
    const rowState = { collapsed, byPriority, now, labels, detail };
    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const row = this.agentRow(t, a, i, subs, rowState);
      if (this.folded.has(a.address)) return [row];
      return [row, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };
    const groups = groupRows(ordered, byPriority, rankOf);
    const rows = collapsed
      ? ordered.flatMap(withKids)
      : groups.flatMap((g) => [
          this.groupHeader(t, g, byPriority),
          ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids)),
        ]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) => el.child(this.sidebarHeader(t, sort)))
      .when(ordered.length === 0 && !collapsed, (el) =>
        el.child(
          div()
            .px(12)
            .text_size(12)
            .text_color(t.dim)
            .child(
              "No agent status yet. Agents show up here when they report their status.",
            ),
        ),
      )
      .child(
        v_flex()
          .id("ag-list")
          .flex_1()
          .min_h(0)
          .px(collapsed ? 0 : 8)
          .overflow_y_scrollbar()
          .mode("always")
          .children(rows),
      )
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
