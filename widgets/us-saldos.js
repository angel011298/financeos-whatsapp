// US · Saldo disponible — widget para Scriptable (iPhone / iPad)
// Muestra cuánto dinero te queda disponible (Efectivo + Pluxee + Débito), con las mismas cifras que US.
// El token NO va escrito aquí: la primera vez que corras el script DENTRO de la app Scriptable te lo pide
// y lo guarda en el Keychain. Toca el widget para abrir US.
//
// Cómo usarlo: pega todo esto en un script nuevo de Scriptable, córrelo una vez (▶) y pega tu token.
// Luego agrega el widget «Scriptable» a tu pantalla y elígelo. Más detalles al final.

const ENDPOINT = "https://financeos-whatsapp.onrender.com/api/widget/saldos";
const KEY = "us_widget_token";          // nombre en el Keychain
const CACHE = "us_saldos_cache.json";   // respaldo para cuando no haya internet
const ACENTO = new Color("#0abfbc");    // color de US

// ── Token (Keychain) ─────────────────────────────────────────────────────────
async function obtenerToken() {
  if (Keychain.contains(KEY)) return Keychain.get(KEY);
  if (config.runsInWidget) return null;           // en el widget no se puede pedir: hay que abrir el script
  const a = new Alert();
  a.title = "Token del widget US";
  a.message = "Pega el token que te dio US. Se guarda solo en el Keychain de Scriptable de este iPhone.";
  a.addTextField("token");
  a.addAction("Guardar");
  a.addCancelAction("Cancelar");
  if (await a.present() === -1) return null;
  const t = (a.textFieldValue(0) || "").trim();
  if (t) { Keychain.set(KEY, t); return t; }
  return null;
}

// ── Caché local (respaldo sin internet) ──────────────────────────────────────
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.cacheDirectory(), CACHE);
function guardarCache(data) { try { fm.writeString(cachePath, JSON.stringify({ data, guardado: new Date().toISOString() })); } catch (e) {} }
function leerCache() { try { if (fm.fileExists(cachePath)) return JSON.parse(fm.readString(cachePath)); } catch (e) {} return null; }

// ── Pedir los saldos al servidor ─────────────────────────────────────────────
async function pedirSaldos(token) {
  const r = new Request(ENDPOINT);
  r.method = "GET";
  r.headers = { Authorization: "Bearer " + token };
  r.timeoutInterval = 20;
  const j = await r.loadJSON();
  const code = r.response ? r.response.statusCode : 0;
  if (code !== 200) throw new Error("HTTP " + code);
  return j;
}

