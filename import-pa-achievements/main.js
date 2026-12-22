// Import Playnite Achievements: reads PlayniteAchievements' achievementsummary.csv
// and gives each Heronite game that came from Playnite (appName "playnite_<id>")
// its achievements with games.setAchievements.

const VERSION = "1.1.0";
const LABEL = "PlayniteAchievements import";
const PA_FOLDER = "%APPDATA%\\Playnite\\ExtensionsData\\e6aad2c9-6e06-4d8d-ac55-ac3b252b5f7b";
const LOG_CAP = 5000; // entries kept per kind of detail in the detailed log
const MAX_SAVE = 7 * 1024 * 1024; // files.saveAs takes at most 8 MiB of text
const SUMMARY_NAME = "achievementsummary.csv";
const EXPORT_DIR_RE = /^achievement_export_(\d{8})_(\d{6})$/i;
const MIN_CHUNK = 8 * 1024; // files.readBytes piece sizes adapt between these
const START_CHUNK = 16 * 1024;
const MAX_CHUNK = 256 * 1024;
const TURN_MS = 60; // a turn (script work between awaits) may run 500 ms: stay far under
const PARSE_DEADLINE_MS = 20000; // a command has 30 s in all
const MAX_PER_GAME = 2000;
const BATCH_GAMES = 100;
const BATCH_BYTES = 512 * 1024; // a call may hold 8 MB; smaller calls keep turns short
const LIB_PAGE = 500; // games.query is read in pages, as Heronite's Library Exporter does
const GRADES = new Set(["platinum", "gold", "silver", "bronze"]);

let lastReport = null;
let pickVariant = null;

const sleep0 = () => new Promise((r) => setTimeout(r, 0));
const errText = (e) => String((e && e.message) || e);

// A turn is the script running without waiting; a host call or a timer ends it.
// pace() ends a long one with a timer, so no turn reaches the 500 ms budget.
let stageName = "start";
const worst = { ms: 0, stage: "" };
function seen(ms) {
  if (ms > worst.ms) {
    worst.ms = ms;
    worst.stage = stageName;
  }
}
async function setStage(ctx, name) {
  stageName = name;
  try {
    await ctx.call("log.info", { message: `import-playnite-achievements: ${name}` });
  } catch (_) {}
}

function makeTurn() {
  let start = Date.now();
  return {
    reset() {
      seen(Date.now() - start);
      start = Date.now();
    },
    over() {
      return Date.now() - start > TURN_MS;
    },
    async pace() {
      const d = Date.now() - start;
      if (d > TURN_MS) {
        seen(d);
        await sleep0();
        start = Date.now();
        return true;
      }
      return false;
    },
  };
}

let nowCap = Date.now() + 23 * 3600 * 1000; // an unlock more than a day ahead is refused

// ---------------------------------------------------------------- helpers

const DIRTY = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]|[^\S ]|\s\s|^\s|\s$/;

function clean(value, max) {
  let t = value == null ? "" : String(value);
  if (DIRTY.test(t)) {
    t = t
      .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ")
      .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (t.length > max) {
    t = t.slice(0, max);
    if (/[\uD800-\uDBFF]$/.test(t)) t = t.slice(0, -1);
    t = t.trimEnd();
  }
  return t;
}

const parseBool = (v) => /^(true|1|yes)$/i.test(String(v == null ? "" : v).trim());

// "2025-03-04T01:45:59.0000000Z" -> { iso: "2025-03-04T01:45:59.000Z", t }
function normTime(v) {
  const s = String(v == null ? "" : v).trim();
  if (!s) return null;
  let iso;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    const frac = (m[3] || "").slice(0, 3).padEnd(3, "0");
    let zone = m[4] ? m[4].toUpperCase() : "Z"; // the column is UTC
    if (zone !== "Z" && zone.indexOf(":") < 0) zone = zone.slice(0, 3) + ":" + zone.slice(3);
    iso = m[1] + "T" + m[2] + "." + frac + zone;
  } else {
    const d = new Date(s);
    if (isNaN(d.getTime())) return null;
    iso = d.toISOString();
  }
  const t = Date.parse(iso);
  if (isNaN(t)) return null;
  if (t > nowCap) return null; // Heronite refuses more than a day ahead
  return { iso, t };
}

// ------------------------------------------------- base64 and UTF-8 decoding

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

function b64ToBytes(str) {
  if (typeof atob === "function") {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const s = str.replace(/[^A-Za-z0-9+/]/g, "");
  const n = s.length;
  const out = new Uint8Array(Math.floor((n * 3) / 4));
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const a = B64_LOOKUP[s.charCodeAt(i)];
    const b = B64_LOOKUP[s.charCodeAt(i + 1)];
    const c = i + 2 < n ? B64_LOOKUP[s.charCodeAt(i + 2)] : -1;
    const d = i + 3 < n ? B64_LOOKUP[s.charCodeAt(i + 3)] : -1;
    out[o++] = (a << 2) | (b >> 4);
    if (c >= 0) out[o++] = ((b & 15) << 4) | (c >> 2);
    if (d >= 0) out[o++] = ((c & 3) << 6) | d;
  }
  return out;
}

