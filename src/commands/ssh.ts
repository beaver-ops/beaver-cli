// beaver ssh <server> / ssh list.
import { ApiError, type Api, type SshSession, type SshTarget } from "../api";
import type { Command } from "../cli";
import type { Context } from "../context";
import { CliError } from "../errors";
import { expiryLabel } from "../format";
import { MAX_COMMAND_LENGTH, type ServerAccessLevel } from "../lib/server-access/protocol";
import { signedInApi } from "../session";
import { runSession, type SessionResult } from "../ssh/connect";
import { fullName, listName, listRows, matchServers, noAccess, placeName, shortLevels, type Server } from "../ssh/servers";
import { table, type Ui } from "../ui";

/** `admin, always`, `never` (a grant without an end), else when the grant ends. */
function endsLabel(s: Server, now: Date): string {
  if (s.target.via === "admin") return "admin, always";
  return s.target.expiresAt ? expiryLabel(s.target.expiresAt, now) : "never";
}

export const sshList: Command = {
  name: "ssh list",
  aliases: ["ssh ls"],
  group: "Servers",
  usage: "ssh list",
  summary: "Servers you can open",
  flags: [{ name: "json", help: "Print JSON" }],
  async run(ctx, ui, { flags }) {
    const { environments } = await (await signedInApi(ctx)).sshTargets();
    const rows = listRows(environments);
    if (flags.json) {
      const json = rows.map(({ name, servers }) => ({
        server: name,
        project: servers[0].env.projectName,
        environment: servers[0].env.name,
        workspace: servers[0].env.workspaceName ?? null,
        kind: servers[0].target.kind,
        levels: [...new Set(servers.flatMap((s) => s.target.levels))],
        via: servers[0].target.via,
        expiresAt: servers[0].target.expiresAt,
        machines: servers.map((s) => ({ name: s.target.name, ref: s.target.ref, ip: s.target.ip, levels: s.target.levels })),
      }));
      ui.out(JSON.stringify(json, null, 2));
      return 0;
    }
    if (!rows.length) {
      ui.out("You have no server access yet. A workspace admin grants it per environment.");
      return 0;
    }
    const now = ctx.now();
    const twice = (name: string) => rows.filter((r) => r.name === name).length > 1;
    const lines = table(
      ["SERVER", "PROJECT · ENV", "LEVEL", "EXPIRES"],
      rows.map(({ name, servers }) => {
        const { env } = servers[0];
        const place = twice(name) && env.workspaceName ? `${placeName(env)} (${env.workspaceName})` : placeName(env);
        return [name, place, shortLevels(servers.flatMap((s) => s.target.levels)), endsLabel(servers[0], now)];
      }),
    );
    ui.out(ui.bold(lines[0]));
    for (const l of lines.slice(1)) ui.out(l);
    return 0;
  },
};

/** The next line typed; null when stdin ends first. */
function readLine(ctx: Context): Promise<string | null> {
  return new Promise((resolve) => {
    const done = (line: string | null) => {
      ctx.stdin.off("data", onData);
      ctx.stdin.off("end", onEnd);
      ctx.stdin.pause();
      resolve(line);
    };
    const onData = (b: Buffer) => done(b.toString().split(/\r?\n/)[0].trim());
    const onEnd = () => done(null);
    ctx.stdin.on("data", onData);
    ctx.stdin.on("end", onEnd);
    ctx.stdin.resume();
  });
}

/**
 * The one server meant: asked by number when an environment has several machines / components and
 * there is someone to ask, else the names to use are listed.
 */
async function chooseServer(ctx: Context, ui: Ui, input: string, matches: Server[]): Promise<{ server: Server; asked: boolean }> {
  if (matches.length === 1) return { server: matches[0], asked: false };
  const names = (of: (s: Server) => string) => [...new Set(matches.map(of))].map((n) => `    ${n}`).join("\n");
  const several = (list: string) => new CliError(`${JSON.stringify(input)} matches more than one server:\n${list}\n  Run beaver ssh with one of these names.`);
  if (new Set(matches.map((s) => `${s.env.projectSlug}/${s.env.slug}`)).size > 1) throw several(names(listName));
  if (!ctx.stdin.isTTY) throw several(names(fullName));

  const twoWorkspaces = new Set(matches.map((s) => s.env.environmentId)).size > 1;
  const what = matches.every((s) => s.target.kind === "component") ? "components" : "machines";
  ui.err(`${placeName(matches[0].env)} has ${matches.length} ${what}:`);
  const rows = matches.map((s, i) => [`  ${i + 1}`, s.target.name, s.target.ip ?? "", twoWorkspaces ? (s.env.workspaceName ?? "") : ""]);
  for (const line of table(["", "", "", ""], rows).slice(1)) ui.err(line);
  for (;;) {
    ctx.stderr.write(`Which one? [1-${matches.length}]: `);
    const answer = await readLine(ctx);
    if (!answer) throw new CliError("No server picked.");
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= matches.length) return { server: matches[n - 1], asked: true };
  }
}

