import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionTheme,
  ExtensionUiHost,
  KeybindingsManager,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type JSX, type JSXNode, jsx, type KeyEvent, nativeRendering, nativeSupports, signal, untrack } from "@oh-my-pi/pi-tui";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { buildReport, type CostReport } from "./report";
import { loadTranscripts } from "./transcripts";
import { formatCost, type Page, rootPage, textSummary } from "./view";

const COST_COLUMN = 11;
const FOOTER = "↑↓ move · enter open · ← back · r refresh · esc close";
const TOOLTIP_KEYS: Readonly<Record<string, string>> = { escape: "esc", enter: "⏎", left: "←" };

async function collectReport(ctx: ExtensionCommandContext): Promise<CostReport> {
  const sessions = ctx.sessionManager;
  const mainFile = sessions.getSessionFile() ?? undefined;
  const artifacts = sessions.getArtifactsDir() ?? (mainFile?.endsWith(".jsonl") ? mainFile.slice(0, -".jsonl".length) : undefined);
  const transcripts = artifacts ? await loadTranscripts(artifacts) : [];
  // Same-process registry: the only live signal that a transcript is still being written.
  const running = new Set<string>();
  for (const ref of AgentRegistry.global().list()) {
    if (ref.status === "running" && ref.sessionFile) running.add(path.resolve(ref.sessionFile));
  }
  return buildReport({
    mainEntries: sessions.getEntries(),
    mainBranch: sessions.getBranch(),
    mainFile,
    transcripts,
    isRunning: file => running.has(path.resolve(file)),
  });
}

/**
 * A pi-tui node of `kind` with props typed as its JSX tag's. JSX syntax is out: omp's extension
 * loader does not resolve the automatic JSX runtime import.
 */
function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K]): JSXNode {
  return jsx(kind, props as Readonly<Record<string, unknown>>);
}

/**
 * A clickable action (role `omp.btn`) whose click sends `act`: a `button` where the terminal draws
 * that kind, else the row (label, keycap) older Tern builds style by role.
 */
function actionButton(label: string, act: string, keys?: string): JSXNode {
  const title = keys ? `${label}  ${TOOLTIP_KEYS[keys] ?? keys}` : label;
  return () =>
    nativeSupports("button")
      ? node("button", { key: act, role: "omp.btn", text: label, actions: { click: act }, title, keys: keys ? [keys] : undefined })
      : node("row", {
          key: act,
          role: "omp.btn",
          gap: "xs",
          align: "center",
          actions: { click: act },
          title,
          children: [node("text", { text: label }), keys ? node("kbd", { keys: [keys] }) : null],
        });
}

interface Frame {
  key: string;
  page: Page;
  selected: number;
  offset: number;
}

class CostView {
  #stack: Frame[];
  #pageSequence = 0;
  #notice: string | undefined;
  /** Bumped on every state change: the views read it to repaint. */
  readonly #revision = signal(0);

  constructor(
    report: CostReport,
    private readonly ui: ExtensionUiHost,
    private readonly theme: ExtensionTheme,
    private readonly keybindings: KeybindingsManager,
    private readonly done: () => void,
    private readonly reload: () => Promise<CostReport>,
  ) {
    this.#stack = [{ key: `page-${this.#pageSequence++}`, page: rootPage(report), selected: 0, offset: 0 }];
  }