// Streaming UTF-8 decoder: a character split between two pieces is kept for the next.
function makeUtf8() {
  if (typeof TextDecoder === "function") {
    const td = new TextDecoder("utf-8");
    return { decode: (bytes, final) => td.decode(bytes, { stream: !final }) };
  }
  let carry = new Uint8Array(0);
  return {
    decode(bytes, final) {
      let u = bytes;
      if (carry.length) {
        u = new Uint8Array(carry.length + bytes.length);
        u.set(carry, 0);
        u.set(bytes, carry.length);
        carry = new Uint8Array(0);
      }
      let end = u.length;
      if (!final) {
        let i = end - 1;
        let back = 0;
        while (i >= 0 && back < 3 && (u[i] & 0xc0) === 0x80) {
          i--;
          back++;
        }
        if (i >= 0) {
          const b = u[i];
          const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
          if (need > back + 1) end = i;
        }
        carry = u.slice(end);
      }
      const out = [];
      let buf = [];
      let p = 0;
      while (p < end) {
        const b = u[p];
        let cp;
        if (b < 0x80) {
          cp = b;
          p += 1;
        } else if (b >= 0xc2 && b < 0xe0 && p + 1 < end) {
          cp = ((b & 0x1f) << 6) | (u[p + 1] & 0x3f);
          p += 2;
        } else if (b >= 0xe0 && b < 0xf0 && p + 2 < end) {
          cp = ((b & 0x0f) << 12) | ((u[p + 1] & 0x3f) << 6) | (u[p + 2] & 0x3f);
          p += 3;
        } else if (b >= 0xf0 && b < 0xf5 && p + 3 < end) {
          cp = ((b & 0x07) << 18) | ((u[p + 1] & 0x3f) << 12) | ((u[p + 2] & 0x3f) << 6) | (u[p + 3] & 0x3f);
          p += 4;
        } else {
          cp = 0xfffd;
          p += 1;
        }
        if (cp > 0xffff) {
          cp -= 0x10000;
          buf.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        } else {
          buf.push(cp);
        }
        if (buf.length >= 4096) {
          out.push(String.fromCharCode.apply(null, buf));
          buf = [];
        }
      }
      if (buf.length) out.push(String.fromCharCode.apply(null, buf));
      return out.join("");
    },
  };
}

// ------------------------------------------------------------- CSV parsing

// Incremental: feed() may be called with text cut anywhere, even inside a quoted field.
function makeCsv(onRow) {
  let state = 0; // 0 plain, 1 inside quotes, 2 a quote seen inside quotes
  let field = "";
  let row = [];
  let atStart = true;
  const endField = () => {
    row.push(field);
    field = "";
    atStart = true;
  };
  const endRow = () => {
    endField();
    const blank = row.length === 1 && row[0] === "";
    const r = row;
    row = [];
    if (!blank) onRow(r);
  };
  return {
    feed(text) {
      const n = text.length;
      let i = 0;
      while (i < n) {
        if (state === 1) {
          const q = text.indexOf('"', i);
          if (q < 0) {
            field += text.slice(i);
            return;
          }
          if (q > i) field += text.slice(i, q);
          i = q + 1;
          state = 2;
          continue;
        }
        if (state === 2) {
          if (text.charCodeAt(i) === 34) {
            field += '"';
            state = 1;
            i++;
            continue;
          }
          state = 0;
          atStart = false;
        }
        if (atStart && text.charCodeAt(i) === 34) {
          state = 1;
          atStart = false;
          i++;
          continue;
        }
        let j = i;
        while (j < n) {
          const c = text.charCodeAt(j);
          if (c === 44 || c === 10 || c === 13) break;
          j++;
        }
        if (j > i) {
          field += text.slice(i, j);
          atStart = false;
        }
        if (j >= n) return;
        const c = text.charCodeAt(j);
        if (c === 44) endField();
        else if (c === 10) endRow();
        i = j + 1;
      }
    },
    end() {
      if (state !== 0 || field !== "" || row.length) endRow();
    },
  };
}

function headerIndex(cells) {
  const ix = {};
  cells.forEach((h, i) => {
    ix[String(h).replace(/^\uFEFF/, "").trim().toLowerCase()] = i;
  });
  for (const [k, nice] of [["playnitegameid", "PlayniteGameId"], ["apiname", "ApiName"], ["achievementname", "AchievementName"]]) {
    if (ix[k] === undefined) throw new Error(`${SUMMARY_NAME} has no ${nice} column`);
  }
  return ix;
}

const col = (row, i) => (i === undefined ? "" : row[i] == null ? "" : row[i]);

