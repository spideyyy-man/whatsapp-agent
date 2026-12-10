// Voice notes in the owner's self-chat. OpenWA decrypts the audio (it is already on this PC), faster-whisper writes it out
// on the CPU from the local model cache only (HF_HUB_OFFLINE), and the audio file is deleted at once: nothing leaves the
// PC. A transcript that starts with "Buddy" is handled as that typed command; anything else is a memo and is ignored.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VOICE_MAX_SECONDS = 60;
export const VOICE_MAX_BYTES = 512 * 1024;  // about 4 minutes of WhatsApp's voice-note audio
const here = path.dirname(fileURLToPath(import.meta.url));
const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/**
 * "Buddy, run Forge. Fix the parser test." -> "run Forge: Fix the parser test"; null when it does not start with Buddy.
 * Speech has no colons, so after run / continue the first pause becomes one; spoken codes lose their spaces.
 */
export function voiceCommand(transcript) {
  const m = String(transcript || "").trim().match(/^(?:(?:hey|ok|okay)[\s,]+)?budd(?:y|ie)\b[\s,.:;!?-]*([\s\S]*)$/i);
  if (!m) return null;
  let text = m[1].trim().replace(/[.!?]+$/, "");
  text = text.replace(/^(stop|changes|clean|continue)\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/i, (_, verb, word) => verb + " " + NUMBERS[word.toLowerCase()]);
  const code = text.match(/^(start|allow|deny|confirm)\s+([\d\s,.-]+)$/i);
  if (code) return code[1] + " " + code[2].replace(/\D/g, "");
  const verb = text.match(/^(run|continue)\s+([^,.:;]+?)(?:\s*[,.:;]\s*|\s+colon\s+)([\s\S]+)$/i);
  return verb ? verb[1] + " " + verb[2] + ": " + verb[3] : text;
}

/** The audio of a data: URL ("data:audio/ogg; codecs=opus;base64,..."), or null. */
export function audioFromDataUrl(data) {
  const m = typeof data === "string" && data.match(/^data:[^,]*;base64,([\s\S]*)$/);
  return m ? Buffer.from(m[1], "base64") : null;
}

/** Text of an audio file from faster-whisper; rejects with the last line Python printed when it fails. */
export function transcribe(file, { python, model = "base", timeoutMs = 180_000 }) {
  return new Promise((resolve, reject) => execFile(python, ["-I", path.join(here, "transcribe.py"), file, model],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, HF_HUB_OFFLINE: "1" } },
    (error, stdout, stderr) => error ? reject(new Error(String(stderr || error.message).trim().split(/\r?\n/).pop() || "speech-to-text failed")) :
      resolve(String(stdout).trim())));
}

// one voice note at a time: the model takes a few hundred MB on a PC that is often short of memory
let queue = Promise.resolve();

/** Decrypts and writes out one voice note. decrypt(message) resolves to OpenWA's data: URL. */
export async function hear(message, { decrypt, python, dir, model }) {
  const audio = audioFromDataUrl(await decrypt(message));
  if (!audio || !audio.length) throw new Error("WhatsApp did not hand over the audio");
  if (audio.length > VOICE_MAX_BYTES) throw new Error("it is too long to be a command");
  const file = path.join(dir, "voice-" + randomUUID() + ".ogg");
  const turn = queue.then(async () => {
    await writeFile(file, audio, { mode: 0o600 });
    try { return await transcribe(file, { python, model }); }
    finally { await rm(file, { force: true }); }
  });
  queue = turn.catch(() => {});
  return turn;
}