  get #frame(): Frame {
    return this.#stack[this.#stack.length - 1]!;
  }

  #changed(): void {
    this.#revision.set(untrack(this.#revision) + 1);
  }

  /** Tern: a native sheet of semantic nodes. Other terminals: the same dialog drawn as rows. */
  view(): JSXNode {
    const onKey = (key: KeyEvent): boolean => {
      if (key.kind === "release") return false;
      this.#handleKey(key);
      this.#changed();
      return true;
    };
    // The dialog is modal: pastes never reach the editor underneath.
    const onPaste = (): boolean => true;
    if (!nativeRendering()) {
      return node("canvas", {
        paint: width => {
          this.#revision();
          return this.#render(width);
        },
        onKey,
        onPaste,
      });
    }
    return node("overlay", {
      role: "omp.overlay.session-cost",
      head: "Session cost",
      size: "lg",
      anchor: "center",
      modal: true,
      children: node("col", {
        gap: "md",
        onKey,
        onPaste,
        onAction: act => this.#action(act),
        children: () => {
          this.#revision();
          return this.#describe();
        },
      }),
    });
  }

  #handleKey(key: KeyEvent): void {
    const id = key.id;
    const frame = this.#frame;
    const last = Math.max(0, frame.page.rows.length - 1);
    const page = this.#rowCapacity();
    if (this.keybindings.matches(key, "app.interrupt") || id === "q") {
      this.done();
    } else if (id === "escape") {
      if (this.#stack.length > 1) this.#stack.pop();
      else this.done();
    } else if (id === "left" || id === "backspace") {
      this.#back();
    } else if (id === "up" || id === "k") {
      frame.selected = Math.max(0, frame.selected - 1);
    } else if (id === "down" || id === "j") {
      frame.selected = Math.min(last, frame.selected + 1);
    } else if (id === "pageUp") {
      frame.selected = Math.max(0, frame.selected - page);
    } else if (id === "pageDown") {
      frame.selected = Math.min(last, frame.selected + page);
    } else if (id === "home") {
      frame.selected = 0;
    } else if (id === "end") {
      frame.selected = Math.max(0, last);
    } else if (id === "enter" || id === "right") {
      this.#open();
    } else if (id === "r") {
      this.#refresh();
    }
  }

  #back(): void {
    if (this.#stack.length > 1) this.#stack.pop();
  }

  #open(): void {
    const open = this.#frame.page.rows[this.#frame.selected]?.open;
    if (open) this.#stack.push({ key: `page-${this.#pageSequence++}`, page: open(), selected: 0, offset: 0 });
  }

  #refresh(): void {
    this.#notice = "Refreshing…";
    this.reload().then(
      report => {
        this.#stack = [{ key: `page-${this.#pageSequence++}`, page: rootPage(report), selected: 0, offset: 0 }];
        this.#notice = undefined;
        this.#changed();
      },
      (error: unknown) => {
        this.#notice = `Refresh failed: ${error instanceof Error ? error.message : String(error)}`;
        this.#changed();
      },
    );
  }

  #action(act: string): void {
    if (act === "close") this.done();
    else if (act === "back") this.#back();
    else if (act === "refresh") this.#refresh();
    else return;
    this.#changed();
  }

  /** A list event from `frame`'s list; events from a page no longer shown are dropped. */
  #pick(frame: Frame, item: string, activate: boolean): void {
    if (frame !== this.#frame || !item.startsWith("row-")) return;
    const index = Number(item.slice("row-".length));
    if (!Number.isInteger(index) || index < 0 || index >= frame.page.rows.length) return;
    frame.selected = index;
    if (activate) this.#open();
    this.#changed();
  }

  #describe(): JSXNode {
    const frame = this.#frame;
    const { key, page, selected } = frame;
    const nested = this.#stack.length > 1;
    return [
      nested ? node("text", { key: "trail", text: this.#stack.slice(1).map(item => item.page.title).join(" › ") }) : null,
      ...page.header.map((line, index) => node("text", { key: `header-${index}`, spans: [{ t: line, s: "muted" }] })),
      node("list", {
        key,
        selected: page.rows.length ? `row-${selected}` : null,
        empty: page.empty,
        actions: { click: "activate" },
        onSelect: item => this.#pick(frame, item, false),
        onActivate: item => this.#pick(frame, item, true),
        children: page.rows.map((row, index) =>
          node("item", {
            key: `row-${index}`,
            label: [row.muted ? { t: row.label, s: "dim" } : { t: row.label }],
            detail: row.detail,
            value: row.cost === undefined ? undefined : formatCost(row.cost),
            hint: row.open ? ["Open"] : undefined,
          }),
        ),
      }),
      this.#notice ? node("text", { key: "notice", text: this.#notice }) : null,
      node("row", {
        key: "actions",
        role: "omp.actions",
        gap: "sm",
        align: "center",
        children: [
          nested ? actionButton("Back", "back", "left") : null,
          actionButton("Refresh", "refresh", "r"),
          node("spacer", { grow: 1 }),
          actionButton("Close", "close"),
        ],
      }),
    ];
  }

  #rowCapacity(): number {
    return Math.max(5, Math.min(20, this.ui.size().rows - this.#frame.page.header.length - 8));
  }

  #render(width: number): readonly string[] {
    const { theme } = this;
    const frame = this.#frame;
    const { page } = frame;
    const lines = [
      truncate(theme.bold(theme.fg("accent", this.#stack.map(item => item.page.title).join(" › "))), width),
      ...page.header.map(line => truncate(theme.fg("muted", line), width)),
      "",
    ];
    const capacity = this.#rowCapacity();
    if (frame.selected < frame.offset) frame.offset = frame.selected;
    if (frame.selected >= frame.offset + capacity) frame.offset = frame.selected - capacity + 1;
    const textWidth = Math.max(10, width - 2 - COST_COLUMN - 1);
    for (let index = frame.offset; index < Math.min(page.rows.length, frame.offset + capacity); index++) {
      const row = page.rows[index]!;
      const selected = index === frame.selected;
      const label = truncate(row.label + (row.open ? " ›" : ""), textWidth);
      const room = textWidth - visibleWidth(label);
      const detail = row.detail && room > 6 ? truncate(`  ${row.detail}`, room) : "";
      const padding = " ".repeat(Math.max(0, room - visibleWidth(detail)));
      const styledLabel = selected ? theme.bold(theme.fg("accent", label)) : row.muted ? theme.fg("dim", label) : label;
      const cost = (row.cost === undefined ? "" : formatCost(row.cost)).padStart(COST_COLUMN);
      lines.push(
        truncate(
          `${selected ? theme.fg("accent", "❯ ") : "  "}${styledLabel}${theme.fg("dim", detail)}${padding} ${row.muted ? theme.fg("dim", cost) : cost}`,
          width,
        ),
      );
    }
    if (page.rows.length === 0 && page.empty) lines.push(theme.fg("dim", truncate(page.empty, width)));
    const position = page.rows.length > capacity ? `${frame.selected + 1}/${page.rows.length} · ` : "";
    lines.push("", truncate(theme.fg("dim", this.#notice ?? `${position}${FOOTER}`), width));
    return lines;
  }
}

export default function sessionCost(pi: ExtensionAPI) {
  pi.registerCommand("cost", {
    description: "Session cost by main chat, turns, calls, subagents, and advisors",
    handler: async (_args, ctx) => {
      const report = await collectReport(ctx);
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify(textSummary(report), "info");
        return;
      }
      await ctx.ui.custom<void>(
        (ui, theme, keybindings, done) =>
          new CostView(report, ui, theme, keybindings, () => done(), () => collectReport(ctx)).view(),
        { overlay: true },
      );
    },
  });
}
