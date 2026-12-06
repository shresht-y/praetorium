// Shared by the fake engine and the browser tests. The token is the fake's own: it opens nothing else.
export const FAKE_PORT = 4719;
export const FAKE_URL = `http://127.0.0.1:${String(FAKE_PORT)}`;
export const FAKE_TOKEN = "prae_fake_engine_token";
export const FAKE_VAULT = "evalVault";