// `adj`: null, or an array that collects what was changed or left out (for the detailed log).
function buildAch(row, ix, adj) {
  const rawApi = String(col(row, ix.apiname)).trim();
  const rawName = String(col(row, ix.achievementname)).trim();
  const apiName = clean(rawApi, 128);
  const fullName = clean(rawName, 120);
  const id = apiName || fullName;
  if (!id) return null;
  const a = { id, name: fullName || id.slice(0, 120) };
  if (adj) {
    if (rawApi.length > 128) adj.push("ApiName was longer than 128 characters and was cut");
    if (rawName.length > 120) adj.push("AchievementName was longer than 120 characters and was cut");
    if (!apiName) adj.push("no ApiName: the achievement name is used as its id");
    if (!fullName) adj.push("no AchievementName: the id is used as its name");
  }
  const rawDesc = String(col(row, ix.description));
  const description = clean(rawDesc, 500);
  if (description) a.description = description;
  if (adj && rawDesc.trim().length > 500) adj.push("Description was longer than 500 characters and was cut");
  const unlocked = parseBool(col(row, ix.unlocked));
  a.unlocked = unlocked;
  let t = null;
  if (unlocked) {
    const rawT = String(col(row, ix.unlocktimeutc)).trim();
    const tt = normTime(rawT);
    if (tt) {
      a.unlockedAt = tt.iso;
      t = tt.t;
    } else if (adj) {
      adj.push(rawT ? `unlock time "${clean(rawT, 40)}" was not usable (not a date, or more than a day in the future) and was left out` : "unlocked, but the row has no unlock time");
    }
  }
  if (parseBool(col(row, ix.hidden))) a.hidden = true;
  const rawPct = String(col(row, ix.globalpercentunlocked)).trim();
  const pct = parseFloat(rawPct);
  if (Number.isFinite(pct) && pct >= 0 && pct <= 100) a.rarity = Math.round(pct * 100) / 100;
  else if (adj && rawPct !== "") adj.push(`GlobalPercentUnlocked "${clean(rawPct, 30)}" is not a number from 0 to 100 and was left out`);
  const grade = String(col(row, ix.trophytype)).trim().toLowerCase();
  if (GRADES.has(grade)) a.grade = grade;
  else if (adj && grade) adj.push(`TrophyType "${clean(grade, 30)}" is not platinum, gold, silver or bronze and was ignored`);
  return { a, t };
}

// A duplicate id inside one game: an unlocked row beats a locked one, and of two
// unlocked rows the newer unlock wins. Otherwise the first row stays.
function better(cand, cur) {
  if (cand.a.unlocked !== cur.a.unlocked) return cand.a.unlocked;
  if (!cand.a.unlocked) return false;
  const ct = cand.t == null ? -Infinity : cand.t;
  const ut = cur.t == null ? -Infinity : cur.t;
  return ct > ut;
}

