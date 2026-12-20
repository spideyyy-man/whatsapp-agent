// Pure request/response conversion; does not send messages.
export function parseTextRequest(body) {
  if (!body || typeof body.to !== "string" || typeof body.content !== "string") return null;
  const match = /^(\d+)@(c\.us|s\.whatsapp\.net|lid)$/.exec(body.to);
  if (!match || !body.content.trim() || body.content.length > 3500) return null;
  return { jid: match[1] + "@" + (match[2] === "lid" ? "lid" : "s.whatsapp.net"), text: body.content };
}
export function sendResult(message) {
  const id = message?.key?.id;
  return typeof id === "string" && id.length > 8
    ? { success: true, data: id }
    : { success: false, error: "message_not_confirmed" };
}
