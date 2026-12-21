import { checkInstalledBaileys, EXPECTED_BAILEYS } from "./dependency.mjs";
try {
  await checkInstalledBaileys();
  console.log("Pinned Baileys " + EXPECTED_BAILEYS + " import contract verified; no socket created.");
} catch {
  console.error("Pinned Baileys dependency check failed; live preview remains disabled.");
  process.exitCode = 1;
}
