import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionTheme,
  ExtensionUiHost,
  KeybindingsManager,
  KeyId,
} from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import { type JSX, type JSXNode, jsx, type KeyEvent, nativeRendering, nativeSupports, signal, untrack } from "@oh-my-pi/pi-tui";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
  changeCount,
  type DiffPart,
  extractRewrite,
  firstPassPrompt,
  INTENSITIES,
  INTENSITY_HINTS,
  type Intensity,
  nextPassPrompt,
  type PolishConfig,
  readConfig,
  sameText,
  wordDiff,
} from "./polish";

const PLUGIN = "prompt-polish";
const PASS_TIMEOUT_MS = 120_000;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// Terminal control characters from model output must never reach the screen; keep newlines and tabs.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const TOOLTIP_KEYS: Readonly<Record<string, string>> = { escape: "esc", enter: "⏎" };

interface ButtonOptions {
  /** Sibling identity key; defaults to the action id. */
  readonly key?: string;
  /** Key id of the keyboard path the button mirrors, drawn as a keycap. */
  readonly keys?: string;
  /** The view's hero action. */
  readonly tone?: "accent";
  /** Tooltip; defaults to the label plus the keycap. */
  readonly title?: string;
  /** Why the action cannot run now: the button dims and a click sends nothing. */
  readonly disabled?: string;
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
function actionButton(label: string, act: string, options: ButtonOptions = {}): JSXNode {
  const { keys, disabled } = options;
  const title = options.title ?? (keys ? `${label}  ${TOOLTIP_KEYS[keys] ?? keys}` : label);
  const tone = disabled === undefined ? options.tone : "muted";
  const key = options.key ?? act;
  return () =>
    nativeSupports("button")
      ? node("button", {
          key,
          role: "omp.btn",
          text: label,
          actions: { click: act },
          title,
          keys: keys ? [keys] : undefined,
          variant: tone === "accent" ? "primary" : undefined,
          tone,
          disabled: disabled === undefined ? undefined : disabled || true,
        })
      : node("row", {
          key,
          role: "omp.btn",
          gap: "xs",
          align: "center",
          actions: disabled === undefined ? { click: act } : undefined,
          title,
          tone,
          children: [node("text", { text: label }), keys ? node("kbd", { keys: [keys] }) : null],
        });
}

async function loadConfig(cwd: string): Promise<{ config: PolishConfig; warnings: string[] }> {
  try {
    return readConfig(await getPluginSettings(PLUGIN, cwd));
  } catch (error) {
    const { config } = readConfig({});
    return { config, warnings: [`cannot read settings (${error instanceof Error ? error.message : String(error)})`] };
  }
}

interface Candidate {
  text: string;
  edited: boolean;
  intensity: Intensity;
}

/** Revise the current candidate with notes, or rewrite the original draft at a (new) level. */
type PassRequest = { notes: string } | { intensity: Intensity };

/** One polishing run: the draft, every candidate so far, and the side-turn lineage for follow-up passes. */
class PolishRun {
  readonly candidates: Candidate[] = [];
  index = -1;
  #history: Message[] = [];
  #conversationKey = crypto.randomUUID();

  constructor(
    private readonly ctx: ExtensionContext,
    readonly draft: string,
    /** Level of the pass running or last started; shown while working and used to retry a failed first pass. */
    public intensity: Intensity,
    private readonly lifetime: AbortSignal,
  ) {}

  get current(): Candidate | undefined {
    return this.candidates[this.index];
  }

  add(candidate: Candidate): void {
    this.candidates.push(candidate);
    this.index = this.candidates.length - 1;
  }

