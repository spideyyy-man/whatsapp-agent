// Read-only bridge to JARVIS approved shared memory. No write, review or task APIs.
function normalize(value) {
  return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function resolveMemoryProject(question, projects) {
  const q = " " + normalize(question) + " ";
  const matches = new Map();
  for (const project of Array.isArray(projects) ? projects : []) {
    const aliases = [project?.name, ...(Array.isArray(project?.aliases) ? project.aliases : [])]
      .map(normalize).filter((alias) => alias.length >= 4);
    if (aliases.some((alias) => q.includes(" " + alias + " "))) {
      matches.set(project.id || project.name, project.name);
    }
  }
  return matches.size === 1 ? [...matches.values()][0] : "";
}

export function formatSharedMemories(memories) {
  if (!Array.isArray(memories) || !memories.length) return "No matching approved JARVIS memory was available.";
  return memories.slice(0, 5).map((item) => {
    const meta = [
      item.kind || "fact",
      item.scope || "global",
      item.source_agent ? "source " + item.source_agent : "",
      Number.isFinite(Number(item.confidence)) ? "confidence " + Number(item.confidence).toFixed(2) : ""
    ].filter(Boolean).join("; ");
    return "- [" + meta + "] " + String(item.content || "").replace(/\s+/g, " ").slice(0, 700);
  }).join("\n");
}

export async function fetchSharedMemories({ baseUrl, token, query, project = "", fetchImpl = fetch, timeoutMs = 1800 }) {
  if (!token || !query) return [];
  try {
    const url = new URL("/api/integrations/control-plane/memory-search", baseUrl);
    url.searchParams.set("query", String(query).slice(0, 1000));
    if (project) url.searchParams.set("project", project);
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { "X-Control-Plane-Token": token },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return [];
    const payload = await response.json();
    return Array.isArray(payload?.memories) ? payload.memories.slice(0, 5) : [];
  } catch {
    return [];
  }
}
