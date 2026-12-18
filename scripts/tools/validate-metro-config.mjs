#!/usr/bin/env node
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const configPath = path.join(root, "athoo-app", "metro.config.js");
const requireFromApp = createRequire(path.join(root, "athoo-app", "package.json"));

try {
  const config = requireFromApp(configPath);
  if (!config || typeof config !== "object" || !config.resolver || !config.transformer) {
    throw new Error("Metro config did not return a complete Expo Metro configuration.");
  }
  requireFromApp.resolve("expo/package.json");
  const requireFromExpo = createRequire(requireFromApp.resolve("expo/metro-config"));
  const requireFromExpoMetro = createRequire(requireFromExpo.resolve("@expo/metro-config"));
  const { getAssetData } = requireFromExpoMetro("@expo/metro/metro/Assets");
  const assetPath = "assets/images/app-icon-approved.png";
  const data = await getAssetData(path.join(root, "athoo-app", assetPath), assetPath, [], "ios", "/assets");
  if (!(data.width > 0 && data.height > 0)) {
    throw new Error("Expo Metro did not resolve the application icon dimensions.");
  }
  const requireFromExpoCli = createRequire(requireFromExpo.resolve("@expo/cli"));
  const spawnAsync = requireFromExpoCli("@expo/spawn-async");
  const { stdout } = await spawnAsync(process.execPath, ["-e", "process.stdout.write('expo-spawn-ok')"]);
  if (stdout !== "expo-spawn-ok") throw new Error("Expo could not run its build subprocess helper.");
  console.log("Metro configuration, PNG asset processing and Expo subprocess execution passed.");
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
}
