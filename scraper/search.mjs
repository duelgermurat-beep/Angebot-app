#!/usr/bin/env node
// Angebotsalarm – sucht in Supermarkt-Prospekten nach Produkten aus config.json
// und meldet neue Treffer per ntfy.
//
//   node scraper/search.mjs            normale Suche (max. einmal pro Tag)
//   node scraper/search.mjs --force    auch suchen, wenn heute schon gesucht wurde
//   node scraper/search.mjs --debug    rohe Antworten ins Log schreiben, nichts speichern/melden
//   node scraper/search.mjs --dry      suchen und speichern, aber keine Benachrichtigung
//   node scraper/search.mjs --q "Pepsi Zero"   nur dieses Produkt suchen (impliziert --debug)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'config.json');
const DATA = join(ROOT, 'data', 'offers.json');

const args = process.argv.slice(2);
const qIdx = args.indexOf('--q');
const ONLY_QUERY = qIdx >= 0 ? args[qIdx + 1] : null;
const DEBUG = args.includes('--debug') || !!ONLY_QUERY;
const FORCE = args.includes('--force') || DEBUG;
const DRY = args.includes('--dry') || DEBUG;

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const log = (...a) => console.log(...a);
const dbg = (...a) => { if (DEBUG) console.log('[debug]', ...a); };
const short = (v, n = 3000) => { const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2); return s.length > n ? s.slice(0, n) + `… (${s.length} Zeichen)` : s; };

// ---------- Datum (Europe/Berlin) ----------
function heute() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(new Date()); // YYYY-MM-DD
}
function toDay(v) {
  if (!v) return null;
  const d = new Date(v);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(d);
}

// ---------- Textabgleich ----------
export function norm(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
const words = (s) => norm(s).split(' ').filter(Boolean);

// Tippfehler-tolerant: Abstand (Levenshtein) zwischen zwei Wörtern
function abstand(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 99;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // vertauschte Nachbarbuchstaben ("Pespi") zählen als ein Fehler
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
// erlaubte Fehler: kurze Wörter (bis 2 Zeichen) exakt, ab 3 Zeichen 1 Fehler, ab 7 Zeichen 2 Fehler
const toleranz = (w) => (w.length >= 7 ? 2 : w.length >= 3 ? 1 : 0);
// Tippfehler nur, wenn der erste Buchstabe stimmt (sonst wäre z. B. Fanta = Santa)
// ohne = Wörter, die nicht als Tippfehler-Ziel zählen (die anderen Wörter der Eingabe: "coca" darf nicht "cola" sein)
const aehnlich = (w, menge, ohne = new Set()) => menge.has(w) || [...menge].some((x) => !ohne.has(x) && x[0] === w[0] && abstand(w, x) <= toleranz(w));

// Wörter eines Textes plus zusammengezogene Nachbarpaare ("red bull" -> auch "redbull")
function wortMenge(text) {
  const w = words(text);
  const set = new Set(w);
  for (let i = 0; i < w.length - 1; i++) set.add(w[i] + w[i + 1]);
  return set;
}

// Suche nach Marke, aber fehlertolerant: Jedes Wort der Eingabe muss (ungefähr) vorkommen,
// das erste Wort (die Marke) in Marke oder Produktname – nicht nur in der Beschreibung.
// Zusammengeschrieben/getrennt ist egal ("Redbull" = "Red Bull", "Coca Cola" = "Coca-Cola").
export function passt(query, offer) {
  const q = words(query);
  if (!q.length) return false;
  const kopf = wortMenge(`${offer.marke} ${offer.produkt}`);
  const alles = new Set([...kopf, ...wortMenge(offer.beschreibung)]);
  const qJoined = q.join('');
  const andere = (w) => new Set(q.filter((x) => x !== w));
  // ganze Eingabe zusammengeschrieben passt zu einem Wort(-paar) im Kopf, z. B. "redbull"
  if (aehnlich(qJoined, kopf)) return true;
  // erstes Wort = Marke; falls die Marke aus zwei Wörtern besteht, auch die ersten beiden zusammen
  const markeOk = aehnlich(q[0], kopf, andere(q[0])) || (q.length > 1 && aehnlich(q[0] + q[1], kopf));
  if (!markeOk) return false;
  return q.every((w, i) => aehnlich(w, alles, andere(w)) || (i < q.length - 1 && aehnlich(w + q[i + 1], alles)) || (i > 0 && aehnlich(q[i - 1] + w, alles)));
}

// Gängige Namen der Märkte, wie sie in den Prospekten heißen
const MARKT_ALIAS = {
  edeka: ['edeka', 'ecenter', 'eaktiv', 'eneukauf', 'edekacenter'],
  netto: ['netto', 'nettomarkendiscount'],
  aldisued: ['aldisued', 'aldisud'],
  rewe: ['rewe', 'rewecenter'],
};

function marktErlaubt(markt, maerkte) {
  if (!maerkte?.length) return true;
  const m = norm(markt).replace(/ /g, '');
  return maerkte.some((x) => {
    const n = norm(x).replace(/ /g, '');
    if (!n) return false;
    const namen = MARKT_ALIAS[n] || [n];
    return namen.some((a) => m.includes(a) || a.includes(m));
  });
}

// ---------- HTTP ----------
async function http(url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        ...opts,
        headers: { 'user-agent': UA, 'accept-language': 'de-DE,de;q=0.9', ...(opts.headers || {}) },
        signal: AbortSignal.timeout(30000),
      });
      if (res.status >= 500 || res.status === 429) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

// ---------- Quelle 1: marktguru ----------
const MG_API = 'https://api.marktguru.de/api/v1';
let mgKeys = null;

function findKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return null;
  if (typeof obj.apiKey === 'string' && typeof obj.clientKey === 'string') return { apiKey: obj.apiKey, clientKey: obj.clientKey };
  for (const v of Object.values(obj)) {
    const k = findKeys(v, depth + 1);
    if (k) return k;
  }
  return null;
}

