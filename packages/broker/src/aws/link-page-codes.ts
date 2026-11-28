// The link page's codes (/review/link/<code>): a company's own Slack codes first, then, only where the deployment has registered channel adapters, the install's unscoped
// adapter codes (channel-links.ts). Kept from the removed per-team split (#1650): one code space never reaches the other's rows.
import { previewLinkCode, redeemLinkCode, type ChannelLinkDependencies } from "./channel-links.js";

type LinkCodes = { preview(personId: string, code: string): Promise<{ channel: string; maskedUserId: string } | undefined>; redeem(personId: string, code: string): Promise<unknown> };
/**
 * The link page's codes in the company handler: the company's own Slack codes first (the person's company decides the partition), then, only where the deployment has
 * registered channel adapters, the install's unscoped adapter codes exactly as the legacy handler serves them. One code space never reaches the other's rows.
 */
export function companyThenInstallLinkCodes<R>(company: LinkCodes, install: { preview(code: string): Promise<{ channel: string; maskedUserId: string } | undefined>; redeem(personId: string, code: string): Promise<R> } | undefined) {
  return {
    async preview(personId: string, code: string) {
      return await company.preview(personId, code) ?? (install === undefined ? undefined : await install.preview(code));
    },
    async redeem(personId: string, code: string) {
      if (install === undefined || await company.preview(personId, code) !== undefined) return company.redeem(personId, code) as Promise<R>;
      return install.redeem(personId, code);
    },
  };
}

/** The install's unscoped adapter codes, exactly as the legacy handler serves them (channel-links.ts), for companyThenInstallLinkCodes. */
export function installAdapterLinkCodes(links: ChannelLinkDependencies) {
  return { preview: (code: string) => previewLinkCode(links, code), redeem: (personId: string, code: string) => redeemLinkCode(links, personId, code) };
}
