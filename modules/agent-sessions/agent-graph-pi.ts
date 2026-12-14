/**
 * Durable per-invocation agent tracing.
 *
 * The outbox works without a collector or a running Emacs.  Publishing is an
 * optimization; the collector must also scan this file itself.  Failures are
 * deliberately invisible to the model and never become extension diagnostics
 * in the conversation.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const GRAPH_SCHEMA_VERSION = 1;
export interface GraphEvent {
  schema_version: number;
  event_id: string;
  agent_instance_id: string;
  source_seq: number;
  occurred_at: string;
  kind: string;
  payload: Record<string, unknown>;
}
export interface GraphIdentity {
  root_trace_id: string;
  agent_instance_id: string;
  parent_instance_id: string | null;
  spawn_id: string | null;
  spawn_tool_call_id: string | null;
}
export interface ChildTrace {
  identity: GraphIdentity;
  env: NodeJS.ProcessEnv;
  attempted(pid: number | undefined): void;
  finished(exitCode: number | null, error?: string): void;
}
interface JournalOptions {
  identity: GraphIdentity;
  rootDir?: string;
  publish?: boolean;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function text(value: unknown, limit = 500): string | undefined {
  return typeof value === "string" ? value.slice(0, limit) : undefined;
}
function outboxRoot(): string {
  return nonEmpty(process.env.AGENT_GRAPH_OUTBOX_ROOT) ||
    path.join(os.homedir(), ".pi", "agent", "graph-outbox");
}
function safeFileName(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) {
    throw new Error("Invalid agent graph instance id");
  }
  return id;
}
function atomicJson(file: string, value: unknown, mode = 0o600): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* Already renamed. */ }
  }
}
export function processIdentity(pid = process.pid): Record<string, unknown> {
  const answer: Record<string, unknown> = { pid, hostname: os.hostname() };
  try {
    const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", timeout: 1000,
    });
    const start = result.stdout?.trim();
    if (start) answer.start_time = start;
  } catch { /* Liveness remains unknown without a start time. */ }
  return answer;
}

/** One writer per invocation.  Keep the sequencer and appends synchronous. */
export class GraphJournal {
  readonly identity: GraphIdentity;
  readonly directory: string;
  readonly eventsFile: string;
  readonly ackFile: string;
  readonly endpointFile: string;
  private sequence = 0;
  private sending = false;
  private pumpRequested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private publishEnabled: boolean;
  private publishError: string | null = null;

