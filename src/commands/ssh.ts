// beaver ssh list.
import type { Command } from "../cli";
import { expiryLabel } from "../format";
import { signedInApi } from "../session";
import { listRows, placeName, shortLevels, type Server } from "../ssh/servers";
import { table } from "../ui";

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
