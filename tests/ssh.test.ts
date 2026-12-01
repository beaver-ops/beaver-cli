// `beaver ssh` against a stand-in Beaver Ops and SSH gateway (tests/ssh-gateway.ts).
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { duration } from "../src/commands/ssh";
import { MAX_BINARY_FRAME_BYTES } from "../src/lib/server-access/protocol";
import { gatewayUrl, waits } from "../src/ssh/connect";
import { testCli, type TestCli } from "./helpers";
import { component, denied, droplet, environment } from "./ssh-fixtures";
import { FakeSsh, type Connection } from "./ssh-gateway";

const until = async (what: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("beaver ssh", () => {
  let fake: FakeSsh;
  let t: TestCli;
  /** The local terminal: what is typed, and every raw mode switch. */
  let keys: PassThrough;
  let rawModes: boolean[];
  const out: Buffer[] = [];

  const tty = () => {
    Object.assign(t.ctx.stdin, { isTTY: true, setRawMode: (on: boolean) => void rawModes.push(on) });
    Object.assign(t.ctx.stdout, { columns: 120, rows: 32 });
  };
  /** Waits for the n-th session to reach the gateway. */
  const connection = async (n = 0): Promise<Connection> => {
    await until(() => fake.connections.length > n);
    return fake.connections[n];
  };
  const typed = (c: Connection) => Buffer.concat(c.input).toString();
  /** A local output nobody reads (a paused pager) until `release()`: writes wait, `write` says stop. */
  const stalledOutput = () => {
    let held: (() => void) | null = null;
    let stalled = true;
    const chunks: Buffer[] = [];
    const stream = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        if (stalled) held = done;
        else done();
      },
    });
    t.ctx.stdout = stream;
    return {
      text: () => Buffer.concat(chunks).toString(),
      release: () => {
        stalled = false;
        held?.();
      },
    };
  };
  const oneMachine = () => (fake.environments = [environment("storefront", "production", [droplet("storefront-prod")])]);

  beforeEach(async () => {
    fake = new FakeSsh();
    await fake.listen();
    t = testCli({ BEAVER_API_URL: fake.url, BEAVER_TOKEN: "bcli_test" });
    keys = t.ctx.stdin as PassThrough;
    rawModes = [];
    out.length = 0;
    t.ctx.stdout.on("data", (d: Buffer) => out.push(d));
  });
  afterEach(async () => {
    await fake.close();
    expect(fake.violations).toEqual([]);
  });

  it("opens a shell: raw keys, resize, the shell's exit code, the terminal given back", async () => {
    oneMachine();
    tty();
    const run = t.start("ssh", "storefront/production");
    const c = await connection();
    expect(c.hello).toEqual({ type: "hello", v: 1, ticket: "sat_1_secret", cols: 120, rows: 32 });
    expect(fake.requests).toEqual([{ environmentId: "env_storefront_production", target: "main", level: "root", mode: "shell", source: "cli" }]);
    c.output("sf-shell@storefront-prod:~$ ");
    await t.waitFor(/storefront-prod:~\$ /);
    expect(rawModes).toEqual([true]);
    // Ctrl+C is a key like any other.
    keys.write("ls\r\u0003");
    await until(() => typed(c) === "ls\r\u0003");
    Object.assign(t.ctx.stdout, { columns: 80, rows: 24 });
    t.ctx.stdout.emit("resize");
    await until(() => c.messages.some((m) => m.type === "resize" && m.cols === 80 && m.rows === 24));
    c.end({ type: "exit", code: 3 });
    expect(await run.done).toBe(3);
    expect(rawModes).toEqual([true, false]);
    expect(t.ctx.stdin.listenerCount("data")).toBe(0);
    expect(t.ctx.stdout.listenerCount("resize")).toBe(0);
    expect(t.stderr()).toBe(
      "→ Access: Root (admin)\n→ Connecting to storefront-prod (203.0.113.10)\n! Changes made by hand on this server can be overwritten by the next deploy.\nSession closed · 0 s\n",
    );
    await until(() => c.closed === 1000);
  });

  it("asks which machine, and says how to name it next time (12i)", async () => {
    tty();
    const run = t.start("ssh", "storefront/production");
    await until(() => t.stderr().includes("Which one? [1-2]: "));
    expect(t.stderr()).toContain("Storefront · Production has 2 machines:\n  1  storefront-prod   ");
    keys.write("7\n");
    await until(() => t.stderr().split("Which one?").length === 3);
    keys.write("2\n");
    const c = await connection();
    c.end({ type: "exit", code: 0 });
    expect(await run.done).toBe(0);
    expect(fake.requests[0].target).toBe("4021");
    expect(t.stderr()).toContain("  beaver ssh storefront/production/storefront-web-2 goes straight there.");
    expect(typed(c)).toBe("");
  });

  it("lists the names instead of asking when no one can answer, or several places match", async () => {
    expect(await t.run("ssh", "storefront/production", "--", "uptime")).toBe(1);
    expect(t.stderr()).toContain('"storefront/production" matches more than one server:\n    storefront/production/storefront-prod\n    storefront/production/storefront-web-2\n');
    tty();
    t.reset();
    expect(await t.run("ssh", "storefront")).toBe(1);
    expect(t.stderr()).toContain(
      '"storefront" matches more than one server:\n    storefront/production\n    storefront/staging/web\n    storefront/staging/worker\n  Run beaver ssh with one of these names.',
    );
    keys.end();
    expect(fake.requests).toEqual([]);
  });

  it("connects as Root by default when the person has it, Deploy user with --deploy", async () => {
    oneMachine();
    fake.onHello = (c) => c.end({ type: "exit", code: 0 });
    expect(await t.run("ssh", "storefront")).toBe(0);
    expect(fake.requests[0].level).toBe("root");
    expect(t.stderr()).toContain("→ Access: Root (admin)");
    t.reset();
    expect(await t.run("ssh", "storefront", "--deploy")).toBe(0);
    expect(fake.requests[1].level).toBe("deploy");
    expect(t.stderr()).toContain("→ Access: Deploy user (admin)");
    t.reset();
    expect(await t.run("ssh", "storefront", "--root", "--deploy")).toBe(2);
    expect(t.stderr()).toContain("Pick one: --root or --deploy.");
    const expiresAt = new Date(Date.now() + 6 * 86_400_000 + 60_000).toISOString();
    fake.environments = [environment("storefront", "production", [droplet("storefront-prod", { levels: ["deploy"], via: "grant", expiresAt })])];
    t.reset();
    expect(await t.run("ssh", "storefront", "--root")).toBe(1);
    expect(t.stderr()).toContain("Your access to Storefront · Production doesn't include Root.");
    expect(fake.requests).toHaveLength(2);
    t.reset();
    expect(await t.run("ssh", "storefront")).toBe(0);
    expect(t.stderr()).toContain("→ Access: Deploy user (grant, ends in 6 days)");
  });

  it("runs one command: only its output, its exit code, no raw mode", async () => {
    oneMachine();
    tty();
    fake.onHello = (c) => {
      c.ready();
      c.output("NAME   STATUS\nweb    running\n");
      c.end({ type: "exit", code: 42 });
    };
    expect(await t.run("ssh", "storefront/production", "--", "docker", "compose", "ps", "--help")).toBe(42);
    expect(fake.connections[0].hello.command).toBe("docker compose ps --help");
    expect(fake.requests[0].mode).toBe("exec");
    expect(Buffer.concat(out).toString()).toBe("NAME   STATUS\nweb    running\n");
    expect(t.stderr()).toBe("");
    expect(rawModes).toEqual([]);
  });

  it("pipes stdin and output byte for byte, in frames the gateway takes", async () => {
    oneMachine();
    const data = randomBytes(5 * MAX_BINARY_FRAME_BYTES + 123);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    // The command echoes its input once it is closed.
    fake.onFrame = (c, frame) => {
      if (!Buffer.isBuffer(frame) || frame.length) return;
      const all = Buffer.concat(c.input);
      for (let at = 0; at < all.length; at += MAX_BINARY_FRAME_BYTES) c.output(all.subarray(at, at + MAX_BINARY_FRAME_BYTES));
      c.end({ type: "exit", code: 0 });
    };
    keys.end(data);
    expect(await t.run("ssh", "storefront", "--", "cat")).toBe(0);
    expect(sha(Buffer.concat(out))).toBe(sha(data));
    expect(fake.connections[0].input.at(-1)).toHaveLength(0);
  });

  it("ends a piped shell with Ctrl+D", async () => {
    oneMachine();
    fake.onFrame = (c, frame) => {
      if (Buffer.isBuffer(frame) && frame.includes(4)) c.end({ type: "exit", code: 0 });
    };
    keys.end("uptime");
    expect(await t.run("ssh", "storefront")).toBe(0);
    expect(typed(fake.connections[0])).toBe("uptime\n\u0004");
    expect(rawModes).toEqual([]);
  });

  it("warns before an idle session closes, then says why it closed", async () => {
    oneMachine();
    tty();
    const run = t.start("ssh", "storefront");
    const c = await connection();
    c.send({ type: "idle_warning", secondsLeft: 60 });
    await until(() => t.stderr().includes("Disconnects in 60 seconds. No input for 14 minutes. Press any key to stay connected."));
    c.end({ type: "closed", reason: "idle", message: "The session closed after 15 minutes without input." });
    expect(await run.done).toBe(255);
    expect(t.stderr()).toContain("✗ The session closed after 15 minutes without input.\nSession closed · 0 s\n");
    expect(rawModes).toEqual([true, false]);
  });

  it.each([
    ["revoked", "Alex Kim removed your server access. This session was closed."],
    ["expired", "Your server access ended. This session was closed."],
    ["gateway", "The gateway is restarting. Reconnect in a few seconds."],
    ["unreachable", "The connection to the server was lost."],
  ] as const)("exits 255 when closed: %s, with the gateway's words made harmless", async (reason, message) => {
    oneMachine();
    tty();
    fake.onHello = (c) => {
      c.ready();
      c.end({ type: "closed", reason, message: `${message}\u001b]0;x\u0007` });
    };
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain(`✗ ${message} ]0;x`);
    expect(rawModes).toEqual([true, false]);
  });

  it.each([
    ["unreachable", "Can't reach storefront-prod.", "✗ Can't reach storefront-prod.\n"],
    ["invalid_ticket", "This ticket can't be used.", "✗ This ticket can't be used. Run the command again.\n"],
    ["unsupported_version", "This gateway speaks version 2.", "Run: beaver update"],
    ["some_new_code", "Something new.", "✗ Something new.\n"],
  ])("shows the gateway's error %s, never touching the terminal", async (code, message, shown) => {
    oneMachine();
    tty();
    fake.onHello = (c) => c.end({ type: "error", code, message });
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain(shown);
    expect(t.stderr()).not.toContain("Session closed");
    expect(rawModes).toEqual([]);
  });

  it("gives the terminal back when the connection drops or the gateway talks nonsense", async () => {
    oneMachine();
    tty();
    fake.onHello = (c) => {
      c.ready();
      setTimeout(() => c.ws.terminate(), 20);
    };
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain("The connection to the SSH gateway was lost");
    fake.onHello = (c) => {
      c.ready();
      c.ws.send('{"type":"upgrade_now"}');
    };
    t.reset();
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain("something this CLI doesn't understand. Run: beaver update");
    expect(rawModes).toEqual([true, false, true, false]);
  });

  it("closes on Ctrl+C / SIGTERM", async () => {
    oneMachine();
    fake.onHello = () => {};
    const run = t.start("ssh", "storefront", "--", "sleep", "100");
    const c = await connection();
    run.interrupt();
    expect(await run.done).toBe(130);
    await until(() => c.closed === 1000);
  });

  it("gives up on a gateway that is down, silent, or never opens the session", async () => {
    oneMachine();
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const { port } = closed.address() as { port: number };
    await new Promise<void>((r) => closed.close(() => r()));
    fake.gatewayUrl = `ws://127.0.0.1:${port}`;
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain(`Couldn't reach the SSH gateway 127.0.0.1:${port}: connect ECONNREFUSED`);

    fake.gatewayUrl = null;
    fake.onHello = () => {};
    t.ctx.env.BEAVER_SSH_READY_TIMEOUT_MS = "100";
    t.reset();
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain("didn't open the session in time");

    // A socket that stops answering pings.
    delete t.ctx.env.BEAVER_SSH_READY_TIMEOUT_MS;
    t.ctx.env.BEAVER_SSH_DEAD_MS = "150";
    fake.onHello = (c) => {
      c.ready();
      c.ws.pause();
    };
    t.reset();
    expect(await t.run("ssh", "storefront")).toBe(255);
    expect(t.stderr()).toContain("The connection to the SSH gateway was lost");
  });

  it("keeps a quiet session open while the gateway answers pings", async () => {
    oneMachine();
    t.ctx.env.BEAVER_SSH_DEAD_MS = "600";
    fake.onHello = (c) => {
      c.ready();
      setTimeout(() => c.end({ type: "exit", code: 0 }), 1_500);
    };
    expect(await t.run("ssh", "storefront", "--", "sleep", "1")).toBe(0);
  });

  it("keeps pinging a gateway while its output isn't read, and doesn't call that a lost connection", async () => {
    oneMachine();
    t.ctx.env.BEAVER_SSH_DEAD_MS = "150";
    const output = stalledOutput();
    const pings: number[] = [];
    fake.onHello = (c) => {
      c.ws.on("ping", () => pings.push(Date.now()));
      c.ready();
      c.output("page one\n");
    };
    const run = t.start("ssh", "storefront", "--", "tail", "-f", "log");
    const c = await connection();
    await until(() => output.text() === "page one\n");
    // Nothing is read from here on (no pong arrives either), for several times the dead-connection wait.
    pings.length = 0;
    await new Promise((r) => setTimeout(r, 600));
    expect(pings.length).toBeGreaterThanOrEqual(5);
    expect(c.closed).toBeNull();
    c.output("page two\n");
    c.end({ type: "exit", code: 6 });
    output.release();
    expect(await run.done).toBe(6);
    expect(output.text()).toBe("page one\npage two\n");
    expect(t.stderr()).toBe("");
  });

  it("notices a connection that broke while its output wasn't read, and gives the terminal back", async () => {
    oneMachine();
    tty();
    t.ctx.env.BEAVER_SSH_DEAD_MS = "150";
    const output = stalledOutput();
    fake.onHello = (c) => {
      c.ready();
      c.output("page one\n");
    };
    const run = t.start("ssh", "storefront");
    const c = await connection();
    await until(() => output.text() === "page one\n");
    c.ws.terminate();
    // Found while still not reading: a write to the broken connection fails.
    await until(() => rawModes.length === 2, 2000);
    expect(rawModes).toEqual([true, false]);
    output.release();
    expect(await run.done).toBe(255);
    expect(t.stderr()).toContain("The connection to the SSH gateway was lost");
  });

  it("pings often enough for the gateway, which looks every 30 s", () => {
    expect(waits({ env: {} })).toMatchObject({ ping: 20_000, dead: 75_000 });
    expect(waits({ env: { BEAVER_SSH_DEAD_MS: "150" } }).ping).toBe(50);
  });

  it("opens a component's shell, without --root or a command", async () => {
    fake.onHello = (c) => {
      c.ready({ machine: "web", ip: null, user: "root", level: "container" });
      c.end({ type: "exit", code: 0 });
    };
    expect(await t.run("ssh", "storefront/staging/web")).toBe(0);
    expect(fake.requests[0]).toMatchObject({ target: "web", level: "container", mode: "shell" });
    expect(t.stderr()).toContain("→ Connecting to web (Storefront · Staging)\n! Files you change are lost on the next deploy.");
    t.reset();
    expect(await t.run("ssh", "storefront/staging/web", "--", "ls")).toBe(1);
    expect(t.stderr()).toContain("Running one command isn't supported on App Platform yet. Open a shell: beaver ssh storefront/staging/web");
    expect(await t.run("ssh", "storefront/staging/web", "--root")).toBe(2);
    expect(fake.requests).toHaveLength(1);
  });

  it("asks which component of an environment", async () => {
    tty();
    fake.onHello = (c) => c.end({ type: "exit", code: 0 });
    const run = t.start("ssh", "storefront/staging");
    await until(() => t.stderr().includes("Storefront · Staging has 2 components:"));
    keys.write("2\n");
    expect(await run.done).toBe(0);
    expect(fake.requests[0].target).toBe("worker");
  });

  it("shows the four errors of 12i", async () => {
    fake.environments = [
      environment("storefront", "staging", [component("web", denied("no_grant"))]),
      environment("storefront", "production", [droplet("storefront-prod", denied("grant_expired", "2020-11-26T05:00:00Z"))]),
    ];
    expect(await t.run("ssh", "storefront/staging/web")).toBe(1);
    expect(t.stderr()).toBe("✗ You don't have server access to Storefront · Staging.\n  Ask a workspace admin: Alex Kim\n");
    t.reset();
    expect(await t.run("ssh", "storefront/production")).toBe(1);
    expect(t.stderr()).toBe("✗ Your server access to Storefront · Production ended on 26 Nov 2020.\n  Ask a workspace admin for a new grant: Alex Kim\n");
    t.reset();
    delete t.ctx.env.BEAVER_TOKEN;
    expect(await t.run("ssh", "storefront")).toBe(1);
    expect(t.stderr()).toBe("✗ Not signed in. Run: beaver login\n");
    // The fourth (several servers match) is "lists the names instead of asking".
  });

  it.each([
    [403, { code: "no_server_access", message: "x", reason: "grant_expired", endedAt: "2020-11-26T05:00:00Z" }, "ended on 26 Nov 2020.\n  Ask a workspace admin for a new grant: Alex Kim"],
    [403, { code: "no_server_access", message: "x", reason: "no_grant" }, "You don't have server access to Storefront · Production.\n  Ask a workspace admin: Alex Kim"],
    [403, { code: "no_server_access", message: "x", reason: "shared_machine" }, "You can't open storefront-prod (Storefront · Production): it also runs other environments, and a shell reaches all of them.\n  Ask a workspace admin for the same access to each of them: Alex Kim"],
    [403, { code: "no_server_access", message: "Server access is not available here", reason: "unavailable" }, "Server access is not available here"],
    [404, { code: "not_found", message: "Environment not found" }, "isn't available to you any more. Run: beaver ssh list"],
    [429, { code: "too_many_sessions", message: "You have 5 sessions open. Close one first" }, "You have 5 sessions open. Close one first"],
  ])("explains a refused session (%i %o)", async (status, error, shown) => {
    oneMachine();
    fake.refusal = [status, error];
    expect(await t.run("ssh", "storefront")).toBe(1);
    expect(t.stderr()).toContain(shown);
    expect(fake.connections).toEqual([]);
  });

  it("checks the command line before calling anything", async () => {
    for (const [argv, message] of [
      [["ssh"], "Usage: beaver ssh <server>"],
      [["ssh", "storefront", "uptime"], "a command to run goes after --"],
      [["ssh", "storefront", "--"], "Nothing to run after --"],
      [["ssh", "storefront", "--rot"], 'Did you mean "--root"?'],
      [["ssh", "storefront", "--", "x".repeat(9000)], "The command is too long"],
    ] as const) {
      t.reset();
      expect(await t.run(...argv)).toBe(2);
      expect(t.stderr()).toContain(message);
    }
    expect(fake.requests).toEqual([]);
    t.reset();
    expect(await t.run("help", "ssh")).toBe(0);
    expect(t.stdout()).toContain("beaver ssh storefront/production --deploy");
    expect(t.stdout()).toContain("beaver ssh storefront/production -- docker compose ps");
  });

  it("only sends a ticket over TLS", async () => {
    expect(gatewayUrl("wss://ssh.beaverops.ai").host).toBe("ssh.beaverops.ai");
    expect(gatewayUrl("ws://localhost:8022").port).toBe("8022");
    for (const bad of ["ws://ssh.beaverops.ai", "https://ssh.beaverops.ai", "nope"]) expect(() => gatewayUrl(bad)).toThrow("must be wss://");
    oneMachine();
    fake.gatewayUrl = "ws://ssh.example.com";
    expect(await t.run("ssh", "storefront")).toBe(1);
    expect(t.stderr()).toContain("won't connect to");
  });

  it("formats a session's length", () => {
    expect([12_000, 240_000, 3_600_000, 3_900_000].map(duration)).toEqual(["12 s", "4 min", "1 h", "1 h 5 min"]);
  });
});
