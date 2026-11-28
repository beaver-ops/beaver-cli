// beaver db query / db shell: a tunnel on free local ports, then SQL.
// ClickHouse (over HTTP) and SQL Server (`tedious`): a built-in shell (history, multi-line, \q).
// Postgres: `pg` for queries, `psql` for the shell (not bundled: the CLI says how to install it).
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { DbAccessRow } from "../api";
import type { Command } from "../cli";
import { ensureConfigDir } from "../config";
import type { Context } from "../context";
import { CliError } from "../errors";
import { mssqlSession } from "../mssql";
import { dbPassword, forgetPassword, rememberPassword } from "../passwords";
import { resolveDb } from "../resolve";
import { signedInApi } from "../session";
import { clickhouseSession, formatResult, OUTPUT_FORMATS, pgSession, SqlError, WrongPasswordError, type OutputFormat, type QueryResult, type SqlSession } from "../sql";
import { endsStatement, endsWithGo, splitBatches } from "../tsql";
import type { Tunnel } from "../tunnel";
import type { Ui } from "../ui";
import { formatDb, openDbTunnel } from "./db";

const REMEMBER_FLAG = { name: "remember", help: "Save the password on this machine (Keychain) once it works" };

function outputFormat(ctx: Context, v: string | boolean | undefined): OutputFormat {
  if (v === undefined || v === true) return ctx.stdout.isTTY ? "table" : "tsv";
  if (!OUTPUT_FORMATS.includes(v as OutputFormat)) throw new CliError(`--format must be one of ${OUTPUT_FORMATS.join(", ")}`, 2);
  return v as OutputFormat;
}

type Open = { row: DbAccessRow; rows: DbAccessRow[]; tunnel: Tunnel; session: SqlSession };

/** Tunnel on free ports + an SQL session with the person's password (asked, env, or remembered). */
async function openSql(ctx: Context, ui: Ui, input: string, remember: boolean): Promise<Open> {
  const { row, access, tunnel } = await openDbTunnel(ctx, ui, input, { port: 0, nativePort: 0 });
  try {
    const { password, remembered } = await dbPassword(ctx, row);
    const port = tunnel.forwards.find((f) => f.label !== "native")!.local;
    const target = { port, user: row.connect.pgUser, password, database: row.connect.database };
    let session: SqlSession;
    try {
      const { engine, sslMode } = row.connect;
      session =
        engine === "clickhouse" ? clickhouseSession(target, ctx.fetch) : engine === "mssql" ? await mssqlSession({ ...target, sslMode }) : await pgSession({ ...target, sslMode });
      // ClickHouse has no connection to check the password with: one cheap query does it.
      if (session.engine === "clickhouse") await session.query("SELECT 1");
    } catch (err) {
      if (err instanceof WrongPasswordError) {
        if (remembered) await forgetPassword(ctx, row);
        throw new CliError(`${err.message}${remembered ? " The saved one was removed from this machine." : ""} Forgot it? beaver db password ${formatDb(row, access.rows)}`);
      }
      throw err;
    }
    // stderr: stdout is the result (CSV piped into a file…).
    if (remember && !remembered) ui.err(`${ui.green("✓")} Password saved to ${await rememberPassword(ctx, row, password)}`);
    return { row, rows: access.rows, tunnel, session };
  } catch (err) {
    await tunnel.close();
    throw err;
  }
}

async function readAll(ctx: Context): Promise<string> {
  let text = "";
  for await (const chunk of ctx.stdin) text += chunk.toString();
  return text;
}

/** Result sets as printed: one after the other, a blank line between. */
function printResults(ui: Ui, results: QueryResult[], format: OutputFormat): void {
  results.forEach((r, i) => {
    if (i) ui.out();
    ui.out(formatResult(r, format));
  });
}

const setsOf = (r: QueryResult) => [...(r.earlier ?? []), r];
const printNotes = (ui: Ui, notes: string[] | undefined) => notes?.forEach((n) => ui.err(ui.dim(n)));

/**
 * Runs one statement (SQL Server: one batch) and prints it. `all`: every result set; otherwise the last one,
 * like psql -c (CSV / TSV / JSON hold one table).
 */
async function runAndPrint(ui: Ui, session: SqlSession, sql: string, format: OutputFormat, all: boolean): Promise<void> {
  let result: QueryResult;
  try {
    result = await session.query(sql);
  } catch (err) {
    if (err instanceof SqlError) {
      printNotes(ui, err.notes);
      if (all) printResults(ui, err.results, format);
    }
    throw err;
  }
  printNotes(ui, result.notes);
  const sets = setsOf(result);
  if (!all && sets.length > 1) ui.err(ui.dim(`${sets.length} result sets: printing the last one (--format table prints them all).`));
  printResults(ui, all ? sets : [result], format);
}

