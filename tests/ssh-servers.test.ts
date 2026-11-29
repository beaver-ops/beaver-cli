import { describe, expect, it } from "vitest";
import { fullName, listRows, matchServers } from "../src/ssh/servers";
import { component, denied, droplet, environment, storefront } from "./ssh-fixtures";

const now = new Date("2026-11-29T03:00:00Z");
const match = (input: string, envs = storefront()) => matchServers(envs, input, now).map(fullName);
const refusal = (input: string, envs = storefront()) => {
  try {
    matchServers(envs, input, now);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`${input} matched`);
};

describe("ssh server names", () => {
  it("lists a Droplet environment once and each component by itself", () => {
    expect(listRows(storefront()).map((r) => [r.name, r.servers.length])).toEqual([
      ["storefront/production", 2],
      ["storefront/staging/web", 1],
      ["storefront/staging/worker", 1],
    ]);
  });

  it("leaves out what can't be opened, and keeps equal names of two workspaces apart", () => {
    const envs = [
      environment("shop", "production", [droplet("a")], { environmentId: "e1" }),
      environment("shop", "production", [droplet("b")], { environmentId: "e2" }),
      environment("shop", "staging", [droplet("c", denied("no_grant"))]),
    ];
    expect(listRows(envs).map((r) => r.name)).toEqual(["shop/production", "shop/production"]);
  });

  it("matches a project, an environment, a machine name or ref, whatever the case", () => {
    expect(match("storefront")).toHaveLength(4);
    expect(match("storefront/production")).toEqual(["storefront/production/storefront-prod", "storefront/production/storefront-web-2"]);
    expect(match("storefront/production/storefront-web-2")).toEqual(["storefront/production/storefront-web-2"]);
    expect(match("storefront/production/4021")).toEqual(["storefront/production/storefront-web-2"]);
    expect(match("Storefront/Staging/WEB")).toEqual(["storefront/staging/web"]);
  });

  it("only returns what the person may open", () => {
    const envs = [environment("storefront", "production", [droplet("storefront-prod", denied("machine")), droplet("storefront-web-2", { ref: "4021" })])];
    expect(match("storefront", envs)).toEqual(["storefront/production/storefront-web-2"]);
    expect(refusal("storefront/production/storefront-prod", envs)).toBe(
      "Your server access to Storefront · Production doesn't include storefront-prod.\n  Ask a workspace admin: Alex Kim",
    );
  });

  it("says who to ask without access (12i)", () => {
    const envs = [environment("storefront", "staging", [component("web", denied("no_grant"))])];
    const message = "You don't have server access to Storefront · Staging.\n  Ask a workspace admin: Alex Kim";
    expect(refusal("storefront/staging/web", envs)).toBe(message);
    // A server that hides the machines of a place without access.
    expect(refusal("storefront/staging/web", [environment("storefront", "staging", [])])).toBe(message);
    expect(refusal("storefront", [environment("storefront", "staging", [], { admins: [] }), environment("storefront", "production", [])])).toBe(
      "You don't have server access to Storefront.\n  Ask a workspace admin: Alex Kim",
    );
  });

  it("says when the access ended (12i)", () => {
    const envs = [environment("storefront", "production", [droplet("storefront-prod", denied("grant_expired", "2026-11-26T05:00:00Z"))])];
    expect(refusal("storefront/production", envs)).toBe(
      "Your server access to Storefront · Production ended on 26 Nov.\n  Ask a workspace admin for a new grant: Alex Kim",
    );
  });

  it("explains Beaver Ops' own machine", () => {
    const envs = [environment("beaver", "production", [droplet("beaver-1", denied("own_machine"))])];
    expect(refusal("beaver", envs)).toContain("Only workspace admins can open the server Beaver Ops runs on.");
  });

  it("explains a machine shared with environments the person can't open", () => {
    const envs = [environment("storefront", "production", [droplet("storefront-prod", denied("shared_machine"))])];
    const message =
      "You can't open storefront-prod (Storefront · Production): it also runs other environments, and a shell reaches all of them.\n  Ask a workspace admin for the same access to each of them: Alex Kim";
    // Named by the project, the environment or the machine itself.
    for (const name of ["storefront", "storefront/production", "storefront/production/storefront-prod"]) expect(refusal(name, envs)).toBe(message);
  });

  it("suggests a close name for a typo, and refuses a malformed one", () => {
    expect(refusal("storfront")).toBe('No server "storfront" among yours. Did you mean "storefront"? Run: beaver ssh list');
    expect(refusal("storefront/production/storefront-pro")).toContain('Did you mean "storefront/production/storefront-prod"?');
    expect(refusal("nothing")).toBe('No server "nothing" among yours. Run: beaver ssh list');
    expect(refusal("storefront", [])).toContain("you have no server access yet");
    for (const bad of ["", "a/", "a//b", "a/b/c/d"]) expect(refusal(bad)).toContain("Name a server as project");
  });
});
