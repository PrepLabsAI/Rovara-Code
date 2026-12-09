// AUTH-SESSIONS: a coarse "Chrome on macOS" from the browser a person signed in with, so their sessions list can tell one device from another. Only a short fixed-vocabulary name is kept: the raw user agent
// (a fingerprint, and attacker-controlled text) is never stored or shown.
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"], [/\bOPR\/|\bOpera\b/, "Opera"], [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  [/\bChrome\/|\bCriOS\//, "Chrome"], [/\bSafari\//, "Safari"],
];
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bAndroid\b/, "Android"], [/\biPhone\b|\biPad\b|\biPod\b/, "iOS"], [/\bWindows\b/, "Windows"], [/\bMac OS X\b|\bMacintosh\b/, "macOS"], [/\bCrOS\b/, "ChromeOS"], [/\bLinux\b|\bX11\b/, "Linux"],
];

/** The device name for a User-Agent header, or undefined when it names neither a known browser nor a known system. */
export function deviceHintOf(userAgent: string | undefined): string | undefined {
  if (userAgent === undefined || userAgent.length === 0 || userAgent.length > 1_024) return undefined;
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (browser !== undefined && system !== undefined) return `${browser} on ${system}`;
  return browser ?? system;
}
