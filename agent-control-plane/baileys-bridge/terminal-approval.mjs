import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

// Quote all terminal control characters and non-ASCII text to prevent an
// untrusted display name/message from altering the trusted confirmation prompt.
// JSON escapes remain reversible and show the exact normalized payload.
export function visible(value) {
  return JSON.stringify(String(value)).replace(/[^\x20-\x7e]/g, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

// An interactive local OS session is the trust boundary. Never call from a
// web page or remotely forward this console; no approval API is exposed.
export function createTerminalOwnerConfirmation({
  input = process.stdin, output = process.stdout, openInterface = createInterface,
  challenge = () => randomBytes(4).toString("hex"), timeoutMs = 60_000
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error("Bounded owner confirmation timeout required");
  let active = false;
  return async (intent, { signal } = {}) => {
    if (!input.isTTY || !output.isTTY || active || signal?.aborted ||
        (signal !== undefined && !(signal instanceof AbortSignal))) return false;
    const code = challenge();
    if (typeof code !== "string" || !/^[0-9a-f]{8}$/.test(code)) return false;
    if (!intent || typeof intent.account !== "string" || typeof intent.jid !== "string" ||
        typeof intent.text !== "string" || typeof intent.recipientName !== "string") return false;
    active = true;
    let dialog;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout;
      if (cancellation.aborted) return false;
      dialog = openInterface({ input, output, terminal: true });
      output.write("\nWhatsApp message approval (single use)\nAccount: " + visible(intent.account) +
        "\nRecipient: " + visible(intent.recipientName) + " " + visible(intent.jid) +
        "\nExact text: " + visible(intent.text) + "\n");
      const answer = await dialog.question("Type APPROVE " + code + " to approve, or anything else to deny: ", {
        signal: cancellation
      });
      return !cancellation.aborted && answer === "APPROVE " + code;
    } catch { return false; }
    finally { try { dialog?.close(); } catch {} active = false; }
  };
}
