// Live availability & seat-count fetcher for official tour ticketing platforms.
// Uses standard public HTTP GET requests only (never bypasses WAF, CAPTCHA, or Queue-it).

import { TOUR_CITIES } from '../data/tour-dates.js';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8',
};

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes automatic refresh window
const cityCache = new Map();
const inFlight = new Map();
const cityById = new Map(TOUR_CITIES.map((c) => [c.id, c]));
let allSyncInFlight = null;

async function fetchWithTimeout(url, opts = {}, timeoutMs = 9500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: { ...HEADERS, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtml(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&euro;/gi, '€')
    .replace(/&ordf;/gi, 'ª')
    .replace(/&ordm;/gi, 'º')
    .replace(/&aacute;/gi, 'á')
    .replace(/&atilde;/gi, 'ã')
    .replace(/&eacute;/gi, 'é')
    .replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&uacute;/gi, 'ú')
    .replace(/&ccedil;/gi, 'ç')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseEuroValue(str) {
  const m = String(str || '').match(/(\d+(?:[.,]\d{1,2})?)/);
  return m ? Number(m[1].replace(',', '.')) : null;
}

function formatPriceRange(prices, currency = '€') {
  const nums = prices.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
  if (!nums.length) return null;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const fmt = (v) =>
    currency === '€'
      ? `${v.toFixed(2).replace('.', ',')}€`
      : currency === 'CHF'
        ? `${v.toFixed(0)} CHF`
        : `${currency}${v.toFixed(2)}`;
  return min === max ? fmt(min) : `${fmt(min)} – ${fmt(max)}`;
}

// ============================================================================
// 1. BOL (bol.pt & tagv.bol.pt) — Exact live chair count per sector!
// ============================================================================

async function fetchBolSession(session, city) {
  const baseUrl = new URL(session.url);
  const origin = baseUrl.origin;
  const claimedUrls = new Set(
    (city?.sessions || []).filter((s) => s.id !== session.id).map((s) => s.url.replace(/\/$/, ''))
  );

  let sectoresUrl = null;
  let eventHtml = null;

  if (/\/Sectores/i.test(baseUrl.pathname)) {
    sectoresUrl = session.url;
  } else {
    const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    eventHtml = await res.text();

    // Extract event numeric ID from URL (e.g. /Comprar/Bilhetes/184755-...)
    const idMatch = baseUrl.pathname.match(/\/Bilhetes\/(\d+)/i);
    const eventId = idMatch ? idMatch[1] : null;
    const findSectoresLink = (html) => {
      const matches = [...html.matchAll(/href="(\/Comprar\/Bilhetes\/(\d+)\/(\d+)\/Sectores)"/gi)];
      const filtered = matches.filter((m) => {
        if (eventId && m[2] !== eventId) return false;
        const full = `${origin}${m[1]}`.replace(/\/$/, '');
        return !claimedUrls.has(full);
      });
      return filtered[0] || null;
    };

    let matched = findSectoresLink(eventHtml);

    // Some BOL cover pages (e.g., Europarque) link to /Sessoes before /Sectores
    if (!matched) {
      const sessoesMatch = eventHtml.match(/href="(\/Comprar\/Bilhetes\/[^"]*\/Sessoes)"/i);
      if (sessoesMatch) {
        const sessRes = await fetchWithTimeout(`${origin}${sessoesMatch[1]}`, { redirect: 'follow' });
        if (sessRes.ok) {
          const sessHtml = await sessRes.text();
          matched = findSectoresLink(sessHtml);
        }
      }
    }

    if (matched) {
      sectoresUrl = `${origin}${matched[1]}`;
    } else {
      const isSoldOut =
        session.status === 'soldout' ||
        (/schema\.org\/SoldOut|esgotado/i.test(eventHtml) && !/schema\.org\/InStock/i.test(eventHtml));
      return {
        sessionId: session.id,
        live: true,
        status: isSoldOut ? 'soldout' : session.status,
        seatsCount: isSoldOut ? 0 : null,
        seatsExact: isSoldOut,
        zones: [],
        priceRange: null,
        note: isSoldOut ? 'Sessão esgotada na BOL.' : 'Sem planta de setores aberta online.',
      };
    }
  }

  const secRes = await fetchWithTimeout(sectoresUrl, { redirect: 'follow' });
  if (!secRes.ok) throw new Error(`HTTP ${secRes.status}`);
  const secHtml = await secRes.text();

  // Check if BOL redirected off /Sectores (e.g. homepage for closed/sold-out events) or shows sold-out copy
  if (
    !/\/Sectores/i.test(secRes.url || '') ||
    /sess[aã]o\s+esgotada|n[aã]o\s+existem\s+lugares\s+dispon/i.test(secHtml)
  ) {
    return {
      sessionId: session.id,
      live: true,
      status: 'soldout',
      seatsCount: 0,
      seatsExact: true,
      zones: [],
      priceRange: null,
      note: 'Sessão esgotada na BOL.',
    };
  }

  // Extract sector map areas -> exact /Lugares URLs, names, and prices
  const areaLinks = new Map();
  for (const m of secHtml.matchAll(/<area\b([^>]+)>/gi)) {
    const attrs = m[1];
    const hrefM = attrs.match(/href="([^"]*\/Lugares[^"]*)"/i);
    const titleM = attrs.match(/title="([^"]+)"/i);
    const dataSecM = attrs.match(/data-sector="([^"]+)"/i);
    if (!hrefM) continue;
    const fullHref = hrefM[1].startsWith('http') ? hrefM[1] : `${origin}${hrefM[1]}`;
    let priceStr = null;
    if (dataSecM) {
      const pMatch = decodeHtml(dataSecM[1]).match(/(\d+[.,]\d{2}\s*€)/);
      if (pMatch) priceStr = pMatch[1].replace(/\s+/g, '');
    }
    areaLinks.set(fullHref, {
      name: decodeHtml(titleM ? titleM[1] : 'Setor'),
      price: priceStr,
      url: fullHref,
    });
  }

  // Parse sector table rows (covers both numbered-seat venues and general-admission venues like Bruxelas)
  const tableRows = [];
  const firstTable = secHtml.match(/<table[^>]*>([\s\S]*?)<\/table>/i);
  if (firstTable && /sector|p\.\s*un|livres|€/i.test(firstTable[1])) {
    for (const tr of firstTable[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => decodeHtml(c[1]));
      if (cells.length >= 3) {
        // Typical BOL table columns: [swatch, Sector, P. Un., Livres]
        const sectorName = cells[cells.length - 3];
        const priceText = cells[cells.length - 2];
        const availText = cells[cells.length - 1];
        if (!sectorName || /^sector$/i.test(sectorName)) continue;
        const cleanPrice = /€/.test(priceText) ? priceText : null;
        const linkM = tr[1].match(/href="([^"]*\/(?:Lugares|Quantidades)[^"]*)"/i);
        tableRows.push({
          name: sectorName,
          price: cleanPrice,
          availText,
          href: linkM ? (linkM[1].startsWith('http') ? linkM[1] : `${origin}${linkM[1]}`) : null,
        });
      }
    }
  }

  // If numbered-seat /Lugares pages exist, fetch all in parallel to count exact free chairs!
  const lugaresTargets = Array.from(areaLinks.values());
  for (const row of tableRows) {
    if (row.href && /\/Lugares/i.test(row.href) && !areaLinks.has(row.href)) {
      lugaresTargets.push({ name: row.name, price: row.price, url: row.href });
    }
  }

  const allPrices = [];
  for (const row of tableRows) {
    const pv = parseEuroValue(row.price);
    if (pv) allPrices.push(pv);
  }
  for (const lt of lugaresTargets) {
    const pv = parseEuroValue(lt.price);
    if (pv) allPrices.push(pv);
  }

  if (lugaresTargets.length > 0) {
    const sectorResults = await Promise.all(
      lugaresTargets.slice(0, 10).map(async (target) => {
        try {
          const lr = await fetchWithTimeout(target.url, { redirect: 'follow' }, 8000);
          if (!lr.ok) return { ...target, seats: null, occupied: null };
          const lHtml = await lr.text();
          // Real seats on BOL are <a id="BOL_..." class=" lugar livre">; legend items are <span class="lugar livre">
          const freeCount = (lHtml.match(/<a\b[^>]*class="[^"]*\blugar\s+livre\b[^"]*"/gi) || []).length;
          const occCount = (lHtml.match(/<a\b[^>]*class="[^"]*\blugar\s+ocupado\b[^"]*"/gi) || []).length;
          // Also check prices from seat title attributes if missing
          let price = target.price;
          if (!price) {
            const pM = lHtml.match(/title="[^"]*-\s*Livre\s*-\s*(\d+[.,]\d{2}€)"/i);
            if (pM) price = pM[1];
          }
          const pv = parseEuroValue(price);
          if (pv) allPrices.push(pv);
          return {
            name: target.name,
            price: price || null,
            seats: freeCount,
            occupied: occCount,
            seatsExact: true,
            status: freeCount > 0 ? 'available' : 'soldout',
          };
        } catch {
          return { name: target.name, price: target.price || null, seats: null, seatsExact: false, status: 'available' };
        }
      })
    );

    const counted = sectorResults.filter((z) => typeof z.seats === 'number');
    const totalFree = counted.reduce((sum, z) => sum + z.seats, 0);
    const totalOcc = counted.reduce((sum, z) => sum + (z.occupied || 0), 0);
    const exactAll = counted.length === sectorResults.length;

    return {
      sessionId: session.id,
      live: true,
      status: totalFree > 0 ? 'available' : 'soldout',
      seatsCount: exactAll ? totalFree : null,
      seatsMin: !exactAll && totalFree > 0 ? totalFree : null,
      seatsExact: exactAll,
      totalCapacity: exactAll && totalFree + totalOcc > 0 ? totalFree + totalOcc : null,
      priceRange: formatPriceRange(allPrices, '€'),
      zones: sectorResults.map(({ name, price, seats, seatsExact, status }) => ({
        name,
        price,
        seats,
        seatsExact,
        status,
      })),
      note: null,
    };
  }

  // Non-numbered sectors (e.g., Bruxelas general admission with Livre/Esgotado in table)
  if (tableRows.length > 0) {
    const zones = tableRows.map((row) => {
      const numericSeats = row.availText.match(/^\d+$/);
      const isFree = /livre|dispon/i.test(row.availText) || (numericSeats && Number(numericSeats[0]) > 0);
      return {
        name: row.name,
        price: row.price || null,
        seats: numericSeats ? Number(numericSeats[0]) : null,
        seatsExact: Boolean(numericSeats),
        status: isFree ? 'available' : 'soldout',
      };
    });
    const anyAvail = zones.some((z) => z.status === 'available');
    const allNumeric = zones.every((z) => typeof z.seats === 'number');
    const totalFree = allNumeric ? zones.reduce((s, z) => s + z.seats, 0) : null;
    return {
      sessionId: session.id,
      live: true,
      status: anyAvail ? 'available' : 'soldout',
      seatsCount: anyAvail ? totalFree : 0,
      seatsExact: allNumeric || !anyAvail,
      priceRange: formatPriceRange(allPrices, '€'),
      zones,
      note: anyAvail && !allNumeric ? 'Lugares disponíveis por setor (sem marcação individual na planta).' : null,
    };
  }

  return {
    sessionId: session.id,
    live: true,
    status: 'soldout',
    seatsCount: 0,
    seatsExact: true,
    priceRange: formatPriceRange(allPrices, '€'),
    zones: [],
    note: 'Sem lugares livres disponíveis na BOL.',
  };
}

