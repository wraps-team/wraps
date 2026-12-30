/**
 * Whether an address is on one of an SSO provider's domains: the provider's
 * comma-separated list, each matching itself and its subdomains, as the SSO
 * plugin's own trust check reads it.
 */
export function isOnProviderDomain(email: string, domains: string): boolean {
  const host = email.split("@")[1]?.trim().toLowerCase();
  if (!host) {
    return false;
  }
  return domains
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
    .some((d) => host === d || host.endsWith(`.${d}`));
}
