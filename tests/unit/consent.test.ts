import { describe, it, expect } from "vitest";
import { signedConsentParams } from "../../src/oauth/consent.js";

// The test vector agreed with Nestr's consent page
const VECTOR = {
  clientId: "test-client",
  clientSecret: "s3cret",
  state: "abc123",
  clientName: "Claude",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
};

const sign = (overrides: Partial<Parameters<typeof signedConsentParams>[0]> = {}) =>
  signedConsentParams({ ...VECTOR, ...overrides });

describe("signedConsentParams", () => {
  it("matches the contract's test vector", () => {
    expect(sign()).toEqual({
      consent_v: "1",
      consent_client_name: "Claude",
      consent_redirect_host: "claude.ai",
      consent_sig: "G4SIST6k8p4yW_TFj2v9sqONEr1quS-6Fzu7Hwv61Nc",
    });
  });

  it.each([
    ["control characters", "Cl\u0000au\nde\r\t\u001b\u007f\u0085", "Claude"],
    ["line and paragraph separators", "Cla\u2028ude\u2029", "Claude"],
    ["surrounding space, also when a control character hid it", " \u0000 Claude \n ", "Claude"],
    ["nothing inside the name", "Zoë’s  app", "Zoë’s  app"],
    ["everything past 100 characters", "a".repeat(101), "a".repeat(100)],
  ])("strips %s", (_what, clientName, expected) => {
    expect(sign({ clientName }).consent_client_name).toBe(expected);
  });

  it("signs a non-ASCII name as UTF-8", () => {
    expect(sign({ clientName: "Zoë’s app" }).consent_sig).toBe("HnhdAo1WCfPy8ZAje6d0aNZaHgy8VOfoaa0sm3y2158");
  });

  it("signs the name as sent, not as registered", () => {
    expect(sign({ clientName: " Cl\nau\u2028de " })).toEqual(sign());
  });

  it.each([undefined, "", " \n "])("sends an empty name for %j", (clientName) => {
    expect(sign({ clientName })).toMatchObject({
      consent_client_name: "",
      consent_sig: "ytYLoRiAB9waxTCw2vrFj4Be5hhGPuFuiQA2SmVIRks",
    });
  });

  it.each([
    ["https://Claude.AI/cb", "claude.ai"],
    ["https://claude.ai:443/cb", "claude.ai"],
    ["https://claude.ai:8443/cb", "claude.ai:8443"],
    ["http://127.0.0.1:33418/cb", "127.0.0.1:33418"],
    ["http://localhost/cb", "localhost"],
    ["https://claude.ai@other.example/cb", "other.example"],
    ["myapp://Callback/done", "callback"],
  ])("takes the host from %s", (redirectUri, host) => {
    expect(sign({ redirectUri }).consent_redirect_host).toBe(host);
  });

  // Nestr never verifies an empty host, so this sign-in gets its warning
  it("sends an empty host for a redirect without one", () => {
    expect(sign({ redirectUri: "myapp:/callback" }).consent_redirect_host).toBe("");
  });

  it.each([undefined, ""])("sends nothing when the secret is %j", (clientSecret) => {
    expect(sign({ clientSecret })).toEqual({});
  });
});