  async pass(request: PassRequest, signal: AbortSignal): Promise<void> {
    const current = this.current;
    let promptText: string;
    if ("intensity" in request || !current) {
      this.intensity = "intensity" in request ? request.intensity : this.intensity;
      promptText = firstPassPrompt(this.draft, this.intensity);
    } else {
      this.intensity = current.intensity;
      promptText = nextPassPrompt(current.text, request.notes, this.intensity);
    }
    const intensity = this.intensity;
    const timeout = AbortSignal.timeout(PASS_TIMEOUT_MS);
    try {
      const { replyText, assistantMessage } = await this.ctx.runEphemeralTurn!({
        promptText,
        history: this.#history,
        conversationKey: this.#conversationKey,
        // Tool definitions stay so the side turn reuses the conversation's prompt cache; calls are discarded.
        minimizeEffort: true,
        dedupeReply: false,
        replyMaxBytes: Infinity,
        signal: AbortSignal.any([signal, this.lifetime, timeout]),
      });
      if (assistantMessage.stopReason === "error" || assistantMessage.stopReason === "aborted") {
        throw new Error(assistantMessage.errorMessage ?? `The request ${assistantMessage.stopReason === "error" ? "failed" : "was aborted"}.`);
      }
      const extracted = extractRewrite(replyText);
      if (!extracted.ok) throw new Error(failureReason(extracted.reason, assistantMessage));
      this.#history.push({ role: "user", content: promptText, timestamp: Date.now() }, assistantMessage);
      this.add({ text: extracted.text, edited: false, intensity });
    } catch (error) {
      // A failed or cancelled request must not anchor the next attempt to its provider lineage.
      this.#conversationKey = crypto.randomUUID();
      if (timeout.aborted && !signal.aborted) throw new Error(`No rewrite within ${PASS_TIMEOUT_MS / 1000} s.`);
      throw error;
    }
  }
}

function failureReason(reason: string, message: AssistantMessage): string {
  if (message.content.some(part => part.type === "toolCall")) return `${reason} The model tried to call a tool instead.`;
  if (message.stopReason === "length") return `${reason} The output limit was reached.`;
  return reason;
}

type Outcome = "accept" | "edit" | "refine" | "cancel";
type ViewName = "rewrite" | "changes" | "original";
const VIEWS: readonly ViewName[] = ["rewrite", "changes", "original"];
const VIEW_LABELS: Record<ViewName, string> = { rewrite: "Rewrite", changes: "Changes", original: "Original" };

class PolishView {
  #view: ViewName = "rewrite";
  #scroll = 0;
  #working: AbortController | undefined;
  #startedAt = 0;
  #timer: Timer | undefined;
  #notice: string | undefined;
  #diff: { candidate: Candidate; parts: DiffPart[] } | undefined;
  #closed = false;
  /** Tern draws semantic nodes; other terminals draw `#render`'s rows. Fixed when the dialog opens. */
  readonly #native = nativeRendering();
  /** Bumped on every state change: the views read it to repaint. */
  readonly #revision = signal(0);

  constructor(
    private readonly run: PolishRun,
    private readonly ui: ExtensionUiHost,
    private readonly theme: ExtensionTheme,
    private readonly keybindings: KeybindingsManager,
    private readonly done: (outcome: Outcome) => void,
    pending: PassRequest | undefined,
  ) {
    if (pending) this.#start(pending);
  }

  #changed(): void {
    this.#revision.set(untrack(this.#revision) + 1);
  }