export const dbQuery: Command = {
  name: "db query",
  group: "Databases",
  usage: 'db query <db> "<sql>"',
  summary: "Run one query and print the result",
  help: 'The SQL is one argument (quote it), or - to read it from stdin. Output: a table in a terminal, TSV when\npiped; --format csv / tsv / json / table to choose. The password: BEAVER_DB_PASSWORD, one saved with\n--remember, or asked. SQL Server: GO lines separate batches; of several result sets, table prints all,\nthe other formats the last one.\n\nExample: beaver db query saas "SELECT count() FROM events" --format csv',
  args: 2,
  flags: [{ name: "format", short: "f", value: "table|csv|tsv|json", help: "Output format" }, REMEMBER_FLAG],
  async run(ctx, ui, { args, flags }) {
    const format = outputFormat(ctx, flags.format);
    const sql = args[1] === "-" ? await readAll(ctx) : args[1];
    if (!sql.trim()) throw new CliError("No SQL given.", 2);
    const { session, tunnel } = await openSql(ctx, ui, args[0], !!flags.remember);
    try {
      // SQL Server runs a script batch by batch (`GO`) and stops at the first that fails.
      const batches = session.engine === "mssql" ? splitBatches(sql) : [sql];
      if (!batches.length) throw new CliError("No SQL given.", 2);
      for (const [i, batch] of batches.entries()) {
        if (i && format === "table") ui.out();
        await runAndPrint(ui, session, batch, format, session.engine === "mssql" && format === "table");
      }
      return 0;
    } finally {
      await session.close();
      await tunnel.close();
    }
  },
};

/** `psql` on the PATH, or null. */
export function findExecutable(ctx: Pick<Context, "env" | "platform">, name: string): string | null {
  const exts = ctx.platform === "win32" ? (ctx.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (ctx.env.PATH ?? "").split(delimiter)) {
    for (const ext of exts) {
      const file = join(dir, name + ext);
      if (dir && existsSync(file)) return file;
    }
  }
  return null;
}

const PSQL_INSTALL = "Install psql: brew install libpq && brew link --force libpq (macOS) · sudo apt install postgresql-client (Debian/Ubuntu) · https://www.postgresql.org/download/";

async function psqlShell(ctx: Context, ui: Ui, input: string): Promise<number> {
  const psql = findExecutable(ctx, "psql");
  if (!psql) throw new CliError(`beaver db shell opens psql for Postgres, and it isn't installed. ${PSQL_INSTALL}\nWithout it: beaver db query ${input} "SELECT …"`);
  const { row, access, tunnel } = await openDbTunnel(ctx, ui, input, { port: 0 });
  const port = tunnel.forwards[0].local;
  const known = ctx.env.BEAVER_DB_PASSWORD ? ctx.env.BEAVER_DB_PASSWORD : null;
  ui.err(ui.dim(`Connected through ${row.connect.gateway.host}. \\q to quit.${known ? "" : ` Password: the one shown when you were granted access (forgot it? beaver db password ${formatDb(row, access.rows)}).`}`));
  // Ctrl+C belongs to psql (it cancels the query) while it runs.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(psql, [`--host=127.0.0.1`, `--port=${port}`, `--username=${row.connect.pgUser}`, `--dbname=${row.connect.database}`], {
        stdio: "inherit",
        env: { ...process.env, PGSSLMODE: row.connect.sslMode, ...(known && { PGPASSWORD: known }) },
      });
      child.on("error", reject);
      child.on("exit", (c) => resolve(c ?? 1));
    });
    return code;
  } finally {
    process.off("SIGINT", ignore);
    await tunnel.close();
  }
}

const HISTORY_SIZE = 500;

/** How a built-in shell reads statements, engine by engine. */
type Dialect = {
  history: string;
  prompt: (database: string) => string;
  more: (database: string) => string;
  intro: string;
  help: string;
  /** The SQL to run once `buffer` (ending in `line`) is complete, else null. */
  complete: (buffer: string, line: string, interactive: boolean) => string | null;
  /** What is left when piped input ends. */
  rest: (buffer: string) => string;
};

const indent = (database: string) => " ".repeat(Math.max(0, database.length - 1));
const withoutSemicolon = (sql: string) => sql.trim().replace(/;\s*$/, "");

const CLICKHOUSE: Dialect = {
  history: "history_clickhouse",
  prompt: (db) => `${db} :) `,
  more: (db) => `${indent(db)}:-] `,
  intro: "End statements with ;  \\q to quit.",
  help: "End a statement with ; to run it (several lines are fine). \\q, exit or Ctrl+D to quit. Ctrl+C drops the statement you're typing.",
  complete: (buffer, line) => (line.trim().endsWith(";") ? withoutSemicolon(buffer) : null),
  rest: withoutSemicolon,
};

/** As `sqlcmd`: `GO` runs the batch. Typed by hand, a statement ending in `;` runs too. */
const MSSQL: Dialect = {
  history: "history_mssql",
  prompt: (db) => `${db}> `,
  more: (db) => `${indent(db)}-> `,
  intro: "End statements with ; or GO.  \\q to quit.",
  help: "A statement ending in ; runs (several lines are fine). DECLARE, BEGIN, IF, WHILE and CREATE PROCEDURE / FUNCTION / TRIGGER batches run at a GO line. Piped input is split at GO lines only, as sqlcmd does. \\q, exit or Ctrl+D to quit. Ctrl+C cancels the running query, or drops what you're typing.",
  complete: (buffer, _line, interactive) => {
    // An empty string: a `GO` with nothing before it.
    if (endsWithGo(buffer)) return splitBatches(buffer)[0] ?? "";
    return interactive && endsStatement(buffer) ? buffer.trim() : null;
  },
  rest: (buffer) => splitBatches(buffer)[0] ?? "",
};