  constructor(options: JournalOptions) {
    this.identity = options.identity;
    this.publishEnabled = options.publish !== false;
    this.directory = path.join(options.rootDir || outboxRoot(),
      safeFileName(options.identity.agent_instance_id));
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.directory, 0o700); } catch { /* Best effort. */ }
    this.eventsFile = path.join(this.directory, "events.jsonl");
    this.ackFile = path.join(this.directory, "ack.json");
    this.endpointFile = path.join(this.directory, "endpoint.json");
    if (!fs.existsSync(this.eventsFile)) {
      fs.writeFileSync(this.eventsFile, "", { mode: 0o600, flag: "wx" });
    }
    // Normally a fresh invocation means a fresh directory. Recover a maximum
    // anyway, so an accidental double initialization cannot reuse sequence 1.
    for (const line of fs.readFileSync(this.eventsFile, "utf8").split("\n")) {
      try {
        const event = JSON.parse(line);
        if (Number.isInteger(event.source_seq) && event.source_seq > this.sequence) {
          this.sequence = event.source_seq;
        }
      } catch { /* Leave a retained incomplete tail for the collector. */ }
    }
    try { fs.chmodSync(this.eventsFile, 0o600); } catch { /* Best effort. */ }
  }

  record(kind: string, payload: Record<string, unknown> = {}, durable = true): GraphEvent | null {
    const event: GraphEvent = {
      schema_version: GRAPH_SCHEMA_VERSION,
      event_id: randomUUID(),
      agent_instance_id: this.identity.agent_instance_id,
      source_seq: ++this.sequence,
      occurred_at: new Date().toISOString(),
      kind,
      payload: { ...this.identity, ...payload },
    };
    try {
      // Synchronous sequencing prevents two subagent threads allocating the
      // same sequence number. fsync makes the spawn -> launch edge durable.
      const fd = fs.openSync(this.eventsFile, "a", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(event) + "\n");
        if (durable) fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      this.schedulePump(0);
      return event;
    } catch {
      // A telemetry disk failure is not an agent turn failure. The caller can
      // still choose to require a non-null result before a child launch.
      return null;
    }
  }

  endpoint(): { url: string; token: string } | null {
    try {
      const transportPath = nonEmpty(process.env.AGENT_GRAPH_TRANSPORT) ||
        path.join(os.homedir(), ".pi", "agent", "graph-transport.json");
      const data = JSON.parse(fs.readFileSync(transportPath, "utf8"));
      if (typeof data.url !== "string" || typeof data.token !== "string") return null;
      return { url: data.url, token: data.token };
    } catch { return null; }
  }

  schedulePump(delay = 0): void {
    if (!this.publishEnabled) return;
    if (this.sending && delay === 0) {
      // Do not replace an in-flight request: schedule one immediate drain of
      // its retained tail as soon as the current sequence batch is durable.
      this.pumpRequested = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pump().catch(() => {});
    }, delay);
    this.timer.unref();
    if (delay === 0 && !this.sending) {
      // Do not rely solely on a timer: the last event may be session_shutdown.
      // The POST is awaited, so collection after this turn's last event remains
      // prompt without the harness awaiting a network loop.
      void this.pump().catch(() => {});
    }
  }

  private async pump(): Promise<void> {
    if (this.sending || !this.publishEnabled) return;
    const endpoint = this.endpoint();
    if (!endpoint) return;
    this.sending = true;
    try {
      let acknowledged = 0;
      try {
        const value = JSON.parse(fs.readFileSync(this.ackFile, "utf8"));
        if (Number.isInteger(value.up_to_seq) && value.up_to_seq >= 0) {
          acknowledged = value.up_to_seq;
        }
      } catch { /* A missing checkpoint is valid. */ }
      const events: GraphEvent[] = [];
      // The common parser copes with a torn final line. Such a line is held;
      // rewriting/repairing history is never the sender's responsibility.
      for (const line of fs.readFileSync(this.eventsFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (event.agent_instance_id === this.identity.agent_instance_id &&
              Number.isInteger(event.source_seq) && event.source_seq > acknowledged) {
            events.push(event);
          }
        } catch { /* Preserve the complete record for collector-side diagnostics. */ }
      }
      for (let start = 0; start < events.length; start += 100) {
        const batch = events.slice(start, start + 100);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        let response: Response;
        try {
          response = await fetch(endpoint.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Agent-Graph-Token": endpoint.token },
            body: JSON.stringify({ schema_version: GRAPH_SCHEMA_VERSION, events: batch }),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
        } finally { clearTimeout(timer); }
        const responseData = await response.json().catch(() => ({}));
        const finalSequence = batch[batch.length - 1].source_seq;
        const remotePrefix = responseData.acknowledgements?.[this.identity.agent_instance_id];
        const remote = Number.isSafeInteger(responseData.up_to_seq) ? responseData.up_to_seq : remotePrefix;
        const next = Number.isSafeInteger(remote) ? Math.min(finalSequence, remote) : finalSequence;
        // Partial batches can contain sequences after a missing durable prefix.
        // Do not acknowledge a higher sequence than the collector can prove.
        if (next <= acknowledged) break;
        acknowledged = next;
        // Atomic replacement means a reader never observes a half-written ack.
        atomicJson(this.ackFile, { up_to_seq: acknowledged, acknowledged_at: new Date().toISOString() });
      }
    } catch (error) {
      // Non-model diagnostics only; errors never become a UI notification or
      // conversation message. They are inspectable by producer tests/support.
      this.publishError = error instanceof Error ? (error.stack || error.message) : String(error);
      // A failure leaves the next event unacknowledged. Retry with a single
      // timer so no pending N² retry loop accumulates when all agents are down.
      this.schedulePump(2000);
    } finally {
      this.sending = false;
      if (this.pumpRequested) {
        this.pumpRequested = false;
        void this.pump().catch(() => {});
      }
    }
  }
}