/**
 * Root when the person has it (as the web console opens), else Deploy user; `--deploy` asks for Deploy user,
 * `--root` insists on Root. A component has only its container.
 */
function chooseLevel(s: Server, want: { root: boolean; deploy: boolean }, command: string | undefined): ServerAccessLevel {
  if (want.root && want.deploy) throw new CliError("Pick one: --root or --deploy.", 2);
  if (s.target.kind === "component") {
    if (want.root || want.deploy) throw new CliError(`--${want.root ? "root" : "deploy"} is for Droplets: on App Platform you get the component's own shell.`, 2);
    if (command !== undefined) throw new CliError(`Running one command isn't supported on App Platform yet. Open a shell: beaver ssh ${fullName(s)}`);
  }
  const level: ServerAccessLevel =
    s.target.kind === "component" ? "container" : want.deploy ? "deploy" : want.root || s.target.levels.includes("root") ? "root" : "deploy";
  if (s.target.levels.includes(level)) return level;
  if (level === "root") throw new CliError(`Your access to ${placeName(s.env)} doesn't include Root. Connect without --root, or ask a workspace admin for a Root grant.`);
  throw new CliError(`Your access to ${placeName(s.env)} doesn't include ${level === "deploy" ? "Deploy user. Connect without --deploy" : "its containers"}.`);
}

/** Refusals the CLI words itself; any other shows the server's message. */
const DENIALS: NonNullable<SshTarget["denial"]>[] = ["no_grant", "grant_expired", "machine", "own_machine", "shared_machine"];

async function openSession(api: Api, s: Server, level: ServerAccessLevel, mode: "shell" | "exec", now: Date): Promise<SshSession> {
  try {
    return await api.openSshSession({ environmentId: s.env.environmentId, target: s.target.ref, level, mode, source: "cli" });
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.status === 404) throw new CliError("That server isn't available to you any more. Run: beaver ssh list");
    const { reason, endedAt } = err.details;
    // The access changed since the list: said the same way.
    const denial = err.code === "no_server_access" ? DENIALS.find((d) => d === reason) : undefined;
    if (denial) {
      const target: SshTarget = { ...s.target, levels: [], via: null, denial, expiresAt: typeof endedAt === "string" ? endedAt : null };
      throw noAccess([s.env], [{ env: s.env, target }], now);
    }
    throw err;
  }
}

function accessLabel(s: Server, level: ServerAccessLevel, now: Date): string {
  const name = level === "deploy" ? "Deploy user" : level === "root" ? "Root" : "Container";
  if (s.target.via === "admin") return `${name} (admin)`;
  return `${name} (${s.target.expiresAt ? `grant, ends ${expiryLabel(s.target.expiresAt, now)}` : "grant"})`;
}

/** What an interactive shell says before it hands the terminal over. */
function announce(ui: Ui, s: Server, level: ServerAccessLevel, asked: boolean, now: Date): void {
  const where = s.target.ip ?? placeName(s.env);
  ui.err(`→ Access: ${accessLabel(s, level, now)}`);
  ui.err(`→ Connecting to ${s.target.name} (${where})`);
  if (asked) ui.err(ui.dim(`  Next time you can name it directly:\n  beaver ssh ${fullName(s)} goes straight there.`));
  const warning = s.target.kind === "component" ? "Files you change are lost on the next deploy." : "Changes made by hand on this server can be overwritten by the next deploy.";
  ui.err(ui.yellow(`! ${warning}`));
}

/** `4 min`, `1 h 5 min`, `12 s`. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

/** The gateway's words without anything that would drive the terminal. */
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

