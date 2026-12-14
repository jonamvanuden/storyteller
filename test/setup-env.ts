// see vitest.config.ts
export const TEST_IMAGE_PROVIDER = "deepinfra";
process.env.STORYTELLER_IMAGE_PROVIDER = TEST_IMAGE_PROVIDER;
// the AI score defaults to ACE-Step on your PC; tests use the fake DeepInfra unless they pick local themselves
process.env.STORYTELLER_MUSIC_PROVIDER = "deepinfra";
// the hook editor is on by default; the suite's fake scripts keep their own first line unless a test turns it on
process.env.STORYTELLER_HOOK = "0";