  view(): JSXNode {
    const onKey = (key: KeyEvent): boolean => {
      if (key.kind === "release") return false;
      this.#handleKey(key);
      this.#changed();
      return true;
    };
    // The dialog is modal: pastes never reach the editor underneath.
    const onPaste = (): boolean => true;
    if (!this.#native) {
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
      role: "omp.overlay.prompt-polish",
      head: "Polish prompt",
      size: "lg",
      anchor: "center",
      modal: true,
      children: node("col", {
        gap: "md",
        onKey,
        onPaste,
        onAction: act => {
          this.#act(act);
          this.#changed();
        },
        children: () => {
          this.#revision();
          return this.#describe();
        },
      }),
    });
  }

  #start(request: PassRequest): void {
    const controller = new AbortController();
    this.#working = controller;
    this.#notice = undefined;
    this.#startedAt = Date.now();
    // Tern shows no elapsed time; only the rows need a clock.
    if (!this.#native) this.#timer = setInterval(() => this.#changed(), 100);
    this.run.pass(request, controller.signal).then(
      () => {
        this.#view = "rewrite";
        this.#scroll = 0;
      },
      (error: unknown) => {
        if (controller.signal.aborted) this.#notice = "Cancelled; nothing changed.";
        else this.#notice = error instanceof Error ? error.message : String(error);
      },
    ).finally(() => {
      clearInterval(this.#timer);
      this.#working = undefined;
      if (this.#closed) return;
      // Cancelling the very first pass leaves nothing to review.
      if (controller.signal.aborted && !this.run.current) this.#close("cancel");
      else this.#changed();
    });
  }

  #close(outcome: Outcome): void {
    if (this.#closed) return;
    this.#closed = true;
    this.done(outcome);
  }

  #handleKey(key: KeyEvent): void {
    const id = key.id;
    if (id === "escape" || this.keybindings.matches(key, "app.interrupt") || id === "q") this.#act("cancel");
    else if (id === "enter" || id === "a") this.#act("accept");
    else if (id === "e") this.#act("edit");
    else if (id === "r") this.#act("refine");
    else if (id === "b") this.#act("previous");
    else if (id === "f") this.#act("next");
    else if (id === "tab" || id === "v") this.#act("cycle");
    else if (id === "d") this.#act("view:changes");
    else if (id === "o") this.#act("view:original");
    else if (/^[1-9]$/.test(id) && INTENSITIES[Number(id) - 1]) this.#act(`style:${INTENSITIES[Number(id) - 1]}`);
    else if (id === "up" || id === "k") this.#scroll = Math.max(0, this.#scroll - 1);
    else if (id === "down" || id === "j") this.#scroll++;
    else if (id === "pageUp") this.#scroll = Math.max(0, this.#scroll - this.#bodyRows());
    else if (id === "pageDown") this.#scroll += this.#bodyRows();
    else if (id === "home") this.#scroll = 0;
    else if (id === "end") this.#scroll = Number.MAX_SAFE_INTEGER;
  }

  #act(action: string): void {
    if (this.#working) {
      if (action === "cancel") this.#working.abort();
      return;
    }
    const current = this.run.current;
    if (action === "cancel") this.#close("cancel");
    else if (action.startsWith("style:")) this.#start({ intensity: action.slice(6) as Intensity });
    else if (!current) {
      // Only the first pass failed: retry it in place.
      if (action === "refine" || action === "retry") this.#start({ notes: "" });
    } else if (action === "accept") this.#close("accept");
    else if (action === "edit") this.#close("edit");
    else if (action === "refine") this.#close("refine");
    else if (action === "previous" && this.run.index > 0) this.#select(this.run.index - 1);
    else if (action === "next" && this.run.index < this.run.candidates.length - 1) this.#select(this.run.index + 1);
    else if (action === "cycle") this.#show(VIEWS[(VIEWS.indexOf(this.#view) + 1) % VIEWS.length]!);
    else if (action.startsWith("view:")) this.#show(action.slice(5) as ViewName);
  }

  #select(index: number): void {
    this.run.index = index;
    this.#scroll = 0;
    this.#notice = undefined;
  }

  #show(view: ViewName): void {
    this.#view = view;
    this.#scroll = 0;
  }

  #diffParts(candidate: Candidate): DiffPart[] {
    if (this.#diff?.candidate !== candidate) this.#diff = { candidate, parts: wordDiff(this.run.draft, candidate.text) };
    return this.#diff.parts;
  }

  #meta(candidate: Candidate | undefined): string {
    const parts: string[] = [this.#working || !candidate ? this.run.intensity : candidate.intensity];
    if (candidate && this.run.candidates.length > 1) parts.push(`${this.run.index + 1}/${this.run.candidates.length}`);
    if (candidate?.edited) parts.push("edited");
    if (candidate && sameText(candidate.text, this.run.draft)) parts.push("already good");
    return parts.join(" · ");
  }

  #bodyRows(): number {
    return Math.max(4, Math.floor(this.ui.size().rows * 0.9) - 9);
  }

  /** Styled physical lines of the active view, wrapped to `width`. */
  #bodyLines(candidate: Candidate, width: number): string[] {
    const { theme } = this;
    const logical: string[] = [""];
    const append = (value: string, style: (segment: string) => string) => {
      const pieces = value.replace(CONTROL, "").split("\n");
      pieces.forEach((piece, index) => {
        if (index > 0) logical.push("");
        if (piece) logical[logical.length - 1] += style(piece);
      });
    };
    if (this.#view === "changes") {
      for (const part of this.#diffParts(candidate)) {
        if (part.kind === "same") append(part.text, segment => segment);
        else if (part.kind === "add") append(part.text, segment => theme.fg("success", segment));
        else append(part.text, segment => theme.fg("error", theme.strikethrough(segment)));
      }
    } else {
      append(this.#view === "rewrite" ? candidate.text : this.run.draft, segment => segment);
    }
    return logical.flatMap(line => (line ? wrap(line, width) : [""]));
  }

  #render(width: number): readonly string[] {
    const { theme } = this;
    const candidate = this.run.current;
    const lines = [
      truncate(`${theme.bold(theme.fg("accent", "Polish prompt"))}${theme.fg("dim", `  ${this.#meta(candidate)}`)}`, width),
    ];
    if (this.#working) {
      const elapsed = Date.now() - this.#startedAt;
      const frame = SPINNER[Math.floor(elapsed / 100) % SPINNER.length]!;
      lines.push(
        "",
        truncate(`${theme.fg("accent", frame)} Rewriting… ${theme.fg("dim", `${Math.floor(elapsed / 1000)} s`)}`, width),
        "",
        theme.fg("dim", "esc cancel"),
      );
      return lines;
    }
    if (!candidate) {
      lines.push(
        "",
        ...wrap(theme.fg("error", (this.#notice ?? "No rewrite.").replace(CONTROL, "")), width),
        "",
        truncate(this.#styleLine(this.run.intensity), width),
        "",
        theme.fg("dim", "r retry · 1–3 retry in that style · esc close"),
      );
      return lines;
    }
    const changes = changeCount(this.#diffParts(candidate));
    lines.push(
      truncate(
        VIEWS.map(view => {
          const label = view === "changes" ? `${VIEW_LABELS[view]} (${changes})` : VIEW_LABELS[view];
          return view === this.#view ? theme.bold(theme.fg("accent", `[${label}]`)) : theme.fg("dim", ` ${label} `);
        }).join(" "),
        width,
      ),
      truncate(this.#styleLine(candidate.intensity), width),
      "",
    );
    const body = this.#bodyLines(candidate, Math.max(10, width));
    const rows = this.#bodyRows();
    this.#scroll = Math.min(this.#scroll, Math.max(0, body.length - rows));
    lines.push(...body.slice(this.#scroll, this.#scroll + rows));
    const position = body.length > rows ? `${this.#scroll + 1}–${Math.min(body.length, this.#scroll + rows)}/${body.length} · ` : "";
    const history = this.run.candidates.length > 1 ? " · b/f previous/next" : "";
    lines.push(
      "",
      truncate(
        this.#notice
          ? theme.fg("warning", this.#notice.replace(CONTROL, ""))
          : theme.fg("dim", `${position}enter use · e edit · r another pass · 1–3 restyle · tab view${history} · esc keep original`),
        width,
      ),
    );
    return lines;
  }

  /** Levels with their number keys; `active` is the level of what is on screen. */
  #styleLine(active: Intensity): string {
    const { theme } = this;
    const levels = INTENSITIES.map((level, index) =>
      level === active ? theme.bold(theme.fg("accent", `[${index + 1} ${level}]`)) : theme.fg("dim", ` ${index + 1} ${level} `),
    );
    return `${theme.fg("dim", "Style ")}${levels.join(" ")}${theme.fg("dim", `  ${INTENSITY_HINTS[active]}`)}`;
  }

  #styleButtons(active: Intensity): JSXNode[] {
    return INTENSITIES.map((level, index) =>
      actionButton(level, `style:${level}`, {
        key: `style-${level}`,
        keys: String(index + 1),
        title: `Rewrite the original in the ${level} style: ${INTENSITY_HINTS[level]}`,
        tone: level === active ? "accent" : undefined,
      }),
    );
  }

  #describe(): JSXNode {
    const candidate = this.run.current;
    const head = node("text", { key: "head", spans: [{ t: "Polish prompt", s: "strong" }, { t: `  ${this.#meta(candidate)}`, s: "dim" }] });
    if (this.#working) {
      return [
        head,
        node("text", { key: "working", spans: [{ t: "Rewriting…", s: "accent" }] }),
        node("row", {
          key: "actions",
          role: "omp.actions",
          gap: "sm",
          align: "center",
          children: [node("spacer", { grow: 1 }), actionButton("Cancel", "cancel", { keys: "escape" })],
        }),
      ];
    }
    if (!candidate) {
      return [
        head,
        node("text", { key: "error", spans: [{ t: (this.#notice ?? "No rewrite.").replace(CONTROL, ""), s: "error" }] }),
        node("row", {
          key: "actions",
          role: "omp.actions",
          gap: "sm",
          align: "center",
          children: [
            actionButton("Retry", "retry", { keys: "r", tone: "accent" }),
            ...this.#styleButtons(this.run.intensity),
            node("spacer", { grow: 1 }),
            actionButton("Close", "cancel", { keys: "escape" }),
          ],
        }),
      ];
    }
    const changes = changeCount(this.#diffParts(candidate));
    const body =
      this.#view === "changes"
        ? node("text", {
            key: "body",
            spans: this.#diffParts(candidate).map((part): TspSpan => {
              const t = part.text.replace(CONTROL, "");
              return part.kind === "add" ? { t, s: "success" } : part.kind === "del" ? { t, s: "error del" } : { t };
            }),
          })
        : node("text", { key: "body", text: (this.#view === "rewrite" ? candidate.text : this.run.draft).replace(CONTROL, "") });
    const history =
      this.run.candidates.length > 1
        ? [
            actionButton("Previous", "previous", { keys: "b", disabled: this.run.index > 0 ? undefined : "First candidate" }),
            actionButton("Next", "next", { keys: "f", disabled: this.run.index < this.run.candidates.length - 1 ? undefined : "Latest candidate" }),
          ]
        : [];
    return [
      head,
      node("row", {
        key: "views",
        role: "omp.actions",
        gap: "sm",
        align: "center",
        children: [
          ...VIEWS.map(view =>
            actionButton(view === "changes" ? `${VIEW_LABELS[view]} (${changes})` : VIEW_LABELS[view], `view:${view}`, {
              key: `view-${view}`,
              tone: view === this.#view ? "accent" : undefined,
            }),
          ),
          node("spacer", { grow: 1 }),
          ...this.#styleButtons(candidate.intensity),
        ],
      }),
      body,
      this.#notice ? node("text", { key: "notice", spans: [{ t: this.#notice.replace(CONTROL, ""), s: "warning" }] }) : null,
      node("row", {
        key: "actions",
        role: "omp.actions",
        gap: "sm",
        align: "center",
        children: [
          ...history,
          actionButton("Edit", "edit", { keys: "e" }),
          actionButton("Another pass", "refine", { keys: "r" }),
          node("spacer", { grow: 1 }),
          actionButton("Keep original", "cancel", { keys: "escape" }),
          actionButton("Use rewrite", "accept", { keys: "enter", tone: "accent" }),
        ],
      }),
    ];
  }
}

export default async function promptPolish(pi: ExtensionAPI) {
  const startup = await loadConfig(process.cwd());
  const shortcut = startup.config.shortcut;
  let lifetime = new AbortController();
  let busy = false;
  let lastReplacement: { previous: string; inserted: string } | undefined;

  async function polish(ctx: ExtensionContext, draft: string): Promise<void> {
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      ctx.ui.notify("prompt-polish needs the interactive TUI.", "warning");
      return;
    }
    if (!ctx.runEphemeralTurn) {
      ctx.ui.notify("This OMP session cannot run side turns, so prompt-polish is unavailable.", "error");
      return;
    }
    if (!draft.trim()) {
      ctx.ui.notify(`Type a draft first, then press ${shortcut} (or run /polish <draft>).`, "info");
      return;
    }
    if (busy) {
      ctx.ui.notify("A polish is already open.", "warning");
      return;
    }
    busy = true;
    try {
      const { config, warnings } = await loadConfig(ctx.cwd);
      if (warnings.length) ctx.ui.notify(`prompt-polish settings: ${warnings.join("; ")}; using defaults.`, "warning");
      // What the editor holds now; accepting replaces it only if it is still unchanged.
      const expectedEditor = ctx.ui.getEditorText();
      let intensity: Intensity;
      if (config.intensity === "ask") {
        const labels = INTENSITIES.map(level => `${level} — ${INTENSITY_HINTS[level]}`);
        const choice = await ctx.ui.select("Polish style", labels);
        if (choice === undefined || !labels.includes(choice)) return;
        intensity = INTENSITIES[labels.indexOf(choice)]!;
      } else {
        intensity = config.intensity;
      }
      const run = new PolishRun(ctx, draft, intensity, lifetime.signal);
      let request: PassRequest | undefined = { intensity };
      for (;;) {
        if (lifetime.signal.aborted) return;
        const pending = request;
        request = undefined;
        const outcome = await ctx.ui.custom<Outcome>(
          (ui, theme, keybindings, done) => new PolishView(run, ui, theme, keybindings, done, pending).view(),
          { overlay: true },
        );
        const candidate = run.current;
        if (outcome === "cancel" || !candidate) return;
        if (outcome === "edit") {
          const edited = await ctx.ui.editor("Edit rewrite", candidate.text);
          if (edited !== undefined && edited.trim() && edited !== candidate.text) {
            run.add({ text: edited, edited: true, intensity: candidate.intensity });
          }
          continue;
        }
        if (outcome === "refine") {
          const notes = await ctx.ui.input("Another pass", "What should change? Leave empty for a different take.");
          if (notes !== undefined) request = { notes };
          continue;
        }
        const current = ctx.ui.getEditorText();
        if (current === candidate.text) {
          ctx.ui.notify("The editor already holds this text; nothing changed.", "info");
          return;
        }
        if (
          current !== expectedEditor &&
          !(await ctx.ui.confirm("Replace editor text?", "The editor changed since polishing started. Replace it with the rewrite?"))
        ) {
          continue;
        }
        ctx.ui.setEditorText(candidate.text);
        lastReplacement = { previous: current, inserted: candidate.text };
        ctx.ui.notify("Rewrite placed in the editor, not sent. /polish-undo restores the previous text.", "info");
        return;
      }
    } finally {
      busy = false;
    }
  }

  pi.registerShortcut(shortcut as KeyId, {
    description: "Polish the draft in the editor into a clearer prompt",
    handler: ctx => polish(ctx, ctx.ui.getEditorText()),
  });

  pi.registerCommand("polish", {
    description: "Rewrite a draft into a clearer prompt and review it before use",
    handler: (args, ctx) => polish(ctx, args),
  });

  pi.registerCommand("polish-undo", {
    description: "Put back the editor text the last accepted rewrite replaced",
    handler: async (_args, ctx) => {
      const replacement = lastReplacement;
      if (!replacement) {
        ctx.ui.notify("No rewrite to undo in this session.", "info");
        return;
      }
      const current = ctx.ui.getEditorText();
      // Typing the command usually empties the editor; anything else is newer work worth confirming.
      if (
        current.trim() &&
        current !== replacement.inserted &&
        !(await ctx.ui.confirm("Restore previous draft?", "The editor holds other text. Replace it with the draft from before the rewrite?"))
      ) {
        return;
      }
      ctx.ui.setEditorText(replacement.previous);
      lastReplacement = undefined;
    },
  });

  pi.on("session_start", (_event, ctx) => {
    lifetime = new AbortController();
    if (ctx.agent.kind !== "main" || !ctx.hasUI) return;
    if (startup.warnings.length) ctx.ui.notify(`prompt-polish settings: ${startup.warnings.join("; ")}; using defaults.`, "warning");
    const conflict = pi.getShortcutConflict(shortcut as KeyId);
    if (conflict) {
      ctx.ui.notify(`prompt-polish shortcut ${shortcut} is taken (${conflict.kind}); use /polish or set another shortcut.`, "warning");
    }
  });

  pi.on("session_shutdown", () => {
    lifetime.abort();
    lastReplacement = undefined;
  });
}
