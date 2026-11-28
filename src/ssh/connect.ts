// One session through the SSH gateway (protocol v1): `hello` with the ticket, then JSON messages as
// text frames and the terminal's bytes as binary frames, until it ends one way or another.
import WebSocket from "ws";
import { userAgent } from "../api";
import type { Context } from "../context";
import { CliError } from "../errors";
import { encodeMessage, parseServerMessage, PROTOCOL_VERSION, type ClosedMessage, type ErrorMessage, type ExitMessage } from "../lib/server-access/protocol";
import { attachTerminal, terminalSize } from "./terminal";

export type SessionEnd =
  | ExitMessage
  | ClosedMessage
  | ErrorMessage
  /** The WebSocket never opened, or went away without a word. */
  | { type: "lost"; message: string }
  /** Ctrl+C / SIGTERM here. */
  | { type: "interrupted" };

export type SessionResult = {
  end: SessionEnd;
  /** How long the terminal was open; null when it never opened. */
  openMs: number | null;
};

export type SessionOptions = {
  url: string;
  ticket: string;
  /** One command instead of a shell. */
  command?: string;
  onIdleWarning?: (secondsLeft: number, idleMs: number) => void;
};

/** Longest time between our pings: shorter than the 30 s the gateway waits between its own. */
const MAX_PING_MS = 20_000;

/** Waits (tests make them short). */
export const waits = (ctx: Pick<Context, "env">) => {
  const dead = Number(ctx.env.BEAVER_SSH_DEAD_MS) || 75_000;
  return {
    open: Number(ctx.env.BEAVER_SSH_OPEN_TIMEOUT_MS) || 15_000,
    // `open` with Beaver Ops (30 s), then the connection to the server.
    ready: Number(ctx.env.BEAVER_SSH_READY_TIMEOUT_MS) || 90_000,
    // Nothing heard for this long: the connection is gone.
    dead,
    ping: Math.min(MAX_PING_MS, Math.ceil(dead / 3)),
  };
};

/** Larger than any frame the gateway sends (64 KiB). */
const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** The ticket only travels over TLS (plain ws for a local gateway while developing). */
export function gatewayUrl(raw: string): URL {
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    // Refused below.
  }
  const local = !!url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "wss:" || (url.protocol === "ws:" && local))) {
    throw new CliError(`Beaver Ops named an SSH gateway this CLI won't connect to (it must be wss://): ${JSON.stringify(raw)}`);
  }
  return url;
}

export function runSession(ctx: Context, options: SessionOptions): Promise<SessionResult> {
  const url = gatewayUrl(options.url);
  const wait = waits(ctx);
  const mode = options.command === undefined ? "shell" : "exec";
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false, headers: { "user-agent": userAgent(ctx) } });
    let ended = false;
    let opened = false;
    let readyAt: number | null = null;
    let idleMs = 0;
    let detach = () => {};
    let socketError = "";
    let outputPaused = false;
    let lastHeard = Date.now();

    const finish = (end: SessionEnd) => {
      if (ended) return;
      ended = true;
      clearTimeout(openTimer);
      clearTimeout(readyTimer);
      clearInterval(pulse);
      ctx.stdout.off("drain", onDrain);
      detach();
      const openMs = readyAt === null ? null : ctx.now().getTime() - readyAt;
      // Read again, so the close handshake can finish.
      if (outputPaused) ws.resume?.();
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else ws.terminate();
      setTimeout(() => ws.terminate(), 1_000).unref();
      // After the last output is out: the process exits right after this.
      ctx.stdout.write("", () => resolve({ end, openMs }));
    };
    const lost = () => {
      const reason = socketError ? `: ${socketError}` : "";
      finish({
        type: "lost",
        message: opened
          ? `The connection to the SSH gateway was lost${reason}. Run the command again to reconnect.`
          : `Couldn't reach the SSH gateway ${url.host}${reason}. A firewall or VPN may block it; check your connection and try again.`,
      });
    };
    const send = (data: string | Buffer) => {
      if (!ended && ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== "string" });
    };
    const onDrain = () => {
      outputPaused = false;
      lastHeard = Date.now();
      ws.resume?.();
    };
    const heard = () => {
      lastHeard = Date.now();
    };

    const openTimer = setTimeout(() => {
      socketError ||= "timed out";
      lost();
    }, wait.open);
    let readyTimer: NodeJS.Timeout | undefined;
    const pulse = setInterval(() => {
      if (!opened) return;
      // While our output isn't read, nor is the socket: pongs wait there, so silence proves nothing.
      if (outputPaused) heard();
      // Nothing back from several pings: a network that went away without closing (sleep, Wi-Fi change).
      else if (Date.now() - lastHeard > wait.dead) return lost();
      // Also while not reading: our ping is then the only sign the gateway has that we are still here.
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, wait.ping);

    void ctx.interrupted().then(() => finish({ type: "interrupted" }));

    ws.on("open", () => {
      opened = true;
      heard();
      clearTimeout(openTimer);
      readyTimer = setTimeout(() => finish({ type: "lost", message: "The SSH gateway didn't open the session in time. Try again in a minute." }), wait.ready);
      send(
        encodeMessage({
          type: "hello",
          v: PROTOCOL_VERSION,
          ticket: options.ticket,
          ...terminalSize(ctx),
          ...(options.command !== undefined && { command: options.command }),
        }),
      );
    });
    ws.on("ping", heard);
    ws.on("pong", heard);
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (ended) return;
      heard();
      if (isBinary) {
        // A slow reader of our output slows the server down instead of filling memory.
        if (!ctx.stdout.write(data) && !outputPaused && ws.pause) {
          outputPaused = true;
          ws.pause();
          ctx.stdout.once("drain", onDrain);
        }
        return;
      }
      const parsed = parseServerMessage(data.toString("utf8"));
      if (!parsed.ok) return finish({ type: "error", code: parsed.code, message: "The SSH gateway sent something this CLI doesn't understand. Run: beaver update" });
      const message = parsed.message;
      if (message.type === "ready") {
        if (readyAt !== null) return;
        clearTimeout(readyTimer);
        readyAt = ctx.now().getTime();
        idleMs = message.idleMs;
        const link = {
          send,
          resize: (cols: number, rows: number) => send(encodeMessage({ type: "resize", cols, rows })),
          backlog: () => ws.bufferedAmount,
        };
        detach = attachTerminal(ctx, link, mode);
      } else if (message.type === "idle_warning") options.onIdleWarning?.(message.secondsLeft, idleMs);
      else if (message.type !== "status") finish(message);
    });
    ws.on("error", (err: Error) => {
      socketError = err.message;
    });
    ws.on("close", () => lost());
  });
}