async function streamCsv(ctx, src, onRow, deadline) {
  const csv = makeCsv(onRow);
  const dec = makeUtf8();
  const turn = makeTurn();
  let offset = 0;
  let first = true;
  let length = START_CHUNK;
  let lastNote = Date.now();
  for (;;) {
    const args = { handle: src.handle, offset, length };
    if (src.rel) args.rel = src.rel;
    const r = await ctx.call("files.readBytes", args);
    turn.reset();
    const t0 = Date.now();
    let yielded = false;
    const bytes = b64ToBytes((r && r.bytes) || "");
    const last = !!(r && r.eof) || bytes.length === 0;
    let text = dec.decode(bytes, last);
    if (first && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    first = false;
    for (let p = 0; p < text.length; p += 2048) {
      csv.feed(text.slice(p, p + 2048));
      if (await turn.pace()) yielded = true;
    }
    offset += bytes.length;
    if (last) break;
    // Adapt the piece to this machine: shrink after a slow turn, grow while it is quick.
    if (yielded || Date.now() - t0 > TURN_MS) length = Math.max(MIN_CHUNK, length >> 1);
    else if (Date.now() - t0 < 25) length = Math.min(MAX_CHUNK, Math.ceil(length * 1.5));
    if (Date.now() > deadline) {
      const pct = r && r.size ? Math.round((offset / r.size) * 100) : null;
      throw new Error(`The file is too big to read within the 30 second limit of a command${pct == null ? "" : ` (stopped at ${pct}%)`}.`);
    }
    if (Date.now() - lastNote > 3000 && r && r.size) {
      lastNote = Date.now();
      await note(ctx, `Reading… ${Math.round((offset / r.size) * 100)}%`);
    }
  }
  const tail = dec.decode(new Uint8Array(0), true);
  if (tail) csv.feed(tail);
  csv.end();
}

function makeLog() {
  const kind = () => ({ items: [], more: 0 });
  return {
    skipped: kind(),
    dupes: kind(),
    adjusted: kind(),
    add(k, line) {
      if (k.items.length < LOG_CAP) k.items.push(line);
      else k.more++;
    },
  };
}

function describeAch(x) {
  return `"${x.a.name}" ${x.a.unlocked ? `unlocked${x.a.unlockedAt ? " at " + x.a.unlockedAt : " (no time)"}` : "locked"}`;
}

async function parseExport(ctx, src, wanted, deadline, log) {
  const byGid = new Map();
  const unmatched = new Map();
  const stats = { rows: 0, skipped: 0, dupes: 0 };
  let ix = null;
  const onRow = (row) => {
    if (!ix) {
      ix = headerIndex(row);
      return;
    }
    stats.rows++;
    const gid = String(col(row, ix.playnitegameid)).trim().toLowerCase();
    if (!gid) {
      stats.skipped++;
      if (log) log.add(log.skipped, `row ${stats.rows}: no PlayniteGameId (game "${clean(col(row, ix.gamename), 80)}")`);
      return;
    }
    const game = wanted.get(gid);
    if (!game) {
      let u = unmatched.get(gid);
      if (!u && unmatched.size < 5000) {
        u = { gid, name: clean(col(row, ix.gamename), 120) || gid, count: 0 };
        unmatched.set(gid, u);
      }
      if (u) u.count++;
      return;
    }
    const adj = log ? [] : null;
    const ach = buildAch(row, ix, adj);
    if (!ach) {
      stats.skipped++;
      if (log) log.add(log.skipped, `row ${stats.rows}: "${game.title}" has a row with no ApiName and no AchievementName`);
      return;
    }
    if (adj && adj.length) for (const m of adj) log.add(log.adjusted, `${game.title} / ${ach.a.id}: ${m}`);
    let g = byGid.get(gid);
    if (!g) {
      g = { items: new Map() };
      byGid.set(gid, g);
    }
    const cur = g.items.get(ach.a.id);
    if (!cur) g.items.set(ach.a.id, ach);
    else {
      stats.dupes++;
      const win = better(ach, cur);
      if (log) log.add(log.dupes, `${game.title} / ${ach.a.id}: kept ${describeAch(win ? ach : cur)}; dropped ${describeAch(win ? cur : ach)}`);
      if (win) g.items.set(ach.a.id, ach);
    }
  };
  await streamCsv(ctx, src, onRow, deadline);
  if (!ix) throw new Error(`${SUMMARY_NAME} is empty.`);
  return { byGid, unmatched, stats };
}

// ----------------------------------------------------------- host helpers

async function note(ctx, message, tone) {
  const text = clean(message, 480);
  try {
    await ctx.call("ui.notify", tone ? { message: text, tone } : { message: text });
  } catch (_) {
    try {
      await ctx.call("ui.notify", { message: text });
    } catch (_2) {
      /* a toast is a courtesy */
    }
  }
}

async function logInfo(ctx, message) {
  try {
    await ctx.call("log.info", { message: String(message) });
  } catch (_) {}
}

// files.pick's arguments are not spelled out in the guide: try the likely shapes.
async function pickOne(ctx, id) {
  const shapes = { id: { id }, pick: { pick: id }, pickId: { pickId: id }, pick_id: { pick_id: id } };
  const order = Object.keys(shapes);
  if (pickVariant) order.unshift(...order.splice(order.indexOf(pickVariant), 1));
  let lastErr;
  for (const name of order) {
    try {
      const r = await ctx.call("files.pick", shapes[name]);
      pickVariant = name;
      return r;
    } catch (e) {
      lastErr = e;
      await logInfo(ctx, `files.pick ${JSON.stringify(shapes[name])} failed: ${errText(e)}`);
      if (!/(unknown|unexpected|invalid|missing|require|expect|argument|field|pick)/i.test(errText(e))) throw e;
    }
  }
  throw lastErr;
}

const joinRel = (a, b) => (a ? `${a}/${b}` : b);

async function listDir(ctx, handle, rel) {
  const args = { handle };
  if (rel) args.rel = rel;
  const r = await ctx.call("files.list", args);
  const arr = Array.isArray(r) ? r : (r && (r.entries || r.items || r.files)) || [];
  return arr
    .map((e) => (typeof e === "string" ? e : (e && (e.name || e.path)) || ""))
    .map((n) => String(n).replace(/[\\/]+$/, "").split(/[\\/]/).pop())
    .filter(Boolean);
}

function whenFromName(name) {
  const m = EXPORT_DIR_RE.exec(name || "");
  if (!m) return "";
  const d = m[1];
  const t = m[2];
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
}

// The picked folder is the PlayniteAchievements data folder (holding the
// achievement_export_<date>_<time> folders), or an export folder itself.
async function findLatestExport(ctx, root) {
  const rootRel = root.rel || "";
  const names = await listDir(ctx, root.handle, rootRel);
  const own = names.find((n) => n.toLowerCase() === SUMMARY_NAME);
  if (own) {
    const folder = root.name || "the selected folder";
    return { folder, when: whenFromName(folder), src: { handle: root.handle, rel: joinRel(rootRel, own), label: folder } };
  }
  const dirs = names
    .map((n) => ({ n, m: EXPORT_DIR_RE.exec(n) }))
    .filter((x) => x.m)
    .sort((a, b) => (b.m[1] + b.m[2]).localeCompare(a.m[1] + a.m[2]));
  for (const d of dirs) {
    const subRel = joinRel(rootRel, d.n);
    let file = SUMMARY_NAME;
    try {
      const inside = await listDir(ctx, root.handle, subRel);
      const hit = inside.find((n) => n.toLowerCase() === SUMMARY_NAME);
      if (!hit) continue;
      file = hit;
    } catch (_) {
      /* cannot list it: try the usual file name */
    }
    return { folder: d.n, when: whenFromName(d.n), src: { handle: root.handle, rel: joinRel(subRel, file), label: d.n } };
  }
  return null;
}

async function getSetting(ctx, key) {
  try {
    return await ctx.call("settings.get", { key });
  } catch (e) {
    await logInfo(ctx, `settings.get ${key} failed: ${errText(e)}`);
    return null;
  }
}

// A file or folder setting: the guide says its handle is used as a pick's is.
function asGrant(v) {
  if (v == null || v === "") return null;
  if (typeof v === "string") return { handle: v };
  if (typeof v === "object") {
    const handle = v.handle != null ? v.handle : v.id != null ? v.id : v.value;
    if (handle == null || handle === "") return null;
    return { handle: String(handle), rel: v.rel || undefined, name: v.name || undefined };
  }
  return null;
}

// The file or folder set in the extension's settings; otherwise ask.
async function resolveSource(ctx) {
  const fileSet = await getSetting(ctx, "summaryFile");
  const file = asGrant(fileSet);
  if (fileSet != null && fileSet !== "") await logInfo(ctx, `summaryFile setting: ${typeof fileSet === "object" ? "object with keys " + Object.keys(fileSet).join(",") : typeof fileSet}`);
  if (file) {
    try {
      const probe = { handle: file.handle, offset: 0, length: 1 };
      if (file.rel) probe.rel = file.rel;
      await ctx.call("files.readBytes", probe);
      return { handle: file.handle, rel: file.rel, label: file.name || "the file set in the settings" };
    } catch (e) {
      await note(ctx, `The file set in the settings could not be read (${errText(e)}). Choose it again there. Asking you instead.`, "warning");
    }
  }
  const folderSet = await getSetting(ctx, "exportFolder");
  const folder = asGrant(folderSet);
  if (folderSet != null && folderSet !== "") await logInfo(ctx, `exportFolder setting: ${typeof folderSet === "object" ? "object with keys " + Object.keys(folderSet).join(",") : typeof folderSet}`);
  if (folder) {
    try {
      const found = await findLatestExport(ctx, { handle: folder.handle, rel: folder.rel, name: folder.name });
      if (found) {
        await note(ctx, `Using the newest export in the folder set in the settings: ${found.folder}${found.when ? ` (exported ${found.when})` : ""}.`);
        return found.src;
      }
      await note(ctx, `The folder set in the settings has no achievement_export_ folder with ${SUMMARY_NAME}. Asking you instead.`, "warning");
    } catch (e) {
      await note(ctx, `The folder set in the settings could not be read (${errText(e)}). Asking you instead.`, "warning");
    }
  }
  return chooseSource(ctx);
}

async function chooseSource(ctx) {
  const intro =
    "First export your data in Playnite: open PlayniteAchievements, go to Settings → Maintenance and export. " +
    "It writes an achievement_export_<date>_<time> folder in:\n" +
    PA_FOLDER +
    "\n\nThen choose where to read it from. You can also set a folder or file in this extension's settings and skip this question.";
  let how;
  for (;;) {
    how = await ctx.call("ui.choose", {
      title: "Import Playnite achievements",
      message: intro,
      items: [
        { id: "detect", label: "Find the newest export", description: "Pick the PlayniteAchievements data folder; the newest achievement_export_ folder in it is used" },
        { id: "manual", label: "Pick achievementsummary.csv myself", description: "Choose the file directly" },
        { id: "copy", label: "Copy the data folder path", description: "Paste it into the address bar of the folder dialog" },
      ],
    });
    if (how !== "copy") break;
    try {
      await ctx.call("ui.copy", { text: PA_FOLDER, label: "Folder path" });
    } catch (e) {
      await note(ctx, `Could not copy the path (${errText(e)}). It is: ${PA_FOLDER}`);
    }
  }
  if (!how) return null;
  if (how === "detect") {
    try {
      const root = await pickOne(ctx, "export-folder");
      if (!root || !root.handle) return null;
      const found = await findLatestExport(ctx, root);
      if (found) {
        const ans = await ctx.call("ui.choose", {
          title: "Newest export found",
          message: `Folder: ${found.folder}\n${found.when ? `Exported: ${found.when}\n` : ""}Use this one?`,
          items: [
            { id: "use", label: `Import ${found.folder}` },
            { id: "manual", label: "Pick achievementsummary.csv myself" },
          ],
        });
        if (!ans) return null;
        if (ans === "use") return found.src;
      } else {
        await note(ctx, `No achievement_export_ folder with ${SUMMARY_NAME} was found there. Pick the file yourself.`);
      }
    } catch (e) {
      await note(ctx, `Could not use that folder (${errText(e)}). Pick the file yourself.`);
    }
  }
  const f = await pickOne(ctx, "summary-file");
  if (!f || !f.handle) return null;
  return { handle: f.handle, rel: f.rel || undefined, label: f.name || SUMMARY_NAME };
}

// -------------------------------------------------------------- the import

// Heronite's own Library Exporter never asks for the whole library at once: it reads
// games.query in pages with a projection. A single big answer is one long turn.
async function readLibrary(ctx, turn, wanted) {
  const seenKeys = new Set();
  let projection = true;
  let scanned = 0;
  for (let offset = 0, pages = 0; pages < 1000; offset += LIB_PAGE, pages++) {
    let page;
    for (;;) {
      const args = { filter: {}, limit: LIB_PAGE, offset };
      if (projection) args.projection = ["appName"];
      try {
        page = await ctx.call("games.query", args);
      } catch (e) {
        if (!projection) throw e;
        projection = false; // this Heronite does not take that projection
        await logInfo(ctx, `games.query with projection failed (${errText(e)}); retrying without`);
        continue;
      }
      if (!Array.isArray(page)) page = (page && (page.games || page.items)) || [];
      if (projection && offset === 0 && page.length && page.every((g) => g && g.appName === undefined)) {
        projection = false; // the projection left appName out
        continue;
      }
      break;
    }
    turn.reset();
    let fresh = 0;
    for (const g of page) {
      await turn.pace();
      if (!g || g.key == null || seenKeys.has(g.key)) continue;
      seenKeys.add(g.key);
      fresh++;
      const m = /^playnite_(.+)$/i.exec(String(g.appName || ""));
      if (!m) continue;
      const gid = m[1].trim().toLowerCase();
      const e = wanted.get(gid) || { title: g.title || gid, keys: [] };
      e.keys.push(g.key);
      wanted.set(gid, e);
    }
    scanned += fresh;
    if (page.length < LIB_PAGE || fresh === 0) break;
  }
  return scanned;
}

const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const pl = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many || one + "s"}`;
const wasWere = (n) => (n === 1 ? "was" : "were");

// Sorted by title with the engine's own sort (one native call, not a comparator
// per pair): each entry is "<lower-case title>\u0000<line>".
function sortedLines(entries) {
  return entries
    .map((e) => `${String(e.title).toLowerCase()}\u0000${e.line}`)
    .sort()
    .map((x) => x.slice(x.indexOf("\u0000") + 1));
}

async function runImport(ctx) {
  const turn = makeTurn();
  nowCap = Date.now() + 23 * 3600 * 1000;
  worst.ms = 0;
  const saveLog = (await getSetting(ctx, "saveLog")) === true;
  await setStage(ctx, "reading the library");
  const wanted = new Map(); // lower-case Playnite id -> { title, keys }
  const scanned = await readLibrary(ctx, turn, wanted);
  await logInfo(ctx, `library: ${scanned} games, ${wanted.size} from Playnite`);
  if (wanted.size === 0) {
    await note(ctx, `None of the ${fmt(scanned)} games in the library has an appName starting with playnite_, so there is nothing to match.`, "warning");
    return;
  }

  await setStage(ctx, "choosing the source");
  const src = await resolveSource(ctx);
  if (!src) {
    await note(ctx, "Import cancelled.");
    return;
  }

  nowCap = Date.now() + 23 * 3600 * 1000;
  const deadline = Date.now() + PARSE_DEADLINE_MS;
  await setStage(ctx, "reading the CSV");
  await note(ctx, `Reading ${src.label}…`);
  const log = saveLog ? makeLog() : null;
  const { byGid, unmatched, stats } = await parseExport(ctx, src, wanted, deadline, log);
  turn.reset();

  await setStage(ctx, "building the batches");
  // One entry per Heronite game (a Playnite id may be in the library more than once).
  let truncated = 0;
  const truncatedGames = [];
  const entries = [];
  for (const [gid, g] of byGid) {
    await turn.pace();
    let list = Array.from(g.items.values());
    if (list.length === 0) continue;
    if (list.length > MAX_PER_GAME) {
      truncated += list.length - MAX_PER_GAME;
      truncatedGames.push(`${wanted.get(gid).title}: ${list.length - MAX_PER_GAME} left out of ${list.length}`);
      list = list.filter((x) => x.a.unlocked).concat(list.filter((x) => !x.a.unlocked)).slice(0, MAX_PER_GAME);
    }
    const achievements = list.map((x) => x.a);
    let est = 0;
    for (const a of achievements) est += 140 + a.id.length + a.name.length + (a.description ? a.description.length : 0);
    for (const key of wanted.get(gid).keys) entries.push({ key, gid, name: wanted.get(gid).title, achievements, est });
  }

  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const e of entries) {
    await turn.pace();
    if (cur.length && (cur.length >= BATCH_GAMES || curBytes + e.est > BATCH_BYTES)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(e);
    curBytes += e.est;
  }
  if (cur.length) batches.push(cur);

  await setStage(ctx, "writing achievements");
  let doneGames = 0;
  let totalAch = 0;
  let totalUnlocked = 0;
  const imported = []; // for the detailed log
  const failed = [];
  const tally = (e, total, unlocked) => {
    doneGames++;
    totalAch += total;
    totalUnlocked += unlocked;
    if (log) imported.push({ title: e.name, line: `${e.name} | ${e.gid} | ${fmt(total)} achievements, ${fmt(unlocked)} unlocked` });
  };
  const own = (e) => [e.achievements.length, e.achievements.filter((a) => a.unlocked).length];
  let aborted = false;

  for (let b = 0; b < batches.length && !aborted; b++) {
    const batch = batches[b];
    try {
      const ans = await ctx.call("games.setAchievements", {
        games: batch.map((e) => ({ key: e.key, achievements: e.achievements })),
        label: LABEL,
      });
      turn.reset();
      const rows = (ans && ans.games) || [];
      const byKey = new Map();
      for (const x of rows) if (x && x.key != null) byKey.set(x.key, x);
      batch.forEach((e, i) => {
        const r = byKey.get(e.key) || rows[i];
        const [t, u] = own(e);
        tally(e, r && Number.isFinite(r.total) ? r.total : t, r && Number.isFinite(r.unlocked) ? r.unlocked : u);
      });
    } catch (e) {
      // One bad game fails the whole call: find which ones, one by one.
      await logInfo(ctx, `batch ${b + 1} failed (${errText(e)}); retrying game by game`);
      let streak = 0;
      for (const g of batch) {
        try {
          const ans = await ctx.call("games.setAchievements", { key: g.key, achievements: g.achievements, label: LABEL });
          turn.reset();
          const [t, u] = own(g);
          tally(g, ans && Number.isFinite(ans.total) ? ans.total : t, ans && Number.isFinite(ans.unlocked) ? ans.unlocked : u);
          streak = 0;
        } catch (e2) {
          failed.push({ name: g.name, gid: g.gid, why: errText(e2) });
          streak++;
          if (streak >= 5 && doneGames === 0) {
            aborted = true;
            break;
          }
        }
      }
    }
    await note(ctx, `Imported ${fmt(Math.min(doneGames + failed.length, entries.length))} of ${fmt(entries.length)} games…`);
    turn.reset();
  }

  // The report.
  await setStage(ctx, "report");
  turn.reset();
  const matchedGames = byGid.size;
  const unmatchedList = Array.from(unmatched.values());
  const exportTotal = matchedGames + unmatched.size;
  const notInCsv = wanted.size - matchedGames;
  await logInfo(ctx, `longest stretch of script work: ${worst.ms} ms during "${worst.stage}"`);

  const lines = [];
  lines.push(`Source: ${clean(src.label, 120)}`);
  if (exportTotal === 0) lines.push("The export has no games.");
  else if (unmatched.size === 0) lines.push(`All ${pl(exportTotal, "game")} in the export ${wasWere(exportTotal)} found in Heronite.`);
  else lines.push(`Games in the export ${fmt(exportTotal)}: ${fmt(matchedGames)} found in Heronite, ${fmt(unmatched.size)} not.`);
  if (doneGames > 0) lines.push(`Imported achievements for ${pl(doneGames, "game")}: ${fmt(totalAch)} achievements, ${fmt(totalUnlocked)} unlocked.`);
  else lines.push("No achievements were imported.");
  if (stats.dupes) lines.push(`${pl(stats.dupes, "duplicate achievement ID")} ${wasWere(stats.dupes)} resolved (the unlocked one was kept; if both were unlocked, the newer unlock).`);
  if (stats.skipped) lines.push(`${pl(stats.skipped, "row")} ${wasWere(stats.skipped)} skipped because ${stats.skipped === 1 ? "it has" : "they have"} no game ID or achievement ID.`);
  if (truncated) lines.push(`${pl(truncated, "achievement")} ${wasWere(truncated)} left out because Heronite takes at most ${fmt(MAX_PER_GAME)} per game.`);
  if (notInCsv > 0) lines.push(`${pl(notInCsv, "Playnite game")} in Heronite ${notInCsv === 1 ? "has" : "have"} no achievements in the export.`);
  lines.push("---");
  if (failed.length) {
    lines.push(`Heronite refused the achievements of ${pl(failed.length, "game")}:`);
    for (const f of failed.slice(0, 12)) lines.push(`• ${clean(f.name, 80)}: ${clean(f.why, 200)}`);
    if (failed.length > 12) lines.push(`…and ${fmt(failed.length - 12)} more`);
    lines.push("---");
  }
  if (unmatchedList.length) {
    const sorted = unmatchedList.map((u) => u.name).sort();
    let s = "These games in the export were not found in Heronite: ";
    const names = [];
    let len = s.length;
    for (const n of sorted) {
      if (len + n.length + 2 > 3500) break;
      names.push(n);
      len += n.length + 2;
    }
    s += names.join("; ");
    if (names.length < sorted.length) s += `; …and ${fmt(sorted.length - names.length)} more`;
    lines.push(s);
    lines.push("---");
  }
  lines.push("A game that already gets achievements from its store, RetroAchievements, its own files or an emulator keeps showing those. Imported achievements only show for games that have none.");

  // The detailed log: only when the setting is on, and only if the user wants it saved.
  if (saveLog) {
    try {
      const yes = await ctx.call("ui.confirm", {
        title: "Save a detailed log?",
        message:
          `The import is finished: achievements for ${pl(doneGames, "game")}. ` +
          "A text file can list every game and row that was imported, skipped, resolved as a duplicate or left out.",
        confirm: "Save log…",
        cancel: "No thanks",
      });
      turn.reset();
      if (yes) {
        await setStage(ctx, "detailed log");
        const text = await buildLogText(turn, {
          src,
          lines,
          imported,
          noRows: wanted,
          byGid,
          unmatchedList,
          failed,
          truncatedGames,
          log,
          stats,
        });
        const day = new Date();
        const two = (n) => String(n).padStart(2, "0");
        const stamp = `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
        const saved = await ctx.call("files.saveAs", {
          suggestedName: `playnite-achievements-import-${stamp}.txt`,
          text,
          filters: ["txt"],
        });
        turn.reset();
        if (saved) await note(ctx, `Detailed log saved${saved.name ? ` to ${saved.name}` : ""}.`, "success");
      }
    } catch (e) {
      await logInfo(ctx, `detailed log failed: ${errText(e)}`);
      await note(ctx, `The detailed log could not be saved: ${errText(e)}`, "warning");
    }
  }

  lastReport = lines;
  try {
    try {
      await ctx.call("ui.openSurface", { surface: "report", props: { lines } });
    } catch (_) {
      await ctx.call("ui.openSurface", { surface: "report" });
    }
  } catch (_) {
    await note(ctx, `Imported ${fmt(totalAch)} achievements for ${pl(doneGames, "game")} (${fmt(totalUnlocked)} unlocked).`, "success");
  }
}

