// A real SQL Server for the tests that need one (skipped without it):
//   docker run -d -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD='Beaver-test-1234!' -p 127.0.0.1:14333:1433 mcr.microsoft.com/mssql/server:2022-latest
//   TEST_MSSQL_PORT=14333 TEST_MSSQL_SA_PASSWORD='Beaver-test-1234!' npm test
// It is set up as Beaver Ops sets a grant up: a login, a user in the database, db_datareader (+ db_datawriter).
import { randomBytes } from "node:crypto";
import { mssqlSession } from "../src/mssql";

const port = Number(process.env.TEST_MSSQL_PORT) || 0;
const saPassword = process.env.TEST_MSSQL_SA_PASSWORD ?? "";

export const mssqlServer = port && saPassword ? { port } : null;

export type MssqlFixture = { database: string; reader: string; writer: string; password: string; drop: () => Promise<void> };

const sa = (database: string) => mssqlSession({ port, user: "sa", password: saPassword, database });

async function run(database: string, ...statements: string[]): Promise<void> {
  const session = await sa(database);
  try {
    for (const sql of statements) await session.query(sql);
  } finally {
    await session.close();
  }
}

export async function mssqlFixture(): Promise<MssqlFixture> {
  const id = randomBytes(4).toString("hex");
  const database = `shop_${id}`;
  const reader = `u_reader_${id}`;
  const writer = `u_writer_${id}`;
  const password = randomBytes(24).toString("base64url");
  await run("master", `CREATE DATABASE [${database}]`);
  for (const login of [reader, writer]) await run("master", `CREATE LOGIN [${login}] WITH PASSWORD = '${password}', CHECK_POLICY = OFF, DEFAULT_DATABASE = [${database}]`);
  // So a test can see that its connection is encrypted.
  await run("master", `GRANT VIEW SERVER STATE TO [${writer}]`);
  await run(
    database,
    "CREATE TABLE orders (id int PRIMARY KEY, name nvarchar(50), total decimal(18,2) NULL)",
    "INSERT INTO orders VALUES (1, N'alice', 10), (2, N'Trần, \"bé\"', NULL)",
    "CREATE PROCEDURE all_orders AS SELECT id FROM orders",
    ...[reader, writer].map((u) => `CREATE USER [${u}] FOR LOGIN [${u}]; ALTER ROLE db_datareader ADD MEMBER [${u}]`),
    `ALTER ROLE db_datawriter ADD MEMBER [${writer}]`,
  );
  return {
    database,
    reader,
    writer,
    password,
    drop: () =>
      run("master", `ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`, `DROP DATABASE [${database}]`, `DROP LOGIN [${reader}]`, `DROP LOGIN [${writer}]`),
  };
}