// ── Formato de dinero es-MX ($12,345.67) ─────────────────────────────────────
let _nf;
try { _nf = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" }); } catch (e) { _nf = null; }
function money(n) {
  n = Number(n) || 0;
  if (_nf) return _nf.format(n);
  const s = Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (n < 0 ? "-$" : "$") + s;
}
function corto(n) {   // para el círculo de pantalla de bloqueo: $4.2k
  n = Number(n) || 0;
  const a = Math.abs(n), sg = n < 0 ? "-" : "";
  if (a >= 1000000) return sg + "$" + (a / 1000000).toFixed(1).replace(/\.0$/, "") + "m";
  if (a >= 1000) return sg + "$" + (a / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return sg + "$" + Math.round(a);
}
function horaDe(iso) {
  try { const d = new Date(iso); const f = new DateFormatter(); f.locale = "es_MX"; f.dateFormat = "d MMM HH:mm"; return f.string(d); }
  catch (e) { return ""; }
}

// ── Colores (claro / oscuro). En pantalla de bloqueo se ignoran (son monocromas). ──
const BG = Color.dynamic(new Color("#ffffff"), new Color("#0e0e10"));
const FG = Color.dynamic(new Color("#0e0e10"), new Color("#ffffff"));
const SUB = Color.dynamic(new Color("#6b7280"), new Color("#9aa3af"));

// ── Construcción del widget ──────────────────────────────────────────────────
function nuevoWidget() {
  const w = new ListWidget();
  w.url = "https://financeos-whatsapp.onrender.com";          // tocar = abrir US en Safari
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000); // pide actualizar en 15 min
  return w;
}

function pintarSinDatos(w, msg, lock) {
  if (!lock) { w.backgroundColor = BG; }
  const t = w.addText(lock ? "US · sin datos" : "US");
  t.font = Font.semiboldSystemFont(lock ? 12 : 15); if (!lock) t.textColor = FG;
  w.addSpacer(4);
  const p = w.addText(msg);
  p.font = Font.systemFont(lock ? 11 : 13); if (!lock) p.textColor = SUB;
  return w;
}

function filaGrupo(w, etiqueta, valor) {
  const row = w.addStack();
  row.centerAlignContent();
  const l = row.addText(etiqueta);
  l.font = Font.systemFont(13); l.textColor = SUB;
  row.addSpacer();
  const v = row.addText(money(valor));
  v.font = Font.semiboldSystemFont(13); v.textColor = FG;
}

function barraProporcion(w, data, ancho) {
  // tres segmentos proporcionales al tamaño de cada grupo (solo valores positivos)
  const vals = [["ef", Math.max(0, data.efectivo), new Color("#22c55e")],
                ["px", Math.max(0, data.pluxee), new Color("#f97316")],
                ["db", Math.max(0, data.debito), ACENTO]];
  const suma = vals.reduce((s, x) => s + x[1], 0);
  const row = w.addStack();
  row.size = new Size(ancho, 8);
  row.cornerRadius = 4;
  if (!suma) { row.backgroundColor = SUB; return; }
  vals.forEach(([k, v, col]) => {
    if (v <= 0) return;
    const seg = row.addStack();
    seg.size = new Size(Math.max(2, Math.round(ancho * v / suma)), 8);
    seg.backgroundColor = col;
  });
}

function construir(data, stale, family) {
  const lock = family && family.indexOf("accessory") === 0;
  const w = nuevoWidget();

  // Pantalla de bloqueo (monocromo)
  if (lock) {
    if (!data) return pintarSinDatos(w, "Abre el script en Scriptable", true);
    if (family === "accessoryInline") { w.addText("Te quedan " + money(data.total)); return w; }
    if (family === "accessoryCircular") {
      w.addSpacer();
      const a = w.addStack(); a.addSpacer(); const t = a.addText(corto(data.total)); t.font = Font.boldSystemFont(15); a.addSpacer();
      const s = w.addText("disponible"); s.font = Font.systemFont(8); s.centerAlignText();
      w.addSpacer();
      return w;
    }
    // accessoryRectangular
    const t = w.addText("Te queda"); t.font = Font.systemFont(11);
    const g = w.addText(money(data.total)); g.font = Font.boldSystemFont(17);
    const d = w.addText("Ef " + money(data.efectivo) + " · Px " + money(data.pluxee) + " · Déb " + money(data.debito));
    d.font = Font.systemFont(9); d.lineLimit = 1;
    return w;
  }

  // Home Screen
  w.backgroundColor = BG;
  if (!data) return pintarSinDatos(w, "Abre este script en Scriptable y pega tu token de US.", false);

  if (family === "small") {
    const l = w.addText("Te queda"); l.font = Font.systemFont(13); l.textColor = SUB;
    w.addSpacer(2);
    const t = w.addText(money(data.total)); t.font = Font.boldSystemFont(26); t.textColor = FG; t.minimumScaleFactor = 0.5; t.lineLimit = 1;
    w.addSpacer();
    const h = w.addText((stale ? "⚠ " : "") + horaDe(data.actualizado)); h.font = Font.systemFont(10); h.textColor = SUB;
    return w;
  }

  // medium y large
  const head = w.addStack(); head.centerAlignContent();
  const marca = head.addText("US · Disponible"); marca.font = Font.semiboldSystemFont(13); marca.textColor = ACENTO;
  head.addSpacer();
  const tot = head.addText(money(data.total)); tot.font = Font.boldSystemFont(20); tot.textColor = FG; tot.minimumScaleFactor = 0.6; tot.lineLimit = 1;
  w.addSpacer(8);
  filaGrupo(w, "Efectivo", data.efectivo); w.addSpacer(4);
  filaGrupo(w, "Pluxee", data.pluxee); w.addSpacer(4);
  filaGrupo(w, "Débito", data.debito);

  if (family === "large") {
    w.addSpacer(12);
    barraProporcion(w, data, 300);
    w.addSpacer();
    const h = w.addText((stale ? "⚠ Sin conexión · " : "Actualizado ") + horaDe(data.actualizado));
    h.font = Font.systemFont(10); h.textColor = SUB;
  } else {
    w.addSpacer();
    const h = w.addText((stale ? "⚠ " : "") + horaDe(data.actualizado)); h.font = Font.systemFont(9); h.textColor = SUB;
  }
  return w;
}

// ── Principal ────────────────────────────────────────────────────────────────
const family = config.widgetFamily || "medium";
const token = await obtenerToken();
let data = null, stale = false;

if (token) {
  try { data = await pedirSaldos(token); guardarCache(data); }
  catch (e) {
    const c = leerCache();
    if (c && c.data) { data = c.data; stale = true; }   // sin internet: últimos datos guardados
  }
}

const widget = construir(data, stale, family);

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  // Al correrlo dentro de la app, muestra una vista previa según el tamaño
  if (family === "small") await widget.presentSmall();
  else if (family === "large") await widget.presentLarge();
  else if (family === "accessoryRectangular" || family === "accessoryInline" || family === "accessoryCircular") await widget.presentSmall();
  else await widget.presentMedium();
}
Script.complete();
