import {
  MAP_VIEWBOX,
  REGION_PRESETS,
  PORTUGAL_DISTRICTS,
  MADEIRA_PATH,
  AZORES_ISLANDS,
  CITY_COORDS,
} from './data/portugal-map.js';

import {
  TOUR_CITIES,
  getCityStatus,
  getPrimaryTicketSession,
  getPosterOrderSessions,
} from './data/tour-dates.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const VIEW_TITLES = {
  home: 'Home | Amanhã Não Está Certo — Pedro Teixeira da Mota',
  tour: 'Tour — Amanhã Não Está Certo | Mapa de Portugal e Europa',
};

const REGION_LABELS = {
  mainland: 'Portugal Continental',
  madeira: 'Região Autónoma da Madeira',
  azores: 'Região Autónoma dos Açores',
  international: 'Tour Europa',
};

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const state = {
  view: 'home',
  filter: 'all',
  search: '',
  highlightedCityId: null,
};

const allPosterRows = getPosterOrderSessions();
const cityById = new Map(TOUR_CITIES.map((c) => [c.id, c]));

// DOM References
const dom = {
  announcer: document.getElementById('live-announcer'),
  navLinks: Array.from(document.querySelectorAll('.nav-link')),
  views: {
    home: document.getElementById('view-home'),
    tour: document.getElementById('view-tour'),
  },
  headings: {
    home: document.getElementById('home-heading'),
    tour: document.getElementById('tour-heading'),
  },
  // 3D Logo Stage
  heroSky: document.getElementById('home-sky-hero'),
  logo3dStage: document.getElementById('logo-3d-stage'),
  logo3dRig: document.getElementById('logo-3d-rig'),
  anecExtrusion: document.getElementById('anec-3d-extrusion'),
  anecSheen: document.getElementById('anec-specular-sheen'),
  logo3dShadow: document.getElementById('logo-3d-shadow'),
  // Tour Controls & Map
  filterPills: Array.from(document.querySelectorAll('.filter-pill')),
  regionChips: Array.from(document.querySelectorAll('.region-chip')),
  searchInput: document.getElementById('tour-search-input'),
  searchClear: document.getElementById('tour-search-clear'),
  resetFiltersBtn: document.getElementById('reset-filters-btn'),
  mainlandLayer: document.getElementById('mainland-layer'),
  madeiraLayer: document.getElementById('madeira-layer'),
  azoresLayer: document.getElementById('azores-layer'),
  pinsLayer: document.getElementById('map-pins-layer'),
  intlList: document.getElementById('intl-pins-list'),
  districtHoverPill: document.getElementById('district-hover-pill'),
  mapViewport: document.getElementById('map-viewport'),
  portugalSvg: document.getElementById('portugal-svg'),
  zoomInBtn: document.getElementById('zoom-in-btn'),
  zoomOutBtn: document.getElementById('zoom-out-btn'),
  zoomResetBtn: document.getElementById('zoom-reset-btn'),
  zoomReadout: document.getElementById('zoom-readout'),
  posterDatesList: document.getElementById('poster-dates-list'),
  posterListCounter: document.getElementById('poster-list-counter'),
  posterEmptyState: document.getElementById('poster-empty-state'),
  // Dialog
  dialog: document.getElementById('city-dialog'),
  dialogRegion: document.getElementById('dialog-region'),
  dialogTitle: document.getElementById('dialog-city-title'),
  dialogVenue: document.getElementById('dialog-venue'),
  dialogSessionsHeading: document.getElementById('dialog-sessions-heading'),
  dialogSessionsList: document.getElementById('dialog-sessions-list'),
  dialogTicketlineLink: document.getElementById('dialog-ticketline-link'),
  dialogTicketlineLabel: document.getElementById('dialog-ticketline-label'),
  dialogTicketlineNote: document.getElementById('dialog-ticketline-note'),
};