/** Why it ended, and the exit code: the command's own, 255 (as `ssh`) when the session itself failed. */
function report(ctx: Context, ui: Ui, { end, openMs }: SessionResult, mode: "shell" | "exec"): number {
  const shell = mode === "shell";
  const closing = () => {
    if (shell && openMs !== null) ui.err(ui.dim(`Session closed · ${duration(openMs)}`));
  };
  // The server's prompt may still be on the line.
  const newLine = () => {
    if (shell && openMs !== null && ctx.stdin.isTTY) ctx.stderr.write("\r\n");
  };
  if (end.type === "exit") {
    closing();
    return end.code;
  }
  if (end.type === "interrupted") {
    newLine();
    closing();
    return 130;
  }
  newLine();
  if (end.type === "closed" && end.reason === "user" && shell) {
    closing();
    return 0;
  }
  const hint = end.type === "error" && end.code === "invalid_ticket" ? " Run the command again." : end.type === "error" && end.code === "unsupported_version" ? " Run: beaver update" : "";
  ui.fail(`${plain(end.message)}${hint}`);
  closing();
  return 255;
}

export const ssh: Command = {
  name: "ssh",
  group: "Servers",
  usage: "ssh <server>",
  summary: "Open a shell on a server, or run one command",
  help: [
    "Connects through the Beaver Ops SSH gateway: no SSH key, IP address or firewall change needed.",
    "<server> is a project, project/env or project/env/machine (App Platform: project/env/component).",
    "Run `beaver ssh list` to see the servers you can open and as whom.",
    "",
    "Examples",
    "  beaver ssh list                                       Servers you can open",
    "  beaver ssh storefront/production                      A shell as Root (admins, Root grants), else Deploy user",
    "  beaver ssh storefront/production --deploy             A shell as Deploy user (logs, docker compose only)",
    "  beaver ssh storefront/production -- docker compose ps Run one command and come back",
    "  beaver ssh storefront/staging/web                     A shell in an App Platform component",
    "",
    "After -- comes one command, run without a terminal: its output and exit code are yours, and stdin can be",
    "piped in (beaver ssh storefront/production -- sh < script.sh). Not on App Platform yet.",
    "",
    "A session closes after 15 minutes without input (a command: without input or output), or when your access",
    "is removed. Closing the terminal ends the shell and what runs in it; start long jobs with nohup.",
    "Typed commands are not recorded. Exit code 255: the session itself failed or was closed.",
  ].join("\n"),
  args: 1,
  separator: true,
  flags: [
    { name: "deploy", help: "Connect as Deploy user (the app user) instead of Root" },
    { name: "root", help: "Connect as Root (the default when you have it)" },
  ],
  async run(ctx, ui, { args, flags, command: words }) {
    // As ssh does: one string, for the server's shell.
    const command = words?.join(" ");
    if (command !== undefined && !command.trim()) throw new CliError("Nothing to run after --. Usage: beaver ssh <server> -- <command>", 2);
    if (command !== undefined && command.length > MAX_COMMAND_LENGTH) throw new CliError(`The command is too long (${MAX_COMMAND_LENGTH} characters at most). Pipe a script instead: beaver ssh <server> -- sh < script.sh`, 2);
    const mode = command === undefined ? "shell" : "exec";
    const api = await signedInApi(ctx);
    const { environments } = await api.sshTargets();
    const { server, asked } = await chooseServer(ctx, ui, args[0], matchServers(environments, args[0], ctx.now()));
    const level = chooseLevel(server, { root: !!flags.root, deploy: !!flags.deploy }, command);
    const session = await openSession(api, server, level, mode, ctx.now());
    // One command prints only what the command prints.
    if (mode === "shell") announce(ui, server, level, asked, ctx.now());
    const result = await runSession(ctx, {
      url: session.url,
      ticket: session.ticket,
      command,
      onIdleWarning: (secondsLeft, idleMs) => {
        const quiet = Math.max(1, Math.round((idleMs - secondsLeft * 1000) / 60_000));
        const text = `Disconnects in ${secondsLeft} seconds. No input${mode === "exec" ? " or output" : ""} for ${quiet} minute${quiet === 1 ? "" : "s"}.${mode === "shell" ? " Press any key to stay connected." : ""}`;
        // The terminal may be in raw mode: \r\n.
        ctx.stderr.write(`${mode === "shell" ? "\r\n" : ""}${ui.yellow(`! ${text}`)}\r\n`);
      },
    });
    return report(ctx, ui, result, mode);
  },
};
