// Voice notes: what a transcript turns into, and the checks before any audio reaches the speech-to-text model.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { VOICE_MAX_BYTES, audioFromDataUrl, hear, voiceCommand } from "./voice.mjs";

test("a transcript that starts with Buddy becomes the typed command", () => {
  const cases = {
    "Buddy, run Forge. Fix the parser test.": "run Forge: Fix the parser test",
    "Hey buddy run tonight forge sonnet, tidy the docs": "run tonight forge sonnet: tidy the docs",
    "Buddy run forge colon add a test": "run forge: add a test",
    "Buddy, continue three. Also add a test.": "continue 3: Also add a test",
    "Buddy start 48 21.": "start 4821",
    "Buddy, allow 4,821": "allow 4821",
    "Buddy stop two": "stop 2",
    "Buddy runs.": "runs",
    "Buddy status": "status",
    "Buddy.": "",
    "Okay Buddy, remind 30m call mum.": "remind 30m call mum"
  };
  for (const [heard, command] of Object.entries(cases)) assert.equal(voiceCommand(heard), command, heard);
  for (const memo of ["Call mum at five.", "Somebody run the tests", "", "Budget for the trip"]) assert.equal(voiceCommand(memo), null, memo);
});

test("audio comes only from a base64 data URL", () => {
  assert.deepEqual(audioFromDataUrl("data:audio/ogg; codecs=opus;base64,AQID"), Buffer.from([1, 2, 3]));
  assert.equal(audioFromDataUrl("https://example.invalid/a.ogg"), null);
  assert.equal(audioFromDataUrl(undefined), null);
});

test("a voice note WhatsApp cannot hand over, or one too long, never reaches the model", async () => {
  const options = { python: "missing-python", dir: os.tmpdir() };
  await assert.rejects(hear({}, { ...options, decrypt: async () => "" }), /did not hand over the audio/);
  const big = "data:audio/ogg;base64," + Buffer.alloc(VOICE_MAX_BYTES + 1).toString("base64");
  await assert.rejects(hear({}, { ...options, decrypt: async () => big }), /too long to be a command/);
});
