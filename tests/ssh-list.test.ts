// `beaver ssh list` against a stand-in Beaver Ops.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SshEnvironment } from "../src/api";
import { testCli, type TestCli } from "./helpers";
import { denied, droplet, environment, storefront } from "./ssh-fixtures";

describe("beaver ssh list", () => {
  let http: Server;
  let t: TestCli;
  let answer: [number, unknown];
  const seen: string[] = [];
  const environments = (list: SshEnvironment[]) => (answer = [200, { environments: list, minCliVersion: "1.0.0" }]);

  beforeEach(async () => {
    seen.length = 0;
    environments(storefront());
    http = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    t = testCli({ BEAVER_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, BEAVER_TOKEN: "bcli_test" });
  });
  afterEach(() => new Promise<void>((r) => http.close(() => r())));

  it("prints the servers as screen 12i does", async () => {
    expect(await t.run("ssh", "list")).toBe(0);
    expect(seen).toEqual(["GET /api/cli/ssh/targets Bearer bcli_test"]);
    expect(t.stdout().split("\n")).toEqual([
      "SERVER                     PROJECT · ENV            LEVEL         EXPIRES",
      "storefront/production      Storefront · Production  Deploy, Root  admin, always",
      "storefront/staging/web     Storefront · Staging     Container     admin, always",
      "storefront/staging/worker  Storefront · Staging     Container     admin, always",
      "",
    ]);
  });

  it("shows when a grant ends, and the workspace when two use the same names", async () => {
    const grant = (expiresAt: string | null) => droplet("m", { levels: ["deploy"], via: "grant", expiresAt });
    environments([
      environment("shop", "production", [grant(new Date(Date.now() + 6 * 86_400_000 + 60_000).toISOString())], { environmentId: "e1", workspaceName: "Acme" }),
      environment("shop", "production", [grant(null)], { environmentId: "e2", workspaceName: "Globex" }),
    ]);
    expect(await t.run("ssh", "ls")).toBe(0);
    expect(t.stdout()).toMatch(/shop\/production {2}Shop · Production \(Acme\) +Deploy +in 6 days\n/);
    expect(t.stdout()).toMatch(/shop\/production {2}Shop · Production \(Globex\) +Deploy +never\n/);
  });

  it("prints JSON", async () => {
    expect(await t.run("ssh", "list", "--json")).toBe(0);
    const rows = JSON.parse(t.stdout()) as { server: string; machines: unknown[] }[];
    expect(rows[0]).toMatchObject({ server: "storefront/production", kind: "droplet", levels: ["deploy", "root"], via: "admin", expiresAt: null });
    expect(rows[0].machines).toHaveLength(2);
  });

  it("says so with no access, no Server Access, an old CLI or an ended sign-in", async () => {
    environments([environment("shop", "production", [droplet("m", denied("no_grant"))])]);
    expect(await t.run("ssh", "list")).toBe(0);
    expect(t.stdout()).toContain("You have no server access yet.");

    answer = [404, { error: { code: "not_found", message: "Not found" } }];
    expect(await t.run("ssh", "list")).toBe(1);
    expect(t.stderr()).toContain("None of your workspaces has Server Access");

    answer = [200, { environments: [], minCliVersion: "99.0.0" }];
    expect(await t.run("ssh", "list")).toBe(1);
    expect(t.stderr()).toContain("Run: beaver update");

    answer = [401, { error: { code: "unauthorized", message: "no" } }];
    expect(await t.run("ssh", "list")).toBe(1);
    expect(t.stderr()).toContain("Your CLI session ended");
  });

  it("is in the help under Servers", async () => {
    expect(await t.run("help")).toBe(0);
    expect(t.stdout()).toMatch(/Servers\n(?: {2}.+\n)*? {2}ssh list +Servers you can open \(alias: ssh ls\)/);
  });
});
