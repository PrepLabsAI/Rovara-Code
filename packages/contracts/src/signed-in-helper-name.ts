// R3-3: the name every path-(c) sign-in helper is written under, in the sandbox's test folder, at run time. One pattern, shared: the minter (verifier) writes and sweeps by it, and the login-bypass guard (N4) blocks a file
// with a name like it from any pull request. The name starts `rovara-session-` so that the guard's own helper-name rule (`rovara-session...`) catches it too.
export const SIGNED_IN_HELPER_NAME = /^rovara-session-mint-[0-9a-f]{16}\.(?:py|cjs)$/u;
export const SIGNED_IN_HELPER_PREFIX = "rovara-session-mint-";
