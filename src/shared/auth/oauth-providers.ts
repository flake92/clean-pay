/** The providers RemnaShop 1.2 offers to customers, in the order the sign-in page shows them. */
export const oauthProviders = ["telegram", "google", "yandex"] as const;
export type OAuthProvider = (typeof oauthProviders)[number];

export const oauthProviderNames: Record<OAuthProvider, string> = {
  telegram: "Telegram", google: "Google", yandex: "Яндекс",
};

/** Where each provider asks the customer; a sign-in never leads anywhere else. */
export const oauthAuthorizeUrls: Record<OAuthProvider, string> = {
  telegram: "https://oauth.telegram.org/auth",
  google: "https://accounts.google.com/o/oauth2/v2/auth",
  yandex: "https://oauth.yandex.ru/authorize",
};

export function readEnabledOAuthProviders(methods: unknown): OAuthProvider[] {
  const listed = methods && typeof methods === "object" && "oauth" in methods ? methods.oauth : null;
  if (!Array.isArray(listed)) return [];
  const names = listed.map(value => typeof value === "string" ? value.toLowerCase() : "");
  return oauthProviders.filter(provider => names.includes(provider));
}
