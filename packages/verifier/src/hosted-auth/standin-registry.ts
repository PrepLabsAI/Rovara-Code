import { auth0Provider } from "./auth0/auth0-provider.js";
import { clerkProvider } from "./clerk/clerk-provider.js";
import { firebaseProvider } from "./firebase/firebase-provider.js";
import { supabaseProvider } from "./supabase/supabase-provider.js";
import type { HostedProviderId, StandInProvider } from "./standin-contract.js";

/**
 * Provider registration. A provider lane (Firebase, Auth0, Clerk) adds one `register(...)` call for its `StandInProvider` (plan, real host patterns); the slot (`prepareStandIn`) and the browser
 * bridge need nothing else. The container's own server handler (`standin-server.ts` `HANDLERS`) is the one other place a provider adds an entry, when it runs a server of its own.
 */
const providers = new Map<HostedProviderId, StandInProvider>();

export function registerStandInProvider(provider: StandInProvider): void {
  if (providers.has(provider.id)) throw new Error(`a stand-in provider is already registered for ${provider.id}`);
  providers.set(provider.id, provider);
}

/** The provider for an id, or null when no lane has registered one (the check is then "couldn't check"). */
export const standInProviderFor = (id: HostedProviderId): StandInProvider | null => providers.get(id) ?? null;
export const registeredStandInProviders = (): readonly HostedProviderId[] => [...providers.keys()].sort();

registerStandInProvider(supabaseProvider);
registerStandInProvider(auth0Provider);
registerStandInProvider(clerkProvider);
registerStandInProvider(firebaseProvider);
