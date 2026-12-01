// Server Access: the WebSocket protocol between a client (web console, `beaver ssh`) and the SSH
// gateway (server-access plan §3.6), and the limits both sides share. Pure, no imports: the Beaver CLI
// copies this file, and `tests/fixtures/server-access-protocol/*.json` are the shared test vectors.
//
// Text frames carry one JSON message (`type` names it); binary frames are the terminal's bytes (stdin
// from the client, output from the gateway). The ticket goes in `hello`, never in the URL.

export const PROTOCOL_VERSION = 1;

/** `deploy` / `root`: a shell on a Droplet; `container`: a console in an App Platform component. */
export const SERVER_ACCESS_LEVELS = ["deploy", "root", "container"] as const;
export type ServerAccessLevel = (typeof SERVER_ACCESS_LEVELS)[number];

/** Why a session ended (`server_sessions.end_reason`, and `closed.reason`). */
export const SESSION_END_REASONS = ["user", "idle", "revoked", "expired", "admin", "signed_out", "max_duration", "gateway", "unreachable", "lost"] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

export const CONNECT_STEPS = ["access", "connect", "shell"] as const;
export type ConnectStep = (typeof CONNECT_STEPS)[number];

/** A ticket is used within this long after it is issued, once. */
export const TICKET_TTL_MS = 60_000;
/** `beaver ssh` / the console closes after this long without input (a `command` also counts its output). */
export const IDLE_TIMEOUT_MS = 15 * 60_000;
export const IDLE_WARNING_SECONDS = 60;
/** The longest a session lasts. */
export const MAX_SESSION_MS = 8 * 60 * 60_000;
/** How often the gateway asks Beaver Ops whether its sessions may go on. */
export const CHECK_INTERVAL_MS = 5_000;
/** Beaver Ops not answering: open sessions are kept this long, then closed; no new ones open. */
export const API_OUTAGE_GRACE_MS = 2 * 60_000;
/** `POST /api/internal/ssh-gateway/open`. */
export const OPEN_TIMEOUT_MS = 30_000;

/** Largest text frame a client may send, in UTF-8 bytes. */
export const MAX_CLIENT_TEXT_BYTES = 16 * 1024;
/** Largest text frame the gateway sends. */
export const MAX_SERVER_TEXT_BYTES = 16 * 1024;
/** Largest binary frame (stdin or output): longer data is split. */
export const MAX_BINARY_FRAME_BYTES = 64 * 1024;
/** Longest `command` of a `hello`, in characters. */
export const MAX_COMMAND_LENGTH = 8 * 1024;
export const MAX_TICKET_LENGTH = 200;
export const MAX_TERMINAL_SIZE = 1000;

export type HelloMessage = { type: "hello"; v: typeof PROTOCOL_VERSION; ticket: string; cols: number; rows: number; command?: string };
export type ResizeMessage = { type: "resize"; cols: number; rows: number };
/** "Stay connected": counts as input. */
export type StayMessage = { type: "stay" };
export type ClientMessage = HelloMessage | ResizeMessage | StayMessage;

export type StatusMessage = { type: "status"; step: ConnectStep };
export type ReadyMessage = { type: "ready"; machine: string; ip: string | null; user: string; level: ServerAccessLevel; idleMs: number };
export type IdleWarningMessage = { type: "idle_warning"; secondsLeft: number };
export type ExitMessage = { type: "exit"; code: number };
export type ClosedMessage = { type: "closed"; reason: SessionEndReason; by?: string; message: string };
export type ErrorMessage = { type: "error"; code: string; message: string };
export type ServerMessage = StatusMessage | ReadyMessage | IdleWarningMessage | ExitMessage | ClosedMessage | ErrorMessage;

/** `error.code` the gateway uses. A client shows `message` for a code it does not know. */
export const GATEWAY_ERROR_CODES = [
  "bad_message",
  "unsupported_version",
  "invalid_ticket",
  "denied",
  "unreachable",
  "host_key",
  "busy",
  "unsupported",
  "internal",
] as const;
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];

export type ParseResult<T> = { ok: true; message: T } | { ok: false; code: "bad_message" | "unsupported_version"; error: string };

type Fields = Record<string, unknown>;

