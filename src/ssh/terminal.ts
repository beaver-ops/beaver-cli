// The local terminal during a session: raw keys to the server, window size changes, a piped stdin and
// its end, and the terminal given back as it was.
import type { Context } from "../context";
import { MAX_BINARY_FRAME_BYTES, MAX_TERMINAL_SIZE } from "../lib/server-access/protocol";

/** Where the terminal's input goes. */
export type TerminalLink = {
  send: (bytes: Buffer) => void;
  resize: (cols: number, rows: number) => void;
  /** Bytes sent but not yet on the wire. */
  backlog: () => number;
};

/** Input waiting to be sent above this: stdin is not read until it drains. */
const HIGH_WATER_BYTES = 1024 * 1024;
/** Ctrl+D: what a terminal reads as the end of its input. */
const END_OF_INPUT = 4;

export function terminalSize(ctx: Pick<Context, "stdout">): { cols: number; rows: number } {
  const clamp = (n: number | undefined, fallback: number) => Math.min(MAX_TERMINAL_SIZE, Math.max(1, Math.floor(n || fallback)));
  return { cols: clamp(ctx.stdout.columns, 80), rows: clamp(ctx.stdout.rows, 24) };
}

/**
 * Connects stdin to the session. A shell on a TTY gets every key (raw mode: Ctrl+C goes to the server)
 * and window size changes; one command keeps the local terminal as it is. Returns the function that
 * undoes it all.
 */
export function attachTerminal(ctx: Context, link: TerminalLink, mode: "shell" | "exec"): () => void {
  const { stdin, stdout } = ctx;
  const raw = mode === "shell" && !!stdin.isTTY && !!stdin.setRawMode;
  let drain: NodeJS.Timeout | undefined;
  let lastByte: number | undefined;
  let ended = false;
  const onData = (chunk: Buffer | string) => {
    const bytes = Buffer.from(chunk);
    if (!bytes.length) return;
    lastByte = bytes[bytes.length - 1];
    for (let at = 0; at < bytes.length; at += MAX_BINARY_FRAME_BYTES) link.send(bytes.subarray(at, at + MAX_BINARY_FRAME_BYTES));
    if (!drain && link.backlog() > HIGH_WATER_BYTES) {
      stdin.pause();
      drain = setInterval(() => {
        if (link.backlog() > HIGH_WATER_BYTES / 2) return;
        clearInterval(drain);
        drain = undefined;
        stdin.resume();
      }, 20);
    }
  };
  const onEnd = () => {
    if (ended) return;
    ended = true;
    // One command: an empty frame closes its input. A shell has a terminal on the server, which only
    // ends on Ctrl+D at the start of a line.
    if (mode === "exec") return link.send(Buffer.alloc(0));
    const newLine = lastByte === undefined || lastByte === 10 || lastByte === 13;
    link.send(Buffer.from(newLine ? [END_OF_INPUT] : [10, END_OF_INPUT]));
  };
  const onError = () => {};
  const onResize = () => {
    const { cols, rows } = terminalSize(ctx);
    link.resize(cols, rows);
  };

  if (raw) stdin.setRawMode!(true);
  stdin.on("error", onError);
  if (stdin.readableEnded) onEnd();
  else {
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.resume();
  }
  if (mode === "shell") {
    stdout.on("resize", onResize);
    // It may have changed since `hello`.
    onResize();
  }

  return () => {
    clearInterval(drain);
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdout.off("resize", onResize);
    if (raw) stdin.setRawMode!(false);
    stdin.pause();
  };
}