/** ClickHouse and SQL Server: `\q` / `exit` / Ctrl+D leaves, Ctrl+C drops the current statement. */
async function builtinShell(ctx: Context, ui: Ui, input: string, remember: boolean, format: OutputFormat, dialect: Dialect): Promise<number> {
  const { row, session, tunnel } = await openSql(ctx, ui, input, remember);
  const historyFile = join(ensureConfigDir(ctx), dialect.history);
  const history = existsSync(historyFile) ? readFileSync(historyFile, "utf8").split("\n").filter(Boolean).reverse().slice(0, HISTORY_SIZE) : [];
  const interactive = !!ctx.stdin.isTTY;
  if (interactive) ui.err(ui.dim(`Connected to ${row.database} as ${row.connect.pgUser} through ${row.connect.gateway.host}. ${dialect.intro}`));
  const rl = createInterface({ input: ctx.stdin, output: interactive ? ctx.stdout : undefined, terminal: interactive, history, historySize: HISTORY_SIZE });
  const prompt = dialect.prompt(row.database);
  const more = dialect.more(row.database);
  let buffer = "";
  let failures = 0;
  let running = false;
  const ask = () => {
    if (!interactive) return;
    rl.setPrompt(buffer ? more : prompt);
    rl.prompt();
  };
  rl.on("SIGINT", () => {
    if (running && session.cancel) return session.cancel();
    if (buffer) buffer = "";
    else ui.err(ui.dim("(\\q or Ctrl+D to quit)"));
    ui.err();
    ask();
  });
  const run = async (sql: string) => {
    running = true;
    try {
      const started = Date.now();
      await runAndPrint(ui, session, sql, format, true);
      if (interactive) ui.err(ui.dim(`${((Date.now() - started) / 1000).toFixed(3)} s`));
    } catch (err) {
      // A refused password or a closed connection ends the shell; a failed statement doesn't.
      if (err instanceof WrongPasswordError || (session.engine === "mssql" && !(err instanceof SqlError))) throw err;
      failures++;
      ui.fail(err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };
  try {
    ask();
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!buffer && /^(\\q|quit|exit|logout)\s*;?$/i.test(trimmed)) break;
      if (!buffer && /^(\\\?|help)\s*;?$/i.test(trimmed)) {
        ui.err(dialect.help);
        ask();
        continue;
      }
      buffer = buffer ? `${buffer}\n${line}` : line;
      const sql = dialect.complete(buffer, line, interactive);
      if (sql === null) {
        if (!buffer.trim()) buffer = "";
        ask();
        continue;
      }
      buffer = "";
      if (sql) await run(sql);
      ask();
    }
    // Input that ends without a final `;` / `GO` still runs.
    const rest = interactive ? "" : dialect.rest(buffer);
    if (rest) await run(rest);
  } finally {
    rl.close();
    const kept = (rl as unknown as { history?: string[] }).history;
    if (kept?.length) writeFileSync(historyFile, `${[...kept].reverse().join("\n")}\n`, { mode: 0o600 });
    await session.close();
    await tunnel.close();
  }
  return !interactive && failures ? 1 : 0;
}

export const dbShell: Command = {
  name: "db shell",
  group: "Databases",
  usage: "db shell <db>",
  summary: "Open a SQL shell on the database",
  help: "ClickHouse and SQL Server: a built-in shell, nothing to install (statements end with ;, history kept in\nthe config folder). SQL Server also takes GO: DECLARE / BEGIN / CREATE PROCEDURE batches and piped\nscripts run at GO lines, as in sqlcmd.\nPostgres: opens psql through the tunnel (psql must be installed; beaver db query works without it).\nStatements can also be piped in: beaver db shell saas < queries.sql",
  args: 1,
  flags: [{ name: "format", short: "f", value: "table|csv|tsv|json", help: "Output format (ClickHouse, SQL Server)" }, REMEMBER_FLAG],
  async run(ctx, ui, { args, flags }) {
    const format = outputFormat(ctx, flags.format);
    // The engine decides which shell: read the row first (cheap, and the tunnel opens in the shell itself).
    const access = await (await signedInApi(ctx)).dbAccess();
    const row = resolveDb(access.rows, args[0]);
    if (row.connect.engine === "clickhouse") return builtinShell(ctx, ui, args[0], !!flags.remember, format, CLICKHOUSE);
    if (row.connect.engine === "mssql") return builtinShell(ctx, ui, args[0], !!flags.remember, format, MSSQL);
    if (flags.remember) ui.warn("--remember applies to beaver db query on Postgres; psql asks for the password itself (or set BEAVER_DB_PASSWORD).");
    return psqlShell(ctx, ui, args[0]);
  },
};