interface ActiveWait {
  journal: GraphJournal;
  payload: Record<string, unknown>;
}

// Pi loads every extension through its own jiti instance with moduleCache
// disabled, so the subagent extension's `import "../agent-graph-pi.ts"` gets a
// separate copy of this module.  Module-level state would leave that copy with
// no active invocation, and every native child would launch uncorrelated.
// The invocation state therefore lives in one per-process registry.
interface InvocationState {
  journal: GraphJournal | null;
  activeWaits: Map<string, ActiveWait>;
  cancelledShutdown: boolean;
  invocationEnded: boolean;
}
const STATE_KEY = Symbol.for("bp.agent-graph-pi.invocation");
const state: InvocationState = ((globalThis as any)[STATE_KEY] ??= {
  journal: null, activeWaits: new Map(), cancelledShutdown: false, invocationEnded: false,
});

export function activeGraphJournal(): GraphJournal | null { return state.journal; }

function initialIdentity(reason: string): GraphIdentity {
  const assigned = nonEmpty(process.env.AGENT_GRAPH_ASSIGNED_BY_SPAWNER);
  const inheritedId = nonEmpty(process.env.AGENT_GRAPH_INSTANCE_ID);
  // Only a launcher may explicitly reuse a prepared identity. Any ordinary
  // start/reload/new/resume/fork gets a new invocation: otherwise old child
  // callbacks and a fresh session writer could allocate the same source_seq.
  // `reason' remains event metadata; it must not authorize identity reuse.
  const reusable = inheritedId && assigned;
  if (reusable) {
    return {
      root_trace_id: nonEmpty(process.env.AGENT_GRAPH_ROOT_TRACE_ID) || randomUUID(),
      agent_instance_id: inheritedId,
      parent_instance_id: nonEmpty(process.env.AGENT_GRAPH_PARENT_INSTANCE_ID),
      spawn_id: nonEmpty(process.env.AGENT_GRAPH_SPAWN_ID) || assigned,
      spawn_tool_call_id: nonEmpty(process.env.AGENT_GRAPH_SPAWN_TOOL_CALL_ID),
    };
  }
  const id = randomUUID();
  return { root_trace_id: id, agent_instance_id: id, parent_instance_id: null,
    spawn_id: null, spawn_tool_call_id: null };
}

function publishIdentity(identity: GraphIdentity): void {
  process.env.AGENT_GRAPH_ROOT_TRACE_ID = identity.root_trace_id;
  process.env.AGENT_GRAPH_INSTANCE_ID = identity.agent_instance_id;
  process.env.AGENT_GRAPH_PARENT_INSTANCE_ID = identity.parent_instance_id || "";
  process.env.AGENT_GRAPH_SPAWN_ID = identity.spawn_id || "";
  process.env.AGENT_GRAPH_SPAWN_TOOL_CALL_ID = identity.spawn_tool_call_id || "";
  process.env.AGENT_GRAPH_OWNER_PID = String(process.pid);
  delete process.env.AGENT_GRAPH_ASSIGNED_BY_SPAWNER;
}

function modelRef(ctx: any): unknown {
  const model = ctx.model;
  return model ? { id: model.id, provider: model.provider, name: model.name,
    reasoning: model.reasoning } : undefined;
}