async function marktguruKeys() {
  if (mgKeys) return mgKeys;
  const res = await http('https://www.marktguru.de/');
  const html = await res.text();
  dbg(`marktguru Startseite: HTTP ${res.status}, ${html.length} Zeichen`);
  const scripts = [...html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  dbg(`JSON-Scripts gefunden: ${scripts.length}`);
  for (const s of scripts) {
    try {
      const k = findKeys(JSON.parse(s));
      if (k) { mgKeys = k; break; }
    } catch { /* weiter */ }
  }
  if (!mgKeys) {
    // Notfalls direkt im HTML suchen
    const a = html.match(/"apiKey"\s*:\s*"([^"]+)"/);
    const c = html.match(/"clientKey"\s*:\s*"([^"]+)"/);
    if (a && c) mgKeys = { apiKey: a[1], clientKey: c[1] };
  }
  if (!mgKeys) {
    dbg('HTML-Anfang:', short(html, 1500));
    throw new Error('marktguru: apiKey/clientKey nicht auf der Startseite gefunden');
  }
  dbg('Schlüssel gefunden (gekürzt):', mgKeys.apiKey.slice(0, 6) + '…', mgKeys.clientKey.slice(0, 6) + '…');
  return mgKeys;
}

const first = (...v) => v.find((x) => x !== undefined && x !== null && x !== '');

// Gebinde erkennen: Stückzahl aus marktguru (quantity) oder aus dem Text ("6 x 0,33 l", "20x0,5l", "6er")
const zahl = (t) => Number(String(t).replace(',', '.'));
export function gebinde(text, anzahl, inhalt, einheit) {
  let n = Number(anzahl) > 1 ? Number(anzahl) : null;
  let v = Number(inhalt) > 0 ? Number(inhalt) : null;
  let e = einheit || null;
  const t = String(text || '');
  if (!n) {
    const m = t.match(/(\d{1,2})\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*-?\s*(ml|cl|liter|l|kg|g)\b/i);
    if (m) {
      n = Number(m[1]);
      v = zahl(m[2]); e = m[3].toLowerCase().replace('liter', 'l');
      if (e === 'ml') { v /= 1000; e = 'l'; } else if (e === 'cl') { v /= 100; e = 'l'; } else if (e === 'g') { v /= 1000; e = 'kg'; }
    } else {
      const k = t.match(/\b(\d{1,2})er[\s-]*(?:pack|packung|träger|kiste|tray|karton)?\b/i);
      if (k && Number(k[1]) > 1) n = Number(k[1]);
    }
  }
  if (!n || n < 2 || n > 48) return null;
  // Gewichtsware (z. B. "je 100 g") ist kein Gebinde
  if (e && /^(kg|g)$/i.test(e) && !/[x×]/.test(t)) return null;
  return { anzahl: n, inhalt: v, einheit: e };
}
const fmtInhalt = (v, e) => (v == null ? '' : e === 'l' && v < 1 ? `${String(+(v).toFixed(3)).replace('.', ',')} l` : `${String(+(v).toFixed(3)).replace('.', ',')} ${e || ''}`.trim());
function mitGebinde(o, g) {
  if (!g || o.preis == null) return { ...o, stueckzahl: null, stueckPreis: null, gebinde: null };
  return { ...o, stueckzahl: g.anzahl, stueckPreis: Math.round((o.preis / g.anzahl) * 100) / 100, gebinde: `${g.anzahl} × ${fmtInhalt(g.inhalt, g.einheit)}`.replace(/ × $/, 'er-Pack') };
}

