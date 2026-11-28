// The gateway protocol is software-factory's `src/lib/server-access/protocol.ts`, copied as is, and
// checked here against the same test vectors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeMessage, MAX_CLIENT_TEXT_BYTES, parseClientMessage, parseServerMessage, PROTOCOL_VERSION, SESSION_END_REASONS, type ClientMessage, type ServerMessage } from "../src/lib/server-access/protocol";

type Valid<T> = { name: string; message: T };
type Bad = { name: string; raw: string; code: string };

const fixture = <T>(name: string): T[] => JSON.parse(readFileSync(join(__dirname, "fixtures/server-access-protocol", name), "utf8")) as T[];

describe("server access protocol (shared fixtures)", () => {
  it.each(fixture<Valid<ClientMessage>>("client-valid.json"))("client: $name", ({ message }) => {
    expect(parseClientMessage(encodeMessage(message))).toEqual({ ok: true, message });
  });

  it.each(fixture<Valid<ServerMessage>>("server-valid.json"))("gateway: $name", ({ message }) => {
    expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
  });

  it.each(fixture<Bad>("client-invalid.json"))("refuses from a client: $name", ({ raw, code }) => {
    expect(parseClientMessage(raw)).toMatchObject({ ok: false, code });
  });

  it.each(fixture<Bad>("server-invalid.json"))("refuses from the gateway: $name", ({ raw, code }) => {
    expect(parseServerMessage(raw)).toMatchObject({ ok: false, code });
  });

  it("is version 1, drops unknown fields and counts bytes", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(parseClientMessage('{"type":"stay","extra":1}')).toEqual({ ok: true, message: { type: "stay" } });
    const wide = JSON.stringify({ type: "stay", padding: "é".repeat(MAX_CLIENT_TEXT_BYTES / 2) });
    expect(wide.length).toBeLessThan(MAX_CLIENT_TEXT_BYTES);
    expect(parseClientMessage(wide)).toMatchObject({ ok: false });
  });

  it("has a closed message for every end reason", () => {
    const reasons = fixture<Valid<ServerMessage>>("server-valid.json").flatMap((f) => (f.message.type === "closed" ? [f.message.reason] : []));
    expect(new Set(reasons)).toEqual(new Set(SESSION_END_REASONS));
  });
});
