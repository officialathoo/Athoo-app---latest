import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
const root = path.resolve(import.meta.dirname, "../..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const source = read("athoo-app/design/theme.ts");
function luminance(hex: string): number {
  const components = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return components[0] * 0.2126 + components[1] * 0.7152 + components[2] * 0.0722;
}
function contrast(a: string, b: string): number {
  const first = luminance(a), second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
test("brand hero, navigation, orange actions and readable ink retain AA text contrast in both themes", () => {
  for (const theme of ["light", "dark"]) {
    const body = source.split(`const ${theme}Colors = {`)[1].split("} as const;")[0];
    const values = Object.fromEntries([...body.matchAll(/(\w+): "(#[0-9A-F]{6})"/g)].map(m => [m[1], m[2]]));
    for (const [fg, bg] of [
      ["brandHeroText", "brandHero"], ["brandHeroMuted", "brandHero"], ["brandHeroText", "brandHeroControl"],
      ["brandAccent", "brandNavigation"], ["brandHeroMuted", "brandNavigation"],
      ["brandAccentInk", "brandAccent"], ["brandAccentText", "brandAccentSoft"], ["brandHeading", "brandSurface"],
    ]) {
      assert.ok(values[fg] && values[bg], `${theme}: missing ${fg}/${bg}`);
      assert.ok(contrast(values[fg], values[bg]) >= 4.5, `${theme}: ${fg}/${bg} contrast ${contrast(values[fg], values[bg])}`);
    }
  }
});
test("brand surfaces are wired into both customer and provider navigation and primary action screens", () => {
  for (const role of ["customer", "provider"]) {
    const tabs = read(`athoo-app/app/(${role})/(tabs)/_layout.tsx`);
    assert.match(tabs, /backgroundColor: theme\.colors\.brandNavigation/);
    assert.match(tabs, /tabBarActiveTintColor: theme\.colors\.brandAccent/);
    assert.match(tabs, /focused \? theme\.colors\.brandAccentInk : color/);
  }
  for (const file of ["athoo-app/app/(customer)/(tabs)/home.tsx", "athoo-app/app/(provider)/(tabs)/dashboard.tsx", "athoo-app/app/(customer)/(tabs)/bookings.tsx", "athoo-app/app/(provider)/(tabs)/jobs.tsx", "athoo-app/components/chat/ConversationListScreen.tsx"]) {
    const ui = read(file);
    assert.match(ui, /backgroundColor: theme\.colors\.brandHero/);
    assert.match(ui, /theme\.colors\.brandHeroText/);
  }
  const service = read("athoo-app/components/ui/ServiceCard.tsx");
  assert.match(service, /backgroundColor: appearance\.accent/);
  assert.match(service, /color=\{appearance\.onAccent\}/);
});
