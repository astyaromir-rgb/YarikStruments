// Каталог своих инструментов YarikStruments на Cloudflare Workers + KV.
// Файл: catalog-worker.js. Привяжите KV-пространство к воркеру как CATALOG.
// wrangler.toml:
//   name = "yarikstrum-catalog"
//   main = "catalog-worker.js"
//   kv_namespaces = [{ binding = "CATALOG", id = "..." }]
// Адрес для сайта: https://yarikstrum-catalog.<ваш-поддомен>.workers.dev/api
// Храним в KV один ключ catalog:index (индекс) и catalog:item:<id> (полные записи).
// Тот же API, что у catalog-server.js.

const CAT_IDS = new Set(["new", "time", "math", "physics", "money", "text", "units", "build", "kitchen", "health", "everyday", "auto", "garden", "study", "code", "random", "games"]);
const ICONS = new Set(["copy", "calc", "clock", "text", "ruler", "heart", "code", "dice", "wallet", "home", "cup", "book", "car", "leaf", "compass", "flask", "game"]);
const RESERVED = new Set(["v", "N", "M", "Math", "sqrt", "abs", "round", "floor", "ceil", "min", "max", "pow", "sin", "cos", "tan", "asin", "acos", "atan", "log", "ln", "log10", "exp", "PI", "E", "isFinite", "isNaN", "parseFloat", "parseInt", "Number", "String", "Boolean", "Array", "Object", "JSON", "rows", "__f", "__big"]);

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.CATALOG_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Catalog-Token",
    "Access-Control-Max-Age": "86400"
  };
}
function json(env, obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, cors(env))
  });
}
function clip(v, n) { return String(v == null ? "" : v).replace(/\u0000/g, "").slice(0, n); }
function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function validKey(k) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !RESERVED.has(k); }
function normFields(arr) {
  if (!Array.isArray(arr) || arr.length > 12) return null;
  const out = [], seen = {};
  for (const f of arr) {
    const k = clip(f && f.k, 40).trim();
    if (!validKey(k) || seen[k]) return null;
    seen[k] = 1;
    out.push({ k: k, label: clip(f.label, 60).trim() || k, def: clip(f.def, 60), type: f.type === "text" ? "text" : "number" });
  }
  return out;
}
function normTool(raw, nick) {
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
  return { tool: {
    id: uid("t-"), type: "tool", title: title, desc: desc, cat: cat, kind: kind,
    fields: fields, code: code, formula: kind === "formula" ? clip(raw.formula, 2000) : "",
    unit: clip(raw.unit, 40), digits: Math.max(0, Math.min(6, parseInt(raw.digits, 10) || 0)),
    rowsText: clip(raw.rowsText, 2000), hint: clip(raw.hint, 300),
    nickname: nick, author: clip(raw.author || nick, 40)
  } };
}

