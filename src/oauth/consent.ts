/**
 * Signed details about the MCP client for Nestr's consent page.
 *
 * Every MCP client signs in through this server's one Nestr OAuth client, so
 * Nestr can't see which app is asking. We tell it the client's name and the host
 * the user returns to, signed with our Nestr client secret. Nestr recomputes the
 * signature and shows a warning when it is missing or wrong, so the format here
 * must match Nestr's exactly.
 */

import { createHmac } from "node:crypto";

const MAX_NAME_LENGTH = 100;

/** Control characters and U+2028/U+2029: Nestr refuses a signature over these. */
const UNSIGNABLE = /[\p{Cc}\u2028\u2029]/gu;

export interface ConsentDetails {
  /** Our own Nestr client_id, as sent on the authorization URL */
  clientId: string;
  /** Our own Nestr client secret. Without one nothing can be signed. */
  clientSecret?: string;
  /** The state sent to Nestr, not the MCP client's own */
  state: string;
  /** The name the MCP client registered with */
  clientName?: string;
  /** Where the user ends up; must already be validated against the registration */
  redirectUri: string;
}

/**
 * The `consent_*` parameters for Nestr's authorization URL, or none without a
 * client secret.
 */
export function signedConsentParams(details: ConsentDetails): Record<string, string> {
  const { clientId, clientSecret, state, clientName = "", redirectUri } = details;
  if (!clientSecret) return {};

  const name = clientName.replace(UNSIGNABLE, "").trim().slice(0, MAX_NAME_LENGTH);
  const host = new URL(redirectUri).host.toLowerCase(); // drops a default port

  const key = createHmac("sha256", clientSecret).update("nestr-consent-v1").digest();
  const signature = createHmac("sha256", key)
    .update(["v1", clientId, state, name, host].join("\n"))
    .digest("base64url");

  return {
    consent_v: "1",
    consent_client_name: name,
    consent_redirect_host: host,
    consent_sig: signature,
  };
}
