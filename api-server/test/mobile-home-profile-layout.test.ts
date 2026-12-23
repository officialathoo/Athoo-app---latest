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

test("Home renders configured banner images and adapts category columns to screen width and font scale", () => {
  const screen = read("app/(customer)/(tabs)/home.tsx");
  assert.match(screen, /objectPath=\{banner\.imageUrl\}/);
  assert.match(screen, /serviceColumnWidth = width < 360 \|\| fontScale > 1\.2 \? "33\.333%" : "25%"/);
  assert.match(screen, /servicesRow: \{[^}]*flexWrap: "wrap"/);
  assert.match(screen, /style=\{\{ width: serviceColumnWidth \}\}/);
  assert.doesNotMatch(screen, /Animated\.event\(|scrollEventThrottle/);
});
