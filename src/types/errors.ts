import type { TokenUsage } from "./core.ts";
import type { ToolCallRecord, ToolResultRecord } from "./tool.ts";

/** Machine-readable error codes. No ANSI in messages. */
export type AgentAccelErrorCode =
  | "config"
  | "provider"
  | "timeout"
  | "budget_exceeded"
  | "tool"
  | "validation"
  | "session_load"
  | "security_policy"
  | "abort"
  | "incomplete_stream"
  | "context_overflow";

export interface AgentAccelErrorContext {
  provider?: string;
  model?: string;
  status?: number;
  requestId?: string;
  retryable?: boolean;
  runId?: string;
  turnId?: string;
  docs?: string;
  fixes?: string[];
  partial?: {
    usage?: TokenUsage;
    turns?: number;
    text?: string;
    toolCalls?: ToolCallRecord[];
    toolResults?: ToolResultRecord[];
  };
  [k: string]: unknown;
}

/** Base for all SDK errors. Message is one line, no ANSI. */
export class AgentAccelError extends Error {
  readonly code: AgentAccelErrorCode;
  readonly retryable: boolean;
  readonly context: AgentAccelErrorContext;
  /** The provider's job id, on an error of `generateVideo`, `resumeVideo` or `video.edit` once the provider has a job (not enumerable): pass it to `resumeVideo`. Never set on other errors. */
  declare readonly jobId?: string;
  constructor(
    code: AgentAccelErrorCode,
    message: string,
    opts?: { retryable?: boolean; context?: AgentAccelErrorContext; cause?: unknown }
  ) {
    super(message);
    this.name = "AgentAccelError";
    this.code = code;
    this.retryable = opts?.retryable ?? false;
    this.context = opts?.context ?? {};
    if (opts?.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

export class ConfigError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("config", message, { retryable: false, context });
    this.name = "ConfigError";
  }
}

/** A model outside the program's allowed list (`setModels`) was asked for. A `ConfigError`: never retried. */
export class ModelNotAllowedError extends ConfigError {
  readonly model: string;
  readonly allowed: readonly string[];
  constructor(model: string, allowed: readonly string[]) {
    super(
      `[Agent Accelerator] Model "${model}" is not available. Available: ${allowed.length > 0 ? allowed.join(", ") : "none"}.`,
      { model, allowed: [...allowed] }
    );
    this.name = "ModelNotAllowedError";
    this.model = model;
    this.allowed = allowed;
  }
}

/** A setting the program keeps hidden (or an unknown one) was changed through `setConfig`. A `ConfigError`: never retried. */
export class SettingNotEditableError extends ConfigError {
  readonly key: string;
  constructor(key: string, message: string) {
    super(message, { key });
    this.name = "SettingNotEditableError";
    this.key = key;
  }
}

/** The HTTP statuses worth retrying: request timeout (408), too early (425), rate limit (429), and 500, 502, 503 and 504 from the server. */
export const RETRYABLE_STATUSES: readonly number[] = Object.freeze([408, 425, 429, 500, 502, 503, 504]);

/** True for an HTTP status in `RETRYABLE_STATUSES`; in: `ProviderError` and `isTransientError`, out: whether to retry. */
export function isRetryableStatus(status: unknown): boolean {
  return typeof status === "number" && RETRYABLE_STATUSES.includes(status);
}

/** A failed provider call. Its message is kept on one line (line breaks in a provider's text become ` | `); `retryable` defaults to what the status says (`RETRYABLE_STATUSES`); `provider`, `model`, `status` and `requestId` given as options win over the same fields in `context`, and are left out when not given. */
export class ProviderError extends AgentAccelError {
  readonly status?: number;
  constructor(
    message: string,
    opts?: {
      status?: number;
      provider?: string;
      model?: string;
      requestId?: string;
      retryable?: boolean;
      context?: AgentAccelErrorContext;
    }
  ) {
    const status = opts?.status ?? (typeof opts?.context?.status === "number" ? opts.context.status : undefined);
    const given = {
      provider: opts?.provider,
      model: opts?.model,
      status: opts?.status,
      requestId: opts?.requestId,
    };
    super("provider", oneLine(message), {
      retryable: opts?.retryable ?? isRetryableStatus(status),
      // A field set only inside `context` is kept: only the options given here override it.
      context: {
        ...opts?.context,
        ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)),
      },
    });
    this.name = "ProviderError";
    this.status = status;
  }
}

export class TimeoutError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("timeout", message, { retryable: true, context });
    this.name = "TimeoutError";
  }
}

export class BudgetExceededError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("budget_exceeded", message, { retryable: false, context });
    this.name = "BudgetExceededError";
  }
}

export class ToolError extends AgentAccelError {
  readonly expose: boolean;
  constructor(message: string, opts?: { retryable?: boolean; expose?: boolean; context?: AgentAccelErrorContext }) {
    super("tool", message, { retryable: opts?.retryable ?? false, context: opts?.context });
    this.name = "ToolError";
    this.expose = opts?.expose ?? true;
  }
}

export class ValidationError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("validation", message, { retryable: false, context });
    this.name = "ValidationError";
  }
}

export class SessionLoadError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("session_load", message, { retryable: false, context });
    this.name = "SessionLoadError";
  }
}

export class SecurityPolicyError extends AgentAccelError {
  constructor(message: string, context?: AgentAccelErrorContext) {
    super("security_policy", message, { retryable: false, context });
    this.name = "SecurityPolicyError";
  }
}

/** Abort is signal.aborted or name === AbortError only. Never message regex. */
export function isAbortError(error: unknown): boolean {
  const err = error as { name?: unknown } | null;
  if (!err || typeof err !== "object") return false;
  if ((err as { name?: unknown }).name === "AbortError") return true;
  return false;
}

/** An error named `AbortError` (the one `isAbortError` recognizes): use it wherever a run, a call or a stream stops because it was aborted. */
export function abortError(message: string): Error {
  return Object.assign(new Error(message), { name: "AbortError" });
}

/** An `AbortError` whose message is the signal's reason: an error's message, a non-empty string reason (`controller.abort("user left")`) on one line, else `fallback`. */
export function abortErrorFor(signal: AbortSignal, fallback: string): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return abortError(reason.message);
  const said = typeof reason === "string" ? oneLine(reason) : "";
  return abortError(said || fallback);
}

/** A text on one line: every run of line breaks (and the spaces around it) becomes ` | `, ends trimmed; in: error messages built from text the SDK does not control, out: the line. */
export function oneLine(text: string): string {
  return text.trim().replace(/[ \t]*[\r\n]+[ \t]*/g, " | ");
}

/** Format without ANSI for CLI pretty-printing. */
export function formatErrorPlain(err: unknown): string {
  if (err instanceof AgentAccelError) {
    const ctx = err.context?.provider
      ? ` [${err.context.provider}${err.context.model ? `/${err.context.model}` : ""}]`
      : "";
    const status = err.context?.status ? ` (${err.context.status})` : "";
    return `[${err.code}]${ctx}${status}: ${err.message}`;
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
