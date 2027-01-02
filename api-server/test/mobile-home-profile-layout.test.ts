import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../../athoo-app/${path}`, import.meta.url), "utf8");

test("customer and provider profile headers respect the native top inset and preserve the avatar slot", () => {
  for (const role of ["customer", "provider"]) {
    const screen = read(`app/(${role})/(tabs)/profile.tsx`);
    assert.match(screen, /<SafeAreaView edges=\{\["top"\]\}/);
    assert.match(screen, /avatar(?:Container|Wrap): \{[^}]*width: \d+, height: \d+, flexShrink: 0/);
    assert.match(screen, /<PrivateImage[\s\S]*?fallback=\{\(?[\s\S]*?\{initials\}/);
  }
  assert.match(read("components/ui/ProviderCard.tsx"), /<PrivateImage[\s\S]*?fallback=\{\(?[\s\S]*?\{initials\}/);
});

test("Home uses a horizontal services strip and renders configured banner images", () => {
  const screen = read("app/(customer)/(tabs)/home.tsx");
  assert.match(screen, /<MarketingBannerCard/);
  const card = read("components/marketing/MarketingBannerCard.tsx");
  assert.match(card, /objectPath=\{banner\.imageUrl\}/);
  assert.match(screen, /<ScrollView horizontal[^>]*contentContainerStyle=\{styles\.servicesRow\}/);
  assert.match(screen, /servicesRow: \{[^}]*flexDirection: "row"/);
  assert.doesNotMatch(screen, /servicesRow: \{[^}]*flexWrap: "wrap"|Animated\.event\(|scrollEventThrottle/);
});

test("Home places the broadcast and negotiation cards together directly after services", () => {
  const screen = read("app/(customer)/(tabs)/home.tsx");
  assert.match(screen, /contentContainerStyle=\{styles\.servicesRow\}[\s\S]*?<\/ScrollView>\s*<\/View>\s*<\/AnimatedCard>\s*<View style=\{styles\.homeActions\}>/);
  assert.match(screen, /styles\.homeActions\}[\s\S]*?homeConfig\.showBroadcastCta[\s\S]*?styles\.broadcastAction[\s\S]*?router\.push\("\/\(customer\)\/book-service"\)[\s\S]*?pathname: "\/\(customer\)\/service-providers"[\s\S]*?t\.negotiatePrice/);
  assert.match(screen, /homeActions: \{[^}]*flexDirection: "row"/);
  assert.match(screen, /broadcastAction: \{[^}]*backgroundColor: theme\.colors\.brandHero, borderColor: theme\.colors\.brandHero/);
  assert.match(screen, /broadcastActionTitle: \{[^}]*color: theme\.colors\.brandHeroText/);
});
