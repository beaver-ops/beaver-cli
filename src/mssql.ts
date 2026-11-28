// SQL Server through the tunnel with the `tedious` driver (nothing to install: no sqlcmd, no ODBC).
// The driver is loaded only when a SQL Server session is opened.
import type { Connection, ConnectionConfiguration } from "tedious";
import { CliError } from "./errors";
import { SqlError, WrongPasswordError, type QueryResult, type SessionTarget, type SqlSession } from "./sql";

const CONNECT_TIMEOUT_MS = 15_000;

/** "Changed database context / language": said on every login and `USE`. */
const QUIET_MESSAGES = new Set([5701, 5703]);

type ServerError = Error & { code?: string; number?: number; lineNumber?: number; procName?: string; errors?: Error[] };

/** `Invalid object name 'x'. (Msg 208, line 1)`; several errors of one batch, one per line. */
function errorText(err: ServerError): string {
  if (err.errors?.length) return err.errors.map((e) => errorText(e as ServerError)).join("\n");
  if (err.number === undefined) return err.message;
  const where = `${err.procName ? `, ${err.procName}` : ""}${err.lineNumber ? `, line ${err.lineNumber}` : ""}`;
  return `${err.message} (Msg ${err.number}${where})`;
}

const pad = (n: number, size = 2) => String(n).padStart(size, "0");

