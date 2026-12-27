import { createHmac } from "node:crypto";

import { expect, it, vi } from "vitest";

import { hmacServiceIdentifier } from "./serviceIdentity";

it("keeps identifiers compatible across service key rotation and namespace changes", async () => {
  const original = "original-service-test-secret";
  const rotated = "rotated-service-test-secret";
  const env = {
    BETTER_AUTH_SECRET: original,
    SERVICE_ID_HMAC_SECRET: undefined as string | undefined,
  };
  const imports = vi.spyOn(crypto.subtle, "importKey");
  try {
    for (const secret of [original, rotated, original]) {
      env.SERVICE_ID_HMAC_SECRET = secret === original ? undefined : ` ${secret} `;
      for (const scope of ["cf-rate:public", "cf-rate:binding"]) {
        const expected = createHmac("sha256", secret)
          .update(`${scope}:ip:local`)
          .digest("base64url");
        expect(await hmacServiceIdentifier(env, scope, "ip:local")).toBe(expected);
      }
    }
    expect(imports).toHaveBeenCalledTimes(3);
  } finally {
    imports.mockRestore();
  }
});
