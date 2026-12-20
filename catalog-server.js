// Каталог своих инструментов для YarikStruments.
// Запуск: node catalog-server.js (по умолчанию порт 8080, файл catalog-data.json рядом).
// Переменные: PORT, CATALOG_FILE, CATALOG_ORIGIN (CORS), CATALOG_TOKEN (необязательный ключ для модерации/удаления).
// API:
//   GET  /api/health
//   GET  /api/catalog[?nick=]            список (инструменты и категории)
//   GET  /api/catalog/:id                один элемент (полный код)
//   POST /api/catalog/:id/download       +1 к счётчику скачиваний
//   POST /api/tools                      загрузка инструмента или категории { nickname }
//   DELETE /api/catalog/:id?nick=...     удалить свой элемент (или с ключом CATALOG_TOKEN)
//   GET  /api/user/:nick                 всё, что загрузил ник

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = +(process.env.PORT || 8080);
const FILE = path.resolve(process.env.CATALOG_FILE || path.join(__dirname, "catalog-data.json"));
const ORIGIN = process.env.CATALOG_ORIGIN || "*";
const MAX_BODY = 256 * 1024;

const RESERVED = new Set(["v", "N", "M", "Math", "sqrt", "abs", "round", "floor", "ceil", "min", "max", "pow", "sin", "cos", "tan", "asin", "acos", "atan", "log", "ln", "log10", "exp", "PI", "E", "isFinite", "isNaN", "parseFloat", "parseInt", "Number", "String", "Boolean", "Array", "Object", "JSON", "rows", "__f", "__big"]);
const CAT_IDS = new Set(["new", "time", "math", "physics", "money", "text", "units", "build", "kitchen", "health", "everyday", "auto", "garden", "study", "code", "random", "games"]);
const ICONS = new Set(["copy", "calc", "clock", "text", "ruler", "heart", "code", "dice", "wallet", "home", "cup", "book", "car", "leaf", "compass", "flask", "game"]);

function blank() { return { tools: [], categories: [] }; }
function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return { tools: Array.isArray(raw.tools) ? raw.tools : [], categories: Array.isArray(raw.categories) ? raw.categories : [] };
  } catch (e) { return blank(); }
}
let db = load();
let saveTimer = 0;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = 0;
    try { fs.writeFileSync(FILE, JSON.stringify(db)); } catch (e) { console.error("save: " + e.message); }
  }, 200);
}

function clip(v, n) { return String(v == null ? "" : v).replace(/\u0000/g, "").slice(0, n); }
function normNick(v) {
  return clip(v, 40).trim().replace(/\s+/g, " ");
}
function newId(prefix) {
  return prefix + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
}
function sameNick(mod, req) {
  return String(mod || "").toLowerCase() === String(req || "").trim().toLowerCase();
}

function validKey(k) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !RESERVED.has(k); }

function normFields(arr) {
  if (!Array.isArray(arr)) return null;
  if (arr.length > 12) return null;
  const out = [];
  const seen = {};
  for (const f of arr) {
    const k = clip(f && f.k, 40).trim();
    if (!validKey(k) || seen[k]) return null;
    seen[k] = 1;
    out.push({ k: k, label: clip(f.label, 60).trim() || k, def: clip(f.def, 60), type: f.type === "text" ? "text" : "number" });
  }
  return out;
}

function normTool(raw, nick, author) {
  if (!raw || typeof raw !== "object") return { error: "пустой инструмент" };
  const title = clip(raw.title, 80).trim();
  const desc = clip(raw.desc, 400).trim();
  if (title.length < 2) return { error: "название — минимум 2 символа" };
  if (!desc) return { error: "нет описания" };
  const cat = CAT_IDS.has(raw.cat) ? raw.cat : "everyday";
  const kind = raw.kind === "formula" ? "formula" : "code";
  const fields = normFields(raw.fields || []);
  if (!fields) return { error: "поля: ключ латиницей/цифрами, без повторов, не больше 12" };
  const code = clip(raw.code, 20000).trim();
  if (!code) return { error: "нет кода" };
  try { new Function("v", "N", "M", "Math", code); } catch (e) { return { error: "ошибка в коде: " + e.message }; }
  return {
    tool: {
      id: raw.serverId && /^[a-z0-9_-]{6,40}$/i.test(raw.serverId) ? raw.serverId : newId("t-"),
      type: "tool",
      title: title, desc: desc, cat: cat, kind: kind, fields: fields, code: code,
      formula: kind === "formula" ? clip(raw.formula, 2000) : "",
      unit: clip(raw.unit, 40),
      digits: Math.max(0, Math.min(6, parseInt(raw.digits, 10) || 0)),
      rowsText: clip(raw.rowsText, 2000),
      hint: clip(raw.hint, 300),
      nickname: nick, author: clip(author || nick, 40)
    }
  };
}