function waitDescriptor(event: any): Record<string, unknown> | null {
  const args = event.args && typeof event.args === "object" && !Array.isArray(event.args)
    ? event.args : null;
  if (event.toolName === "wait_for_agent") {
    const target = nonEmpty(args?.target_instance_id);
    return target ? { target_instance_id: target.slice(0, 128) }
      : { target: { tool: "wait_for_agent", operation: "wait" } };
  }
  if (event.toolName !== "bash" || typeof args?.command !== "string") return null;
  // Recognize command positions only. Never retain the shell command, its
  // arguments, a message body, or a target inferred from those arguments.
  const match = /(?:^|&&|\|\||[;|\n])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:command\s+)?(?:\S*\/)?emacs-agent\s+(wait|send-and-wait)(?=\s|$)/.exec(args.command);
  return match ? { target: { command: "emacs-agent", operation: match[1] } } : null;
}

// Ordinary tool calls otherwise add two journal writes apiece. Opt in with
// AGENT_GRAPH_TOOL_TRACE=1 for debugging; even then only bounded identifiers
// and the error bit are recorded, never args, prompts, or outputs. Wait
// detection below is independent of this switch.
function toolTraceEnabled(): boolean {
  return process.env.AGENT_GRAPH_TOOL_TRACE === "1";
}

function beginInvocation(event: any, ctx: any): void {
  state.cancelledShutdown = false;
  state.invocationEnded = false;
  const old = state.journal;
  state.journal = null;
  if (old) old.record("invocation_unknown", { reason: "session_replaced" });
  const identity = initialIdentity(event.reason);
  const journal = new GraphJournal({ identity });
  state.journal = journal;
  publishIdentity(identity);
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const isResumed = event.reason === "resume";
  journal.record(isResumed ? "agent_resumed" : "agent_started", {
    session_id: sessionId, session_file: ctx.sessionManager?.getSessionFile?.(),
    reason: event.reason, interactive: Boolean(ctx.hasUI), runtime_type: "pi",
    terminal_id: nonEmpty(process.env.EMACS_AGENT_SESSION_ID),
    role: nonEmpty(process.env.EMACS_AGENT_ROLE) || "interactive",
    task_label: nonEmpty(process.env.AGENT_GRAPH_TASK_LABEL) ||
      nonEmpty(process.env.EMACS_AGENT_TASK_LABEL),
    cwd: ctx.cwd, process: processIdentity(), model: modelRef(ctx),
  });
  journal.record("heartbeat", {});
}

/** Correlation is created before spawn, never inferred from the child's PID. */
export function prepareSubagent(
  agent: string, _task: string, cwd: string, toolCallId: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): ChildTrace {
  const parent = state.journal;
  const id = randomUUID();
  const spawnId = randomUUID();
  const identity: GraphIdentity = {
    root_trace_id: parent?.identity.root_trace_id || randomUUID(),
    agent_instance_id: id,
    parent_instance_id: parent?.identity.agent_instance_id || null,
    spawn_id: spawnId, spawn_tool_call_id: toolCallId,
  };
  if (!parent) throw new Error("The agent graph has no active invocation");
  const requested = parent.record("spawn_requested", {
    root_trace_id: identity.root_trace_id,
    parent_instance_id: parent.identity.agent_instance_id,
    spawn_id: spawnId, spawn_tool_call_id: toolCallId,
    child_instance_id: id, spawner: "pi-subagent", runtime_type: "pi",
    label: agent, cwd,
  });
  if (!requested) throw new Error("Could not durably record the subagent spawn");
  parent.record("spawn_role", {
    root_trace_id: identity.root_trace_id,
    parent_instance_id: parent.identity.agent_instance_id,
    spawn_id: spawnId, spawn_tool_call_id: toolCallId,
    child_instance_id: id, spawner: "pi-subagent", runtime_type: "pi",
    relation: "child", label: agent, cwd,
  }, false);
  const env = { ...baseEnv,
    AGENT_GRAPH_ROOT_TRACE_ID: identity.root_trace_id,
    AGENT_GRAPH_INSTANCE_ID: id,
    AGENT_GRAPH_PARENT_INSTANCE_ID: parent.identity.agent_instance_id,
    AGENT_GRAPH_SPAWN_ID: spawnId,
    AGENT_GRAPH_SPAWN_TOOL_CALL_ID: toolCallId,
    AGENT_GRAPH_ASSIGNED_BY_SPAWNER: spawnId,
    AGENT_GRAPH_TASK_LABEL: agent,
    AGENT_GRAPH_OWNER_PID: "",
  } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) {
    if (key === "EMACS_AGENT_SESSION_ID" || key.startsWith("ORCA_") ||
        key.startsWith("EMACS_AGENT_")) delete env[key];
  }
  return {
    identity, env,
    attempted(pid) { parent.record("spawn_attempted", {
      spawn_id: spawnId, child_instance_id: id, pid, cwd,
      process: pid ? processIdentity(pid) : undefined,
    }); },
    finished(exitCode, error) { parent.record("spawn_finished", {
      spawn_id: spawnId, child_instance_id: id, exit_code: exitCode,
      error: text(error),
    }); },
  };
}