// Märkte derselben Kette einheitlich benennen (E center → EDEKA, Netto Marken-Discount → Netto)
export function marktName(m) {
  const n = norm(m).replace(/ /g, '');
  if (/^(edeka|ecenter|eaktiv|eneukauf|ediska|nahundgut)/.test(n)) return 'EDEKA';
  if (/^netto/.test(n) && !/^nettocity/.test(n)) return 'Netto';
  return m;
}

function mitMarke(marke, name) {
  if (!marke) return name;
  return norm(name).includes(norm(marke)) ? name : `${marke} ${name}`.trim();
}

function mgOffer(o) {
  const adv = Array.isArray(o.advertisers) ? o.advertisers[0] : o.advertiser;
  const val = Array.isArray(o.validityDates) ? o.validityDates[0] : o.validity || {};
  const id = o.id;
  return mitGebinde({
    id: `mg-${id}`,
    quelle: 'marktguru',
    marke: first(o.brand?.name, ''),
    produkt: mitMarke(o.brand?.name, first(o.product?.name, o.title, o.name, '')),
    beschreibung: first(o.description, ''),
    preis: typeof o.price === 'number' ? o.price : o.price ? Number(o.price) : null,
    alterPreis: first(o.oldPrice, o.regularPrice, null),
    grundpreis: o.referencePrice ? `${Number(o.referencePrice).toFixed(2).replace('.', ',')} €/${o.unit?.shortName || o.unit?.name || 'Einheit'}` : null,
    markt: marktName(first(adv?.name, adv?.uniqueName, '')),
    marktSlug: adv?.uniqueName || null,
    marktId: adv?.id || null,
    flightId: o.leafletFlightId ?? null,
    von: toDay(first(val?.from, o.validFrom)),
    bis: toDay(first(val?.to, o.validTo)),
    bild: id ? `https://mg2de.b-cdn.net/api/v1/offers/${id}/images/default/0/large.jpg` : null,
    // Link zum Prospekt (Blätterkatalog); ohne Prospekt-ID zur Angebotsseite
    // wird später auf den passenden Prospekt gesetzt (prospektLinks)
    link: adv?.uniqueName ? `https://www.marktguru.de/rp/${adv.uniqueName}-prospekte` : 'https://www.marktguru.de/prospekte',
  }, gebinde(o.description, o.quantity, o.volume, o.unit?.shortName));
}

async function marktguruSuche(query, plz) {
  const { apiKey, clientKey } = await marktguruKeys();
  const url = `${MG_API}/offers/search?as=web&limit=300&offset=0&q=${encodeURIComponent(query)}&zipCode=${encodeURIComponent(plz)}`;
  const res = await http(url, {
    headers: { 'x-apikey': apiKey, 'x-clientkey': clientKey, accept: 'application/json', origin: 'https://www.marktguru.de', referer: 'https://www.marktguru.de/' },
  });
  const text = await res.text();
  dbg(`marktguru Suche "${query}": HTTP ${res.status}, ${text.length} Zeichen`);
  if (!res.ok) { dbg(short(text, 1000)); throw new Error(`marktguru: HTTP ${res.status}`); }
  const data = JSON.parse(text);
  const list = first(data.results, data.offers, data.items, Array.isArray(data) ? data : null) || [];
  dbg(`Antwort-Schlüssel: ${Object.keys(data).join(', ')} | Ergebnisse: ${list.length} | totalResults: ${data.totalResults}`);
  if (DEBUG && list[0]) {
    dbg('Felder des 1. Ergebnisses:', Object.keys(list[0]).join(', '));
    dbg('1. Ergebnis roh:', short(list[0], 4000));
  }
  if (DEBUG) for (const o of list) dbg(`roh: ${o.advertisers?.[0]?.name} | ${o.brand?.name} ${o.product?.name} | ${o.price} € | qty=${o.quantity} vol=${o.volume} unit=${o.unit?.shortName} ref=${o.referencePrice} | ${String(o.description || '').slice(0, 160)}`);
  return list.map(mgOffer);
}


