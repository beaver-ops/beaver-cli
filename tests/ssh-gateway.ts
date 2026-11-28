// A stand-in SSH gateway and the Beaver Ops routes in front of it, speaking protocol v1 as the real one
// does: `hello` with a one-time ticket, JSON text frames, binary frames for the terminal, no Origin
// (a browser's would be checked), `ready` before any output. Tests script what happens after `hello`.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { SshEnvironment, SshSessionRequest } from "../src/api";
import { encodeMessage, IDLE_TIMEOUT_MS, MAX_BINARY_FRAME_BYTES, parseClientMessage, type ClientMessage, type HelloMessage, type ServerMessage } from "../src/lib/server-access/protocol";
import { storefront } from "./ssh-fixtures";

export type Connection = {
  hello: HelloMessage;
  /** Binary frames from the client, in order (an empty one ends a command's input). */
  input: Buffer[];
  /** Every message after `hello`. */
  messages: ClientMessage[];
  /** The code the socket closed with (null while open). */
  closed: number | null;
  ws: WebSocket;
  send: (message: ServerMessage) => void;
  ready: (more?: Partial<Extract<ServerMessage, { type: "ready" }>>) => void;
  output: (data: string | Buffer) => void;
  /** The last message, then the normal close. */
  end: (message: ServerMessage) => void;
};

export class FakeSsh {
  environments: SshEnvironment[] = storefront();
  /** Answers `POST /api/cli/ssh/sessions` instead of a ticket. */
  refusal: [number, Record<string, unknown>] | null = null;
  /** The gateway URL handed out (default: this fake's own). */
  gatewayUrl: string | null = null;
  requests: SshSessionRequest[] = [];
  connections: Connection[] = [];
  /** Frames the protocol refuses, tickets used twice, browsers' origins. */
  violations: string[] = [];
  onHello: (c: Connection) => void = (c) => c.ready();
  /** After each frame from the client. */
  onFrame: (c: Connection, frame: Buffer | ClientMessage) => void = () => {};
  private readonly tickets = new Set<string>();
  private http!: Server;
  private wss!: WebSocketServer;
  port = 0;

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  async listen(): Promise<void> {
    this.http = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const answer = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.headers.authorization !== "Bearer bcli_test") return answer(401, { error: { code: "unauthorized", message: "no" } });
      if (req.method === "GET" && req.url === "/api/cli/ssh/targets") return answer(200, { environments: this.environments });
      if (req.method === "POST" && req.url === "/api/cli/ssh/sessions") {
        this.requests.push(JSON.parse(raw) as SshSessionRequest);
        if (this.refusal) return answer(this.refusal[0], { error: this.refusal[1] });
        const ticket = `sat_${this.requests.length}_secret`;
        this.tickets.add(ticket);
        return answer(200, { sessionId: `s${this.requests.length}`, ticket, url: this.gatewayUrl ?? `ws://127.0.0.1:${this.port}` });
      }
      answer(404, { error: { code: "not_found", message: "not found" } });
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BINARY_FRAME_BYTES });
    this.http.on("upgrade", (req, socket, head) => {
      if (req.url !== "/" || req.headers.origin !== undefined) {
        this.violations.push(`upgrade ${req.url} origin ${req.headers.origin}`);
        return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    await new Promise<void>((r) => this.http.listen(0, "127.0.0.1", r));
    this.port = (this.http.address() as AddressInfo).port;
  }

  private accept(ws: WebSocket): void {
    let connection: Connection | null = null;
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        if (!connection) return void this.violations.push("input before hello");
        connection.input.push(data);
        return this.onFrame(connection, data);
      }
      const parsed = parseClientMessage(data.toString("utf8"));
      if (!parsed.ok) return void this.violations.push(parsed.error);
      const m = parsed.message;
      if (connection) {
        connection.messages.push(m);
        return this.onFrame(connection, m);
      }
      if (m.type !== "hello") return void this.violations.push("first message is not hello");
      const send = (message: ServerMessage) => ws.send(encodeMessage(message));
      const c: Connection = {
        hello: m,
        input: [],
        messages: [],
        closed: null,
        ws,
        send,
        ready: (more) => send({ type: "ready", machine: "storefront-prod", ip: "203.0.113.10", user: "sf-shell", level: "deploy", idleMs: IDLE_TIMEOUT_MS, ...more }),
        output: (out) => ws.send(Buffer.from(out), { binary: true }),
        end: (message) => {
          send(message);
          ws.close(1000);
        },
      };
      connection = c;
      this.connections.push(c);
      ws.on("close", (code) => (c.closed = code));
      if (!this.tickets.delete(m.ticket)) return c.end({ type: "error", code: "invalid_ticket", message: "This ticket can't be used." });
      send({ type: "status", step: "access" });
      this.onHello(c);
    });
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    this.http.closeAllConnections();
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}