function publicTool(t) {
  return {
    id: t.id, type: "tool", title: t.title, desc: t.desc, cat: t.cat, kind: t.kind,
    nickname: t.nickname, createdAt: t.createdAt, downloads: t.downloads || 0
  };
}
function publicCategory(c) {
  return {
    id: c.id, type: "category", name: c.name, icon: c.icon, note: c.note,
    nickname: c.nickname, createdAt: c.createdAt, downloads: c.downloads || 0, toolCount: c.tools.length
  };
}
function fullTool(t) {
  return Object.assign({}, publicTool(t), {
    fields: t.fields, code: t.code, formula: t.formula, unit: t.unit, digits: t.digits,
    rowsText: t.rowsText, hint: t.hint, author: t.author
  });
}
function fullCategory(c) {
  return Object.assign({}, publicCategory(c), { tools: c.tools });
}

function json(res, obj, status) {
  const body = JSON.stringify(obj);
  res.writeHead(status || 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Catalog-Token",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on("data", function (c) {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("слишком большой запрос")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", function () { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

async function handle(req, res) {
  const u = new URL(req.url, "http://localhost");
  const p = u.pathname;
  const m = (req.method || "GET").toUpperCase();
  if (m === "OPTIONS") return json(res, { ok: true }, 204);

  if (m === "GET" && (p === "/api/health" || p === "/health")) {
    return json(res, { ok: true, tools: db.tools.length, categories: db.categories.length });
  }

  if (m === "GET" && (p === "/api/catalog" || p === "/catalog")) {
    const nick = (u.searchParams.get("nick") || "").trim().toLowerCase();
    const f = function (x) { return !nick || String(x.nickname || "").toLowerCase() === nick; };
    return json(res, {
      ok: true,
      tools: db.tools.filter(f).map(publicTool).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); }),
      categories: db.categories.filter(f).map(publicCategory).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); })
    });
  }

  if (m === "GET" && (p === "/api/user" || p === "/user")) {
    const nick = (u.searchParams.get("nick") || "").trim().toLowerCase();
    if (!nick) return json(res, { ok: false, error: "нужен ник" }, 400);
    const f = function (x) { return String(x.nickname || "").toLowerCase() === nick; };
    return json(res, { ok: true, tools: db.tools.filter(f).map(publicTool), categories: db.categories.filter(f).map(publicCategory) });
  }

  let mm = p.match(/^\/api\/user\/(.+)$/) || p.match(/^\/user\/(.+)$/);
  if (m === "GET" && mm) {
    const nick = decodeURIComponent(mm[1]).trim().toLowerCase();
    const f = function (x) { return String(x.nickname || "").toLowerCase() === nick; };
    return json(res, {
      ok: true, nickname: nick,
      tools: db.tools.filter(f).map(publicTool),
      categories: db.categories.filter(f).map(publicCategory)
    });
  }

  mm = p.match(/^\/api\/catalog\/([^/]+)\/download$/);
  if (m === "POST" && mm) {
    const id = decodeURIComponent(mm[1]);
    const t = db.tools.find(function (x) { return x.id === id; });
    if (t) { t.downloads = (t.downloads || 0) + 1; save(); return json(res, { ok: true, downloads: t.downloads }); }
    const c = db.categories.find(function (x) { return x.id === id; });
    if (c) { c.downloads = (c.downloads || 0) + 1; save(); return json(res, { ok: true, downloads: c.downloads }); }
    return json(res, { ok: false, error: "не найдено" }, 404);
  }

  mm = p.match(/^\/api\/catalog\/([^/]+)$/) || p.match(/^\/catalog\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]);
    const t = db.tools.find(function (x) { return x.id === id; });
    const c = db.categories.find(function (x) { return x.id === id; });
    if (m === "GET") {
      if (t) return json(res, { ok: true, item: fullTool(t) });
      if (c) return json(res, { ok: true, item: fullCategory(c) });
      return json(res, { ok: false, error: "не найдено" }, 404);
    }
    if (m === "DELETE") {
      const token = req.headers["x-catalog-token"] || "";
      const nick = u.searchParams.get("nick") || "";
      const byToken = process.env.CATALOG_TOKEN && token === process.env.CATALOG_TOKEN;
      if (t) {
        if (!byToken && !sameNick(t.nickname, nick)) return json(res, { ok: false, error: "удалять может только автор (или укажите свой ник)" }, 403);
        db.tools = db.tools.filter(function (x) { return x.id !== id; });
        save(); return json(res, { ok: true });
      }
      if (c) {
        if (!byToken && !sameNick(c.nickname, nick)) return json(res, { ok: false, error: "удалять может только автор" }, 403);
        db.categories = db.categories.filter(function (x) { return x.id !== id; });
        save(); return json(res, { ok: true });
      }
      return json(res, { ok: false, error: "не найдено" }, 404);
    }
  }

  if (m === "POST" && (p === "/api/tools" || p === "/api/catalog" || p === "/tools" || p === "/catalog")) {
    let data;
    try { data = JSON.parse(await readBody(req)); } catch (e) { return json(res, { ok: false, error: "не JSON или слишком большой запрос" }, 400); }
    if (!data || typeof data !== "object") return json(res, { ok: false, error: "пустой запрос" }, 400);
    const nick = normNick(data.nickname || data.nick);
    if (nick.length < 2) return json(res, { ok: false, error: "нужен ник (минимум 2 символа)" }, 400);
    if (/[<>]/.test(nick)) return json(res, { ok: false, error: "ник не должен содержать < и >" }, 400);

    if (data.kind === "category" && Array.isArray(data.tools)) {
      const name = clip(data.name, 40).trim();
      if (name.length < 2) return json(res, { ok: false, error: "название категории — минимум 2 символа" }, 400);
      const rawTools = data.tools.slice(0, 100);
      if (!rawTools.length) return json(res, { ok: false, error: "в категории нет инструментов" }, 400);
      const packed = [];
      for (let i = 0; i < rawTools.length; i++) {
        const r = normTool(rawTools[i], nick, data.author);
        if (r.error) return json(res, { ok: false, error: "инструмент " + (i + 1) + ": " + r.error }, 400);
        const src = rawTools[i];
        packed.push({
          title: r.tool.title, desc: r.tool.desc, cat: r.tool.cat, kind: r.tool.kind,
          fields: r.tool.fields, code: r.tool.code, formula: r.tool.formula, unit: r.tool.unit,
          digits: r.tool.digits, rowsText: r.tool.rowsText, hint: r.tool.hint,
          author: clip(src.author || nick, 40)
        });
      }
      const cat = {
        id: newId("c-"), type: "category", name: name, icon: ICONS.has(data.icon) ? data.icon : "copy",
        note: clip(data.note, 300), nickname: nick, createdAt: new Date().toISOString(),
        downloads: 0, tools: packed
      };
      if (db.categories.some(function (x) { return x.name.toLowerCase() === name.toLowerCase(); })) {
        return json(res, { ok: false, error: "категория с таким названием уже есть в каталоге" }, 409);
      }
      db.categories.unshift(cat);
      save();
      return json(res, { ok: true, item: publicCategory(cat) }, 201);
    }

    const r = normTool(data, nick, data.author);
    if (r.error) return json(res, { ok: false, error: r.error }, 400);
    const tool = r.tool;
    if (db.tools.some(function (x) { return x.id === tool.id; })) {
      return json(res, { ok: false, error: "инструмент с таким id уже есть" }, 409);
    }
    if (db.tools.some(function (x) { return x.title.toLowerCase() === tool.title.toLowerCase() && x.nickname === nick; })) {
      return json(res, { ok: false, error: "у вас уже есть инструмент с таким названием" }, 409);
    }
    tool.createdAt = new Date().toISOString();
    tool.downloads = 0;
    db.tools.unshift(tool);
    save();
    return json(res, { ok: true, item: publicTool(tool) }, 201);
  }

  if (m === "GET" || m === "HEAD") {
    let rel = decodeURIComponent(p === "/" ? "/instruments.html" : p);
    if (rel === "/instruments") rel = "/instruments.html";
    const file = path.resolve(__dirname, "." + rel);
    if (!file.startsWith(path.resolve(__dirname) + path.sep)) return json(res, { ok: false, error: "нельзя" }, 403);
    fs.readFile(file, function (err, data) {
      if (err) { json(res, { ok: false, error: "файл не найден" }, 404); return; }
      const ext = path.extname(file).toLowerCase();
      const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" }[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-cache" });
      res.end(m === "HEAD" ? undefined : data);
    });
    return;
  }

  return json(res, { ok: false, error: "нет такого пути" }, 404);
}

const server = http.createServer(function (req, res) {
  handle(req, res).catch(function (e) {
    console.error(e);
    try { json(res, { ok: false, error: e.message || "ошибка сервера" }, 500); } catch (x) { }
  });
});

server.listen(PORT, function () {
  console.log("каталог: http://localhost:" + PORT + "/api/catalog");
  console.log("файл данных: " + FILE);
});