// Prospekt zum Angebot finden: Die Prospektseite des Marktes (/rp/<markt>-prospekte) listet
// die aktuellen Prospekte mit Zeitraum. Genommen wird der, dessen Zeitraum zum Angebot passt.
const prospektCache = new Map();
async function prospekteVon(slug) {
  if (prospektCache.has(slug)) return prospektCache.get(slug);
  let liste = [];
  try {
    const r = await http(`https://www.marktguru.de/rp/${slug}-prospekte`);
    const h = await r.text();
    // Jeder Prospekt ist ein <li> in der "leaflet-list": Bild-URL enthält die Prospekt-Nummer, dazu "Gültig: TT.MM. - TT.MM."
    for (const li of h.split(/<li class="/).slice(1)) {
      const idm = li.match(/\/leaflets\/(\d+)\/images/);
      const dm = li.match(/Gültig:<\/dt>\s*<dd>\s*(\d{1,2})\.(\d{1,2})\.\s*-\s*(\d{1,2})\.(\d{1,2})\./);
      if (!idm || !dm) continue;
      if (!li.includes(`href="/rp/${slug}-prospekte"`)) continue; // nur Prospekte dieses Marktes
      liste.push({ id: idm[1], von: [dm[2], dm[1]], bis: [dm[4], dm[3]], text: `${dm[1]}.${dm[2]}.-${dm[3]}.${dm[4]}.`, abgelaufen: /^expired/.test(li) });
    }
    dbg(`Prospekte ${slug}: ${liste.length ? liste.map((x) => `${x.id} (${x.text})`).join(', ') : 'keine gefunden'}`);
  } catch (e) { dbg(`Prospekte ${slug}: ${e.message}`); }
  prospektCache.set(slug, liste);
  return liste;
}
const mmtt = (iso) => (iso ? iso.slice(5) : null); // "2026-12-07" -> "12-07"
// Prospekt-Details aus der API: enthält alle Angebote mit Seitennummer (pageIndex)
const leafletCache = new Map();
async function angebotsSeiten(leafletId) {
  if (leafletCache.has(leafletId)) return leafletCache.get(leafletId);
  const seiten = new Map();
  try {
    const { apiKey, clientKey } = await marktguruKeys();
    const r = await http(`${MG_API}/leaflets/${leafletId}?as=web`, { headers: { 'x-apikey': apiKey, 'x-clientkey': clientKey, accept: 'application/json' } });
    if (r.ok) {
      const t = await r.text();
      for (const m of t.matchAll(/"id":"offers\/(\d+)"[^{}]*?(?:\{[^{}]*\}[^{}]*?)?"pageIndex":(\d+)/g)) seiten.set(m[1], Number(m[2]));
    }
  } catch (e) { dbg(`Prospekt ${leafletId}: ${e.message}`); }
  leafletCache.set(leafletId, seiten);
  return seiten;
}

// Alle Prospekte für die PLZ (regional richtig): Prospekt-Nummer, Markt, Zeitraum
const flightCache = new Map();
async function prospekteFuerPlz(plz) {
  if (flightCache.has(plz)) return flightCache.get(plz);
  const liste = [];
  try {
    const { apiKey, clientKey } = await marktguruKeys();
    for (let offset = 0; offset < 500; offset += 100) {
      const r = await http(`${MG_API}/leafletflights?as=web&zipCode=${plz}&limit=100&offset=${offset}`, { headers: { 'x-apikey': apiKey, 'x-clientkey': clientKey, accept: 'application/json' } });
      if (!r.ok) break;
      const j = await r.json();
      for (const f of j.results || []) liste.push({ name: f.advertiser?.name, flightId: f.id, markt: f.advertiser?.id, id: String(f.mainLeafletId), von: toDay(f.validFrom), bis: toDay(f.validTo) });
      if (!j.results?.length || offset + 100 >= (j.totalResults || 0)) break;
    }
    dbg(`Prospekte für PLZ ${plz}: ${liste.length} – Märkte: ${[...new Set(liste.map((f) => f.name))].sort().join(', ')}`);
  } catch (e) { dbg(`Prospekte für PLZ: ${e.message}`); }
  flightCache.set(plz, liste);
  return liste;
}

async function prospektLinks(angebote, plz) {
  const regional = await prospekteFuerPlz(plz);
  for (const o of angebote) {
    if (o.quelle !== 'marktguru' || !o.marktSlug) continue;
    const liste = await prospekteVon(o.marktSlug);
    const key = (p) => `${p[0].padStart(2, '0')}-${p[1].padStart(2, '0')}`;
    // passender Zeitraum (Monat-Tag-Vergleich; Jahreswechsel: dann gilt der erste Prospekt)
    const tage = (p) => { const v = new Date(`2000-${key(p.von)}`), b = new Date(`2000-${key(p.bis)}`); return (b - v) / 864e5; };
    const deckt = (p) => key(p.von) <= mmtt(o.von) && key(p.bis) >= mmtt(o.bis);
    const ueberlappt = (p) => key(p.bis) >= mmtt(o.von) && key(p.von) <= mmtt(o.bis);
    // kürzester passender Zeitraum gewinnt (Wochenprospekt vor Monatsprospekt), nicht abgelaufene zuerst
    const sortiert = [...liste].sort((x, y) => (x.abgelaufen - y.abgelaufen) || (tage(x) - tage(y)));
    const passt = sortiert.find(deckt) || sortiert.find((p) => ueberlappt(p) && !p.abgelaufen);
    if (passt) o.link = `https://www.marktguru.de/leaflets/${passt.id}/page/0`;
    // Prospekt suchen, der genau dieses Angebot enthält, und direkt dessen Seite öffnen
    const offerId = o.id.replace('mg-', '');
    const regionalPassend = regional.filter((f) => f.markt === o.marktId && f.bis >= o.von && f.von <= o.bis);
    regionalPassend.sort((x, y) => (y.flightId === o.flightId) - (x.flightId === o.flightId));
    if (regionalPassend[0]) o.link = `https://www.marktguru.de/leaflets/${regionalPassend[0].id}/page/0`;
    const kandidaten = [...new Set([...regionalPassend.map((f) => f.id), ...sortiert.filter(ueberlappt).map((p) => p.id)])].slice(0, 15);
    for (const id of kandidaten) {
      const p = { id };
      const seiten = await angebotsSeiten(p.id);
      if (seiten.has(offerId)) {
        o.link = `https://www.marktguru.de/leaflets/${p.id}/page/${seiten.get(offerId)}`;
        o.prospektSeite = seiten.get(offerId) + 1;
        break;
      }
    }
  }
}

// ---------- Quelle 2: kaufda (Ersatz) ----------
async function plzKoordinaten(plz) {
  const res = await http(`https://nominatim.openstreetmap.org/search?postalcode=${plz}&country=de&format=json&limit=1`, { headers: { 'user-agent': 'angebotsalarm/1.0 (github actions)' } });
  const j = await res.json();
  if (!j[0]) throw new Error('PLZ nicht gefunden');
  return { lat: Number(j[0].lat), lng: Number(j[0].lon) };
}

// Durchläuft beliebiges JSON und sammelt Objekte, die wie ein Angebot aussehen.
function sammleAngebote(obj, out = [], depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 25) return out;
  if (Array.isArray(obj)) { for (const x of obj) sammleAngebote(x, out, depth + 1); return out; }
  const hatPreis = ['price', 'prices', 'deal', 'deals'].some((k) => k in obj);
  const hatName = ['name', 'title', 'productName', 'products'].some((k) => k in obj);
  const hatZeit = ['validFrom', 'validUntil', 'validityDates', 'validity', 'publishedFrom', 'endDate'].some((k) => k in obj);
  if (hatPreis && hatName && hatZeit) out.push(obj);
  for (const v of Object.values(obj)) sammleAngebote(v, out, depth + 1);
  return out;
}

