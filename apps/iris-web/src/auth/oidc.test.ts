import { describe, expect, it } from "@effect/vitest";

import { computePkceChallenge } from "./oidc.ts";

describe("browser OIDC PKCE helpers", () => {
  it("computes RFC 7636 S256 PKCE code challenge", async () => {
    // RFC 7636 Appendix B test vector
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = await computePkceChallenge(verifier);
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});
