/** Shared Node/Worker config validation. Does not log or estimate entropy. */
export const validGatewaySecret = (secret) => typeof secret === "string"
  && secret.length >= 32
  && !/\s/.test(secret)
  && !/^(.)\1+$/.test(secret)
  && !/(?:change[_-]*me|long[_-]*random|replace[_-]*(?:me|with)|placeholder|your[_-]*(?:(?:gateway|shared|hmac)[_-]*)*secret|example[_-]*secret|generate[_-]*(?:a[_-]*)?(?:new[_-]*)?(?:random[_-]*)?secret)/i.test(secret);