function kdOffer(o) {
  const deal = Array.isArray(o.deals) ? o.deals[0] : o.deal || {};
  const prod = Array.isArray(o.products) ? o.products[0] : o.product || {};
  const preis = first(deal?.min, deal?.price, o.price?.amount, typeof o.price === 'number' ? o.price : undefined, o.prices?.[0]?.price);
  const id = first(o.id, o.contentId, o.offerId);
  return mitGebinde({
    id: `kd-${id}`,
    quelle: 'kaufda',
    marke: first(o.brand?.name, prod?.brandName, prod?.brand?.name, typeof o.brand === 'string' ? o.brand : undefined, ''),
    produkt: first(o.name, o.title, prod?.name, o.productName, ''),
    beschreibung: first(o.description, ''),
    preis: preis != null ? Number(preis) : null,
    alterPreis: first(deal?.max, o.oldPrice, null),
    grundpreis: null,
    markt: first(o.publisher?.name, o.retailer?.name, o.publisherName, o.retailerName, ''),
    von: toDay(first(o.validFrom, o.validity?.from, o.publishedFrom)),
    bis: toDay(first(o.validUntil, o.validity?.to, o.endDate)),
    bild: first(o.image?.url, o.imageUrl, o.image, prod?.image?.url, null),
    link: first(o.url, o.deepLink, o.brochureUrl, 'https://www.kaufda.de/'),
  }, gebinde(`${o.description || ''} ${o.name || o.title || ''}`));
}

