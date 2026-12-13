import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // storyteller-short draws on Klein 4B on your PC by default; tests that don't pick a provider use the fake
    // DeepInfra, so pin it here. Tests about the local default set/clear STORYTELLER_IMAGE_PROVIDER themselves.
    setupFiles: ["./test/setup-env.ts"],
  },
});
