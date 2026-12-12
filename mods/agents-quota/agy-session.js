// Antigravity (`agy`) conversations: which belong to a folder, and their active model and context use.
// No host calls; quota.js runs the script and reads the cache files.
//
// Under ~/.gemini/antigravity-cli/:
//   cache/conversation_metadata.json  { conversations: { id: { summary: { Title, WorkspaceURIs }, is_internal,
//                                       last_modified_time } } }; subagent conversations are internal (no summary).
//   cache/last_conversations.json     { folder: id } the folder's latest conversation (newer than the metadata).
//   conversations/<id>.db             SQLite. Table gen_metadata holds one protobuf per model call; the newest
//                                     one carries the model's display name (field 1.21) and the context the CLI
//                                     measured: 1.9.10.1 tokens in the prompt, 1.9.10.4 the model's window.

const MAX_CANDIDATES = 8;

// "file:///C:/Users/x/My%20Dir" -> "C:/Users/x/My Dir"; "file:///home/x" -> "/home/x".
function uriPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  let p;
  try { p = decodeURIComponent(uri.slice("file://".length)); } catch { return null; }
  return /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p;
}

const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

// The folder's conversations, newest first: [{ id, title }]. `meta` and `last` are the two cache files, parsed.
export function agyCandidates(meta, last, cwd) {
  if (typeof cwd !== "string") return [];
  const here = norm(cwd);
  const found = new Map();
  for (const [id, c] of Object.entries(meta?.conversations ?? {})) {
    const s = c?.summary;
    if (!s || c.is_internal || s.Internal) continue;
    if (!(s.WorkspaceURIs ?? []).some((u) => { const p = uriPath(u); return p !== null && norm(p) === here; })) continue;
    const at = Date.parse(c.last_modified_time ?? s.UpdatedAt ?? "");
    found.set(id, { id, title: typeof s.Title === "string" ? s.Title : "", at: Number.isFinite(at) ? at : 0 });
  }
  for (const [folder, id] of Object.entries(last ?? {})) {
    if (typeof id === "string" && norm(folder) === here && !found.has(id)) found.set(id, { id, title: "", at: Infinity });
  }
  return [...found.values()].sort((a, b) => b.at - a.at).slice(0, MAX_CANDIDATES).map(({ id, title }) => ({ id, title }));
}

const ID = /^[0-9A-Za-z-]+$/;

// A PowerShell script printing `id|mtimeMs|tokens|window|model` per readable conversation in `dir`. SQLite is
// Windows' own winsqlite3.dll (read-only open, so a running agy is never blocked); the protobuf is walked in C#
// so only those few numbers cross over. mtimeMs is the later of the .db and its -wal file; an empty -wal says
// nothing (any reader, this one included, leaves one behind).
export function agyReadPs(dir, ids) {
  const safe = ids.filter((id) => ID.test(id));
  return "Add-Type -TypeDefinition @'\n" + AGY_CS + "\n'@\n"
    + `$d = '${dir.replace(/'/g, "''")}'\n`
    + `foreach ($id in @(${safe.map((id) => `'${id}'`).join(",")})) { `
    + "$f = Join-Path $d ($id + '.db'); if (-not (Test-Path -LiteralPath $f)) { continue }; "
    + "$t = (Get-Item -LiteralPath $f).LastWriteTimeUtc; $w = $f + '-wal'; "
    + "if (Test-Path -LiteralPath $w) { $wi = Get-Item -LiteralPath $w; if ($wi.Length -gt 0 -and $wi.LastWriteTimeUtc -gt $t) { $t = $wi.LastWriteTimeUtc } }; "
    + "$ms = [DateTimeOffset]::new($t).ToUnixTimeMilliseconds(); "
    + "$r = [AgyCtx]::Read($f); if ($r) { $id + '|' + $ms + '|' + $r } }";
}

const AGY_CS = `using System; using System.Text; using System.Runtime.InteropServices;
public static class AgyCtx {
  [DllImport("winsqlite3.dll")] static extern int sqlite3_open_v2(byte[] f, out IntPtr db, int flags, IntPtr v);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_busy_timeout(IntPtr db, int ms);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr st, IntPtr t);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_step(IntPtr st);
  [DllImport("winsqlite3.dll")] static extern IntPtr sqlite3_column_blob(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_column_bytes(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_finalize(IntPtr st);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_close(IntPtr db);
  static ulong Varint(byte[] b, ref int i) { ulong r = 0; int s = 0; while (i < b.Length) { byte c = b[i++]; r |= (ulong)(c & 0x7f) << s; s += 7; if (c < 0x80) break; } return r; }
  // The last occurrence of field f in b[s..e): a length-delimited one as its range, a varint as its value.
  static bool Find(byte[] b, int s, int e, int f, out int fs, out int fe, out ulong v) {
    fs = fe = -1; v = 0; bool hit = false; int i = s;
    while (i < e) {
      ulong k = Varint(b, ref i); int n = (int)(k >> 3), w = (int)(k & 7);
      if (w == 0) { ulong x = Varint(b, ref i); if (n == f) { v = x; hit = true; } }
      else if (w == 1) i += 8;
      else if (w == 5) i += 4;
      else if (w == 2) { int l = (int)Varint(b, ref i); if (n == f) { fs = i; fe = i + l; hit = true; } i += l; }
      else return false;
    }
    return hit && i == e;
  }
  public static string Read(string path) {
    IntPtr db, st; var u = Encoding.UTF8; byte[] b = null;
    if (sqlite3_open_v2(u.GetBytes(path + "\\0"), out db, 1, IntPtr.Zero) != 0) { sqlite3_close(db); return null; }
    sqlite3_busy_timeout(db, 2000);
    if (sqlite3_prepare_v2(db, u.GetBytes("select data from gen_metadata order by idx desc limit 1\\0"), -1, out st, IntPtr.Zero) == 0) {
      if (sqlite3_step(st) == 100) { int n = sqlite3_column_bytes(st, 0); b = new byte[n]; if (n > 0) Marshal.Copy(sqlite3_column_blob(st, 0), b, 0, n); }
      sqlite3_finalize(st);
    }
    sqlite3_close(db);
    if (b == null) return null;
    int s1, e1, s9, e9, s10, e10, ms, me, x, y; ulong v, tokens = 0, window = 0;
    if (!Find(b, 0, b.Length, 1, out s1, out e1, out v) || s1 < 0) return null;
    string model = Find(b, s1, e1, 21, out ms, out me, out v) && ms >= 0 ? u.GetString(b, ms, me - ms).Replace("|", "/") : "";
    if (Find(b, s1, e1, 9, out s9, out e9, out v) && s9 >= 0 && Find(b, s9, e9, 10, out s10, out e10, out v) && s10 >= 0) {
      if (Find(b, s10, e10, 1, out x, out y, out v) && x < 0) tokens = v;
      if (Find(b, s10, e10, 4, out x, out y, out v) && x < 0) window = v;
    }
    return tokens + "|" + window + "|" + model;
  }
}`;

// The script's output -> Map(id -> { mtimeMs, tokens | null, window | null, model | null }).
export function parseAgyRows(stdout) {
  const out = new Map();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const [id, ms, tokens, window, ...model] = line.trim().split("|");
    if (!id || !ID.test(id) || model.length === 0) continue;
    const n = (s) => { const v = Number(s); return Number.isFinite(v) && v > 0 ? v : null; };
    const mtimeMs = n(ms);
    if (mtimeMs === null) continue;
    out.set(id, { mtimeMs, tokens: n(tokens), window: n(window), model: model.join("|") || null });
  }
  return out;
}