async function kaufdaSuche(query, plz) {
  const { lat, lng } = await plzKoordinaten(plz);
  const urls = [
    `https://www.kaufda.de/webapp/search?query=${encodeURIComponent(query)}&lat=${lat}&lng=${lng}`,
    `https://www.kaufda.de/Angebote/${encodeURIComponent(query.replace(/\s+/g, '-'))}`,
  ];
  for (const url of urls) {
    try {
      const res = await http(url, { headers: { cookie: `location=${lat},${lng}` } });
      const html = await res.text();
      const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      dbg(`kaufda ${url}: HTTP ${res.status}, ${html.length} Zeichen, __NEXT_DATA__: ${!!m}`);
      if (!m) continue;
      const data = JSON.parse(m[1]);
      dbg('kaufda pageProps-Schlüssel:', Object.keys(data?.props?.pageProps || {}).join(', '));
      const roh = sammleAngebote(data);
      dbg(`kaufda angebotsähnliche Objekte: ${roh.length}`);
      if (DEBUG && roh[0]) dbg('kaufda 1. Objekt roh:', short(roh[0], 3000));
      if (roh.length) return roh.map(kdOffer);
    } catch (e) {
      dbg(`kaufda ${url}: ${e.message}`);
    }
  }
  throw new Error('kaufda: keine Angebote auslesbar');
}

// ---------- ntfy ----------
const euro = (n) => (n == null ? '?' : `${Number(n).toFixed(2).replace('.', ',')} €`);
const preisText = (o) => (o.stueckPreis != null ? `${euro(o.preis)} (${o.gebinde}, ${euro(o.stueckPreis)}/Stück)` : euro(o.preis));
const datum = (d) => (d ? d.split('-').reverse().join('.') : '?');

async function ntfy(topic, payload) {
  const res = await http('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ topic, ...payload }),
  }, 2);
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

async function melde(topic, neue, pagesUrl) {
  if (!topic) { log('Kein ntfyTopic in config.json – keine Benachrichtigung.'); return; }
  if (neue.length <= 5) {
    for (const o of neue) {
      const r = await ntfy(topic, {
        title: `${o.produkt || o.suchbegriff} für ${o.stueckPreis != null ? euro(o.stueckPreis) + '/Stück' : euro(o.preis)} bei ${o.markt}`,
        message: `${o.stueckPreis != null ? preisText(o) + '\n' : ''}${o.marke ? o.marke + ' – ' : ''}${o.beschreibung ? o.beschreibung.slice(0, 200) + '\n' : ''}Gültig ${datum(o.von)} bis ${datum(o.bis)}`,
        click: o.link,
        ...(o.bild ? { attach: o.bild } : {}),
        tags: ['shopping_cart'],
      });
      log(`ntfy gesendet: ${r.id} – ${o.produkt} @ ${o.markt}`);
    }
  } else {
    const r = await ntfy(topic, {
      title: `${neue.length} neue Angebote gefunden`,
      message: neue.slice(0, 15).map((o) => `• ${o.produkt} ${preisText(o)} – ${o.markt} (bis ${datum(o.bis)})`).join('\n'),
      ...(pagesUrl ? { click: pagesUrl } : {}),
      tags: ['shopping_cart'],
    });
    log(`ntfy Sammelmeldung gesendet: ${r.id}`);
  }
}