/** Dates come back as `Date`s holding the stored wall-clock time in UTC (datetimeoffset: the instant, in UTC). */
function dateText(d: Date & { nanosecondsDelta?: number }, type: string, scale: number | undefined, dataLength: number | undefined): string {
  const day = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (type === "Date") return day;
  const small = type === "SmallDateTime" || (type === "DateTimeN" && dataLength === 4);
  const digits = small ? 0 : type === "DateTime" || type === "DateTimeN" ? 3 : (scale ?? 7);
  // In 100 ns units: the milliseconds of the Date plus what the driver keeps beside it.
  const ticks = d.getUTCMilliseconds() * 10_000 + Math.round((d.nanosecondsDelta ?? 0) * 1e7);
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${digits ? `.${pad(ticks, 7).slice(0, digits)}` : ""}`;
  if (type === "Time") return time;
  return `${day} ${time}${type === "DateTimeOffset" ? " +00:00" : ""}`;
}

const MONEY = new Set(["Money", "SmallMoney", "MoneyN"]);
const DECIMAL = new Set(["Decimal", "Numeric", "DecimalN", "NumericN"]);

type Column = { name: string; type: string; scale?: number; dataLength?: number };
/** What the driver says about each column of a result. */
type ColumnMeta = { colName: string; type: { name: string }; scale?: number; dataLength?: number };

/** A value as printed. `rounded` is told when the driver could not hold every digit of a decimal / money. */
export function mssqlValue(v: unknown, column: Omit<Column, "name">, rounded: () => void = () => {}): unknown {
  if (v instanceof Date) return dateText(v, column.type, column.scale, column.dataLength);
  const money = MONEY.has(column.type);
  if (typeof v === "number" && (money || DECIMAL.has(column.type))) {
    const scale = money ? 4 : (column.scale ?? 0);
    if (Math.abs(v) * 10 ** scale > Number.MAX_SAFE_INTEGER) {
      rounded();
      return String(v);
    }
    return v.toFixed(scale);
  }
  return v;
}

/** `(No column name)` like SSMS, numbered when there are several (JSON keys must differ). */
function columnNames(names: string[]): string[] {
  let unnamed = 0;
  return names.map((n) => (n ? n : `(No column name)${++unnamed > 1 ? ` ${unnamed}` : ""}`));
}

export async function mssqlSession(t: SessionTarget & { sslMode?: "require" | "disable" }): Promise<SqlSession> {
  const tedious = await import("tedious");
  const { Connection, Request } = (tedious as unknown as { default?: typeof tedious }).default ?? tedious;
  const config: ConnectionConfiguration = {
    // The tunnel's local end. The server's certificate is self-signed: encrypted, not checked.
    server: "127.0.0.1",
    authentication: { type: "default", options: { userName: t.user, password: t.password } },
    options: {
      port: t.port,
      database: t.database,
      encrypt: t.sslMode !== "disable",
      trustServerCertificate: true,
      serverName: "localhost",
      appName: "beaver-cli",
      connectTimeout: CONNECT_TIMEOUT_MS,
      // A query runs as long as it needs (Ctrl+C cancels it), as with psql.
      requestTimeout: 0,
    },
  };
  const connection: Connection = new Connection(config);
  let closed = false;
  let notes: string[] = [];
  const loginErrors = new Map<number, string>();
  connection.on("error", () => {});
  connection.on("end", () => (closed = true));
  connection.on("errorMessage", (m: { number: number; message: string }) => loginErrors.set(m.number, m.message));
  connection.on("infoMessage", (m: { number: number; message: string }) => {
    if (!QUIET_MESSAGES.has(m.number)) notes.push(m.message);
  });
  try {
    await new Promise<void>((resolve, reject) => connection.connect((err) => (err ? reject(err) : resolve())));
  } catch (err) {
    connection.close();
    // 4060 comes with a "login failed" too: the password was right, the database isn't open to this login.
    const noDatabase = loginErrors.get(4060);
    if (noDatabase) throw new CliError(`SQL Server: ${noDatabase} Your access may not be applied yet. Run: beaver db list`);
    if (loginErrors.has(18456)) throw new WrongPasswordError(`SQL Server refused the password of ${t.user}.`);
    throw new CliError(`Couldn't connect to SQL Server through the tunnel: ${errorText(err as ServerError)}`);
  }
  notes = [];

  const lost = () => new CliError("The connection to SQL Server closed (the tunnel or your access may have ended). Run: beaver db list");

  return {
    engine: "mssql",
    query(sql) {
      if (closed) return Promise.reject(lost());
      return new Promise<QueryResult>((resolve, reject) => {
        notes = [];
        const sets: QueryResult[] = [];
        const affected: string[] = [];
        let columns: Column[] = [];
        const inexact = new Set<string>();
        const messages = () => {
          if (inexact.size) notes.push(`Rounded: ${[...inexact].join(", ")} has more digits than the driver keeps. For the exact value: CAST(… AS varchar(50)).`);
          return notes;
        };
        const request = new Request(sql, (err) => {
          if (err) {
            const e = err as ServerError;
            if (e.code === "ECANCEL") return reject(new SqlError("Query cancelled.", sets, messages()));
            if (closed || e.code === "ECLOSE") return reject(lost());
            return reject(new SqlError(errorText(e), sets, messages()));
          }
          const last = sets.pop();
          if (last) return resolve({ ...last, earlier: sets, notes: messages() });
          resolve({ columns: [], rows: [], summary: affected.join("\n") || "OK", notes: messages() });
        });
        request.on("columnMetadata", (meta) => {
          const list = meta as unknown as ColumnMeta[];
          const names = columnNames(list.map((m) => m.colName));
          columns = list.map((m, i) => ({ name: names[i], type: m.type.name, scale: m.scale, dataLength: m.dataLength }));
          sets.push({ columns: names, rows: [] });
        });
        request.on("row", (row: { value: unknown }[]) => {
          sets[sets.length - 1].rows.push(row.map((cell, i) => mssqlValue(cell.value, columns[i], () => inexact.add(columns[i].name))));
        });
        const done = (count: number | undefined) => {
          if (count !== undefined) affected.push(`(${count} row${count === 1 ? "" : "s"} affected)`);
        };
        request.on("done", done);
        request.on("doneInProc", done);
        // A plain batch, not sp_executesql: temporary tables and SET options last for the session.
        connection.execSqlBatch(request);
      });
    },
    cancel() {
      connection.cancel();
    },
    async close() {
      if (closed) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        connection.once("end", () => {
          clearTimeout(timer);
          resolve();
        });
        connection.close();
      });
    },
  };
}
