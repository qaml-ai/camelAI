// Development defaults that scripts/selfhost-workerd-config.mjs writes into a
// direct workerd config when the operator sets nothing. They are checked in, so
// runtime code must never treat them as secrets. Plain JavaScript: the config
// script imports this under Node with no TypeScript step.

export const SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET = "selfhost-token-signing-secret-change-me";