// ---------- Hauptablauf ----------
// Debug: kaufda.de erkunden (Aufruf mit --q "kaufda:<Begriff>")
async function kaufdaErkunden(begriff, plz) {
  const { lat, lng } = await plzKoordinaten(plz);
  const loc = { city: 'Dillingen a.d.Donau', cityDisplayName: 'Dillingen a.d.Donau', countryCode: 'DE', lat, lng, zip: plz };
  const ck = 'location=' + encodeURIComponent(JSON.stringify(loc));
  const hol = async (u) => {
    const r = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'de-DE', cookie: ck }, signal: AbortSignal.timeout(20000), redirect: 'manual' });
    const h = await r.text();
    const m = h.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    return { r, h, d: m ? JSON.parse(m[1]) : null };
  };
  const { r, h, d } = await hol(`https://www.kaufda.de/search?query=${encodeURIComponent(begriff)}`);
  const pi = d?.props?.pageProps?.pageInformation || {};
  const offers = pi.searchResults?.contents?.offers || [];
  log(`### ${r.status} Standort=${JSON.stringify(pi.location)} treffer=${offers.length}`);
  for (const o of offers) log(`  ${o.publisherName} | ${o.title} | ${o.prices?.mainPriceFormatted} | S.${o.parentContent?.page?.number} | pc=${JSON.stringify(o.parentContent).slice(0, 200)}`);
  const vm = offers.find((o) => /v-markt/i.test(o.publisherName)) || offers[0];
  if (!vm) return;
  const bid = vm.parentContent?.legacyId, cid = vm.parentContent?.id;
  // Wo taucht die Prospekt-ID im HTML auf (Linkformat)?
  for (const id of [bid, cid]) { let i = -1, n = 0; while ((i = h.indexOf(String(id), i + 1)) >= 0 && n++ < 4) log(`  ctx ${id}: …${h.slice(Math.max(0, i - 150), i + 80).replace(/\s+/g, ' ')}…`); }
  // Suche im JSON nach Gültigkeit
  const pfade = [];
  (function walk(x, p) { if (!x || typeof x !== 'object') return; for (const [k, v] of Object.entries(x)) { if (/valid/i.test(k)) pfade.push(`${p}.${k}=${JSON.stringify(v)?.slice(0, 40)}`); walk(v, `${p}.${k}`); } })(pi, 'pi');
  log('valid-Pfade: ' + pfade.slice(0, 15).join('\n  '));
  for (const u of [
    `https://www.kaufda.de/webapp/?brochureId=${bid}&page=${vm.parentContent?.page?.number}`,
    `https://www.kaufda.de/Prospekte/${bid}`,
    `https://www.kaufda.de/brochure/${cid}`,
    `https://www.kaufda.de/Lauingen/V-Markt/p-r305`,
  ]) {
    try {
      const x = await hol(u);
      const xpi = x.d?.props?.pageProps || {};
      log(`\n--- ${x.r.status} ${u} loc=${x.r.headers.get('location')} len=${x.h.length} pageProps=${Object.keys(xpi).join(',')} pi=${Object.keys(xpi.pageInformation || {}).join(',')}`);
      const t = x.h.indexOf(String(bid)); if (t >= 0) log('  hat bid: …' + x.h.slice(Math.max(0, t - 200), t + 300).replace(/\s+/g, ' '));
      const br = xpi.pageInformation?.brochures; if (br) log('  brochures: ' + short(br, 1500));
    } catch (e) { log(`--- ${u}: ${e.message}`); }
  }
}

