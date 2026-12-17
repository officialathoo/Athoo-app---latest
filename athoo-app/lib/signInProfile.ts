type SignInProfile = {
  id: string;
  role: string;
  accountStatus?: string | null;
  inactivityState?: string | null;
  commissionRestricted?: boolean;
};

export async function resolveSignInProfile(
  profile: SignInProfile | null | undefined,
  role: "customer" | "provider",
  loadProfile: () => Promise<{ user?: SignInProfile | null }>,
): Promise<SignInProfile | null> {
  // Login already returns the same profile as /me for active accounts.
  // Returning accounts may have had their inactivity restriction cleared during sign-in.
  if (profile?.id && profile.role === role && profile.accountStatus === "active"
    && profile.inactivityState === "active" && typeof profile.commissionRestricted === "boolean") {
    return profile;
  }
  const { user } = await loadProfile();
  return user?.id && user.role === role ? user : null;
}
