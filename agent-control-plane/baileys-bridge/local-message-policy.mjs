import { createHash, randomBytes } from "node:crypto";
import { normalizeAccountId } from "./compat.mjs";
import { parseTextRequest } from "./message-contract.mjs";
import { MAX_TEXT, validateText, chatRows } from "../whatsapp-gateway.mjs";

const hash = intent => createHash("sha256").update(JSON.stringify([intent.account, intent.jid, intent.text])).digest("hex");
const readyAccount = engine => engine.state === "open" ? normalizeAccountId(engine.user?.id) : "";

// Local-only approval issuer. confirmOwner must be a trusted owner UI callback;
// never expose requestApproval as an API route or use request-supplied consent.
// The bridge stays disabled until the host explicitly supplies these callbacks.
export function createLocalMessagePolicy({ engine, getChats, confirmOwner, audit, now = Date.now }) {
  if (!engine || typeof engine.sendText !== "function" ||
      [getChats, confirmOwner, audit].some(fn => typeof fn !== "function")) throw new Error("Trusted local policy required");
  const grants = new Map(), reserved = new Map();
  let prompting = false, epoch = 0, activePrompt;
  // A transport disconnect invalidates both issued and already reserved
  // grants, even if the same account returns before the grant expires.
  function revokeAll() { epoch++; grants.clear(); reserved.clear(); activePrompt?.abort(); }
  engine.subscribeSessionInvalidation?.(revokeAll);
  function prune() {
    for (const map of [grants, reserved]) {
      for (const [id, grant] of map) if (grant.expires <= now()) map.delete(id);
    }
  }
  const messagePolicy = Object.freeze({
    getChats,
    audit,
    consumeApproval(intent) {
      prune();
      const grant = grants.get(intent.approvalId);
      if (!grant || !intent.account || readyAccount(engine) !== intent.account || grant.hash !== hash(intent)) return false;
      grants.delete(intent.approvalId);
      reserved.set(intent.approvalId, grant);
      return true;
    },
    async sendText(intent, approvalId) {
      prune();
      const grant = reserved.get(approvalId);
      if (!grant || grant.hash !== hash(intent) || readyAccount(engine) !== intent.account) throw new Error("Approval not reserved");
      reserved.delete(approvalId);
      return engine.sendText(intent);
    }
  });
  return Object.freeze({
    messagePolicy,
    revokeAll,
    async requestApproval(body, { signal } = {}) {
      prune();
      if (prompting || signal?.aborted || (signal !== undefined && !(signal instanceof AbortSignal)) ||
          grants.size + reserved.size >= 32) return null;
      const parsed = parseTextRequest(body);
      if (!parsed || parsed.text.length > MAX_TEXT || !/^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(parsed.jid)) return null;
      const checked = validateText(parsed.text), account = readyAccount(engine);
      if (checked.error || !account || normalizeAccountId(parsed.jid) === account) return null;
      const intent = Object.freeze({ account, jid: parsed.jid, text: checked.text });
      const token = epoch;
      prompting = true;
      const controller = new AbortController();
      activePrompt = controller;
      const cancellation = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      try {
        const rows = await getChats(account);
        const recipient = chatRows(rows).find(row => row.id === normalizeAccountId(intent.jid));
        if (!recipient || cancellation.aborted || token !== epoch || readyAccount(engine) !== account) return null;
        if (await confirmOwner(Object.freeze({ ...intent, recipientName: recipient.name }), { signal: cancellation }) !== true) return null;
        if (cancellation.aborted || token !== epoch || readyAccount(engine) !== account) return null;
        const approvalId = randomBytes(24).toString("hex");
        grants.set(approvalId, { hash: hash(intent), expires: now() + 60_000 });
        return approvalId;
      } catch { return null; }
      finally { controller.abort(); activePrompt = undefined; prompting = false; }
    }
  });
}