// Builds the log file's text in slices (a turn must stay short) and joins it once.
async function buildLogText(turn, d) {
  const chunks = [];
  let buf = [];
  const flush = () => {
    if (buf.length) chunks.push(buf.join("\n"));
    buf = [];
  };
  const add = async (line) => {
    buf.push(line);
    if (buf.length >= 200) {
      flush();
      await turn.pace();
    }
  };
  const addAll = async (arr) => {
    for (const x of arr) await add(x);
  };
  const section = async (title, hint, arr, more) => {
    const head = `${title} (${fmt(arr.length + (more || 0))})`;
    await add("");
    await add(head);
    await add("-".repeat(head.length));
    if (hint) await add(hint);
    if (arr.length === 0) await add("none");
    await addAll(arr);
    if (more) await add(`…and ${fmt(more)} more not listed`);
  };

  await add("IMPORT PLAYNITE ACHIEVEMENTS: DETAILED LOG");
  await add(`Extension version ${VERSION}`);
  await add(`Written ${new Date().toString()}`);
  await add("");
  await add("SUMMARY");
  await add("-------");
  await addAll(d.lines.filter((l) => l !== "---"));
  await add(`Longest stretch of script work: ${worst.ms} ms during "${worst.stage}" (the limit is 500 ms).`);

  await section("IMPORTED GAMES", "Format: title | PlayniteGameId | achievements", sortedLines(d.imported));
  const none = [];
  for (const [gid, w] of d.noRows) {
    await turn.pace();
    if (!d.byGid.has(gid)) none.push({ title: w.title, line: `${w.title} | ${gid}` });
  }
  await section("PLAYNITE GAMES IN HERONITE WITH NO ACHIEVEMENTS IN THE EXPORT", "Format: title | PlayniteGameId", sortedLines(none));
  await section(
    "GAMES IN THE EXPORT NOT FOUND IN HERONITE",
    "Format: name | PlayniteGameId | rows in the export",
    sortedLines(d.unmatchedList.map((u) => ({ title: u.name, line: `${u.name} | ${u.gid} | ${fmt(u.count)} rows` }))),
  );
  await section("ROWS SKIPPED", "Row numbers do not count the header row.", d.log.skipped.items, d.log.skipped.more);
  await section("DUPLICATE ACHIEVEMENT IDS RESOLVED", "Format: game / id: what was kept and what was dropped", d.log.dupes.items, d.log.dupes.more);
  await section("VALUES CHANGED OR LEFT OUT", "Format: game / id: what happened", d.log.adjusted.items, d.log.adjusted.more);
  await section("ACHIEVEMENTS LEFT OUT", `Heronite takes at most ${fmt(MAX_PER_GAME)} achievements per game.`, d.truncatedGames);
  await section(
    "GAMES HERONITE REFUSED",
    "Format: game | PlayniteGameId: reason",
    d.failed.map((f) => `${f.name} | ${f.gid}: ${clean(f.why, 300)}`),
  );
  flush();

  let total = 0;
  const kept = [];
  for (const c of chunks) {
    if (total + c.length + 1 > MAX_SAVE) {
      kept.push("\n[The log was cut here: it is longer than the 8 MB a file can hold.]");
      break;
    }
    total += c.length + 1;
    kept.push(c);
  }
  return kept.join("\n") + "\n";
}

// ---------------------------------------------------------------- handlers

export async function onCommand({ command }, ctx) {
  if (command !== "import") return;
  try {
    await runImport(ctx);
  } catch (e) {
    await logInfo(ctx, `import failed: ${errText(e)}`);
    await note(ctx, `Import failed: ${errText(e)}`, "danger");
  }
}

export function onSurface({ props, msg }, ctx) {
  if (msg && msg.action === "close") return { effects: [{ effect: "close" }] };
  const lines = (props && props.lines) || lastReport || ["No report to show."];
  return {
    surface: {
      kind: "dialog",
      title: "Playnite achievements import",
      body: lines.map((l) => (l === "---" ? { type: "divider" } : { type: "text", text: clean(l, 3900) })),
      footer: [{ type: "button", label: "Close", action: "close", variant: "primary" }],
    },
  };
}