export default function agentGraphPi(pi: any): void {
  pi.on("session_start", beginInvocation);
  pi.on("before_agent_start", (_event: any, ctx: any) => {
    if (!state.journal) beginInvocation({ reason: "startup" }, ctx);
    state.journal?.record("turn_started", { actor: "user", model: modelRef(ctx) }, false);
  });
  pi.on("agent_end", (event: any, _ctx: any) => {
    const messages = Array.isArray(event.messages) ? event.messages : [];
    const last = messages[messages.length - 1];
    state.journal?.record("turn_ended", {
      message_count: messages.length,
      stop_reason: text(last?.stopReason, 50),
      error: text(last?.errorMessage),
    });
  });
  pi.on("tool_execution_start", (event: any, _ctx: any) => {
    const journal = state.journal;
    if (toolTraceEnabled()) journal?.record("tool_started", {
      tool_call_id: text(event.toolCallId, 128), tool_name: text(event.toolName, 128),
    }, false);
    const descriptor = journal && waitDescriptor(event);
    if (!descriptor) return;
    const payload = { wait_id: event.toolCallId, ...descriptor };
    state.activeWaits.set(event.toolCallId, { journal, payload });
    journal.record("wait_started", payload);
  });
  pi.on("tool_execution_end", (event: any, _ctx: any) => {
    const wait = state.activeWaits.get(event.toolCallId);
    const journal = wait?.journal || state.journal;
    if (toolTraceEnabled()) journal?.record("tool_ended", {
      tool_call_id: text(event.toolCallId, 128), tool_name: text(event.toolName, 128),
      is_error: Boolean(event.isError),
    }, false);
    if (!wait) return;
    try {
      wait.journal.record("wait_ended", wait.payload);
    } finally {
      state.activeWaits.delete(event.toolCallId);
    }
  });
  pi.on("auto_retry_start", (event: any, _ctx: any) => {
    state.journal?.record("retry", { attempt: event.attempt,
      max_retries: event.maxRetries, delay_ms: event.delayMs,
      error: text(event.errorMessage) }, false);
  });
  pi.on("session_shutdown", (event: any, _ctx: any) => {
    if (state.cancelledShutdown) return;
    state.cancelledShutdown = true;
    if (!state.invocationEnded) {
      state.invocationEnded = true;
      state.journal?.record("invocation_ended", { reason: event.reason,
        target_session_file: event.targetSessionFile });
    }
  });
  pi.on("session_info_changed", (event: any, _ctx: any) => {
    state.journal?.record("label", { label: text(event.name, 200) }, false);
  });
  // Passive supervision is an extra edge, never the lineage of the child's
  // work. Avoid blocking subagent exit merely to wait for a running child.
  if (typeof process.once === "function") {
    process.once("beforeExit", () => {
      if (!state.invocationEnded) {
        state.invocationEnded = true;
        state.journal?.record("invocation_ended", { reason: "before_exit" });
      }
    });
  }
}