// ============================================================================
// 2. TICKETLINE (ticketline.pt) — Exact <p class="available_seats"> per zone!
// ============================================================================

async function fetchTicketlineSafe(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetchWithTimeout(current, { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) break;
      if (/queue-it\.net/i.test(loc)) {
        return { queueActive: true, finalUrl: loc };
      }
      current = new URL(loc, current).toString();
      continue;
    }
    return { queueActive: false, status: res.status, finalUrl: current, html: await res.text() };
  }
  return { queueActive: false, status: 0, html: '' };
}

async function fetchTicketlineSession(session, city) {
  // Normalize to /pt/ path when direct /evento/ is used
  const normalizedUrl = session.url.replace('ticketline.pt/evento/', 'ticketline.pt/pt/evento/');
  const first = await fetchTicketlineSafe(normalizedUrl);

  if (first.queueActive) {
    return {
      sessionId: session.id,
      live: true,
      status: session.status,
      seatsCount: null,
      seatsExact: false,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }

  if (!first.html) {
    return {
      sessionId: session.id,
      live: false,
      status: session.status,
      seatsCount: null,
      seatsExact: false,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }

  let sessHtml = first.html;

  // If event cover page (not yet a /sessao/ page), locate the first session link and fetch it
  if (!/id="venueZonesList"/i.test(sessHtml)) {
    const sessLinks = [...new Set(sessHtml.match(/(?:\/pt\/evento\/[^"'\s<>]+\/)?sessao\/[0-9_]+/g) || [])];
    if (sessLinks.length > 0) {
      const origin = new URL(first.finalUrl).origin;
      const basePath = new URL(first.finalUrl).pathname.replace(/\/$/, '');
      const rel = sessLinks[0];
      const targetUrl = rel.startsWith('/') ? `${origin}${rel}` : `${origin}${basePath}/${rel}`;
      const second = await fetchTicketlineSafe(targetUrl);
      if (second.queueActive) {
        return {
          sessionId: session.id,
          live: true,
          status: session.status,
          seatsCount: null,
          seatsExact: false,
          priceRange: city?.fallbackPrice || null,
          zones: [],
          note: null,
        };
      }
      if (second.html) sessHtml = second.html;
    }
  }

  const ulMatch = sessHtml.match(/<ul[^>]*id="venueZonesList"[^>]*>([\s\S]*?)<\/ul>/i);
  if (!ulMatch) {
    const isSoldOut = /esgotad/i.test(sessHtml) && !/comprar/i.test(sessHtml);
    return {
      sessionId: session.id,
      live: true,
      status: isSoldOut ? 'soldout' : session.status,
      seatsCount: isSoldOut ? 0 : null,
      seatsExact: isSoldOut,
      zones: [],
      priceRange: null,
      note: isSoldOut ? 'Sessão esgotada na Ticketline.' : 'Consultar disponibilidade na Ticketline.',
    };
  }

  const zones = [];
  const prices = [];
  const lis = [...ulMatch[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)];

  for (const li of lis) {
    const block = li[1];
    if (/title="lugares disponíveis"/i.test(block)) continue; // Header row

    const seatsM = block.match(/<p[^>]*class="[^"]*available_seats[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    if (!seatsM) continue;
    const rawSeats = decodeHtml(seatsM[1]);
    const seatsNum = /^\d+$/.test(rawSeats) ? Number(rawSeats) : 0;

    // Extract zone name from title/name paragraph or clean text before first dash
    const nameM =
      block.match(/<p[^>]*class="[^"]*(?:zone_name|name)[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ||
      block.match(/<span[^>]*class="[^"]*zone[^"]*"[^>]*>([\s\S]*?)<\/span>/i);

    let zoneName = nameM ? decodeHtml(nameM[1]) : '';
    if (!zoneName) {
      const plain = decodeHtml(block).replace(/^Sem disponibilidade\s*/i, '');
      zoneName = plain.split(/\s+-\s+|\s+\d+,\d{2}€/)[0].trim();
    }

    const priceMatch = decodeHtml(block).match(/(\d+,\d{2}€)/);
    const priceStr = priceMatch ? priceMatch[1] : null;
    const pv = parseEuroValue(priceStr);
    if (pv) prices.push(pv);

    if (zoneName) {
      zones.push({
        name: zoneName,
        price: priceStr,
        seats: seatsNum,
        seatsExact: true,
        status: seatsNum > 0 ? 'available' : 'soldout',
      });
    }
  }

  const totalFree = zones.reduce((sum, z) => sum + (z.seats || 0), 0);
  const openZones = zones.filter((z) => z.seats > 0);

  return {
    sessionId: session.id,
    live: true,
    status: totalFree > 0 ? 'available' : 'soldout',
    seatsCount: totalFree,
    seatsExact: true,
    priceRange: formatPriceRange(prices, '€'),
    zones: openZones.length > 0 ? openZones : zones.slice(0, 4),
    note: null,
  };
}

// ============================================================================
// 3. 3CKET (3cket.com) — Live stock & prices per zone from __NUXT_DATA__!
// ============================================================================

function parseNuxtData(html) {
  const m = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  const arr = JSON.parse(m[1]);
  const cache = new Map();
  function resolve(idx, depth = 0) {
    if (depth > 14 || typeof idx !== 'number' || idx < 0 || idx >= arr.length) return idx;
    if (cache.has(idx)) return cache.get(idx);
    const val = arr[idx];
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) {
      if (['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef'].includes(val[0])) {
        return resolve(val[1], depth + 1);
      }
      const out = [];
      cache.set(idx, out);
      for (const item of val) out.push(resolve(item, depth + 1));
      return out;
    }
    const obj = {};
    cache.set(idx, obj);
    for (const [k, v] of Object.entries(val)) obj[k] = resolve(v, depth + 1);
    return obj;
  }
  return resolve(0);
}

function collect3cketTickets(obj, map = new Map()) {
  if (!obj || typeof obj !== 'object') return map;
  if (Array.isArray(obj)) {
    for (const item of obj) collect3cketTickets(item, map);
    return map;
  }
  if (typeof obj.id === 'string' && typeof obj.name === 'string' && 'stock' in obj && 'status' in obj && obj.price) {
    if (!map.has(obj.id)) {
      map.set(obj.id, {
        id: obj.id,
        name: obj.name,
        stock: Number(obj.stock ?? 0),
        maxPerOrder: Number(obj.max_per_order ?? 15),
        status: obj.status,
        sellable: Boolean(obj.sellable),
        amount: Number(obj.price?.original_price?.amount ?? 0),
        currency: obj.price?.original_price?.currency || 'EUR',
      });
    }
  }
  for (const val of Object.values(obj)) collect3cketTickets(val, map);
  return map;
}

async function fetch3cketSession(session) {
  const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const nuxt = parseNuxtData(html);
  const tickets = nuxt ? Array.from(collect3cketTickets(nuxt).values()) : [];

  if (!tickets.length) {
    const isSoldOut = /SoldOut|esgotado/i.test(html) && !/InStock/i.test(html);
    return {
      sessionId: session.id,
      live: true,
      status: isSoldOut ? 'soldout' : session.status,
      seatsCount: isSoldOut ? 0 : null,
      seatsExact: isSoldOut,
      zones: [],
      priceRange: null,
      note: isSoldOut ? 'Sessão esgotada na 3cket.' : null,
    };
  }

  const prices = [];
  let hasCappedTier = false;
  let totalStock = 0;

  const zones = tickets.map((t) => {
    if (t.amount > 0) prices.push(t.amount);
    const isAvail = t.status === 'available' && t.sellable && t.stock > 0;
    const isCapped = isAvail && t.maxPerOrder >= 10 && t.stock >= t.maxPerOrder;
    if (isCapped) hasCappedTier = true;
    if (isAvail) totalStock += t.stock;
    return {
      name: t.name,
      price: t.amount > 0 ? `${t.amount.toFixed(2).replace('.', ',')}€` : null,
      seats: isAvail ? t.stock : 0,
      seatsExact: !isCapped,
      status: isAvail ? 'available' : 'soldout',
    };
  });

  const anyAvail = zones.some((z) => z.status === 'available');

  return {
    sessionId: session.id,
    live: true,
    status: anyAvail ? 'available' : 'soldout',
    seatsCount: !anyAvail ? 0 : hasCappedTier ? null : totalStock,
    seatsMin: anyAvail && hasCappedTier ? totalStock : null,
    seatsExact: !anyAvail || !hasCappedTier,
    priceRange: formatPriceRange(prices, '€'),
    zones,
    note: anyAvail && hasCappedTier ? 'A 3cket mostra stock exato abaixo de 15 lugares por zona.' : null,
  };
}

// ============================================================================
// 4. OTHER VENUES (Teatro J.L. Silva, Ticketino, Leicester Sq, Lux, Lara)
// ============================================================================

async function fetchTeatroJlsSession(session) {
  const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const prices = [...html.matchAll(/"price":(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  return {
    sessionId: session.id,
    live: true,
    status: session.status,
    seatsCount: session.status === 'soldout' ? 0 : null,
    seatsExact: session.status === 'soldout',
    priceRange: formatPriceRange(prices, '€'),
    zones: [],
    note:
      session.status === 'soldout'
        ? 'Sessão esgotada no Teatro José Lúcio da Silva.'
        : 'Lugares individuais disponíveis diretamente no mapa do teatro.',
  };
}

async function fetchTicketinoSession(session) {
  const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const inStock = /schema\.org\/InStock/i.test(html);
  const soldOut = /schema\.org\/SoldOut/i.test(html);
  const prices = [...html.matchAll(/(\d+(?:[.,]\d+)?)\s*CHF|CHF\s*(\d+(?:[.,]\d+)?)/gi)]
    .map((m) => parseEuroValue(m[1] || m[2]))
    .filter((v) => v && v > 5 && v < 250);
  return {
    sessionId: session.id,
    live: true,
    status: soldOut && !inStock ? 'soldout' : 'available',
    seatsCount: soldOut && !inStock ? 0 : null,
    seatsExact: soldOut && !inStock,
    priceRange: formatPriceRange(prices, 'CHF'),
    zones: [],
    note: inStock ? 'Bilhetes em stock na Ticketino (sem número exato público).' : null,
  };
}

async function fetchGenericSession(session, city) {
  try {
    const res = await fetchWithTimeout(session.url, { redirect: 'follow' }, 7000);
    if (res.status === 403 || res.status === 429) {
      return {
        sessionId: session.id,
        live: true,
        status: session.status,
        seatsCount: null,
        seatsExact: false,
        priceRange: city?.fallbackPrice || null,
        zones: [],
        note: null,
      };
    }
    const html = await res.text();
    const soldOut = /schema\.org\/SoldOut|\bsold\s*out\b/i.test(html) && !/schema\.org\/InStock/i.test(html);
    return {
      sessionId: session.id,
      live: true,
      status: soldOut ? 'soldout' : session.status,
      seatsCount: soldOut || session.status === 'soldout' ? 0 : null,
      seatsExact: soldOut || session.status === 'soldout',
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  } catch {
    return {
      sessionId: session.id,
      live: false,
      status: session.status,
      seatsCount: null,
      seatsExact: false,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }
}

async function fetchSessionAvailability(session, city) {
  const host = new URL(session.url).hostname.toLowerCase();
  try {
    let result;
    if (host.includes('bol.pt')) result = await fetchBolSession(session, city);
    else if (host.includes('ticketline.pt')) result = await fetchTicketlineSession(session, city);
    else if (host.includes('3cket.com')) result = await fetch3cketSession(session);
    else if (host.includes('teatrojlsilva.pt')) result = await fetchTeatroJlsSession(session);
    else if (host.includes('ticketino.com')) result = await fetchTicketinoSession(session);
    else result = await fetchGenericSession(session, city);

    if (!result.priceRange && city?.fallbackPrice) {
      result.priceRange = city.fallbackPrice;
    }
    return result;
  } catch {
    return {
      sessionId: session.id,
      live: false,
      status: session.status,
      seatsCount: null,
      seatsExact: false,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }
}

export async function getCityLiveAvailability(cityId, { force = false } = {}) {
  const city = cityById.get(cityId);
  if (!city) return null;

  const now = Date.now();
  const cached = cityCache.get(cityId);
  if (!force && cached && now - cached.timestamp < CACHE_TTL_MS) {
    return { ...cached.payload, fromCache: true };
  }

  if (!force && inFlight.has(cityId)) {
    return inFlight.get(cityId);
  }

  const job = (async () => {
    const uniqueKeys = new Map();
    const results = await Promise.all(
      city.sessions.map(async (session) => {
        const dedupKey = `${session.url}::${session.status}`;
        if (uniqueKeys.has(dedupKey)) {
          const shared = await uniqueKeys.get(dedupKey);
          return { ...shared, sessionId: session.id };
        }
        const p = fetchSessionAvailability(session, city);
        uniqueKeys.set(dedupKey, p);
        return p;
      })
    );

    const payload = {
      cityId: city.id,
      checkedAt: new Date().toISOString(),
      sessions: results,
    };

    cityCache.set(cityId, { timestamp: Date.now(), payload });
    return { ...payload, fromCache: false };
  })();

  inFlight.set(cityId, job);
  try {
    return await job;
  } finally {
    inFlight.delete(cityId);
  }
}

// Polite batched refresh of all cities (used by 5-minute background auto-sync)
export async function refreshAllLiveAvailability({ force = false } = {}) {
  if (allSyncInFlight) return allSyncInFlight;

  allSyncInFlight = (async () => {
    const ids = TOUR_CITIES.map((c) => c.id);
    const BATCH_SIZE = 5;
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const slice = ids.slice(i, i + BATCH_SIZE);
      await Promise.all(slice.map((id) => getCityLiveAvailability(id, { force }).catch(() => null)));
    }
    return getCachedAvailabilitySnapshot();
  })();

  try {
    return await allSyncInFlight;
  } finally {
    allSyncInFlight = null;
  }
}

export function getCachedAvailabilitySnapshot() {
  const cities = {};
  for (const [id, entry] of cityCache.entries()) {
    cities[id] = entry.payload;
  }
  return {
    checkedAt: new Date().toISOString(),
    ttlMs: CACHE_TTL_MS,
    cities,
  };
}
