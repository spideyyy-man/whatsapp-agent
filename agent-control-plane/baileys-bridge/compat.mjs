// Pure compatibility layer. No socket, credentials or network at import time.
export function healthPayload(connection) {
  const ready = connection === "open";
  return { connected: ready, session: { ready, state: connection || "close" } };
}

export function normalizeAccountId(id) {
  if (typeof id !== "string") return "";
  const match = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|c\.us|lid)$/.exec(id);
  if (!match) return "";
  return match[1] + "@" + (match[2] === "lid" ? "lid" : "c.us");
}

export function accountPayload(user) {
  const id = normalizeAccountId(user?.id);
  return id ? { id, result: id } : null;
}