function normalizeText(str) {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function announce(message) {
  if (!dom.announcer) return;
  dom.announcer.textContent = '';
  requestAnimationFrame(() => {
    dom.announcer.textContent = message;
  });
}

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

// ============================================================================
// 1. SOLID 3D TILT "AMANHÃ NÃO ESTÁ CERTO" LOGO + PEDRO PORTRAIT (SPRING-BACK)
// ============================================================================

function initInteractive3DLogo() {
  if (!dom.anecExtrusion || !dom.logo3dStage || !dom.logo3dRig) return;

  // Build 10 ultra-tight sub-pixel depth slices (0.75px step -> 0.3px shift at max tilt = 100% solid, zero slice gaps!)
  const DEPTH_SLICES = 10;
  const frontImg = dom.anecExtrusion.querySelector('.anec-layer-front');
  const sliceFrag = document.createDocumentFragment();

  for (let i = DEPTH_SLICES; i >= 1; i--) {
    const t = i / DEPTH_SLICES;
    const z = 8 - i * 0.75; // tightly packed from 0.5px up to 7.25px behind front at 8px
    const brightness = (0.72 - t * 0.52).toFixed(2);
    const saturate = (1.28 - t * 0.32).toFixed(2);

    const img = document.createElement('img');
    img.src = './assets/anec-logo.png';
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.draggable = false;
    img.className = 'anec-layer anec-layer-depth';
    img.style.transform = `translateZ(${z.toFixed(2)}px)`;
    img.style.filter = `brightness(${brightness}) saturate(${saturate})`;
    sliceFrag.appendChild(img);
  }
  dom.anecExtrusion.insertBefore(sliceFrag, frontImg);

  // Tactile spring-back 3D tilt: clamped strictly within +-24deg Y / +-16deg X so it NEVER bugs out edge-on!
  const BASE_X = 3;
  const BASE_Y = -4;
  const MAX_X = 16;
  const MAX_Y = 24;

  const logo = {
    rotX: BASE_X,
    rotY: BASE_Y,
    dragX: 0,
    dragY: 0,
    hoverX: 0,
    hoverY: 0,
    isDragging: false,
    isHovering: false,
    startClientX: 0,
    startClientY: 0,
    lastTime: 0,
    rafId: 0,
    phase: 0,
  };

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function render3DFrame(now) {
    const dt = logo.lastTime ? Math.min(0.05, (now - logo.lastTime) / 1000) : 0.016;
    logo.lastTime = now;

    // Gentle organic float when motion is allowed and user isn't actively dragging
    let floatX = 0;
    let floatY = 0;
    if (!prefersReducedMotion.matches && !logo.isDragging && state.view === 'home') {
      logo.phase += dt * 1.35;
      floatX = Math.sin(logo.phase) * 1.8;
      floatY = Math.cos(logo.phase * 0.85) * 2.6;
    }

    // Always springs back cleanly to BASE + hover when released (never stuck sideways!)
    const targetX = logo.isDragging
      ? clamp(BASE_X + logo.dragX, -MAX_X, MAX_X)
      : clamp(BASE_X + (logo.isHovering ? logo.hoverX : 0) + floatX, -MAX_X, MAX_X);

    const targetY = logo.isDragging
      ? clamp(BASE_Y + logo.dragY, -MAX_Y, MAX_Y)
      : clamp(BASE_Y + (logo.isHovering ? logo.hoverY : 0) + floatY, -MAX_Y, MAX_Y);

    const speed = logo.isDragging ? 1 - Math.exp(-22 * dt) : 1 - Math.exp(-8.5 * dt);
    logo.rotX += (targetX - logo.rotX) * speed;
    logo.rotY += (targetY - logo.rotY) * speed;

    dom.logo3dRig.style.transform = `rotateX(${logo.rotX.toFixed(2)}deg) rotateY(${logo.rotY.toFixed(2)}deg)`;

    const sheenX = 50 + (logo.rotY / MAX_Y) * 34;
    const sheenY = 50 - (logo.rotX / MAX_X) * 28;
    dom.anecSheen.style.setProperty('--sheen-x', `${sheenX.toFixed(1)}%`);
    dom.anecSheen.style.setProperty('--sheen-y', `${sheenY.toFixed(1)}%`);

    if (dom.logo3dShadow) {
      const shX = (-logo.rotY * 0.55).toFixed(1);
      dom.logo3dShadow.style.transform = `translate3d(${shX}px, 0, -12px)`;
    }

    if (state.view === 'home') {
      logo.rafId = requestAnimationFrame(render3DFrame);
    } else {
      logo.rafId = 0;
    }
  }

  function ensureLoop() {
    if (!logo.rafId && state.view === 'home') {
      logo.lastTime = 0;
      logo.rafId = requestAnimationFrame(render3DFrame);
    }
  }

  // Tactile drag-to-tilt with smooth rubber-band clamping & automatic spring-back on release
  dom.logo3dStage.addEventListener('pointerdown', (e) => {
    logo.isDragging = true;
    logo.startClientX = e.clientX;
    logo.startClientY = e.clientY;
    logo.dragX = 0;
    logo.dragY = 0;
    dom.logo3dStage.classList.add('is-dragging');
    dom.logo3dStage.setPointerCapture(e.pointerId);
    ensureLoop();
  });

  dom.logo3dStage.addEventListener('pointermove', (e) => {
    if (!logo.isDragging) return;
    const dx = e.clientX - logo.startClientX;
    const dy = e.clientY - logo.startClientY;
    // Soft rubber-band curve via tanh so it feels weighted and NEVER flips awkwardly
    logo.dragY = Math.tanh(dx / 140) * MAX_Y;
    logo.dragX = Math.tanh(-dy / 140) * MAX_X;
  });

  const end3dDrag = () => {
    if (!logo.isDragging) return;
    logo.isDragging = false;
    logo.dragX = 0;
    logo.dragY = 0;
    dom.logo3dStage.classList.remove('is-dragging');
  };

  dom.logo3dStage.addEventListener('pointerup', end3dDrag);
  dom.logo3dStage.addEventListener('pointercancel', end3dDrag);

  // Smooth cursor hover tilt across the sky hero
  dom.heroSky.addEventListener('pointermove', (e) => {
    if (logo.isDragging || e.pointerType === 'touch') return;
    const r = dom.heroSky.getBoundingClientRect();
    const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
    const ny = ((e.clientY - r.top) / r.height) * 2 - 1;
    logo.isHovering = true;
    logo.hoverY = nx * 14;
    logo.hoverX = -ny * 10;
    ensureLoop();
  });

  dom.heroSky.addEventListener('pointerleave', () => {
    logo.isHovering = false;
    logo.hoverX = 0;
    logo.hoverY = 0;
  });

  window.__restart3DLogoLoop = ensureLoop;
  ensureLoop();
}

// ============================================================================
// 2. SAME-DOCUMENT VIEW TRANSITIONS & SPA ROUTING (HOME / TOUR ONLY)
// ============================================================================

function getValidView(raw) {
  const clean = String(raw || '').replace(/^#/, '').toLowerCase();
  return clean === 'tour' ? 'tour' : 'home';
}

function applyViewDOM(nextView) {
  state.view = nextView;
  document.body.dataset.view = nextView;
  document.title = VIEW_TITLES[nextView];

  for (const [key, section] of Object.entries(dom.views)) {
    section.hidden = key !== nextView;
  }

  for (const link of dom.navLinks) {
    if (link.dataset.nav === nextView) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }

  window.scrollTo({ top: 0, behavior: 'instant' });

  if (nextView === 'home' && window.__restart3DLogoLoop) {
    window.__restart3DLogoLoop();
  }
  if (nextView === 'tour' && mapCamera) {
    mapCamera.resize();
  }
}

function navigateTo(targetView, { pushHash = true, focusHeading = true, filterPreset = null, openCityId = null } = {}) {
  const nextView = getValidView(targetView);

  if (filterPreset && nextView === 'tour') {
    setFilter(filterPreset, { silent: true });
  }

  if (pushHash && window.location.hash !== `#${nextView}`) {
    history.pushState(null, '', `#${nextView}`);
  }

  const finishRouting = () => {
    if (nextView === 'tour' && mapCamera) {
      mapCamera.resize();
    }
    if (openCityId && cityById.has(openCityId)) {
      const coord = CITY_COORDS[openCityId];
      if (coord && mapCamera) {
        mapCamera.flyTo(coord.x, coord.y, 2.5);
      }
      openCityDialog(openCityId);
    } else if (focusHeading) {
      dom.headings[nextView]?.focus({ preventScroll: true });
    }
    announce(nextView === 'tour' ? 'Secção ativa: Mapa da Tour' : 'Secção ativa: Página inicial');
  };

  if (nextView === state.view) {
    finishRouting();
    return;
  }

  if (!document.startViewTransition) {
    applyViewDOM(nextView);
    finishRouting();
    return;
  }

  const transition = document.startViewTransition(() => {
    applyViewDOM(nextView);
  });

  transition.finished.finally(finishRouting);
}

// ============================================================================
// 3. ZERO-LAG NATIVE-VECTOR SVG VIEWBOX CAMERA + 1:1 SCREEN-SPACE RETINA PINS
// ============================================================================

let mapCamera = null;
const mapPinRecords = [];

// West-coast, northern Atlantic, Faro & Ponta Delgada labels point left into open space; inland points right
const LEFT_LABEL_CITIES = new Set([
  'braga',
  'porto',
  'sm-feira',
  'figueira-da-foz',
  'leiria',
  'caldas-da-rainha',
  'lisboa',
  'faro',
  'ponta-delgada',
]);

function createFluidMapCamera() {
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 4.6;
  const WORLD_W = MAP_VIEWBOX.width;
  const WORLD_H = 856; // Extra bottom padding so Algarve sits comfortably inside frame

  const cam = {
    viewW: 680,
    viewH: 640,
    fitScale: 0.72,
    // Current interpolated camera in world coords
    cx: WORLD_W / 2,
    cy: WORLD_H / 2,
    zoom: 1,
    // Target camera
    tx: WORLD_W / 2,
    ty: WORLD_H / 2,
    tz: 1,
    // Drag & fling inertia
    vx: 0,
    vy: 0,
    isDragging: false,
    pointers: new Map(),
    lastPinchDist: 0,
    lastMidX: 0,
    lastMidY: 0,
    lastTime: 0,
    rafId: 0,
    activePreset: 'all',
  };

  function clampCamera(x, y, z) {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    const totalScale = cam.fitScale * zoom;
    const halfVisW = cam.viewW / (2 * totalScale);
    const halfVisH = cam.viewH / (2 * totalScale);

    const padX = 40;
    const padY = 40;
    let cx = x;
    let cy = y;

    if (halfVisW * 2 >= WORLD_W + padX * 2) {
      cx = WORLD_W / 2;
    } else {
      cx = Math.max(halfVisW - padX, Math.min(WORLD_W + padX - halfVisW, cx));
    }

    if (halfVisH * 2 >= WORLD_H + padY * 2) {
      cy = WORLD_H / 2;
    } else {
      cy = Math.max(halfVisH - padY, Math.min(WORLD_H + padY - halfVisH, cy));
    }

    return { cx, cy, zoom };
  }

  function updatePinPositionsAndLabels(vx, vy, scale) {
    const placedBoxes = [];

    for (const rec of mapPinRecords) {
      const sx = (rec.wx - vx) * scale;
      const sy = (rec.wy - vy) * scale;
      rec.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -50%)`;

      const inBounds = sx > -24 && sx < cam.viewW + 24 && sy > -24 && sy < cam.viewH + 24;
      const isDimmed = rec.el.classList.contains('is-dimmed');

      if (!inBounds || isDimmed) {
        rec.el.classList.remove('show-label');
        continue;
      }

      // Compute compact screen-space bounding box of this pin's label
      const pinHalf = rec.featured ? 15 : 12;
      const labelW = rec.labelWidth;
      const labelH = 18;
      const lx1 = rec.labelSide === 'left' ? sx - pinHalf - labelW - 4 : sx + pinHalf + 4;
      const lx2 = lx1 + labelW;
      const ly1 = sy - labelH / 2;
      const ly2 = sy + labelH / 2;

      // Also avoid covering any higher-priority pin circle or label
      let collides = lx1 < 4 || lx2 > cam.viewW - 4 || ly1 < 4 || ly2 > cam.viewH - 4;
      if (!collides) {
        for (const box of placedBoxes) {
          if (lx1 < box.x2 && lx2 > box.x1 && ly1 < box.y2 && ly2 > box.y1) {
            collides = true;
            break;
          }
        }
      }

      if (!collides) {
        rec.el.classList.add('show-label');
        placedBoxes.push({ x1: lx1 - 3, y1: ly1 - 2, x2: lx2 + 3, y2: ly2 + 2 });
      } else {
        rec.el.classList.remove('show-label');
      }

      // Always reserve the pin dot itself so later labels don't draw over an existing pin
      placedBoxes.push({ x1: sx - pinHalf, y1: sy - pinHalf, x2: sx + pinHalf, y2: sy + pinHalf });
    }
  }

  function applyTransformDOM() {
    const scale = cam.fitScale * cam.zoom;
    const vw = cam.viewW / scale;
    const vh = cam.viewH / scale;
    const vx = cam.cx - vw / 2;
    const vy = cam.cy - vh / 2;

    // Native vector SVG viewBox zoom -> 100% Retina sharp at every zoom level, zero raster blur!
    dom.portugalSvg.setAttribute('viewBox', `${vx.toFixed(2)} ${vy.toFixed(2)} ${vw.toFixed(2)} ${vh.toFixed(2)}`);

    updatePinPositionsAndLabels(vx, vy, scale);

    if (dom.zoomReadout) {
      dom.zoomReadout.textContent = `${cam.zoom.toFixed(1)}×`;
    }
    dom.mapViewport.classList.toggle('is-zoomed', cam.tz > 1.02 || cam.zoom > 1.02);
  }

  function tick(now) {
    const dt = cam.lastTime ? Math.min(0.05, (now - cam.lastTime) / 1000) : 0.016;
    cam.lastTime = now;

    if (!cam.isDragging && cam.pointers.size === 0) {
      if (Math.abs(cam.vx) > 0.08 || Math.abs(cam.vy) > 0.08) {
        const next = clampCamera(cam.tx + cam.vx * dt * 60, cam.ty + cam.vy * dt * 60, cam.tz);
        cam.tx = next.cx;
        cam.ty = next.cy;
        const dragDecay = Math.pow(0.86, dt * 60);
        cam.vx *= dragDecay;
        cam.vy *= dragDecay;
      } else {
        cam.vx = 0;
        cam.vy = 0;
      }
    }

    const speed = prefersReducedMotion.matches ? 1 : cam.isDragging ? 0.55 : 1 - Math.exp(-16 * dt);
    cam.cx += (cam.tx - cam.cx) * speed;
    cam.cy += (cam.ty - cam.cy) * speed;
    cam.zoom += (cam.tz - cam.zoom) * speed;

    applyTransformDOM();

    const settled =
      !cam.isDragging &&
      cam.pointers.size === 0 &&
      Math.abs(cam.vx) < 0.08 &&
      Math.abs(cam.vy) < 0.08 &&
      Math.abs(cam.tx - cam.cx) < 0.06 &&
      Math.abs(cam.ty - cam.cy) < 0.06 &&
      Math.abs(cam.tz - cam.zoom) < 0.002;

    if (settled) {
      cam.cx = cam.tx;
      cam.cy = cam.ty;
      cam.zoom = cam.tz;
      applyTransformDOM();
      cam.rafId = 0;
      cam.lastTime = 0;
    } else {
      cam.rafId = requestAnimationFrame(tick);
    }
  }

  function wake() {
    if (!cam.rafId) {
      cam.lastTime = 0;
      cam.rafId = requestAnimationFrame(tick);
    }
  }

  function zoomAtClientPoint(nextZoom, clientX, clientY) {
    const clampedZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
    const rect = dom.mapViewport.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;

    const oldScale = cam.fitScale * cam.tz;
    const anchorWX = (sx - cam.viewW / 2) / oldScale + cam.tx;
    const anchorWY = (sy - cam.viewH / 2) / oldScale + cam.ty;

    const newScale = cam.fitScale * clampedZ;
    const newTX = anchorWX - (sx - cam.viewW / 2) / newScale;
    const newTY = anchorWY - (sy - cam.viewH / 2) / newScale;

    const clamped = clampCamera(newTX, newTY, clampedZ);
    cam.tx = clamped.cx;
    cam.ty = clamped.cy;
    cam.tz = clamped.zoom;
    cam.vx = 0;
    cam.vy = 0;
    setActiveRegionChip(clamped.zoom <= 1.05 ? 'all' : null);
    wake();
  }

  function flyTo(worldX, worldY, zoom, presetKey = null) {
    const clamped = clampCamera(worldX, worldY, zoom);
    cam.tx = clamped.cx;
    cam.ty = clamped.cy;
    cam.tz = clamped.zoom;
    cam.vx = 0;
    cam.vy = 0;
    setActiveRegionChip(presetKey);
    wake();
  }

  function setActiveRegionChip(presetKey) {
    cam.activePreset = presetKey;
    for (const chip of dom.regionChips) {
      chip.classList.toggle('is-active', Boolean(presetKey) && chip.dataset.regionPreset === presetKey);
    }
  }

  function resize() {
    const rect = dom.mapViewport.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    cam.viewW = rect.width;
    cam.viewH = rect.height;
    cam.fitScale = Math.min((cam.viewW - 24) / WORLD_W, (cam.viewH - 24) / WORLD_H);
    const clamped = clampCamera(cam.tx, cam.ty, cam.tz);
    cam.tx = clamped.cx;
    cam.ty = clamped.cy;
    cam.tz = clamped.zoom;
    if (!cam.rafId) {
      cam.cx = cam.tx;
      cam.cy = cam.ty;
      cam.zoom = cam.tz;
      applyTransformDOM();
    } else {
      wake();
    }
  }

  const ro = new ResizeObserver(() => resize());
  ro.observe(dom.mapViewport);

  // Instant cursor-anchored wheel & trackpad zoom
  dom.mapViewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const factor = e.ctrlKey ? Math.exp(-e.deltaY * 0.012) : Math.exp(-e.deltaY * 0.0024);
      zoomAtClientPoint(cam.tz * factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  // Double-click zooms straight onto cursor
  dom.mapViewport.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a')) return;
    if (cam.tz >= 2.4) {
      flyTo(WORLD_W / 2, WORLD_H / 2, 1, 'all');
    } else {
      zoomAtClientPoint(Math.min(MAX_ZOOM, cam.tz * 1.9), e.clientX, e.clientY);
    }
  });

  // Pointer Events: Smooth drag pan with inertia + 2-finger pinch zoom
  let lastClientX = 0;
  let lastClientY = 0;

  dom.mapViewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button.map-pin')) return;
    // Allow smooth 1-finger vertical page scrolling on mobile when map is at 1.0x zoom
    if (e.pointerType === 'touch' && cam.tz <= 1.02 && cam.pointers.size === 0) return;

    cam.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dom.mapViewport.setPointerCapture(e.pointerId);

    if (cam.pointers.size === 1) {
      cam.isDragging = true;
      cam.vx = 0;
      cam.vy = 0;
      lastClientX = e.clientX;
      lastClientY = e.clientY;
      dom.mapViewport.classList.add('is-dragging');
    } else if (cam.pointers.size === 2) {
      const [p1, p2] = Array.from(cam.pointers.values());
      cam.lastPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      cam.lastMidX = (p1.x + p2.x) / 2;
      cam.lastMidY = (p1.y + p2.y) / 2;
    }
    wake();
  });

  dom.mapViewport.addEventListener('pointermove', (e) => {
    if (!cam.pointers.has(e.pointerId)) return;
    cam.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (cam.pointers.size === 2) {
      const [p1, p2] = Array.from(cam.pointers.values());
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;

      if (cam.lastPinchDist > 4) {
        zoomAtClientPoint(cam.tz * (dist / cam.lastPinchDist), midX, midY);
      }

      const totalScale = cam.fitScale * cam.tz;
      const panNext = clampCamera(
        cam.tx - (midX - cam.lastMidX) / totalScale,
        cam.ty - (midY - cam.lastMidY) / totalScale,
        cam.tz
      );
      cam.tx = panNext.cx;
      cam.ty = panNext.cy;

      cam.lastPinchDist = dist;
      cam.lastMidX = midX;
      cam.lastMidY = midY;
      wake();
      return;
    }

    if (cam.isDragging) {
      const dx = e.clientX - lastClientX;
      const dy = e.clientY - lastClientY;
      lastClientX = e.clientX;
      lastClientY = e.clientY;

      const totalScale = cam.fitScale * cam.tz;
      const worldDX = -dx / totalScale;
      const worldDY = -dy / totalScale;

      const clamped = clampCamera(cam.tx + worldDX, cam.ty + worldDY, cam.tz);
      cam.tx = clamped.cx;
      cam.ty = clamped.cy;
      cam.vx = worldDX * 0.68;
      cam.vy = worldDY * 0.68;
      setActiveRegionChip(null);
      wake();
    }
  });

  function endPointer(e) {
    if (!cam.pointers.has(e.pointerId)) return;
    cam.pointers.delete(e.pointerId);

    if (cam.pointers.size < 2) cam.lastPinchDist = 0;

    if (cam.pointers.size === 1) {
      const [remaining] = Array.from(cam.pointers.values());
      lastClientX = remaining.x;
      lastClientY = remaining.y;
    } else if (cam.pointers.size === 0) {
      cam.isDragging = false;
      dom.mapViewport.classList.remove('is-dragging');
      wake();
    }
  }

  dom.mapViewport.addEventListener('pointerup', endPointer);
  dom.mapViewport.addEventListener('pointercancel', endPointer);

  dom.zoomInBtn.addEventListener('click', () => {
    const rect = dom.mapViewport.getBoundingClientRect();
    zoomAtClientPoint(cam.tz * 1.45, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });

  dom.zoomOutBtn.addEventListener('click', () => {
    const rect = dom.mapViewport.getBoundingClientRect();
    zoomAtClientPoint(cam.tz / 1.45, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });

  dom.zoomResetBtn.addEventListener('click', () => {
    flyTo(WORLD_W / 2, WORLD_H / 2, 1, 'all');
  });

  for (const chip of dom.regionChips) {
    chip.addEventListener('click', () => {
      const key = chip.dataset.regionPreset;
      const preset = REGION_PRESETS[key];
      if (preset) {
        flyTo(preset.x, preset.y, preset.zoom, key);
      }
    });
  }

  resize();

  return {
    resize,
    flyTo,
    refreshLabels: () => applyTransformDOM(),
  };
}

// ============================================================================
// 4. RENDER EXACT PORTUGAL + MADEIRA + AÇORES VECTOR GEOMETRY & EXACT PINS
// ============================================================================

function renderMapGeometry() {
  // Ultra-fast solid vector pop-shadow (replaces slow feDropShadow SVG filter!)
  const shadowGroup = createSvgEl('g', {
    class: 'land-vector-shadow',
    transform: 'translate(6 8)',
    'aria-hidden': 'true',
  });
  for (const dist of PORTUGAL_DISTRICTS) {
    shadowGroup.appendChild(createSvgEl('path', { d: dist.d }));
  }
  dom.mainlandLayer.appendChild(shadowGroup);

  // Bold seamless exterior coastline underlay
  const underlayGroup = createSvgEl('g', { class: 'mainland-coast-underlay', 'aria-hidden': 'true' });
  for (const dist of PORTUGAL_DISTRICTS) {
    underlayGroup.appendChild(createSvgEl('path', { d: dist.d }));
  }
  dom.mainlandLayer.appendChild(underlayGroup);

  // 18 Mainland Districts on top with crisp solid fill & subtle internal borders
  const mainlandFrag = document.createDocumentFragment();
  for (const dist of PORTUGAL_DISTRICTS) {
    const path = createSvgEl('path', {
      d: dist.d,
      class: 'district-path',
      'data-district': dist.name,
    });
    path.addEventListener('pointerenter', () => {
      dom.districtHoverPill.textContent = `Distrito: ${dist.name}`;
      dom.districtHoverPill.classList.add('is-visible');
    });
    path.addEventListener('pointerleave', () => {
      dom.districtHoverPill.classList.remove('is-visible');
    });
    mainlandFrag.appendChild(path);
  }
  dom.mainlandLayer.appendChild(mainlandFrag);

  // Madeira Archipelago (fast vector offset shadow + island path)
  if (MADEIRA_PATH) {
    const madShadow = createSvgEl('g', { class: 'land-vector-shadow', transform: 'translate(4 5)', 'aria-hidden': 'true' });
    madShadow.appendChild(createSvgEl('path', { d: MADEIRA_PATH }));
    dom.madeiraLayer.appendChild(madShadow);
    dom.madeiraLayer.appendChild(
      createSvgEl('path', {
        d: MADEIRA_PATH,
        class: 'island-path island-path-highlight',
      })
    );
  }

  // Azores Archipelago (fast vector offset shadow + all 9 islands)
  const azShadow = createSvgEl('g', { class: 'land-vector-shadow', transform: 'translate(3 4)', 'aria-hidden': 'true' });
  const azFrag = document.createDocumentFragment();
  for (const island of AZORES_ISLANDS) {
    azShadow.appendChild(createSvgEl('path', { d: island.d }));
    azFrag.appendChild(
      createSvgEl('path', {
        d: island.d,
        class: island.isSaoMiguel ? 'island-path island-path-highlight' : 'island-path',
      })
    );
  }
  dom.azoresLayer.appendChild(azShadow);
  dom.azoresLayer.appendChild(azFrag);
}

function formatShortDates(sessions) {
  const uniqueDates = [...new Set(sessions.map((s) => s.posterDate))];
  return uniqueDates.join(' - ');
}

function renderMapPins() {
  const pinsFrag = document.createDocumentFragment();
  const intlFrag = document.createDocumentFragment();
  mapPinRecords.length = 0;

  for (const city of TOUR_CITIES) {
    const status = getCityStatus(city);
    const shortDates = formatShortDates(city.sessions);
    const sessionWord = city.sessions.length === 1 ? 'sessão' : 'sessões';

    if (city.region === 'international') {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `intl-pin-btn status-${status}`;
      btn.dataset.cityId = city.id;
      btn.setAttribute(
        'aria-label',
        `${city.name} (${city.district}) — ${shortDates}. Ver sala e comprar bilhetes`
      );

      const statusChip =
        status === 'soldout'
          ? '<span class="intl-soldout-tag">ESGOTADO</span>'
          : '<span class="intl-buy-tag">Bilhetes ↗</span>';

      btn.innerHTML = `
        <span class="intl-top-line">
          <span class="intl-city-name">${city.posterName}</span>
          <span class="intl-country">${city.countryCode || ''}</span>
        </span>
        <span class="intl-bottom-line">
          <span class="intl-date">${shortDates}</span>
          ${statusChip}
        </span>
      `;
      btn.addEventListener('click', () => openCityDialog(city.id));
      btn.addEventListener('pointerenter', () => setHighlightedCity(city.id));
      btn.addEventListener('pointerleave', () => setHighlightedCity(null));
      btn.addEventListener('focus', () => setHighlightedCity(city.id));
      btn.addEventListener('blur', () => setHighlightedCity(null));
      li.appendChild(btn);
      intlFrag.appendChild(li);
      continue;
    }

    const coord = CITY_COORDS[city.id];
    if (!coord) continue;

    const labelSide = LEFT_LABEL_CITIES.has(city.id) ? 'left' : 'right';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `map-pin status-${status}${city.featured ? ' is-featured' : ''} label-${labelSide}`;
    btn.dataset.cityId = city.id;
    btn.setAttribute(
      'aria-label',
      `${city.name} — ${city.venue}, ${city.sessions.length} ${sessionWord} (${shortDates}). Abrir detalhes e link de bilhetes`
    );

    const countHtml =
      city.sessions.length > 1
        ? `<span class="pin-count" aria-hidden="true">${city.sessions.length}</span>`
        : '';

    // Exact 1:1 mathematically centered inline SVGs matching the Map Legend!
    const pinIconSvg = city.featured
      ? '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M8 1.4l1.95 4.02 4.43.62-3.22 3.12.78 4.41L8 11.46l-3.94 2.11.78-4.41L1.62 6.04l4.43-.62L8 1.4z"/></svg>'
      : status === 'soldout'
        ? '<svg viewBox="0 0 12 12" width="9" height="9" fill="none"><path d="M3 3l6 6M9 3L3 9" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>'
        : '<svg viewBox="0 0 12 12" width="10" height="10" fill="none"><path d="M2.5 6.3L5 8.8L9.6 3.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    btn.innerHTML = `
      <span class="pin-city-tag" aria-hidden="true">${city.posterName}</span>
      <span class="pin-body" aria-hidden="true">
        ${pinIconSvg}
        ${countHtml}
      </span>
      <span class="pin-tooltip" aria-hidden="true">
        <span>${city.posterName}</span>
        <span class="pin-tooltip-date">${shortDates}</span>
      </span>
    `;

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openCityDialog(city.id);
    });
    btn.addEventListener('pointerenter', () => setHighlightedCity(city.id));
    btn.addEventListener('pointerleave', () => setHighlightedCity(null));
    btn.addEventListener('focus', () => setHighlightedCity(city.id));
    btn.addEventListener('blur', () => setHighlightedCity(null));

    pinsFrag.appendChild(btn);

    // Priority order for collision-free labels: Arenas (3) > Islands (2.5) > Available (2) > Soldout (1)
    const isIsland = city.region === 'madeira' || city.region === 'azores';
    const priority = city.featured ? 3 : isIsland ? 2.5 : status === 'available' ? 2 : 1;
    // Fast accurate pixel width estimate for Barlow Condensed 0.76rem uppercase
    const estWidth = Math.max(42, Math.ceil(city.posterName.length * 6.4 + 14));

    mapPinRecords.push({
      el: btn,
      city,
      wx: coord.x,
      wy: coord.y,
      labelSide,
      featured: Boolean(city.featured),
      priority,
      labelWidth: estWidth,
    });
  }

  // Sort records by priority descending so Arenas & Available cities always win label space first
  mapPinRecords.sort((a, b) => b.priority - a.priority);

  dom.pinsLayer.appendChild(pinsFrag);
  dom.intlList.appendChild(intlFrag);
}

// ============================================================================
// 5. FILTERING, SEARCH & SYNCHRONIZED POSTER LIST
// ============================================================================

function sessionMatchesFilter(city, session, filter) {
  switch (filter) {
    case 'available':
      return session.status === 'available';
    case 'soldout':
      return session.status === 'soldout';
    case 'islands':
      return city.region === 'madeira' || city.region === 'azores';
    case 'international':
      return city.region === 'international';
    case 'all':
    default:
      return true;
  }
}

function cityMatchesSearch(city, query) {
  if (!query) return true;
  const haystack = normalizeText(
    `${city.name} ${city.posterName} ${city.district} ${city.venue} ${city.sessions.map((s) => `${s.posterDate} ${s.fullDate} ${s.platform}`).join(' ')}`
  );
  return haystack.includes(query);
}

function updateFilterCounts() {
  const counts = {
    all: allPosterRows.length,
    available: allPosterRows.filter(({ session }) => session.status === 'available').length,
    soldout: allPosterRows.filter(({ session }) => session.status === 'soldout').length,
    islands: allPosterRows.filter(({ city }) => city.region === 'madeira' || city.region === 'azores').length,
    international: allPosterRows.filter(({ city }) => city.region === 'international').length,
  };

  for (const [key, val] of Object.entries(counts)) {
    const el = document.getElementById(`count-${key}`);
    if (el) el.textContent = String(val);
  }
}

function renderStatusBadgeHtml(status) {
  if (status === 'soldout') {
    return '<span class="poster-row-badge badge-soldout">ESGOTADO</span>';
  }
  return '<span class="poster-row-badge badge-available">BILHETES</span>';
}

function renderFilteredTour({ silent = false } = {}) {
  const query = normalizeText(state.search);
  const matchingRows = allPosterRows.filter(
    ({ city, session }) => sessionMatchesFilter(city, session, state.filter) && cityMatchesSearch(city, query)
  );

  const matchingCityIds = new Set(matchingRows.map(({ city }) => city.id));

  const allPinControls = document.querySelectorAll('.map-pin, .intl-pin-btn');
  for (const pin of allPinControls) {
    pin.classList.toggle('is-dimmed', !matchingCityIds.has(pin.dataset.cityId));
  }
  if (mapCamera) {
    mapCamera.refreshLabels();
  }

  dom.posterDatesList.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const { city, session } of matchingRows) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'poster-date-btn';
    btn.dataset.cityId = city.id;

    const statusText = session.status === 'soldout' ? 'Esgotado' : `Bilhetes disponíveis (${session.platform})`;
    btn.setAttribute('aria-label', `${city.name}, ${session.fullDate} — ${statusText}. Abrir detalhes e bilheteira`);

    btn.innerHTML = `
      <span class="poster-row-text">
        <span class="poster-row-main">
          <span>${city.posterName}</span>
          <span class="poster-row-sep" aria-hidden="true">-</span>
          <span class="poster-row-date">${session.posterDate}</span>
        </span>
        <span class="poster-row-sub">${city.venue} - ${session.platform}</span>
      </span>
      ${renderStatusBadgeHtml(session.status)}
    `;

    btn.addEventListener('click', () => {
      const coord = CITY_COORDS[city.id];
      if (coord && mapCamera) {
        mapCamera.flyTo(coord.x, coord.y, 2.35);
      }
      openCityDialog(city.id);
    });
    btn.addEventListener('pointerenter', () => setHighlightedCity(city.id));
    btn.addEventListener('pointerleave', () => setHighlightedCity(null));
    btn.addEventListener('focus', () => setHighlightedCity(city.id));
    btn.addEventListener('blur', () => setHighlightedCity(null));

    li.appendChild(btn);
    frag.appendChild(li);
  }

  dom.posterDatesList.appendChild(frag);
  dom.posterEmptyState.hidden = matchingRows.length > 0;
  dom.posterListCounter.textContent = matchingRows.length === 1 ? '1 data' : `${matchingRows.length} datas`;

  if (!silent) {
    announce(`${matchingRows.length} datas apresentadas no mapa e na lista.`);
  }
}

function setFilter(nextFilter, { silent = false } = {}) {
  state.filter = nextFilter;
  for (const pill of dom.filterPills) {
    const active = pill.dataset.filter === nextFilter;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-pressed', String(active));
  }
  renderFilteredTour({ silent });
}

function setHighlightedCity(cityId) {
  state.highlightedCityId = cityId;
  const targets = document.querySelectorAll('[data-city-id]');
  for (const el of targets) {
    el.classList.toggle('is-highlighted', Boolean(cityId) && el.dataset.cityId === cityId);
  }
}

// ============================================================================
// 6. NATIVE <dialog> WITH LIVE PLATFORM SEAT COUNTS & OFFICIAL SALE LINKS
// ============================================================================

const AUTO_REFRESH_MS = 5 * 60 * 1000; // Automatic background refresh every 5 minutes
const liveCityCache = new Map();
let activeDialogCityId = null;
let dialogRequestSeq = 0;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSeatBadgeHtml(liveInfo, fallbackStatus) {
  if (!liveInfo) {
    return '<span class="seat-pill seat-pill-loading">A consultar lugares livres...</span>';
  }

  if (typeof liveInfo.seatsCount === 'number') {
    if (liveInfo.seatsCount === 0) {
      return '<span class="seat-pill seat-pill-soldout">0 lugares livres - Esgotado</span>';
    }
    const word = liveInfo.seatsCount === 1 ? 'lugar livre' : 'lugares livres';
    const cls = liveInfo.seatsCount <= 15 ? 'seat-pill-low' : 'seat-pill-open';
    const capNote =
      typeof liveInfo.totalCapacity === 'number' && liveInfo.totalCapacity > liveInfo.seatsCount
        ? ` de ${liveInfo.totalCapacity}`
        : '';
    return `<span class="seat-pill ${cls}">${liveInfo.seatsCount} ${word}${capNote}</span>`;
  }

  if (typeof liveInfo.seatsMin === 'number' && liveInfo.seatsMin > 0) {
    return `<span class="seat-pill seat-pill-open">${liveInfo.seatsMin}+ lugares livres</span>`;
  }

  const effectiveStatus = liveInfo.status || fallbackStatus;
  if (effectiveStatus === 'soldout') {
    return '<span class="seat-pill seat-pill-soldout">Esgotado</span>';
  }
  return '<span class="seat-pill seat-pill-open">Bilhetes disponíveis</span>';
}

function buildZonesHtml(liveInfo) {
  if (!liveInfo?.zones?.length) return '';
  const items = liveInfo.zones
    .map((z) => {
      const isSold = z.status === 'soldout' || z.seats === 0;
      const isLow = !isSold && typeof z.seats === 'number' && z.seats <= 10;
      const countText = isSold
        ? 'Esgotado'
        : typeof z.seats === 'number'
          ? z.seatsExact
            ? `${z.seats} ${z.seats === 1 ? 'livre' : 'livres'}`
            : `${z.seats}+ livres`
          : 'Disponível';
      const priceText = z.price ? ` - ${escapeHtml(z.price)}` : '';
      return `<li class="zone-chip${isSold ? ' is-zone-soldout' : ''}${isLow ? ' is-zone-low' : ''}">
        <span>${escapeHtml(z.name)}</span>
        <span class="zone-chip-count">${countText}</span>
        ${priceText ? `<span>${priceText}</span>` : ''}
      </li>`;
    })
    .join('');
  return `<ul class="session-zones-list" role="list">${items}</ul>`;
}

function renderDialogSessions(city, livePayload = null, { loading = false } = {}) {
  const liveBySessionId = new Map((livePayload?.sessions || []).map((s) => [s.sessionId, s]));

  dom.dialogSessionsList.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const session of city.sessions) {
    const liveInfo = loading ? null : liveBySessionId.get(session.id) || null;
    const effectiveStatus = liveInfo?.status || session.status;
    const isSoldOut = effectiveStatus === 'soldout';

    const li = document.createElement('li');
    li.className = `dialog-session-row${isSoldOut ? ' is-soldout' : ''}`;

    const actionLabel = isSoldOut ? 'Esgotado ↗' : `${session.platform} ↗`;
    const accessibleLabel = isSoldOut
      ? `Ver sessão esgotada de ${city.name} (${session.fullDate}) em ${session.platform}`
      : `Comprar bilhetes para ${city.name} (${session.fullDate}) em ${session.platform}`;

    const priceHtml = liveInfo?.priceRange
      ? `<span class="price-pill">${escapeHtml(liveInfo.priceRange)}</span>`
      : '';

    const zonesHtml = buildZonesHtml(liveInfo);
    const noteHtml = liveInfo?.note ? `<p class="session-live-note">${escapeHtml(liveInfo.note)}</p>` : '';

    li.innerHTML = `
      <div class="dialog-session-top">
        <div class="dialog-session-meta">
          <span class="dialog-session-date">${escapeHtml(session.fullDate)}</span>
          <span class="dialog-session-platform">Bilheteira oficial: ${escapeHtml(session.platform)}</span>
        </div>
        <a
          href="${escapeHtml(session.url)}"
          class="session-buy-link${isSoldOut ? ' is-soldout-link' : ''}"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="${escapeHtml(accessibleLabel)}"
        >${escapeHtml(actionLabel)}</a>
      </div>
      <div class="session-live-summary">
        ${buildSeatBadgeHtml(liveInfo, session.status)}
        ${priceHtml}
      </div>
      ${zonesHtml}
      ${noteHtml}
    `;
    frag.appendChild(li);
  }
  dom.dialogSessionsList.appendChild(frag);

  // Update main CTA button according to effective (possibly live-updated) status
  const primarySession = getPrimaryTicketSession(city);
  const allSoldOut = city.sessions.every((s) => s.status === 'soldout');

  dom.dialogTicketlineLink.href = primarySession.url;
  dom.dialogTicketlineLink.classList.toggle('is-soldout-cta', allSoldOut);

  if (allSoldOut) {
    dom.dialogTicketlineLabel.textContent = `VER PÁGINA OFICIAL (${primarySession.platform.toUpperCase()})`;
    dom.dialogTicketlineNote.textContent =
      'Todas as sessões nesta cidade estão esgotadas — podes verificar a página oficial para eventuais novas vagas.';
  } else {
    dom.dialogTicketlineLabel.textContent = `COMPRAR BILHETES — ${primarySession.platform.toUpperCase()}`;
    dom.dialogTicketlineNote.textContent =
      `Redirecionamento direto para o link oficial de venda (${primarySession.platform}) para ${city.name}.`;
  }
}

function syncLiveAvailabilityToCity(city, livePayload) {
  if (!livePayload?.sessions?.length) return;
  let changed = false;

  for (const liveSess of livePayload.sessions) {
    if (!liveSess.live) continue;
    const target = city.sessions.find((s) => s.id === liveSess.sessionId);
    if (!target) continue;
    if ((liveSess.status === 'available' || liveSess.status === 'soldout') && target.status !== liveSess.status) {
      target.status = liveSess.status;
      changed = true;
    }
  }

  if (!changed) return;

  // Sync updated status to map pin icon/classes, Europa card, filter counts, and poster list
  const newCityStatus = getCityStatus(city);
  const pinRec = mapPinRecords.find((r) => r.city.id === city.id);
  if (pinRec) {
    pinRec.el.classList.remove('status-available', 'status-soldout');
    pinRec.el.classList.add(`status-${newCityStatus}`);
    const body = pinRec.el.querySelector('.pin-body');
    if (body && !city.featured) {
      const countChip = body.querySelector('.pin-count');
      const iconSvg =
        newCityStatus === 'soldout'
          ? '<svg viewBox="0 0 12 12" width="9" height="9" fill="none"><path d="M3 3l6 6M9 3L3 9" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg>'
          : '<svg viewBox="0 0 12 12" width="10" height="10" fill="none"><path d="M2.5 6.3L5 8.8L9.6 3.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      body.innerHTML = iconSvg + (countChip ? countChip.outerHTML : '');
    }
  }

  if (city.region === 'international') {
    const intlBtn = dom.intlList.querySelector(`.intl-pin-btn[data-city-id="${city.id}"]`);
    if (intlBtn) {
      intlBtn.classList.remove('status-available', 'status-soldout');
      intlBtn.classList.add(`status-${newCityStatus}`);
      const oldTag = intlBtn.querySelector('.intl-soldout-tag, .intl-buy-tag');
      if (oldTag) {
        oldTag.outerHTML =
          newCityStatus === 'soldout'
            ? '<span class="intl-soldout-tag">ESGOTADO</span>'
            : '<span class="intl-buy-tag">Bilhetes ↗</span>';
      }
    }
  }

  updateFilterCounts();
  renderFilteredTour({ silent: true });
}

let liveApiAvailable = /\.github\.io$/i.test(window.location.hostname) ? false : null;

async function fetchStaticAvailabilitySnapshot() {
  const cacheBust = Math.floor(Date.now() / 60000);
  const res = await fetch(`./data/live-availability.json?v=${cacheBust}`, { cache: 'no-store' });
  if (!res.ok) return null;
  const snap = await res.json();
  return snap?.cities ? snap : null;
}

function applyAvailabilitySnapshot(snap) {
  if (!snap?.cities) return;
  const now = Date.now();
  for (const [cityId, payload] of Object.entries(snap.cities)) {
    const city = cityById.get(cityId);
    if (!city) continue;
    liveCityCache.set(cityId, { fetchedAt: now, payload });
    syncLiveAvailabilityToCity(city, payload);
  }
}

async function fetchLiveAvailabilitySnapshot() {
  if (liveApiAvailable !== false) {
    try {
      const res = await fetch('/api/availability/all', { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const snap = await res.json();
        if (snap?.cities) {
          liveApiAvailable = true;
          return snap;
        }
      }
      liveApiAvailable = false;
    } catch {
      liveApiAvailable = false;
    }
  }
  return fetchStaticAvailabilitySnapshot();
}

async function loadLiveAvailabilityForCity(city, { force = false } = {}) {
  const reqId = ++dialogRequestSeq;

  const cached = liveCityCache.get(city.id);
  const isFresh = cached && Date.now() - cached.fetchedAt < AUTO_REFRESH_MS;

  if (!force && isFresh) {
    renderDialogSessions(city, cached.payload, { loading: false });
    return;
  }

  renderDialogSessions(city, null, { loading: true });

  try {
    let payload = null;

    if (liveApiAvailable !== false) {
      const url = `/api/availability?cityId=${encodeURIComponent(city.id)}`;
      const res = await fetch(url, { cache: 'no-store' });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        liveApiAvailable = true;
        payload = await res.json();
        liveCityCache.set(city.id, { fetchedAt: Date.now(), payload });
        syncLiveAvailabilityToCity(city, payload);
      } else {
        liveApiAvailable = false;
      }
    }

    if (!payload) {
      const snap = await fetchStaticAvailabilitySnapshot();
      if (snap) {
        applyAvailabilitySnapshot(snap);
        payload = liveCityCache.get(city.id)?.payload || null;
      }
    }

    if (!payload) throw new Error('Unavailable');

    // Ignore stale response if user switched to another city
    if (reqId !== dialogRequestSeq || activeDialogCityId !== city.id) return;

    renderDialogSessions(city, payload, { loading: false });
  } catch {
    if (reqId !== dialogRequestSeq || activeDialogCityId !== city.id) return;

    const fallbackPayload = {
      sessions: city.sessions.map((s) => ({
        sessionId: s.id,
        live: false,
        status: s.status,
        seatsCount: null,
        priceRange: city.fallbackPrice || null,
        note: null,
      })),
    };
    renderDialogSessions(city, fallbackPayload, { loading: false });
  }
}

// Background 5-minute auto-sync across all cities so sold-out states update automatically
async function syncAllCitiesInBackground() {
  try {
    const snap = await fetchLiveAvailabilitySnapshot();
    if (!snap?.cities) return;

    applyAvailabilitySnapshot(snap);

    // If a dialog is currently open, refresh its contents automatically too
    if (dom.dialog.open && activeDialogCityId) {
      const activeCity = cityById.get(activeDialogCityId);
      const entry = liveCityCache.get(activeDialogCityId);
      if (activeCity && entry) {
        renderDialogSessions(activeCity, entry.payload, { loading: false });
      }
    }
  } catch {
    // Silent fallback when offline
  }
}

function initAutoAvailabilitySync() {
  syncAllCitiesInBackground();
  setInterval(() => {
    syncAllCitiesInBackground();
  }, AUTO_REFRESH_MS);
}

function openCityDialog(cityId) {
  const city = cityById.get(cityId);
  if (!city) return;

  activeDialogCityId = cityId;

  const regionText =
    city.region === 'mainland'
      ? `${REGION_LABELS.mainland} - ${city.district}`
      : city.region === 'international'
        ? `${REGION_LABELS.international} - ${city.district}`
        : REGION_LABELS[city.region];

  dom.dialogRegion.textContent = regionText;
  dom.dialogTitle.textContent = city.name;
  dom.dialogVenue.textContent = city.venue;
  dom.dialogSessionsHeading.textContent =
    city.sessions.length === 1 ? 'Data & Bilheteira Oficial' : `Datas & Bilheteira Oficial (${city.sessions.length} sessões)`;

  if (!dom.dialog.open) {
    dom.dialog.showModal();
  }

  loadLiveAvailabilityForCity(city, { force: false });
}

function initDialogFallbacks() {
  dom.dialog.addEventListener('close', () => {
    dom.dialog.returnValue = '';
    activeDialogCityId = null;
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dom.dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dom.dialog);
    });
    dom.dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dom.dialog)) {
        dom.dialog.close();
      }
    });
  }
}

// ============================================================================
// 7. EVENT WIRING & BOOT
// ============================================================================

function initNavigation() {
  document.addEventListener('click', (e) => {
    const navTrigger = e.target.closest('[data-nav]');
    if (navTrigger) {
      e.preventDefault();
      navigateTo(navTrigger.dataset.nav, {
        filterPreset: navTrigger.dataset.filterPreset || null,
      });
      return;
    }

    const jumpTrigger = e.target.closest('[data-jump-city]');
    if (jumpTrigger) {
      e.preventDefault();
      navigateTo('tour', {
        filterPreset: 'all',
        openCityId: jumpTrigger.dataset.jumpCity,
      });
    }
  });

  window.addEventListener('hashchange', () => {
    const target = getValidView(window.location.hash);
    if (target !== state.view) {
      navigateTo(target, { pushHash: false, focusHeading: true });
    }
  });
}

function initTourControls() {
  for (const pill of dom.filterPills) {
    pill.addEventListener('click', () => setFilter(pill.dataset.filter));
  }

  let searchDebounce = null;
  dom.searchInput.addEventListener('input', (e) => {
    state.search = e.target.value;
    dom.searchClear.hidden = !state.search;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => renderFilteredTour(), 130);
  });

  dom.searchClear.addEventListener('click', () => {
    state.search = '';
    dom.searchInput.value = '';
    dom.searchClear.hidden = true;
    renderFilteredTour();
    dom.searchInput.focus();
  });

  dom.resetFiltersBtn.addEventListener('click', () => {
    state.search = '';
    dom.searchInput.value = '';
    dom.searchClear.hidden = true;
    setFilter('all');
  });
}

function boot() {
  initInteractive3DLogo();
  renderMapGeometry();
  renderMapPins();
  mapCamera = createFluidMapCamera();
  updateFilterCounts();
  renderFilteredTour({ silent: true });
  initDialogFallbacks();
  initNavigation();
  initTourControls();
  initAutoAvailabilitySync();

  const initialView = getValidView(window.location.hash);
  applyViewDOM(initialView);
}

boot();