async function getIndex(env) {
  const raw = await env.CATALOG.get("catalog:index", "json");
  return Array.isArray(raw) ? raw : [];
}
async function setIndex(env, ids) {
  await env.CATALOG.put("catalog:index", JSON.stringify(ids.slice(0, 2000)));
}
async function getAll(env) {
  const ids = await getIndex(env);
  const items = [];
  for (const id of ids) {
    const item = await env.CATALOG.get("catalog:item:" + id, "json");
    if (item) items.push(item);
  }
  return items;
}
function publicItem(t) {
  if (t.type === "category") {
    return { id: t.id, type: "category", name: t.name, icon: t.icon, note: t.note, nickname: t.nickname, createdAt: t.createdAt, downloads: t.downloads || 0, toolCount: (t.tools || []).length };
  }
  return { id: t.id, type: "tool", title: t.title, desc: t.desc, cat: t.cat, kind: t.kind, nickname: t.nickname, createdAt: t.createdAt, downloads: t.downloads || 0 };
}
function fullItem(t) {
  if (t.type === "category") return Object.assign({}, publicItem(t), { tools: t.tools || [] });
  return Object.assign({}, publicItem(t), { fields: t.fields, code: t.code, formula: t.formula, unit: t.unit, digits: t.digits, rowsText: t.rowsText, hint: t.hint, author: t.author });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env) });
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;

    if (m === "GET" && (p === "/api/health" || p === "/health")) {
      const items = await getAll(env);
      return json(env, { ok: true, tools: items.filter(function (x) { return x.type === "tool"; }).length, categories: items.filter(function (x) { return x.type === "category"; }).length });
    }

    if (m === "GET" && (p === "/api/catalog" || p === "/catalog" || p === "/api/user" || /^\/api\/user\//.test(p))) {
      let nick = (url.searchParams.get("nick") || "").trim().toLowerCase();
      if (/^\/api\/user\//.test(p)) nick = decodeURIComponent(p.split("/").pop() || "").trim().toLowerCase();
      const items = (await getAll(env)).filter(function (x) { return !nick || String(x.nickname || "").toLowerCase() === nick; });
      const pub = items.map(publicItem).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
      return json(env, { ok: true, tools: pub.filter(function (x) { return x.type === "tool"; }), categories: pub.filter(function (x) { return x.type === "category"; }) });
    }

    let mm = p.match(/^\/api\/catalog\/([^/]+)\/download$/);
    if (m === "POST" && mm) {
      const id = decodeURIComponent(mm[1]);
      const item = await env.CATALOG.get("catalog:item:" + id, "json");
      if (!item) return json(env, { ok: false, error: "не найдено" }, 404);
      item.downloads = (item.downloads || 0) + 1;
      await env.CATALOG.put("catalog:item:" + id, JSON.stringify(item));
      return json(env, { ok: true, downloads: item.downloads });
    }

    mm = p.match(/^\/api\/catalog\/([^/]+)$/) || p.match(/^\/catalog\/([^/]+)$/);
    if (mm) {
      const id = decodeURIComponent(mm[1]);
      const item = await env.CATALOG.get("catalog:item:" + id, "json");
      if (m === "GET") {
        if (!item) return json(env, { ok: false, error: "не найдено" }, 404);
        return json(env, { ok: true, item: fullItem(item) });
      }
      if (m === "DELETE") {
        if (!item) return json(env, { ok: false, error: "не найдено" }, 404);
        const token = request.headers.get("x-catalog-token") || "";
        const byToken = env.CATALOG_TOKEN && token === env.CATALOG_TOKEN;
        const nick = (url.searchParams.get("nick") || "").trim().toLowerCase();
        if (!byToken && String(item.nickname || "").toLowerCase() !== nick) return json(env, { ok: false, error: "удалять может только автор" }, 403);
        await env.CATALOG.delete("catalog:item:" + id);
        const ids = (await getIndex(env)).filter(function (x) { return x !== id; });
        await setIndex(env, ids);
        return json(env, { ok: true });
      }
    }

    if (m === "POST" && (p === "/api/tools" || p === "/api/catalog" || p === "/tools" || p === "/catalog")) {
      const cl = +(request.headers.get("content-length") || 0);
      if (cl > 256 * 1024) return json(env, { ok: false, error: "слишком большой запрос" }, 413);
      let data;
      try { data = await request.json(); } catch (e) { return json(env, { ok: false, error: "не JSON" }, 400); }
      const nick = clip(data.nickname || data.nick, 40).trim().replace(/\s+/g, " ");
      if (nick.length < 2) return json(env, { ok: false, error: "нужен ник (минимум 2 символа)" }, 400);
      if (/[<>]/.test(nick)) return json(env, { ok: false, error: "ник не должен содержать < и >" }, 400);

      let record;
      if (data.kind === "category" && Array.isArray(data.tools)) {
        const name = clip(data.name, 40).trim();
        if (name.length < 2) return json(env, { ok: false, error: "название категории — минимум 2 символа" }, 400);
        const rawTools = data.tools.slice(0, 100);
        if (!rawTools.length) return json(env, { ok: false, error: "в категории нет инструментов" }, 400);
        const packed = [];
        for (let i = 0; i < rawTools.length; i++) {
          const r = normTool(rawTools[i], nick);
          if (r.error) return json(env, { ok: false, error: "инструмент " + (i + 1) + ": " + r.error }, 400);
          const t = r.tool;
          packed.push({ title: t.title, desc: t.desc, cat: t.cat, kind: t.kind, fields: t.fields, code: t.code, formula: t.formula, unit: t.unit, digits: t.digits, rowsText: t.rowsText, hint: t.hint, author: clip(rawTools[i].author || nick, 40) });
        }
        record = { id: uid("c-"), type: "category", name: name, icon: ICONS.has(data.icon) ? data.icon : "copy", note: clip(data.note, 300), nickname: nick, createdAt: new Date().toISOString(), downloads: 0, tools: packed };
      } else {
        const r = normTool(data, nick);
        if (r.error) return json(env, { ok: false, error: r.error }, 400);
        record = r.tool;
        record.createdAt = new Date().toISOString();
        record.downloads = 0;
      }
      const items = await getAll(env);
      if (record.type === "category" && items.some(function (x) { return x.type === "category" && x.name.toLowerCase() === record.name.toLowerCase(); })) {
        return json(env, { ok: false, error: "категория с таким названием уже есть в каталоге" }, 409);
      }
      if (record.type === "tool" && items.some(function (x) { return x.type === "tool" && x.title.toLowerCase() === record.title.toLowerCase() && x.nickname === nick; })) {
        return json(env, { ok: false, error: "у вас уже есть инструмент с таким названием" }, 409);
      }
      await env.CATALOG.put("catalog:item:" + record.id, JSON.stringify(record));
      const ids = await getIndex(env);
      ids.unshift(record.id);
      await setIndex(env, ids);
      return json(env, { ok: true, item: publicItem(record) }, 201);
    }

    return json(env, { ok: false, error: "нет такого пути" }, 404);
  }
};
