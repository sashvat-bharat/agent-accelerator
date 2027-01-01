import type { Message, ContentPart, ProviderSteps } from "../types/message.ts";
import type { ToolCallRecord, ToolResultRecord } from "../types/tool.ts";
import { safeStringify, setOwn } from "../utils/serialization.ts";
import { clearSessionRouting } from "../providers.ts";
import { clearInteractionChains } from "../providers/google.ts";
import { ValidationError } from "../types/errors.ts";
import type { SessionSummary } from "../session/store.ts";

const USER_PART_TYPES = new Set(["text", "image", "audio", "video", "file"]);
const SUMMARY_HEADER = "[Compacted Conversation Summary]";

// Throws the AgentContext validation error with the SDK prefix; in: the add* validators, out: a thrown Error.
function fail(message: string): never {
  throw new ValidationError(`[Agent Accelerator] AgentContext: ${message}`);
}

/** Deep clone that preserves Uint8Array/ArrayBuffer media (structuredClone may be absent). */
export function deepCloneValue<T>(value: T): T {
  if (value instanceof Uint8Array) return new Uint8Array(value) as T;
  if (value instanceof ArrayBuffer) return value.slice(0) as T;
  if (Array.isArray(value)) return value.map((v) => deepCloneValue(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    // why: setOwn keeps an own `__proto__` key (from JSON.parse of model output) as data; a plain assignment would make it the clone's prototype and drop the key.
    for (const [k, v] of Object.entries(value)) setOwn(out, k, deepCloneValue(v));
    return out as T;
  }
  return value;
}

export class AgentContext {
  systemPrompt?: string;
  messages: Message[] = [];
  thoughtSignatures: string[] = [];
  /** Input tokens of the last model request in this conversation (this process only; unset before the first one): how full the context is. */
  lastInputTokens?: number;
  /** Optional compaction breakpoint summarizing `messages.slice(0, summary.upTo)` while keeping full history intact. */
  summary?: SessionSummary;

  constructor(systemPrompt?: string) {
    this.systemPrompt = systemPrompt;
  }

  // Validates a user prompt (string or media/text parts) and appends it; in: Agent.prepareTurn and drained steers, out: messages.
  addUserMessage(content: string | ContentPart[]): void {
    if (Array.isArray(content)) {
      if (content.length === 0) return;
      for (let i = 0; i < content.length; i++) {
        const part = content[i] as ContentPart;
        if (!part || typeof (part as { type?: unknown }).type !== "string") {
          fail(`user content[${i}] is not a valid content part (missing string "type").`);
        }
        if (!USER_PART_TYPES.has(part.type)) {
          fail(
            `user content[${i}] has type "${(part as { type?: unknown }).type}" which is not valid in a user message. ` +
              `Allowed: text, image, audio, video, file.`
          );
        }
      }
    } else if (typeof content !== "string") {
      fail(`user content must be a string or an array of content parts, received ${typeof content}.`);
    }
    this.messages.push({
      role: "user",
      content,
    });
  }

  // Stores one model turn as an assistant message (text, thinking, tool calls, raw provider steps for replay); in: a provider turn from the loop, out: history.
  addAssistantMessage(
    text: string,
    toolCalls?: ToolCallRecord[],
    thinking?: string,
    thoughtSignature?: string,
    providerSteps?: ProviderSteps
  ): void {
    const parts: ContentPart[] = [];
    const hasToolCalls = Boolean(toolCalls && toolCalls.length > 0);

    const thinkingSig = !hasToolCalls && !text ? thoughtSignature : undefined;
    const textSig = !hasToolCalls ? thoughtSignature : undefined;

    if (thinking) {
      parts.push({
        type: "thinking",
        thinking,
        thoughtSignature: thinkingSig,
      });
    }

    if (text) {
      parts.push({
        type: "text",
        text,
        thoughtSignature: textSig,
      });
    }

    if (hasToolCalls && toolCalls) {
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]!;
        if (!tc.id || !tc.name) {
          fail(`assistant toolCalls[${i}] is missing ${!tc.id ? '"id"' : '"name"'}; every tool call needs both.`);
        }
        parts.push({
          type: "tool_call",
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
          rawArguments: tc.rawArguments,
          thoughtSignature: tc.thoughtSignature || (!thinkingSig && !textSig ? thoughtSignature : undefined),
          callId: tc.callId,
        });
      }
    }

    // Never store a fully empty assistant turn: providers reject empty
    // assistant content and it carries no signal for the next turn.
    if (parts.length === 0 && !text) return;

    this.messages.push({
      role: "assistant",
      content: parts.length > 0 ? parts : text,
      thoughtSignature,
      ...(providerSteps ? { providerSteps } : {}),
    });

    if (thoughtSignature) {
      this.thoughtSignatures.push(thoughtSignature);
    }
  }

  // Appends one tool message per result, keeping logFile and stopped marks; in: the loops after a tool batch, out: messages.
  addToolResults(results: ToolResultRecord[]): void {
    if (!results || results.length === 0) return;
    for (let i = 0; i < results.length; i++) {
      const res = results[i]!;
      if (!res.id || !res.name) {
        fail(`toolResults[${i}] is missing ${!res.id ? '"id"' : '"name"'}; results must match a tool call.`);
      }
      this.messages.push({
        role: "tool",
        name: res.name,
        content: [
          {
            type: "tool_result",
            id: res.id,
            name: res.name,
            result: res.result,
            isError: res.isError,
            ...(res.logFile ? { logFile: res.logFile } : {}),
            ...(res.stopped ? { stopped: true } : {}),
            ...(res.parts && res.parts.length > 0 ? { parts: res.parts } : {}),
          },
        ],
      });
    }
  }

  // Copies the context with media bytes preserved (structuredClone, else a deep copy); in: callers needing an isolated history, out: a new AgentContext.
  clone(): AgentContext {
    const next = new AgentContext(this.systemPrompt);
    // Preserve Uint8Array/ArrayBuffer media via structuredClone when available (M8 fix)
    try {
      if (typeof structuredClone === "function") {
        next.messages = structuredClone(this.messages);
      } else {
        next.messages = deepCloneValue(this.messages);
      }
    } catch {
      try {
        next.messages = deepCloneValue(this.messages);
      } catch {
        next.messages = JSON.parse(safeStringify(this.messages));
      }
    }
    next.thoughtSignatures = [...this.thoughtSignatures];
    if (this.summary) next.summary = { ...this.summary };
    return next;
  }

  /** Returns the messages to send to a provider: `[summaryMessage, ...messages.slice(upTo)]` when a valid compaction breakpoint exists, else full `messages`. */
  messagesForRequest(): Message[] {
    const s = this.summary;
    if (!s || s.upTo <= 0 || s.upTo > this.messages.length) return this.messages;
    return [
      { role: "user", content: `${SUMMARY_HEADER}\n${s.text}` },
      ...this.messages.slice(s.upTo),
    ];
  }

  /** Drops the compaction breakpoint if `messages` shrank before `summary.upTo` (rollback or history replacement). */
  clearSummaryIfInvalid(): void {
    if (this.summary && (this.summary.upTo <= 0 || this.summary.upTo > this.messages.length)) {
      this.summary = undefined;
    }
  }

  /**
   * Captures a detached snapshot of conversation state for run-level rollback.
   * The snapshot is a structural deep copy (NOT JSON): `Uint8Array` /
   * `ArrayBuffer` media must survive a rollback byte-for-byte, and large
   * base64 strings are shared by reference rather than re-serialized.
   */
  checkpoint(): { messages: Message[]; signatures: string[]; summary?: SessionSummary } {
    return {
      messages: deepCloneValue(this.messages),
      signatures: [...this.thoughtSignatures],
      ...(this.summary ? { summary: { ...this.summary } } : {}),
    };
  }

  /**
   * Restores a checkpoint captured by `checkpoint()`. Malformed checkpoints
   * are ignored (current state kept). When `sessionId` is provided, also
   * clears session-scoped provider state so a rollback never resumes
   * a stale interaction chain.
   */
  rollback(cp: { messages: Message[]; signatures: string[]; summary?: SessionSummary }, sessionId?: string): void {
    if (Array.isArray(cp?.messages)) this.messages = deepCloneValue(cp.messages);
    if (Array.isArray(cp?.signatures)) this.thoughtSignatures = [...cp.signatures];
    this.summary = cp?.summary ? { ...cp.summary } : undefined;
    this.clearSummaryIfInvalid();
    if (sessionId) {
      try {
        clearInteractionChains(sessionId);
      } catch {
        // why: clearing provider state is best effort; what is left expires by itself.
      }
      try {
        clearSessionRouting(sessionId);
      } catch {
        // why: clearing provider state is best effort; what is left expires by itself.
      }
    }
  }
}
