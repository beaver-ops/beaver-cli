// The servers of `GET /api/cli/ssh/targets` as tests use them (screen 12i's Storefront).
import type { SshEnvironment, SshTarget } from "../src/api";

export const ADMINS = [{ name: "Alex Kim", email: "alex@example.com" }];

export const droplet = (name: string, more: Partial<SshTarget> = {}): SshTarget => ({
  ref: "main",
  name,
  kind: "droplet",
  ip: "203.0.113.10",
  levels: ["deploy", "root"],
  via: "admin",
  expiresAt: null,
  ...more,
});

export const component = (name: string, more: Partial<SshTarget> = {}): SshTarget => ({ ...droplet(name), ref: name, kind: "component", ip: null, levels: ["container"], ...more });

export const denied = (denial: NonNullable<SshTarget["denial"]>, expiresAt: string | null = null): Partial<SshTarget> => ({ levels: [], via: null, ip: null, denial, expiresAt });

export const environment = (projectSlug: string, slug: string, targets: SshTarget[], more: Partial<SshEnvironment> = {}): SshEnvironment => ({
  environmentId: `env_${projectSlug}_${slug}`,
  projectSlug,
  projectName: projectSlug[0].toUpperCase() + projectSlug.slice(1),
  slug,
  name: slug[0].toUpperCase() + slug.slice(1),
  admins: ADMINS,
  targets,
  ...more,
});

export const storefront = () => [
  environment("storefront", "production", [droplet("storefront-prod"), droplet("storefront-web-2", { ref: "4021", ip: "203.0.113.11" })]),
  environment("storefront", "staging", [component("web"), component("worker")]),
];