class Invalid extends Error {}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function str(m: Fields, key: string, max: number, min = 1): string {
  const v = m[key];
  if (typeof v !== "string" || v.length < min || v.length > max) throw new Invalid(`${key} must be a string of ${min}-${max} characters`);
  return v;
}

function int(m: Fields, key: string, min: number, max: number): number {
  const v = m[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Invalid(`${key} must be an integer from ${min} to ${max}`);
  return v;
}

function oneOf<T extends string>(m: Fields, key: string, values: readonly T[]): T {
  const v = m[key];
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) throw new Invalid(`${key} must be one of ${values.join(", ")}`);
  return v as T;
}

function parse<T>(text: string, maxBytes: number, read: (m: Fields) => T | { unsupported: string }): ParseResult<T> {
  const bad = (error: string): ParseResult<T> => ({ ok: false, code: "bad_message", error });
  if (text.length > maxBytes || utf8Length(text) > maxBytes) return bad("message too large");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return bad("not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("not an object");
  try {
    const out = read(value as Fields);
    if (typeof out === "object" && out !== null && "unsupported" in out) return { ok: false, code: "unsupported_version", error: out.unsupported };
    return { ok: true, message: out as T };
  } catch (err) {
    if (err instanceof Invalid) return bad(err.message);
    throw err;
  }
}

/** A text frame from a client. Unknown fields are dropped; an unknown `type` is refused. */
export function parseClientMessage(text: string): ParseResult<ClientMessage> {
  return parse<ClientMessage>(text, MAX_CLIENT_TEXT_BYTES, (m) => {
    switch (m.type) {
      case "hello": {
        if (m.v !== PROTOCOL_VERSION) return { unsupported: `this gateway speaks version ${PROTOCOL_VERSION}` };
        const hello: HelloMessage = {
          type: "hello",
          v: PROTOCOL_VERSION,
          ticket: str(m, "ticket", MAX_TICKET_LENGTH),
          cols: int(m, "cols", 1, MAX_TERMINAL_SIZE),
          rows: int(m, "rows", 1, MAX_TERMINAL_SIZE),
        };
        if (m.command !== undefined) {
          hello.command = str(m, "command", MAX_COMMAND_LENGTH);
          if (hello.command.includes("\0")) throw new Invalid("command must not contain NUL");
        }
        return hello;
      }
      case "resize":
        return { type: "resize", cols: int(m, "cols", 1, MAX_TERMINAL_SIZE), rows: int(m, "rows", 1, MAX_TERMINAL_SIZE) };
      case "stay":
        return { type: "stay" };
      default:
        throw new Invalid("unknown message type");
    }
  });
}

/** A text frame from the gateway. Unknown fields are dropped; an unknown `type` is refused. */
export function parseServerMessage(text: string): ParseResult<ServerMessage> {
  return parse<ServerMessage>(text, MAX_SERVER_TEXT_BYTES, (m) => {
    switch (m.type) {
      case "status":
        return { type: "status", step: oneOf(m, "step", CONNECT_STEPS) };
      case "ready":
        return {
          type: "ready",
          machine: str(m, "machine", 255),
          ip: m.ip === null ? null : str(m, "ip", 64),
          user: str(m, "user", 64),
          level: oneOf(m, "level", SERVER_ACCESS_LEVELS),
          idleMs: int(m, "idleMs", 1, MAX_SESSION_MS),
        };
      case "idle_warning":
        return { type: "idle_warning", secondsLeft: int(m, "secondsLeft", 1, 3600) };
      case "exit":
        return { type: "exit", code: int(m, "code", 0, 255) };
      case "closed": {
        const closed: ClosedMessage = { type: "closed", reason: oneOf(m, "reason", SESSION_END_REASONS), message: str(m, "message", 2000) };
        if (m.by !== undefined) closed.by = str(m, "by", 255);
        return closed;
      }
      case "error": {
        const code = str(m, "code", 64);
        if (!/^[a-z][a-z0-9_]*$/.test(code)) throw new Invalid("code must be lowercase letters, digits and _");
        return { type: "error", code, message: str(m, "message", 2000) };
      }
      default:
        throw new Invalid("unknown message type");
    }
  });
}

/** The text frame of a message. */
export function encodeMessage(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}