async function main() {
  const config = JSON.parse(await readFile(CONFIG, 'utf8'));
  let state = { letzteSuche: null, aktualisiert: null, quelle: null, fehler: [], angebote: [], gemeldet: {} };
  try { state = { ...state, ...JSON.parse(await readFile(DATA, 'utf8')) }; } catch { /* erste Suche */ }

  const tag = heute();
  if (!FORCE && state.letzteSuche === tag) {
    log(`Heute (${tag}) wurde schon gesucht – übersprungen. Mit --force trotzdem suchen.`);
    return;
  }

  const plz = String(config.plz || '').trim();
  if (!/^\d{5}$/.test(plz)) throw new Error(`Ungültige PLZ in config.json: "${config.plz}"`);
  if (ONLY_QUERY?.startsWith('kaufda:')) { await kaufdaErkunden(ONLY_QUERY.slice(7), String(config.plz)); return; }
  const produkte = ONLY_QUERY ? [{ name: ONLY_QUERY, maxPreis: null }] : (config.produkte || []).filter((p) => p?.name?.trim());
  log(`Suche für PLZ ${plz}, ${produkte.length} Produkt(e), Märkte: ${config.maerkte?.length ? config.maerkte.join(', ') : 'alle'}`);

  const treffer = [];
  const fehler = [];
  const quellen = new Set();
  for (const p of produkte) {
    let roh = null;
    try {
      roh = await marktguruSuche(p.name, plz);
      // Bei Tippfehlern findet marktguru oft nichts – dann auch die einzelnen Wörter suchen
      // und erst danach fehlertolerant filtern.
      const einzel = words(p.name).filter((w) => w.length >= 3);
      if (einzel.length > 1 || !roh.some((o) => passt(p.name, o))) {
        const gesehen = new Set(roh.map((o) => o.id));
        for (const w of einzel) {
          if (w === norm(p.name)) continue;
          for (const o of await marktguruSuche(w, plz)) if (!gesehen.has(o.id)) { gesehen.add(o.id); roh.push(o); }
        }
      }
      quellen.add('marktguru');
    } catch (e) {
      fehler.push(`marktguru (${p.name}): ${e.message}`);
      log(`marktguru fehlgeschlagen für "${p.name}": ${e.message} – versuche kaufda`);
    }
    if (!roh) {
      try { roh = await kaufdaSuche(p.name, plz); quellen.add('kaufda'); } catch (e) { fehler.push(`kaufda (${p.name}): ${e.message}`); log(`kaufda fehlgeschlagen: ${e.message}`); }
    }
    if (!roh) continue;
    const gefiltert = roh.filter((o) =>
      passt(p.name, o) &&
      marktErlaubt(o.markt, config.maerkte) &&
      (p.maxPreis == null || p.maxPreis === '' || ((o.stueckPreis ?? o.preis) != null && (o.stueckPreis ?? o.preis) <= Number(p.maxPreis))) &&
      (!o.bis || o.bis >= tag));
    log(`"${p.name}": ${roh.length} Rohtreffer, ${gefiltert.length} passend`);
    if (DEBUG) {
      const verworfen = roh.filter((o) => !gefiltert.includes(o)).slice(0, 10);
      for (const o of verworfen) dbg(`  verworfen: [${o.markt}] ${o.marke} | ${o.produkt} | ${preisText(o)} | bis ${o.bis}`);
    }
    await prospektLinks(gefiltert, plz);
    for (const o of gefiltert) { log(`  ✓ [${o.markt}] ${o.marke} | ${o.produkt} | ${preisText(o)} | ${o.von} – ${o.bis} | ${o.link}`); treffer.push({ ...o, suchbegriff: p.name }); }
  }

  if (DEBUG && fehler.length) log('Fehler:', fehler);
  if (!quellen.size && produkte.length) {
    // Keine Quelle erreichbar: Bestand nicht wegwerfen, aber Fehler vermerken und Job rot werden lassen.
    if (!DRY) { state.fehler = fehler; state.aktualisiert = new Date().toISOString(); await speichern(state); }
    throw new Error('Keine Quelle lieferte Daten:\n' + fehler.join('\n'));
  }

  // Gleiches Angebot aus mehreren Treffern/Quellen nur einmal behalten
  const sig = (o) => `${norm(o.markt)}|${norm(o.produkt)}|${o.preis}|${o.bis}`;
  const eindeutig = new Map();
  for (const o of treffer) if (!eindeutig.has(o.id) && ![...eindeutig.values()].some((x) => sig(x) === sig(o))) eindeutig.set(o.id, o);
  const aktuell = [...eindeutig.values()].sort((a, b) => (a.stueckPreis ?? a.preis ?? 999) - (b.stueckPreis ?? b.preis ?? 999));

  const gemeldet = state.gemeldet || {};
  const neue = aktuell.filter((o) => !gemeldet[o.id] && !gemeldet[sig(o)]);
  log(`Gesamt: ${aktuell.length} aktuelle Treffer, davon ${neue.length} neu.`);

  if (DRY) { log('(Debug/Dry: nichts gespeichert, keine Benachrichtigung)'); return; }

  if (neue.length) {
    try {
      await melde(config.ntfyTopic, neue, process.env.PAGES_URL);
      for (const o of neue) { gemeldet[o.id] = o.bis || tag; gemeldet[sig(o)] = o.bis || tag; }
    } catch (e) {
      fehler.push(`ntfy: ${e.message}`);
      log(`ntfy fehlgeschlagen: ${e.message} – Treffer werden beim nächsten Lauf erneut gemeldet.`);
    }
  }
  // Gemeldet-Liste aufräumen: Einträge 30 Tage nach Ablauf entfernen
  const grenze = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  for (const [k, bis] of Object.entries(gemeldet)) if (bis < grenze) delete gemeldet[k];

  Object.assign(state, {
    letzteSuche: tag,
    aktualisiert: new Date().toISOString(),
    quelle: [...quellen].join(', '),
    fehler,
    angebote: aktuell,
    gemeldet,
  });
  await speichern(state);
  log('data/offers.json gespeichert.');
}

async function speichern(state) {
  await mkdir(dirname(DATA), { recursive: true });
  await writeFile(DATA, JSON.stringify(state, null, 2) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error('FEHLER:', e.message); process.exit(1); });
}
