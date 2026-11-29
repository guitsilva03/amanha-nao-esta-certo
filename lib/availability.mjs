// modulo para consultar lugares livres e precos diretamente nas bilheteiras
// valida lugares selecionaveis reais (incluindo mapas seats.io, bol, ticketline, tjls, ticketsolve, ticketino e eventim)

import { TOUR_CITIES } from '../data/tour-dates.js';
import { querySeatsioSelectability, closeSeatsioBrowser } from './seatsio-checker.mjs';

export { closeSeatsioBrowser };

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8',
};

const CACHE_TTL_MS = 5 * 60 * 1000; // cache de 5 min para nao martelar os servidores
const cityCache = new Map();
const inFlight = new Map();
const cityById = new Map(TOUR_CITIES.map((c) => [c.id, c]));
let allSyncInFlight = null;

const PT_MONTHS = {
  janeiro: '01',
  fevereiro: '02',
  marco: '03',
  abril: '04',
  maio: '05',
  junho: '06',
  julho: '07',
  agosto: '08',
  setembro: '09',
  outubro: '10',
  novembro: '11',
  dezembro: '12',
};

async function fetchWithTimeout(url, opts = {}, timeoutMs = 10000) {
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
    .replace(/&#39;/gi, "'")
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

function formatPriceValue(val, currency = '€') {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return null;
  if (currency === '€') return `${val.toFixed(2).replace('.', ',')}€`;
  if (currency === 'CHF') return `${val.toFixed(0)} CHF`;
  if (currency === '£') return `£${val.toFixed(2).replace('.', ',')}`;
  return `${currency}${val.toFixed(2)}`;
}

function formatPriceRange(prices, currency = '€') {
  const nums = prices.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
  if (!nums.length) return null;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const minStr = formatPriceValue(min, currency);
  const maxStr = formatPriceValue(max, currency);
  return min === max ? minStr : `${minStr} – ${maxStr}`;
}

// converte datas por extenso em portugues (ex: "5 de fevereiro de 2027") para "2027-02-05"
function parsePtFullDateToIso(fullDate) {
  const normalized = String(fullDate || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const m = normalized.match(/(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/);
  if (!m) return null;
  const month = PT_MONTHS[m[2]];
  if (!month) return null;
  return `${m[3]}-${month}-${String(Number(m[1])).padStart(2, '0')}`;
}

// extrai um array ou objeto json equilibrado a partir de um indice no html
function extractBalancedJson(str, startIdx) {
  const openChar = str[startIdx];
  const closeChar = openChar === '[' ? ']' : openChar === '{' ? '}' : null;
  if (!closeChar) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return str.slice(startIdx, i + 1);
    }
  }
  return null;
}

// 1. bol (bol.pt e tagv.bol.pt) - conta cadeiras livres na planta de cada setor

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

    // sacar o id numerico do evento a partir do url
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

    // algumas paginas da bol (tipo europarque, ourem, faro) passam por /sessoes antes de /sectores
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

  // se a bol redirecionar para fora de /sectores (ex: homepage) ou indicar esgotado, assume-se esgotado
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

  // extrair as areas clicaveis da planta para ir buscar os urls /lugares de cada setor
  const areaLinks = new Map();
  const inscricaoLinks = new Map();
  for (const m of secHtml.matchAll(/<area\b([^>]+)>/gi)) {
    const attrs = m[1];
    const hrefM = attrs.match(/href="([^"]*\/(Lugares|Inscricao)[^"]*)"/i);
    const titleM = attrs.match(/title="([^"]+)"/i);
    const dataSecM = attrs.match(/data-sector="([^"]+)"/i);
    if (!hrefM) continue;
    const fullHref = hrefM[1].startsWith('http') ? hrefM[1] : `${origin}${hrefM[1]}`;
    let priceStr = null;
    if (dataSecM) {
      const pMatch = decodeHtml(dataSecM[1]).match(/(\d+[.,]\d{2}\s*€)/);
      if (pMatch) priceStr = pMatch[1].replace(/\s+/g, '');
    }
    const item = {
      name: decodeHtml(titleM ? titleM[1] : 'Setor'),
      price: priceStr,
      url: fullHref,
    };
    if (/\/Lugares/i.test(hrefM[1])) areaLinks.set(fullHref, item);
    else inscricaoLinks.set(fullHref, item);
  }

  // ler linhas da tabela de setores (serve tanto para lugares marcados como para entrada geral)
  const tableRows = [];
  const firstTable = secHtml.match(/<table[^>]*>([\s\S]*?)<\/table>/i);
  if (firstTable && /sector|p\.\s*un|livres|€/i.test(firstTable[1])) {
    for (const tr of firstTable[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => decodeHtml(c[1]));
      if (cells.length >= 3) {
        const sectorName = cells[cells.length - 3];
        const priceText = cells[cells.length - 2];
        const availText = cells[cells.length - 1];
        if (!sectorName || /^sector$/i.test(sectorName)) continue;
        const cleanPrice = /€/.test(priceText) ? priceText : null;
        const linkM =
          tr[1].match(/href="([^"]*\/(?:Lugares|Quantidades|Inscricao)[^"]*)"/i) ||
          tr[1].match(/window\.location=(?:&#39;|')([^'"]*\/(?:Lugares|Quantidades|Inscricao)[^'"]*)(?:&#39;|')/i);
        tableRows.push({
          name: sectorName,
          price: cleanPrice,
          availText,
          href: linkM ? (linkM[1].startsWith('http') ? linkM[1] : `${origin}${linkM[1]}`) : null,
        });
      }
    }
  }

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
          const lr = await fetchWithTimeout(target.url, { redirect: 'follow' }, 8500);
          if (!lr.ok) return { ...target, seats: null, normalSeats: null, occupied: null };
          const lHtml = await lr.text();
          // lugares reais na bol sao tags <a> com class lugar livre (os <span> sao so da legenda)
          const freeTags = lHtml.match(/<a\b[^>]*class="[^"]*\blugar\s+livre\b[^"]*"[^>]*>/gi) || [];
          const occCount = (lHtml.match(/<a\b[^>]*class="[^"]*\blugar\s+ocupado\b[^"]*"/gi) || []).length;
          let pmrCount = 0;
          for (const tag of freeTags) {
            if (/mobilidade-reduzida|wheelchair|p\.m\.r\./i.test(tag)) pmrCount++;
          }
          const freeCount = freeTags.length;
          const normalCount = freeCount - pmrCount;
          let price = target.price;
          if (!price) {
            const pM = lHtml.match(/title="[^"]*-\s*Livre\s*-\s*(\d+[.,]\d{2}€)"/i);
            if (pM) price = pM[1];
          }
          const pv = parseEuroValue(price);
          if (pv) allPrices.push(pv);
          const displayName =
            freeCount > 0 && normalCount === 0 && pmrCount > 0 ? `${target.name} (Mob. Reduzida)` : target.name;
          return {
            name: displayName,
            price: price || null,
            seats: freeCount,
            normalSeats: normalCount,
            occupied: occCount,
            seatsExact: true,
            status: freeCount > 0 ? 'available' : 'soldout',
          };
        } catch {
          return {
            name: target.name,
            price: target.price || null,
            seats: null,
            normalSeats: null,
            seatsExact: false,
            status: 'available',
          };
        }
      })
    );

    const counted = sectorResults.filter((z) => typeof z.seats === 'number');
    const totalFree = counted.reduce((sum, z) => sum + z.seats, 0);
    const totalNormal = counted.reduce((sum, z) => sum + (z.normalSeats ?? z.seats), 0);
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
      note:
        totalFree > 0 && exactAll && totalNormal === 0
          ? 'Apenas lugares de mobilidade reduzida disponíveis.'
          : null,
    };
  }

  // setores sem lugar marcado (ex: bruxelas usa /inscricao e tabela livre/esgotado)
  if (tableRows.length > 0) {
    const zones = await Promise.all(
      tableRows.map(async (row) => {
        const numericSeats = row.availText.match(/^\d+$/);
        let isFree = /livre|dispon/i.test(row.availText) || (numericSeats && Number(numericSeats[0]) > 0);
        // validar o seletor de quantidade na pagina /inscricao para confirmar que ha bilhetes compraveis
        if (isFree && row.href && /\/Inscricao/i.test(row.href)) {
          try {
            const ir = await fetchWithTimeout(row.href, { redirect: 'follow' }, 8000);
            if (ir.ok) {
              const iHtml = await ir.text();
              const hasQtyOption = /<option\s+value="[1-9]\d*"/i.test(iHtml);
              const redirectedOut = !/\/Inscricao/i.test(ir.url || '');
              if (redirectedOut || !hasQtyOption) isFree = false;
            }
          } catch {
            // manter estado da tabela se falhar o pedido extra
          }
        }
        return {
          name: row.name,
          price: row.price || null,
          seats: numericSeats ? Number(numericSeats[0]) : isFree ? null : 0,
          seatsExact: Boolean(numericSeats) || !isFree,
          status: isFree ? 'available' : 'soldout',
        };
      })
    );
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

// 2. ticketline (ticketline.pt) - le o json data-zone-info exato de cada zona e trata sessoes esgotadas

async function fetchTicketlineSafe(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetchWithTimeout(current, { redirect: 'manual' }, 15000);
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

function isTicketlineHomeOrGone(res) {
  if (!res) return false;
  if (res.status === 404 || res.status === 410 || res.status === 502) return true;
  if (/<title>\s*Ticketline\s*[–-]\s*Bilhetes para eventos\s*<\/title>/i.test(res.html || '')) return true;
  return false;
}

function findMatchingTicketlineSessionItem(html, session) {
  const listMatch = html.match(/<ul[^>]*class="[^"]*sessions_list[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
  if (!listMatch) return null;
  const targetIsoDate = parsePtFullDateToIso(session.fullDate);
  const targetTime = session.time ? session.time.replace('h', ':') : null;
  const items = [...listMatch[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => m[1]);
  if (!items.length) return null;

  let matched = null;
  if (targetIsoDate) {
    matched =
      items.find(
        (item) =>
          item.includes(`content="${targetIsoDate}`) && (!targetTime || item.includes(`T${targetTime}`))
      ) || items.find((item) => item.includes(`content="${targetIsoDate}`));
  }
  if (!matched && items.length === 1) matched = items[0];
  if (!matched) return null;

  const linkM = matched.match(/href="((?:\/pt\/evento\/[^"'\s<>]+\/)?sessao\/[0-9_]+)"/i);
  const hasBlocker = /sem_disponibilidade|esgotad/i.test(matched);
  return { link: linkM ? linkM[1] : null, soldOut: !linkM && hasBlocker };
}

async function fetchTicketlineSession(session, city) {
  // garantir o prefixo /pt/ quando o link vem direto de /evento/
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

  // eventos antigos ou removidos da ticketline devolvem 404/502 ou a homepage geral
  if (isTicketlineHomeOrGone(first)) {
    return {
      sessionId: session.id,
      live: true,
      status: 'soldout',
      seatsCount: 0,
      seatsExact: true,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: 'Sessão esgotada na Ticketline.',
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

  // se cair na pagina geral do evento, procurar a sessao exata pela data/hora
  if (!/id="venueZonesList"/i.test(sessHtml)) {
    const matchedItem = findMatchingTicketlineSessionItem(sessHtml, session);
    if (matchedItem?.soldOut) {
      return {
        sessionId: session.id,
        live: true,
        status: 'soldout',
        seatsCount: 0,
        seatsExact: true,
        priceRange: city?.fallbackPrice || null,
        zones: [],
        note: 'Sessão esgotada na Ticketline.',
      };
    }

    const fallbackLinks = [...new Set(sessHtml.match(/(?:\/pt\/evento\/[^"'\s<>]+\/)?sessao\/[0-9_]+/g) || [])];
    const rel = matchedItem?.link || fallbackLinks[0] || null;

    if (rel) {
      const origin = new URL(first.finalUrl).origin;
      const basePath = new URL(first.finalUrl).pathname.replace(/\/$/, '');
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
    const isSoldOut =
      /sem_disponibilidade|sess[aã]o\s+esgotada/i.test(sessHtml) ||
      (/esgotad/i.test(sessHtml) && !/sessao\/[0-9_]+/i.test(sessHtml));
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

  // ler precos com taxa e nomes a partir da lista de zonas da sala
  const listZoneById = new Map();
  const prices = [];
  for (const li of ulMatch[1].matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/gi)) {
    const attrs = li[1];
    const block = li[2];
    if (/title="lugares disponíveis"/i.test(block)) continue;

    const idM = attrs.match(/data-zone-id="(\d+)"/i);
    const priceM = decodeHtml(block).match(/(\d+,\d{2}€)/);
    const priceStr = priceM ? priceM[1] : null;
    const pv = parseEuroValue(priceStr);
    if (pv) prices.push(pv);

    const nameM = block.match(/<p[^>]*class="[^"]*zone[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const zoneName = nameM ? decodeHtml(nameM[1]) : '';
    const seatsM = block.match(/<p[^>]*class="[^"]*available_seats[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const rawSeats = seatsM ? decodeHtml(seatsM[1]) : '';
    const numericSeats = /^\d+$/.test(rawSeats) ? Number(rawSeats) : null;
    const isSoldOutClass = /\bsoldout\b/i.test(attrs);

    if (idM) {
      listZoneById.set(idM[1], {
        id: idM[1],
        name: zoneName,
        price: priceStr,
        fallbackSeats: numericSeats,
        soldOutClass: isSoldOutClass,
      });
    }
  }

  // ler data-zone-info em json que contem o numero exato de lugares mesmo acima de 10
  const exactZonesMap = new Map();
  for (const m of sessHtml.matchAll(/data-zone-id='(\d+)'\s+data-zone-info='([^']+)'/g)) {
    const zoneId = m[1];
    if (exactZonesMap.has(zoneId)) continue;
    try {
      const info = JSON.parse(m[2]);
      const listInfo = listZoneById.get(zoneId);
      const avail = Number(info.seats_available ?? 0);
      const seatsNum = Number.isFinite(avail) && avail > 0 && !listInfo?.soldOutClass ? avail : 0;
      let priceStr = listInfo?.price || null;
      if (!priceStr && info.seats_price?.total_amount) {
        const base = Number(info.seats_price.total_amount);
        const comm = Number(info.seats_price.commission_percentage || 0);
        const finalVal = comm > 0 ? base * (1 + comm * 1.23) : base;
        priceStr = formatPriceValue(finalVal, '€');
        if (finalVal > 0) prices.push(finalVal);
      }
      exactZonesMap.set(zoneId, {
        name: info.name || listInfo?.name || 'Zona',
        price: priceStr,
        seats: seatsNum,
        seatsExact: true,
        status: seatsNum > 0 ? 'available' : 'soldout',
      });
    } catch {
      // ignorar bloco json malformado
    }
  }

  // fallback para a lista se nao existir data-zone-info na pagina
  const zones =
    exactZonesMap.size > 0
      ? Array.from(exactZonesMap.values())
      : Array.from(listZoneById.values()).map((z) => ({
          name: z.name || 'Zona',
          price: z.price,
          seats: z.soldOutClass ? 0 : z.fallbackSeats ?? 0,
          seatsExact: z.fallbackSeats !== null || z.soldOutClass,
          status: !z.soldOutClass && (z.fallbackSeats ?? 0) > 0 ? 'available' : 'soldout',
        }));

  const totalFree = zones.reduce((sum, z) => sum + (z.seats || 0), 0);
  const openZones = zones.filter((z) => z.seats > 0);
  const onlyPmrLeft =
    openZones.length > 0 && openZones.every((z) => /mobilidade\s+reduzida|cadeira\s+de\s+rodas/i.test(z.name));

  return {
    sessionId: session.id,
    live: true,
    status: totalFree > 0 ? 'available' : 'soldout',
    seatsCount: totalFree,
    seatsExact: true,
    priceRange: formatPriceRange(prices, '€'),
    zones: openZones.length > 0 ? openZones : zones.slice(0, 4),
    note: onlyPmrLeft ? 'Apenas lugares de mobilidade reduzida disponíveis.' : null,
  };
}

// 3. 3cket (3cket.com) + seats.io - valida lugares selecionaveis reais no mapa da sala

function extract3cketSlug(url) {
  const m = new URL(url).pathname.match(/\/event\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]) : null;
}

function build3cketSeatsioPricing(seatsEvent, tickets) {
  const prices = (seatsEvent.categories || [])
    .map((cat) => {
      const ticketTypes = (cat.tickets || [])
        .map((tid) => {
          const t = tickets.find((x) => x.id === tid);
          if (!t || Number(t.stock ?? 0) <= 0 || !t.sellable || t.status !== 'available') return null;
          const amount = Number(
            t.price?.discount_price?.amount ?? t.price?.original_price?.amount ?? 0
          );
          return {
            ticketType: t.id,
            label: t.name,
            price: amount,
          };
        })
        .filter(Boolean);
      return ticketTypes.length > 0 ? { category: cat.id, ticketTypes } : null;
    })
    .filter(Boolean);
  return { prices };
}

async function fetch3cketSession(session) {
  const slug = extract3cketSlug(session.url);
  if (!slug) throw new Error('slug 3cket invalido');

  const apiRes = await fetchWithTimeout(`https://3cket.com/api/events/${encodeURIComponent(slug)}/tickets`, {
    headers: { Accept: 'application/json' },
  });
  if (!apiRes.ok) throw new Error(`HTTP ${apiRes.status}`);
  const payload = await apiRes.json();

  const rawTickets = Array.isArray(payload?.tickets) ? payload.tickets : [];
  if (!rawTickets.length) {
    return {
      sessionId: session.id,
      live: true,
      status: 'soldout',
      seatsCount: 0,
      seatsExact: true,
      zones: [],
      priceRange: null,
      note: 'Sessão esgotada na 3cket.',
    };
  }

  const prices = [];
  for (const t of rawTickets) {
    const amount = Number(t.price?.discount_price?.amount ?? t.price?.original_price?.amount ?? 0);
    if (amount > 0) prices.push(amount);
  }

  // se o evento usar seats.io, validar lugares realmente selecionaveis no mapa (exclui canais privados/bloqueados)
  const seatsIo = payload?.seats_io;
  const seatsEvent = seatsIo?.events?.[0];
  const workspaceKey = seatsIo?.seats_io_workspace_id;
  const eventKey = seatsEvent?.session_external_id;

  if (workspaceKey && eventKey) {
    const pricing = build3cketSeatsioPricing(seatsEvent, rawTickets);

    // se nenhum bilhete estiver ativo/vendavel na 3cket, nem precisa abrir o mapa
    if (!pricing.prices.length) {
      return {
        sessionId: session.id,
        live: true,
        status: 'soldout',
        seatsCount: 0,
        seatsExact: true,
        priceRange: formatPriceRange(prices, '€'),
        zones: rawTickets.map((t) => ({
          name: t.name,
          price: formatPriceValue(Number(t.price?.original_price?.amount ?? 0), '€'),
          seats: 0,
          seatsExact: true,
          status: 'soldout',
        })),
        note: 'Sessão esgotada na 3cket.',
      };
    }

    const report = await querySeatsioSelectability({ workspaceKey, eventKey, pricing, region: 'eu' });
    if (report && report.selectable && typeof report.selectable.count === 'number') {
      const totalSelectable = Number(report.selectable.count);
      const totalNotSelectable = Number(report.not_selectable?.count ?? 0);
      const totalCapacity = totalSelectable + totalNotSelectable;
      const byKey = report.selectable.byCategoryKey || {};
      const byLabel = report.selectable.byCategoryLabel || {};

      const zones = (seatsEvent.categories || []).map((cat) => {
        const linkedTicket = rawTickets.find((t) => (cat.tickets || []).includes(t.id));
        const amount = Number(
          linkedTicket?.price?.discount_price?.amount ?? linkedTicket?.price?.original_price?.amount ?? 0
        );
        const rawCount =
          typeof byKey[String(cat.id)] === 'number'
            ? byKey[String(cat.id)]
            : typeof byLabel[cat.name] === 'number'
              ? byLabel[cat.name]
              : 0;
        const count = Math.max(0, Number(rawCount));
        return {
          name: linkedTicket?.name || cat.name,
          price: formatPriceValue(amount, '€'),
          seats: count,
          seatsExact: true,
          status: count > 0 ? 'available' : 'soldout',
        };
      });

      const openZones = zones.filter((z) => z.seats > 0);
      return {
        sessionId: session.id,
        live: true,
        status: totalSelectable > 0 ? 'available' : 'soldout',
        seatsCount: totalSelectable,
        seatsExact: true,
        totalCapacity: totalCapacity > 0 ? totalCapacity : null,
        priceRange: formatPriceRange(prices, '€'),
        zones: openZones.length > 0 ? openZones : zones,
        note:
          totalSelectable === 0
            ? 'Sem lugares selecionáveis disponíveis na planta da sala.'
            : null,
      };
    }
  }

  // eventos 3cket sem planta seats.io (entrada geral, ex: zurique) ou fallback se nao houver chromium
  let hasCappedTier = false;
  let totalStock = 0;

  const zones = rawTickets.map((t) => {
    const stock = Number(t.stock ?? 0);
    const maxPerOrder = Number(t.max_per_order ?? 15);
    const amount = Number(t.price?.discount_price?.amount ?? t.price?.original_price?.amount ?? 0);
    const isAvail = t.status === 'available' && Boolean(t.sellable) && stock > 0;
    const isCapped = isAvail && maxPerOrder >= 10 && stock >= maxPerOrder;
    if (isCapped) hasCappedTier = true;
    if (isAvail) totalStock += stock;
    return {
      name: t.name,
      price: formatPriceValue(amount, '€'),
      seats: isAvail ? stock : 0,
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

// 4. teatro jose lucio da silva (leiria) - consulta lugares reais por sessao na api do teatro

async function fetchTeatroJlsSession(session) {
  const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();

  const marker = 'window.__EVENT_PURCHASE_UI__';
  const idx = html.indexOf(marker);
  let purchaseUi = null;
  if (idx !== -1) {
    const braceIdx = html.indexOf('{', idx);
    const rawJson = braceIdx !== -1 ? extractBalancedJson(html, braceIdx) : null;
    if (rawJson) {
      try {
        purchaseUi = JSON.parse(rawJson);
      } catch {
        purchaseUi = null;
      }
    }
  }

  const targetDate = parsePtFullDateToIso(session.fullDate);
  const matchedSess =
    purchaseUi?.sessions?.find((s) => s.date === targetDate) ||
    (purchaseUi?.sessions?.length === 1 ? purchaseUi.sessions[0] : null);

  if (purchaseUi?.event_id && matchedSess?.id) {
    if (matchedSess.can_sale_online === false) {
      return {
        sessionId: session.id,
        live: true,
        status: 'soldout',
        seatsCount: 0,
        seatsExact: true,
        priceRange: null,
        zones: [],
        note: 'Sessão sem venda online no Teatro José Lúcio da Silva.',
      };
    }

    const seatsRes = await fetchWithTimeout(
      `https://www.teatrojlsilva.pt/api/bilheteria/evento/${purchaseUi.event_id}/assentos?session_id=${encodeURIComponent(matchedSess.id)}`,
      { headers: { Accept: 'application/json' } }
    );
    if (seatsRes.ok) {
      const data = await seatsRes.json();
      const allSeats = Array.isArray(data?.seats) ? data.seats : [];
      const priceByZone = new Map();
      const allPrices = [];

      for (const nt of data?.normal_tickets || []) {
        const p = Number(nt.discount_price ?? nt.price ?? 0);
        if (p > 0) {
          allPrices.push(p);
          if (nt.zoneName && !priceByZone.has(nt.zoneName)) {
            priceByZone.set(nt.zoneName, formatPriceValue(p, '€'));
          }
        }
      }

      const byZone = new Map();
      let totalFree = 0;
      let totalNormal = 0;

      for (const s of allSeats) {
        if (s.status !== 'available') continue;
        totalFree++;
        const isPmr = Boolean(s.accessible || s.accessibility_companion_required);
        if (!isPmr) totalNormal++;
        const zName = s.zone_name || s.section || 'Sala';
        const entry = byZone.get(zName) || { name: zName, free: 0, normal: 0, pmr: 0 };
        entry.free++;
        if (isPmr) entry.pmr++;
        else entry.normal++;
        byZone.set(zName, entry);
      }

      const zones = Array.from(byZone.values()).map((z) => ({
        name: z.free > 0 && z.normal === 0 && z.pmr > 0 ? `${z.name} (Mob. Reduzida)` : z.name,
        price: priceByZone.get(z.name) || null,
        seats: z.free,
        seatsExact: true,
        status: z.free > 0 ? 'available' : 'soldout',
      }));

      return {
        sessionId: session.id,
        live: true,
        status: totalFree > 0 ? 'available' : 'soldout',
        seatsCount: totalFree,
        seatsExact: true,
        totalCapacity: allSeats.length > 0 ? allSeats.length : null,
        priceRange: formatPriceRange(allPrices, '€'),
        zones,
        note:
          totalFree === 0
            ? 'Sessão esgotada no Teatro José Lúcio da Silva.'
            : totalNormal === 0
              ? 'Apenas lugares de mobilidade reduzida disponíveis.'
              : null,
      };
    }
  }

  const prices = [...html.matchAll(/"price":(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  return {
    sessionId: session.id,
    live: true,
    status: session.status,
    seatsCount: session.status === 'soldout' ? 0 : null,
    seatsExact: session.status === 'soldout',
    priceRange: formatPriceRange(prices, '€'),
    zones: [],
    note: null,
  };
}

// 5. ticketino (genebra) - extrai total exacto de bilhetes por categoria do json tickettypes

async function fetchTicketinoSession(session) {
  const res = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();

  const ttIdx = html.indexOf('ticketTypes:');
  if (ttIdx !== -1) {
    const arrStart = html.indexOf('[', ttIdx);
    const rawArr = arrStart !== -1 ? extractBalancedJson(html, arrStart) : null;
    if (rawArr) {
      try {
        const types = JSON.parse(rawArr);
        if (Array.isArray(types) && types.length > 0) {
          const currency = types[0].CurrencyIsoCode || 'CHF';
          const prices = [];
          const zones = types.map((t) => {
            const priceVal = Number(t.Price ?? t.OriginalPrice ?? 0);
            if (priceVal > 0) prices.push(priceVal);
            const hasExact = typeof t.TotalTicketsLeft === 'number';
            const left = hasExact ? Math.max(0, t.TotalTicketsLeft) : Number(t.Availability ?? 0);
            const bookable = Number(t.BookableStatus ?? 0) === 0 && left > 0;
            const cleanName = String(t.Name || 'Bilhete').replace(/(\d)\s+([ªº])/g, '$1$2').trim();
            return {
              name: cleanName,
              price: formatPriceValue(priceVal, currency),
              seats: bookable ? left : 0,
              seatsExact: hasExact || !bookable,
              status: bookable ? 'available' : 'soldout',
            };
          });

          const anyAvail = zones.some((z) => z.status === 'available');
          const allExact = zones.every((z) => z.seatsExact);
          const totalFree = zones.reduce((sum, z) => sum + (z.seats || 0), 0);

          return {
            sessionId: session.id,
            live: true,
            status: anyAvail ? 'available' : 'soldout',
            seatsCount: !anyAvail ? 0 : allExact ? totalFree : null,
            seatsExact: !anyAvail || allExact,
            priceRange: formatPriceRange(prices, currency),
            zones,
            note: !anyAvail ? 'Sessão esgotada na Ticketino.' : null,
          };
        }
      } catch {
        // continuar para o fallback schema.org abaixo
      }
    }
  }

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
    note: inStock ? 'Bilhetes em stock na Ticketino.' : null,
  };
}

// 6. leicester square theatre (londres) - usa o feed xml publico oficial da ticketsolve

async function fetchLeicesterSquareSession(session, city) {
  const pageRes = await fetchWithTimeout(session.url, { redirect: 'follow' });
  if (!pageRes.ok) throw new Error(`HTTP ${pageRes.status}`);
  const html = await pageRes.text();

  const tsMatch = html.match(/https:\/\/([a-z0-9.-]+\.ticketsolve\.com)\/shows\/(\d+)\/events\/(\d+)/i);
  if (tsMatch) {
    const [, host, showId, eventId] = tsMatch;
    const xmlRes = await fetchWithTimeout(`https://${host}/shows/${showId}/events/${eventId}.xml`, {
      headers: { Accept: 'application/xml,text/xml,*/*' },
    });
    if (xmlRes.ok) {
      const xml = await xmlRes.text();
      const statusM = xml.match(/<status>([^<]+)<\/status>/i);
      const availM = xml.match(/<available>(\d+)<\/available>/i);
      const capM = xml.match(/<capacity>(\d+)<\/capacity>/i);
      const prices = [...xml.matchAll(/<selling_price[^>]*>(\d+(?:\.\d+)?)<\/selling_price>/gi)].map((m) =>
        Number(m[1])
      );

      const statusText = (statusM?.[1] || '').trim().toLowerCase();
      const availNum = availM ? Number(availM[1]) : null;
      const capNum = capM ? Number(capM[1]) : null;
      const isSoldOut =
        statusText === 'sold out' || statusText === 'soldout' || (availNum !== null && availNum <= 0);

      return {
        sessionId: session.id,
        live: true,
        status: isSoldOut ? 'soldout' : 'available',
        seatsCount: isSoldOut ? 0 : availNum,
        seatsExact: isSoldOut || availNum !== null,
        totalCapacity: capNum && capNum > 0 ? capNum : null,
        priceRange: formatPriceRange(prices, '£') || city?.fallbackPrice || null,
        zones: [],
        note: isSoldOut ? 'Sessão esgotada no Leicester Square Theatre.' : null,
      };
    }
  }

  // se o xml falhar, ler apenas o atributo status da tag <cog-booking> (nunca o texto escondido do template)
  const cogStatusM = html.match(/<cog-booking[^>]*\bstatus="([^"]+)"/i);
  const cogSoldOut = cogStatusM ? /sold-?out/i.test(cogStatusM[1]) : session.status === 'soldout';
  return {
    sessionId: session.id,
    live: true,
    status: cogSoldOut ? 'soldout' : 'available',
    seatsCount: cogSoldOut ? 0 : null,
    seatsExact: cogSoldOut,
    priceRange: city?.fallbackPrice || null,
    zones: [],
    note: null,
  };
}

// 7. luxembourg ticket / eventim (differdange) - segue cookies e verifica disponibilidade real em bestseatselect

async function fetchLuxembourgTicketSession(session, city) {
  const cookies = new Map();
  const collectCookies = (res) => {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of list) {
      const pair = sc.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  };
  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  let currentUrl = session.url;
  for (let hop = 0; hop < 8; hop++) {
    const r = await fetchWithTimeout(currentUrl, {
      redirect: 'manual',
      headers: cookies.size ? { Cookie: cookieHeader() } : {},
    });
    collectCookies(r);
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      currentUrl = new URL(r.headers.get('location'), currentUrl).toString();
      continue;
    }
    break;
  }

  const eventIdM = currentUrl.match(/eventId=(\d+)/i) || session.url.match(/\/(\d+)(?:$|[?#])/);
  if (!eventIdM) {
    return {
      sessionId: session.id,
      live: true,
      status: session.status,
      seatsCount: session.status === 'soldout' ? 0 : null,
      seatsExact: session.status === 'soldout',
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }

  const origin = new URL(currentUrl).origin;
  const bestSeatUrl = `${origin}/eventim.webshop/webticket/bestseatselect?eventId=${eventIdM[1]}&upsellNo=0`;
  const bsRes = await fetchWithTimeout(bestSeatUrl, {
    redirect: 'follow',
    headers: cookies.size ? { Cookie: cookieHeader() } : {},
  });
  if (!bsRes.ok) throw new Error(`HTTP ${bsRes.status}`);
  const html = await bsRes.text();

  // na eventim, categorias esgotadas tem campos amount-soldout e botoes btn-plus desativados
  const soldoutFields = (html.match(/id="amount-soldout-\d+"/gi) || []).length;
  const plusButtons = html.match(/<a\b[^>]*class="[^"]*\bbtn-plus\b[^"]*"[^>]*>/gi) || [];
  const enabledPlusButtons = plusButtons.filter((btn) => !/\bdisabled\b/i.test(btn)).length;

  if (soldoutFields > 0 && enabledPlusButtons === 0) {
    return {
      sessionId: session.id,
      live: true,
      status: 'soldout',
      seatsCount: 0,
      seatsExact: true,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: 'Sessão esgotada na Luxembourg Ticket.',
    };
  }

  if (enabledPlusButtons > 0) {
    return {
      sessionId: session.id,
      live: true,
      status: 'available',
      seatsCount: null,
      seatsExact: false,
      priceRange: city?.fallbackPrice || null,
      zones: [],
      note: null,
    };
  }

  return {
    sessionId: session.id,
    live: true,
    status: session.status,
    seatsCount: session.status === 'soldout' ? 0 : null,
    seatsExact: session.status === 'soldout',
    priceRange: city?.fallbackPrice || null,
    zones: [],
    note: null,
  };
}

// 8. restantes salas (ex: teatro lara em madrid) - respeita sempre 403/waf sem tentar contornar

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
    const soldOut = /schema\.org\/SoldOut/i.test(html) && !/schema\.org\/InStock/i.test(html);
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
    else if (host.includes('leicestersquaretheatre.com')) result = await fetchLeicesterSquareSession(session, city);
    else if (host.includes('luxembourg-ticket.lu')) result = await fetchLuxembourgTicketSession(session, city);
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
    // consultar cada sessao individualmente para nao misturar datas que partilham o mesmo url
    const results = await Promise.all(
      city.sessions.map((session) => fetchSessionAvailability(session, city))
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

// atualizar todas as cidades em lotes de 5 para nao sobrecarregar pedidos simultaneos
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
