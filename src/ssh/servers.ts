// `<server>` → the machine(s) or component(s) of `beaver ssh list`: `project[/env[/machine|component]]`.
// What can't be opened says why and who to ask.
import type { SshEnvironment, SshTarget } from "../api";
import { CliError } from "../errors";
import { shortDate } from "../format";
import type { ServerAccessLevel } from "../lib/server-access/protocol";
import { suggest } from "../suggest";

export type Server = { env: SshEnvironment; target: SshTarget };

const SHORT_LEVELS: Record<ServerAccessLevel, string> = { deploy: "Deploy", root: "Root", container: "Container" };
export const shortLevels = (levels: ServerAccessLevel[]) => [...new Set(levels)].map((l) => SHORT_LEVELS[l]).join(", ");

export const envRef = (env: SshEnvironment) => `${env.projectSlug}/${env.slug}`;
export const placeName = (env: SshEnvironment) => `${env.projectName} · ${env.name}`;
/** The full name of one machine / component: it always goes straight there. */
export const fullName = (s: Server) => `${envRef(s.env)}/${s.target.name}`;
/** How a server is listed: a Droplet environment once, each App Platform component by itself. */
export const listName = (s: Server) => (s.target.kind === "component" ? fullName(s) : envRef(s.env));

const serversOf = (envs: SshEnvironment[]): Server[] => envs.flatMap((env) => env.targets.map((target) => ({ env, target })));
const canOpen = (s: Server) => s.target.levels.length > 0;

/** The openable servers under each listed name (one row of `beaver ssh list`). */
export function listRows(envs: SshEnvironment[]): { name: string; servers: Server[] }[] {
  const rows = new Map<string, { name: string; servers: Server[] }>();
  for (const s of serversOf(envs).filter(canOpen)) {
    // Two workspaces may use the same slugs: their rows stay apart.
    const key = `${s.env.environmentId} ${listName(s)}`;
    const row = rows.get(key) ?? { name: listName(s), servers: [] };
    row.servers.push(s);
    rows.set(key, row);
  }
  return [...rows.values()];
}

function askAdmin(envs: SshEnvironment[], what = "Ask a workspace admin"): string {
  const names = [...new Set(envs.flatMap((e) => e.admins.map((a) => a.name || a.email)))];
  if (!names.length) return `  ${what}.`;
  return `  ${what}: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`;
}

/** Why none of `named` (or nothing in `envs`) can be opened. */
export function noAccess(envs: SshEnvironment[], named: Server[], now: Date): CliError {
  const where = envs.length === 1 ? placeName(envs[0]) : envs[0].projectName;
  const pool = named.length ? named : serversOf(envs);
  const expired = pool.find((s) => s.target.denial === "grant_expired");
  if (expired) {
    const ended = expired.target.expiresAt ? `ended on ${shortDate(expired.target.expiresAt, now)}` : "has ended";
    return new CliError(`Your server access to ${placeName(expired.env)} ${ended}.\n${askAdmin([expired.env], "Ask a workspace admin for a new grant")}`);
  }
  if (pool.length && pool.every((s) => s.target.denial === "own_machine")) {
    return new CliError(`Only workspace admins can open the server Beaver Ops runs on.\n${askAdmin(envs)}`);
  }
  const shared = pool.find((s) => s.target.denial === "shared_machine");
  if (shared) {
    return new CliError(
      `You can't open ${shared.target.name} (${placeName(shared.env)}): it also runs other environments, and a shell reaches all of them.\n${askAdmin([shared.env], "Ask a workspace admin for the same access to each of them")}`,
    );
  }
  const outside = named.find((s) => s.target.denial === "machine");
  if (outside) return new CliError(`Your server access to ${placeName(outside.env)} doesn't include ${outside.target.name}.\n${askAdmin([outside.env])}`);
  return new CliError(`You don't have server access to ${where}.\n${askAdmin(envs)}`);
}

function unknown(input: string, envs: SshEnvironment[]): CliError {
  const open = serversOf(envs).filter(canOpen);
  if (!open.length) return new CliError(`No server ${JSON.stringify(input)}: you have no server access yet. A workspace admin grants it per environment.`);
  const names = [...new Set(open.flatMap((s) => [s.env.projectSlug, envRef(s.env), fullName(s)]))];
  const close = suggest(input, names);
  return new CliError(`No server ${JSON.stringify(input)} among yours.${close ? ` Did you mean ${JSON.stringify(close)}?` : ""} Run: beaver ssh list`);
}

/** The first of the filters that keeps something: an exact name wins over one that differs in case. */
function pick<T>(items: T[], ...filters: ((t: T) => boolean)[]): T[] {
  for (const f of filters) {
    const hit = items.filter(f);
    if (hit.length) return hit;
  }
  return [];
}

/** Every server the person can open that `<server>` names (at least one, else it throws). */
export function matchServers(envs: SshEnvironment[], input: string, now: Date): Server[] {
  const parts = input.trim().split("/");
  if (parts.length > 3 || parts.some((p) => !p)) throw new CliError(`Name a server as project, project/env or project/env/machine (got ${JSON.stringify(input)}). Run: beaver ssh list`, 2);
  const [project, env, machine] = parts;
  const same = (value: string, wanted: string) => value.toLowerCase() === wanted.toLowerCase();
  let scope = envs.filter((e) => same(e.projectSlug, project));
  if (env !== undefined) scope = pick(scope, (e) => e.slug === env, (e) => same(e.slug, env));
  if (!scope.length) throw unknown(input, envs);
  const all = serversOf(scope);
  const named =
    machine === undefined
      ? all
      : pick(all, (s) => s.target.name === machine, (s) => s.target.ref === machine, (s) => same(s.target.name, machine));
  const open = named.filter(canOpen);
  if (open.length) return open;
  // A machine that isn't there, in a place the person does have access to: a typo, not a refusal.
  if (machine !== undefined && !named.length && all.some(canOpen)) throw unknown(input, envs);
  throw noAccess(scope, machine === undefined ? [] : named, now);
}
