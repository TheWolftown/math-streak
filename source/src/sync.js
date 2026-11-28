// Sync through a private (secret) GitHub Gist, so phone and laptop share one streak.
const API = "https://api.github.com";
const FILE = "math-streak.json";
const DESC = "Math Streak data (do not edit)";

async function gh(path, token, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!r.ok) {
    const msg = r.status === 401 ? "GitHub rejected the token. Make a new one with the 'gist' permission."
      : r.status === 403 || r.status === 404 ? "The token can't access gists. Make sure it has the 'gist' permission."
      : `GitHub error ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return r.json();
}

// Find the app's gist on this account, or create it. Returns the gist id.
export async function connect(token, initialContent) {
  for (let page = 1; page <= 5; page++) {
    const list = await gh(`/gists?per_page=100&page=${page}`, token);
    const g = list.find((x) => x.files && x.files[FILE]);
    if (g) return g.id;
    if (list.length < 100) break;
  }
  const g = await gh("/gists", token, {
    method: "POST",
    body: JSON.stringify({ description: DESC, public: false, files: { [FILE]: { content: initialContent } } }),
  });
  return g.id;
}

export async function readRemote(token, gistId) {
  const g = await gh(`/gists/${gistId}`, token);
  const f = g.files?.[FILE];
  if (!f) return null;
  let text = f.content;
  if (f.truncated) text = await (await fetch(f.raw_url, { cache: "no-store" })).text();
  try { return JSON.parse(text); } catch { return null; }
}

export async function writeRemote(token, gistId, content) {
  await gh(`/gists/${gistId}`, token, { method: "PATCH", body: JSON.stringify({ files: { [FILE]: { content } } }) });
}
