// Panel frontend — plain JS, talks to the REST API in src/api.mjs
// (served by server/dev.mjs locally and src/worker.js on Cloudflare).
// Passwords are NEVER handled here: the accounts section only stores
// non-sensitive metadata; "看密码" jumps to the Bitwarden web vault.
// Skin: Tabler (@tabler/core + Tabler Icons webfont via CDN, see index.html).
//
// Views: dashboard (stats + global search + todos + recent activity),
// section (memory / resources / accounts with tag & source filters),
// settings (layout, tag registry, source registry).

const state = {
  view: 'dashboard',           // dashboard | section | settings
  section: 'memory',           // memory | resources | accounts
  tagFilter: '',               // '' = all, '__none__' = untagged, else tag name
  sourceFilter: '',            // memory only; '' = all, '__none__' = no source
  dateFilter: '',              // memory only; '' = all days, else 'YYYY-MM-DD' matched against the memory's own `date` (falling back to the Shanghai day of `created`)
  levelFilter: '',             // memory only; '' = all levels, else 'long' | 'short'
  listPage: 1,                 // section list pagination (memory/resources/accounts), PAGE_SIZE rows per page
  todoTagFilter: '',           // dashboard todo list; '' = all, '__none__' = untagged only
  editingId: null,
  editingTodoId: null,
  confirmingDeleteId: null,   // todo row with the inline delete bar open
  confirmingEntryDeleteId: null, // section entry card with the inline delete bar open
  confirmDestroy: false,      // the open bar asks for permanent destruction, not a soft delete
};
const SECTION_TITLES = { memory: 'AI 记忆', resources: '资源', accounts: '账号目录', todos: '待办备忘', tags: '标签', sources: '来源' };
const TAG_SECTION_LABELS = { memory: 'AI 记忆', resources: '资源', accounts: '账号目录', todos: '待办' };
const SECTION_ICONS = { memory: 'ti-brain', resources: 'ti-books', accounts: 'ti-key', todos: 'ti-list-check', tags: 'ti-tag', sources: 'ti-robot' };
// Section lists (memory / resources / accounts) paginate at this many
// rows per page, applied AFTER the active filter + sort. Todos keep
// their date-grouped rendering and are not paginated.
const PAGE_SIZE = 20;
const $ = (id) => document.getElementById(id);

// If Tabler's CSS failed to load (offline / CDN down), flag it so style.css
// can fall back to a minimal structural layout.
if (!getComputedStyle(document.documentElement).getPropertyValue('--tblr-blue').trim()) {
  document.documentElement.classList.add('tabler-missing');
}

async function api(path, options) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- motion helpers ----------
// One motion language for the whole panel (tokens in style.css, modelled
// on Material 3's published durations/easings and Tabler's own component
// transitions). Height animations measure the element and transition the
// height — the standard pre-`interpolate-size` technique — and every
// helper collapses to an instant show/hide under reduced motion.
const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const MOTION_ENTER = 'cubic-bezier(0.05, 0.7, 0.1, 1)';
const MOTION_EXIT = 'cubic-bezier(0.3, 0, 0.8, 0.15)';
const scrollBehavior = () => (prefersReducedMotion() ? 'auto' : 'smooth');

function slideDown(el, dur = 260) {
  if (!el) return;
  const gen = (el._slideGen = (el._slideGen || 0) + 1); // supersedes any in-flight slideUp
  el.hidden = false;
  if (prefersReducedMotion()) return;
  const h = el.scrollHeight;
  el.style.overflow = 'hidden';
  el.style.height = '0px';
  el.style.opacity = '0';
  void el.offsetHeight; // make the start state observable before transitioning
  el.style.transition = `height ${dur}ms ${MOTION_ENTER}, opacity ${dur}ms ${MOTION_ENTER}`;
  el.style.height = `${h}px`;
  el.style.opacity = '1';
  const done = () => {
    if (el._slideGen !== gen) return; // a newer slide took over this node
    el.style.transition = ''; el.style.height = ''; el.style.overflow = ''; el.style.opacity = '';
    el.removeEventListener('transitionend', done);
  };
  el.addEventListener('transitionend', done);
  setTimeout(done, dur + 80); // safety net if transitionend is swallowed
}

// Expand an already-visible element from zero height (used for nodes a
// re-render has just produced, e.g. the done-group container).
function expandInPlace(el, dur = 260) {
  if (!el || prefersReducedMotion()) return;
  const h = el.scrollHeight;
  el.style.overflow = 'hidden';
  el.style.height = '0px';
  el.style.opacity = '0';
  void el.offsetHeight;
  el.style.transition = `height ${dur}ms ${MOTION_ENTER}, opacity ${dur}ms ${MOTION_ENTER}`;
  el.style.height = `${h}px`;
  el.style.opacity = '1';
  const done = () => {
    el.style.transition = ''; el.style.height = ''; el.style.overflow = ''; el.style.opacity = '';
    el.removeEventListener('transitionend', done);
  };
  el.addEventListener('transitionend', done);
  setTimeout(done, dur + 80);
}

function slideUp(el, dur = 200) {
  return new Promise((resolve) => {
    if (!el || el.hidden) { resolve(); return; }
    const gen = (el._slideGen = (el._slideGen || 0) + 1); // supersedes any in-flight slideDown
    if (prefersReducedMotion()) { el.hidden = true; resolve(); return; }
    const h = el.scrollHeight;
    el.style.overflow = 'hidden';
    el.style.height = `${h}px`;
    void el.offsetHeight;
    el.style.transition = `height ${dur}ms ${MOTION_EXIT}, opacity ${dur}ms ${MOTION_EXIT}`;
    el.style.height = '0px';
    el.style.opacity = '0';
    const done = () => {
      if (el._slideGen !== gen) { resolve(); return; } // a newer slide took over
      el.hidden = true;
      el.style.transition = ''; el.style.height = ''; el.style.overflow = ''; el.style.opacity = '';
      el.removeEventListener('transitionend', done);
      resolve();
    };
    el.addEventListener('transitionend', done);
    setTimeout(done, dur + 80);
  });
}

// ---------- serial mutation queue ----------
// Every write goes through ONE promise chain (the standard serial-queue
// pattern): at most one mutation request is ever in flight, so rapid
// clicking can no longer make parallel writes race the same JSON file
// on the server. Reads are unaffected. Callers keep their optimistic
// updates and rollbacks; the queue only orders the network traffic.
let mutationChain = Promise.resolve();
function enqueueMutation(fn) {
  const run = mutationChain.then(() => fn());
  mutationChain = run.then(() => {}, () => {});
  return run;
}
function apiMut(path, options) {
  return enqueueMutation(() => api(path, options));
}

// Keys of entries with a queued/in-flight write ('todo:<id>',
// 'entry:<id>'). Renderers disable that entry's edit/delete buttons
// while its write is pending; the todo checkbox stays live because
// toggles are coalesced instead (see toggleTodo).
const busyKeys = new Set();

// ---------- toast (success feedback) ----------
function showToast(msg) {
  let box = $('vault-toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'vault-toasts';
    box.className = 'vault-toasts';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = 'vault-toast';
  el.innerHTML = `<i class="ti ti-check me-2"></i><span>${esc(msg)}</span>`;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('hide');
    setTimeout(() => el.remove(), 300);
  }, 2200);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function localDateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function localDateTimeStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${localDateStr(d)}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
// '2026-12-05T09:30' -> '12-05 09:30'
function remindLabel(remindAt) {
  return remindAt ? `${remindAt.slice(5, 10)} ${remindAt.slice(11, 16)}` : '';
}

// ---------- layout switching (Tabler) ----------
// Three independent choices, persisted in localStorage ('pv-layout'):
//   nav:   vertical (sidebar) | top (horizontal bar)  -> <html data-bs-navbar-position>
//   width: fluid (container-fluid) | boxed (container-xl-like cap) -> <html data-width>
//   theme: light | dark -> <html data-bs-theme>
// The controls live ONLY on the settings page (per spec); the <head> inline
// script in index.html applies saved values before first paint.
const layout = { nav: 'vertical', width: 'fluid', theme: 'light' };
try { Object.assign(layout, JSON.parse(localStorage.getItem('pv-layout') || '{}')); } catch { /* keep defaults */ }

function applyLayout() {
  const d = document.documentElement;
  d.dataset.bsNavbarPosition = layout.nav === 'top' ? 'horizontal' : 'vertical';
  d.dataset.width = layout.width === 'boxed' ? 'boxed' : 'fluid';
  d.dataset.bsTheme = layout.theme === 'dark' ? 'dark' : 'light';
  document.querySelectorAll('[data-layout-set]').forEach((b) =>
    b.classList.toggle('active', layout[b.dataset.layoutSet] === b.dataset.layoutValue));
}
document.querySelectorAll('.layout-settings').forEach((mount) =>
  mount.appendChild($('layout-settings-template').content.cloneNode(true)));
document.querySelectorAll('[data-layout-set]').forEach((b) =>
  b.addEventListener('click', () => {
    layout[b.dataset.layoutSet] = b.dataset.layoutValue;
    try { localStorage.setItem('pv-layout', JSON.stringify(layout)); } catch { /* private mode */ }
    applyLayout();
  }));
applyLayout();

// ---------- registries (per-section tag pools / sources) ----------
let tagPools = { memory: [], resources: [], accounts: [], todos: [] }; // section -> [{name, count}]
let sourceRegistry = []; // [{name, count}]

async function loadRegistries() {
  const [{ sections }, { sources }] = await Promise.all([api('/api/tags'), api('/api/sources')]);
  if (sections) tagPools = sections;
  sourceRegistry = sources;
}

// ---------- tag colours (deterministic per tag name) ----------
// Every tag gets one stable colour, hashed from its name, so the same tag
// looks identical everywhere it appears (list badges, todo rows, sidebar
// sub-items, filter chips, pickers) and different tags mostly differ.
// The classes are the panel's own solid badges (see .tagc-* in style.css):
// saturated Tabler palette hues with white text — the pale -lt badges
// used before were not distinct enough.
const TAG_COLORS = ['tagc-blue', 'tagc-azure', 'tagc-indigo', 'tagc-purple', 'tagc-pink',
  'tagc-red', 'tagc-orange', 'tagc-green', 'tagc-teal', 'tagc-cyan'];
function tagColor(name) {
  const s = String(name || '');
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

// ---------- brand & source icons ----------
// Two mature layers, no hand-rolled artwork:
//  1. Known brands wear Tabler's own brand glyph (@tabler/icons-webfont,
//     already loaded) on the brand colour — the pattern from Tabler's
//     "social colors" demo. This is only a bonus layer for famous sites.
//  2. EVERY other domain gets the site's real favicon automatically via
//     Google's favicon service (the resolver Chrome itself uses):
//     https://www.google.com/s2/favicons?domain=<domain>&sz=128 works
//     for any login_url — e.g. lobste.rs returns its red lobster at
//     128×128. The <img> is layered over a letter tile and removes
//     itself when it cannot serve as an icon: on a network error, or
//     when the service only returns its 16×16 generic globe, which is
//     what it serves for sites with no favicon of their own (e.g.
//     example.com) — those degrade to the letter avatar instead of a
//     blurry generic globe. A tile can never render as a broken image.
// [domain, tabler brand class, brand background, foreground (default #fff)]
const BRAND_SITES = [
  ['github.com', 'ti-brand-github', '#24292f'],
  ['gitlab.com', 'ti-brand-gitlab', '#fc6d26'],
  ['bitbucket.org', 'ti-brand-bitbucket', '#0052cc'],
  ['cloudflare.com', 'ti-brand-cloudflare', '#f48120'],
  ['openai.com', 'ti-brand-openai', '#000000'],
  ['chatgpt.com', 'ti-brand-openai', '#000000'],
  ['youtube.com', 'ti-brand-youtube', '#ff0000'],
  ['gmail.com', 'ti-brand-gmail', '#ea4335'],
  ['google.com', 'ti-brand-google', '#4285f4'],
  ['x.com', 'ti-brand-x', '#000000'],
  ['twitter.com', 'ti-brand-twitter', '#1d9bf0'],
  ['instagram.com', 'ti-brand-instagram', '#e1306c'],
  ['facebook.com', 'ti-brand-facebook', '#1877f2'],
  ['linkedin.com', 'ti-brand-linkedin', '#0a66c2'],
  ['discord.com', 'ti-brand-discord', '#5865f2'],
  ['telegram.org', 'ti-brand-telegram', '#229ed9'],
  ['t.me', 'ti-brand-telegram', '#229ed9'],
  ['twitch.tv', 'ti-brand-twitch', '#9146ff'],
  ['reddit.com', 'ti-brand-reddit', '#ff4500'],
  ['spotify.com', 'ti-brand-spotify', '#1db954'],
  ['netflix.com', 'ti-brand-netflix', '#e50914'],
  ['apple.com', 'ti-brand-apple', '#000000'],
  ['amazon.com', 'ti-brand-amazon', '#ff9900'],
  ['microsoft.com', 'ti-brand-windows', '#00adef'],
  ['outlook.com', 'ti-brand-windows', '#0072c6'],
  ['live.com', 'ti-brand-windows', '#0072c6'],
  ['bilibili.com', 'ti-brand-bilibili', '#00a1d6'],
  ['zhihu.com', 'ti-brand-zhihu', '#0066ff'],
  ['weibo.com', 'ti-brand-weibo', '#e6162d'],
  ['baidu.com', 'ti-brand-baidu', '#2932e1'],
  ['tiktok.com', 'ti-brand-tiktok', '#000000'],
  ['slack.com', 'ti-brand-slack', '#4a154b'],
  ['notion.so', 'ti-brand-notion', '#000000'],
  ['notion.site', 'ti-brand-notion', '#000000'],
  ['figma.com', 'ti-brand-figma', '#1e1e1e'],
  ['dropbox.com', 'ti-brand-dropbox', '#0061ff'],
  ['paypal.com', 'ti-brand-paypal', '#003087'],
  ['steampowered.com', 'ti-brand-steam', '#171a21'],
  ['steamcommunity.com', 'ti-brand-steam', '#171a21'],
  ['whatsapp.com', 'ti-brand-whatsapp', '#25d366'],
  ['messenger.com', 'ti-brand-messenger', '#0084ff'],
  ['zoom.us', 'ti-brand-zoom', '#2d8cff'],
  ['wordpress.com', 'ti-brand-wordpress', '#21759b'],
  ['wordpress.org', 'ti-brand-wordpress', '#21759b'],
  ['pinterest.com', 'ti-brand-pinterest', '#bd081c'],
  ['vimeo.com', 'ti-brand-vimeo', '#1ab7ea'],
  ['dribbble.com', 'ti-brand-dribbble', '#ea4c89'],
  ['flickr.com', 'ti-brand-flickr', '#0063dc'],
  ['vk.com', 'ti-brand-vk', '#0077ff'],
  ['snapchat.com', 'ti-brand-snapchat', '#fffc00', '#000000'],
];
// Name keywords for entries whose URL gives nothing away (recent
// activity only carries the account name). Checked in order.
const BRAND_NAME_HINTS = [
  ['github', 'github.com'], ['gitlab', 'gitlab.com'], ['bitbucket', 'bitbucket.org'],
  ['cloudflare', 'cloudflare.com'], ['chatgpt', 'chatgpt.com'], ['openai', 'openai.com'],
  ['gmail', 'gmail.com'], ['youtube', 'youtube.com'], ['instagram', 'instagram.com'],
  ['facebook', 'facebook.com'], ['linkedin', 'linkedin.com'], ['discord', 'discord.com'],
  ['telegram', 'telegram.org'], ['bilibili', 'bilibili.com'], ['zhihu', 'zhihu.com'],
  ['notion', 'notion.so'], ['figma', 'figma.com'], ['dropbox', 'dropbox.com'],
  ['spotify', 'spotify.com'], ['netflix', 'netflix.com'], ['twitch', 'twitch.tv'],
  ['reddit', 'reddit.com'], ['google', 'google.com'],
];

function brandByDomain(domain) {
  if (!domain) return null;
  return BRAND_SITES.find(([d]) => domain === d || domain.endsWith('.' + d)) || null;
}
function brandByName(name) {
  const n = String(name || '').toLowerCase();
  for (const [key, domain] of BRAND_NAME_HINTS) {
    if (n.includes(key)) return brandByDomain(domain);
  }
  return null;
}
function siteDomainOf(url) {
  try {
    const h = new URL(String(url || '')).hostname.toLowerCase();
    return h.startsWith('www.') ? h.slice(4) : h;
  } catch { return ''; }
}
function brandAvatarHtml(brand, small = false) {
  const [, icon, bg, fg] = brand;
  return `<span class="avatar site-avatar${small ? ' site-avatar-sm' : ''}" style="background:${bg};color:${fg || '#fff'}" aria-hidden="true"><i class="ti ${icon}"></i></span>`;
}
// The 2rem account tile: brand glyph if the site is a known brand,
// otherwise the site's own favicon over a first-letter avatar.
function accountIconHtml(a) {
  const brand = brandByDomain(siteDomainOf(a.login_url)) || brandByName(a.name);
  if (brand) return brandAvatarHtml(brand);
  const domain = siteDomainOf(a.login_url);
  const letter = esc((String(a.name || domain || '?').trim().charAt(0) || '?').toUpperCase());
  const img = domain
    ? `<img class="site-avatar-img" src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128" alt="" loading="lazy" onload="pvFaviconLoaded(this)" onerror="this.remove()">`
    : '';
  return `<span class="avatar site-avatar site-avatar-fallback" aria-hidden="true"><span class="site-avatar-letter">${letter}</span>${img}</span>`;
}
// Inline onload for favicon <img>s: the favicon service answers sites
// that have no favicon of their own with a 16×16 generic globe even at
// sz=128 — treat that as "no icon" and let the letter tile show.
function pvFaviconLoaded(img) {
  if (img.naturalWidth > 0 && img.naturalWidth <= 16) img.remove();
}
// Inline onerror for source favicons: swap the <img> for a glyph.
function pvSourceFaviconFail(img, fallbackCls) {
  const i = document.createElement('i');
  i.className = `ti ${fallbackCls} me-1`;
  img.replaceWith(i);
}

// Memory-source icons, worn inside the (unchanged) purple source badge,
// the source filter chips and the editor's source picker. GPT has a
// real Tabler brand glyph (OpenAI); Gemini and Claude have none, so
// they use their own site's favicon (same favicon service, badge size)
// and degrade to a glyph if it fails — never a broken image.
function sourceIconHtml(source) {
  const s = String(source || '').toLowerCase();
  const glyph = (cls) => `<i class="ti ${cls} me-1"></i>`;
  const favicon = (domain, fallbackCls) =>
    `<img class="source-favicon" src="https://www.google.com/s2/favicons?domain=${domain}&sz=64" alt="" loading="lazy" onerror="pvSourceFaviconFail(this,'${fallbackCls}')">`;
  if (s.includes('gpt') || s.includes('openai') || s.includes('chatgpt')) return glyph('ti-brand-openai');
  if (s.includes('gemini') || s.includes('bard')) return favicon('gemini.google.com', 'ti-brand-google');
  if (s.includes('claude') || s.includes('anthropic')) return favicon('claude.ai', 'ti-asterisk');
  if (s.includes('muse')) return glyph('ti-sparkles');
  if (s.includes('手动') || s.includes('manual')) return glyph('ti-pencil');
  return glyph('ti-robot');
}

// Dashboard recent-activity icon: account rows swap the generic key
// for the brand tile when the account name names a known brand.
function activityIconHtml(a) {
  if (a.section === 'accounts') {
    const brand = brandByName(a.title);
    if (brand) return brandAvatarHtml(brand, true);
  }
  return `<i class="ti ${SECTION_ICONS[a.section] || 'ti-point'} text-secondary"></i>`;
}

// ---------- local caches for optimistic updates ----------
// Mutations update these caches and re-render immediately; the API call
// runs in the background and the cache entry is replaced with the
// server's response (or rolled back on failure). Full refetches only
// happen on view switches / first load.
let statsCache = null;   // last /api/stats payload
let todosCache = null;   // last /api/todos list
let sectionCache = [];   // items or accounts of the section being viewed

// Adjust one section's tag-pool counts for a tag set change (old -> new).
function adjustTagCounts(section, oldTags = [], newTags = []) {
  const pool = tagPools[section];
  if (!pool) return;
  const before = new Set(oldTags || []), after = new Set(newTags || []);
  for (const name of before) if (!after.has(name)) {
    const e = pool.find((t) => t.name === name); if (e) e.count = Math.max(0, e.count - 1);
  }
  for (const name of after) if (!before.has(name)) {
    const e = pool.find((t) => t.name === name); if (e) e.count += 1;
  }
}
function adjustSourceCount(oldSource, newSource) {
  if (oldSource === newSource) return;
  if (oldSource) { const e = sourceRegistry.find((s) => s.name === oldSource); if (e) e.count = Math.max(0, e.count - 1); }
  if (newSource) { const e = sourceRegistry.find((s) => s.name === newSource); if (e) e.count += 1; }
}

// Mirror a successful content mutation into the dashboard stats cache:
// totals, this-week deltas, tidy counts and the recent-activity feed,
// then re-render the affected dashboard pieces. Purely local — the next
// full dashboard load re-reads the authoritative numbers.
function noteLocalMutation({ section, action, title, oldTags, newTags, oldSource, newSource, wasDone, isDone }) {
  adjustTagCounts(section, oldTags, newTags);
  if (section === 'memory') adjustSourceCount(oldSource, newSource);
  renderSubNavs();
  if (statsCache) {
    const totals = statsCache.totals;
    if (section === 'todos') {
      if (action === 'create') { totals.todos += 1; totals.todos_open += 1; }
      // Server stats exclude soft-deleted todos, so a soft delete moves
      // the local totals exactly like a delete did; a restore adds the
      // todo back; a destroy changes nothing (it was already excluded).
      if (action === 'delete' || action === 'soft_delete') { totals.todos -= 1; if (!wasDone) totals.todos_open -= 1; }
      if (action === 'restore') { totals.todos += 1; if (!wasDone) totals.todos_open += 1; }
      if (action === 'update' && wasDone !== undefined && isDone !== undefined && wasDone !== isDone) {
        totals.todos_open += isDone ? -1 : 1;
      }
    } else if (totals[section] !== undefined) {
      if (action === 'create') totals[section] += 1;
      if (action === 'delete') totals[section] -= 1;
      const week = statsCache.week && statsCache.week[section];
      if (week) {
        if (action === 'create') week.added += 1;
        if (action === 'delete') week.removed += 1;
      }
      // Tidy counters only track "has no tags at all" transitions.
      const tidy = statsCache.tidy;
      if (tidy) {
        const wasUntagged = !(oldTags || []).length, isUntagged = !(newTags || []).length;
        let d = 0;
        if (action === 'create' && isUntagged) d = 1;
        if (action === 'delete' && wasUntagged) d = -1;
        if (action === 'update' && wasUntagged !== isUntagged) d = isUntagged ? 1 : -1;
        if (d) {
          tidy.untagged = Math.max(0, tidy.untagged + d);
          if (tidy.untagged_by_section) tidy.untagged_by_section[section] = Math.max(0, (tidy.untagged_by_section[section] || 0) + d);
        }
      }
    }
    statsCache.recent = [{ ts: new Date().toISOString(), section, action, title }, ...(statsCache.recent || [])].slice(0, 10);
    renderStatCards();
    renderTidy();
    renderActivity();
  }
  itemPicker?.refresh();
  accountPicker?.refresh();
  sourcePicker?.refresh();
  todoNewPicker?.refresh();
  todoEditPicker?.refresh();
}

// ---------- tag picker (closed vocabulary: click to select, never type) ----------
// Renders a filter box (filters EXISTING tags only; Enter never creates)
// plus one chip per tag in THIS SECTION's pool with its usage count in the
// section. Selected chips keep their tag colour and grow slightly
// (.tag-picked in style.css) instead of turning primary blue. `sectionOf`
// is a function so the shared item form can follow the section currently
// being edited.
function mountTagPicker(container, sectionOf, initial = []) {
  container.innerHTML = `
    <div class="tag-picker">
      <input type="search" class="form-control form-control-sm tag-picker-filter" placeholder="过滤已有标签…" aria-label="过滤已有标签">
      <div class="tag-picker-chips mt-2"></div>
      <div class="text-secondary small tag-picker-empty mt-1" hidden>这个区还没有标签，去「设置 → 标签管理」新建。</div>
    </div>`;
  const filterInput = container.querySelector('.tag-picker-filter');
  const chipsEl = container.querySelector('.tag-picker-chips');
  const emptyEl = container.querySelector('.tag-picker-empty');
  let selected = new Set(initial);

  function render() {
    const pool = tagPools[sectionOf()] || [];
    const needle = filterInput.value.trim().toLowerCase();
    emptyEl.hidden = pool.length > 0;
    chipsEl.innerHTML = pool
      .filter((t) => !needle || t.name.toLowerCase().includes(needle))
      .map((t) => {
        const picked = selected.has(t.name);
        return `<button type="button" class="btn btn-sm ${tagColor(t.name)}${picked ? ' tag-picked' : ''} me-1 mb-1" data-pick-tag="${esc(t.name)}" aria-pressed="${picked}"><i class="ti ti-check tag-check"></i>${esc(t.name)} <span class="badge bg-white text-dark ms-1">${t.count}</span></button>`;
      })
      .join('');
    chipsEl.querySelectorAll('[data-pick-tag]').forEach((b) =>
      b.addEventListener('click', () => {
        if (selected.has(b.dataset.pickTag)) selected.delete(b.dataset.pickTag);
        else selected.add(b.dataset.pickTag);
        render();
      }));
  }
  filterInput.addEventListener('input', render);
  filterInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  render();
  return {
    getSelected: () => [...selected],
    setSelected(tags) { selected = new Set(tags); render(); },
    refresh: render,
  };
}

// Single-select chip picker for memory sources.
function mountSourcePicker(container, initial = '') {
  container.innerHTML = '<div class="source-picker-chips"></div>';
  const chipsEl = container.querySelector('.source-picker-chips');
  let selected = initial || '手动录入';
  function render() {
    chipsEl.innerHTML = sourceRegistry
      .map((s) => `<button type="button" class="btn btn-sm ${selected === s.name ? 'btn-primary tag-picked' : 'btn-outline-secondary'} me-1 mb-1" data-pick-source="${esc(s.name)}" aria-pressed="${selected === s.name}"><i class="ti ti-check tag-check"></i>${sourceIconHtml(s.name)}${esc(s.name)}</button>`)
      .join('');
    chipsEl.querySelectorAll('[data-pick-source]').forEach((b) =>
      b.addEventListener('click', () => { selected = b.dataset.pickSource; render(); }));
  }
  render();
  return { getSelected: () => selected, setSelected(v) { selected = v || '手动录入'; render(); }, refresh: render };
}

// ---------- view switching ----------
function setActiveNav() {
  document.querySelectorAll('[data-goto]').forEach((l) =>
    l.classList.toggle('active', l.dataset.goto === state.view));
  document.querySelectorAll('[data-goto-section]').forEach((l) =>
    l.classList.toggle('active', state.view === 'section' && l.dataset.gotoSection === state.section));
  document.querySelectorAll('.sub-nav [data-sub]').forEach((l) => {
    const [section, tag] = l.dataset.sub.split('|');
    l.classList.toggle('active',
      state.view === 'section' && state.section === section && state.tagFilter === tag);
  });
}

// Set by the goto* functions (and the initial load) for exactly one
// render pass: the visible section gets the .view-enter fade/rise and
// the renderers stagger their cards/rows in. Optimistic re-renders and
// silent refreshes never set it, so the panel stays still while typing.
let viewEnterPending = true;

function showView() {
  $('view-dashboard').hidden = state.view !== 'dashboard';
  $('view-section').hidden = state.view !== 'section';
  $('view-settings').hidden = state.view !== 'settings';
  if (viewEnterPending) {
    const el = state.view === 'dashboard' ? $('view-dashboard')
      : state.view === 'section' ? $('view-section') : $('view-settings');
    el.classList.remove('view-enter');
    void el.offsetWidth; // restart the animation on repeat visits
    el.classList.add('view-enter');
  }
  $('btn-new').hidden = state.view !== 'section';
  $('page-title').textContent =
    state.view === 'dashboard' ? '仪表盘'
    : state.view === 'settings' ? '设置'
    : SECTION_TITLES[state.section] + (state.tagFilter === '__none__' ? ' · 未打标签' : state.tagFilter ? ` · #${state.tagFilter}` : '');
  setActiveNav();
}

function closeMobileNav(link) {
  const collapseEl = link?.closest('.navbar-collapse');
  if (collapseEl && collapseEl.classList.contains('show') && window.bootstrap) {
    window.bootstrap.Collapse.getOrCreateInstance(collapseEl).hide();
  }
}

async function gotoDashboard() {
  state.view = 'dashboard';
  state.todoTagFilter = '';
  viewEnterPending = true;
  showView();
  await refreshDashboard();
  viewEnterPending = false;
}

// Dashboard landing for the 待整理 "untagged" shortcut when the untagged
// records are todos: stay on the dashboard, switch the todo list to its
// untagged-only filter and scroll the todo card into view.
async function gotoUntaggedTodos() {
  state.view = 'dashboard';
  state.todoTagFilter = '__none__';
  viewEnterPending = true;
  showView();
  await refreshDashboard();
  viewEnterPending = false;
  $('todo-card')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
}
async function gotoSection(section, tagFilter = '', sourceFilter = '') {
  state.view = 'section';
  state.section = section;
  state.tagFilter = tagFilter;
  state.sourceFilter = sourceFilter;
  state.dateFilter = '';
  state.levelFilter = '';
  state.listPage = 1;
  $('search').value = '';
  $('date-filter').value = '';
  viewEnterPending = true;
  showView();
  await refreshSection();
  viewEnterPending = false;
}
async function gotoSettings() {
  state.view = 'settings';
  tagAdminAction = null;
  sourceAdminAction = null;
  viewEnterPending = true;
  showView();
  renderTagAdmin();
  renderSourceAdmin();
  loadGuideText();
  viewEnterPending = false;
}

// The settings page shows the writing guide read-only, fetched once
// from GET /api/guide (the same text MCP clients get from vault_guide).
let guideLoaded = false;
async function loadGuideText() {
  if (guideLoaded) return;
  try {
    const { guide } = await api('/api/guide');
    $('guide-text').textContent = guide || '';
    guideLoaded = true;
  } catch {
    $('guide-text').textContent = '（规范加载失败，下次打开设置时重试）';
  }
}

document.querySelectorAll('[data-goto]').forEach((l) => l.addEventListener('click', async (e) => {
  e.preventDefault();
  closeMobileNav(l);
  if (l.dataset.goto === 'dashboard') await gotoDashboard();
  else await gotoSettings();
}));
document.querySelectorAll('[data-goto-section]').forEach((l) => l.addEventListener('click', async (e) => {
  e.preventDefault();
  closeMobileNav(l);
  await gotoSection(l.dataset.gotoSection);
}));

// ---------- sidebar accordion sub-items ----------
// Per section: 全部 / each registry tag actually used in that section /
// 未打标签 (only when the section has untagged records).
function renderSubNavs() {
  for (const section of ['memory', 'resources', 'accounts']) {
    const ul = document.querySelector(`[data-subnav="${section}"]`);
    if (!ul) continue;
    const used = (tagPools[section] || []).filter((t) => t.count > 0);
    ul.innerHTML = `
      <li class="nav-item"><a class="nav-link sub-link" href="#" data-sub="${section}|"><span class="nav-link-title">全部</span></a></li>
      ${used.map((t) => `<li class="nav-item"><a class="nav-link sub-link" href="#" data-sub="${section}|${esc(t.name)}"><span class="nav-link-title"># ${esc(t.name)}</span><span class="badge ${tagColor(t.name)} ms-auto">${t.count}</span></a></li>`).join('')}
      <li class="nav-item"><a class="nav-link sub-link" href="#" data-sub="${section}|__none__"><span class="nav-link-title">未打标签</span></a></li>`;
    ul.querySelectorAll('[data-sub]').forEach((l) => l.addEventListener('click', async (e) => {
      e.preventDefault();
      const [sec, tag] = l.dataset.sub.split('|');
      closeMobileNav(l);
      await gotoSection(sec, tag);
    }));
  }
  setActiveNav();
}

// Sidebar search = global search: jump to the dashboard and run it there.
document.querySelectorAll('.sidebar-search').forEach((el) =>
  el.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    closeMobileNav(el);
    state.view = 'dashboard';
    showView();
    await refreshDashboard();
    $('dash-search').value = el.value;
    await runGlobalSearch(el.value);
  }));

// ---------- dashboard ----------
// First load fetches stats / todos / automations in parallel; afterwards
// the render* functions below re-render from the local caches only, so
// mutations never wait on a refetch.
async function refreshDashboard() {
  const [stats, todosRes, autosRes] = await Promise.all([
    api('/api/stats'),
    api('/api/todos?include_deleted=1'),
    api('/api/automations'),
  ]);
  statsCache = stats;
  todosCache = todosRes.todos;
  renderStatCards();
  renderTidy();
  renderActivity();
  renderTodos();
  renderAutomations(autosRes.automations);
}

function renderStatCards() {
  if (!statsCache) return;
  const stats = statsCache;
  const card = (section, icon, label, total, delta, i) => `
    <div class="col-6 col-lg-3" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      <div class="card stat-card${section !== 'todos' ? ' hover-lift' : ''}" ${section !== 'todos' ? `data-stat-goto="${section}" role="button"` : ''}>
        <div class="card-body">
          <div class="d-flex align-items-center">
            <span class="stat-icon"><i class="ti ${icon}"></i></span>
            <span class="text-secondary ms-2">${label}</span>
          </div>
          <div class="stat-number mt-2">${total}</div>
          ${delta ? `<div class="small mt-1"><span class="text-success">本周 +${delta.added}</span> <span class="text-danger">−${delta.removed}</span></div>` : '<div class="small mt-1 text-secondary">未完成</div>'}
        </div>
      </div>
    </div>`;
  $('stat-cards').classList.toggle('stagger', viewEnterPending);
  $('stat-cards').innerHTML =
    card('memory', 'ti-brain', 'AI 记忆', stats.totals.memory, stats.week.memory, 0)
    + card('resources', 'ti-books', '资源', stats.totals.resources, stats.week.resources, 1)
    + card('accounts', 'ti-key', '账号目录', stats.totals.accounts, stats.week.accounts, 2)
    + card('todos', 'ti-list-check', '待办未完成', stats.totals.todos_open, null, 3);
  $('stat-cards').querySelectorAll('[data-stat-goto]').forEach((c) =>
    c.addEventListener('click', () => gotoSection(c.dataset.statGoto)));
}

function renderTidy() {
  if (!statsCache) return;
  const stats = statsCache;
  const tidy = [];
  if (stats.tidy.untagged > 0) {
    // One button PER section that actually has untagged records (todos
    // included), each labelled with its section — a single aggregate
    // button used to land on an empty filtered list whenever the
    // untagged records lived in a section it did not route to.
    for (const section of ['memory', 'resources', 'accounts', 'todos']) {
      const n = (stats.tidy.untagged_by_section || {})[section] || 0;
      if (n > 0) {
        tidy.push(`<button type="button" class="btn btn-sm btn-warning me-2 mb-1" data-tidy="untagged" data-tidy-section="${section}"><i class="ti ti-tag-off me-1"></i>${esc(TAG_SECTION_LABELS[section] || section)} · ${n} 条未打标签</button>`);
      }
    }
  }
  if (stats.tidy.memory_no_source > 0) {
    tidy.push(`<button type="button" class="btn btn-sm btn-warning mb-1" data-tidy="nosource"><i class="ti ti-robot me-1"></i>${stats.tidy.memory_no_source} 条记忆未标来源</button>`);
  }
  $('tidy-alerts').innerHTML = tidy.length
    ? `<div class="alert alert-warning py-2"><span class="fw-bold me-2">待整理</span>${tidy.join('')}</div>`
    : '';
  $('tidy-alerts').querySelectorAll('[data-tidy]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.tidy === 'untagged') {
      const section = b.dataset.tidySection;
      if (section === 'todos') gotoUntaggedTodos();
      else gotoSection(section, '__none__');
    } else {
      gotoSection('memory', '', '__none__');
    }
  }));
}

function renderActivity() {
  if (!statsCache) return;
  const stats = statsCache;
  const actionMeta = {
    create: ['新增', 'bg-success-lt'], update: ['修改', 'bg-azure-lt'], delete: ['删除', 'bg-danger-lt'],
    soft_delete: ['删除', 'bg-warning-lt'], restore: ['恢复', 'bg-success-lt'], destroy: ['彻底删除', 'bg-danger-lt'],
  };
  $('activity-list').classList.toggle('stagger', viewEnterPending);
  $('activity-list').innerHTML = stats.recent.length ? stats.recent.map((a, i) => `
    <div class="list-group-item d-flex align-items-center gap-2 flex-wrap" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      ${activityIconHtml(a)}
      <span class="badge ${(actionMeta[a.action] || [])[1] || 'bg-azure-lt'}">${(actionMeta[a.action] || [])[0] || a.action}</span>
      <span class="text-secondary small">${esc(SECTION_TITLES[a.section] || a.section)}</span>
      <span class="activity-title">${esc(a.title)}</span>
      <span class="text-secondary small ms-auto">${esc(String(a.ts || '').slice(0, 16).replace('T', ' '))}</span>
    </div>`).join('')
    : '<div class="list-group-item text-secondary">还没有动态。</div>';
}

// ---------- automations (read-only mirror of Muse's scheduler) ----------
const AUTOMATION_STATUS = {
  active: ['运行中', 'bg-success-lt'],
  planned: ['计划中', 'bg-secondary-lt'],
  paused: ['已暂停', 'bg-warning-lt'],
};

function renderAutomations(automations) {
  const box = $('automation-list');
  if (!box) return;
  if (!automations.length) {
    box.innerHTML = `
      <div class="empty">
        <p class="empty-title">暂无自动化任务</p>
        <p class="empty-subtitle text-secondary">开通后会显示在这里。</p>
      </div>`;
    return;
  }
  box.classList.toggle('stagger', viewEnterPending);
  box.innerHTML = `<div class="list-group list-group-flush">${automations.map((a, i) => {
    const [label, cls] = AUTOMATION_STATUS[a.status] || AUTOMATION_STATUS.planned;
    return `
    <div class="list-group-item automation-row px-0" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      <div class="d-flex align-items-center gap-2 flex-wrap">
        <span class="fw-bold">${esc(a.name)}</span>
        <span class="badge ${cls}">${label}</span>
        <span class="text-secondary small ms-auto"><i class="ti ti-clock me-1"></i>${esc(a.schedule_text || '')}</span>
      </div>
      ${a.desc ? `<div class="text-secondary small mt-1 automation-desc">${esc(a.desc)}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

// ---------- global search ----------
let searchTimer;
$('dash-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runGlobalSearch($('dash-search').value), 250);
});

async function runGlobalSearch(q) {
  const box = $('search-results');
  q = (q || '').trim();
  if (!q) { box.hidden = true; box.innerHTML = ''; return; }
  const r = await api(`/api/search?q=${encodeURIComponent(q)}`);
  const group = (label, section, rows) => rows.length ? `
    <div class="mb-2">
      <div class="text-secondary small fw-bold mb-1">${label}</div>
      ${rows.map((row) => `<button type="button" class="btn btn-outline-secondary btn-sm me-1 mb-1" data-hit="${section}:${esc(row.id)}">${esc(row.title)}${row.done ? '（已完成）' : ''}</button>`).join('')}
    </div>` : '';
  const html = group('AI 记忆', 'memory', r.memory) + group('资源', 'resources', r.resources)
    + group('账号目录', 'accounts', r.accounts) + group('待办', 'todos', r.todos);
  box.innerHTML = html || '<span class="text-secondary">没有找到相关内容。</span>';
  box.hidden = false;
  box.querySelectorAll('[data-hit]').forEach((b) => b.addEventListener('click', async () => {
    const [section, id] = b.dataset.hit.split(':');
    if (section === 'todos') {
      await gotoDashboard();
      const el = document.querySelector(`[data-todo-row="${CSS.escape(id)}"]`);
      if (el) {
        el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
        el.classList.add('flash');
        setTimeout(() => el.classList.remove('flash'), 2000);
      }
    } else {
      await gotoSection(section);
      await openEditorById(section, id);
    }
  }));
}

// ---------- todos (dashboard module) ----------
// Countdown badge for one todo, computed once at render time from the
// browser's local clock (stored strings are local-naive, Asia/Shanghai for
// the owner). Target moment: remind_at when set, otherwise the due date at
// 23:59. Rounding: whole units via floor, minimum 1 unit shown.
//   future, > 1 day          -> 还剩 X 天        (grey)
//   future, <= 1 day > 1 h   -> 还剩 X 小时      (orange when within 24 h)
//   future, <= 1 h           -> 还剩 X 分钟      (orange)
//   due today, no time set   -> 今天到期          (orange)
//   past, not done           -> 已逾期 X 天/小时/分钟 (red)
// Done todos and todos with neither due nor remind_at get no badge.
function todoCountdown(t) {
  if (t.done) return null;
  let target = null;
  if (t.remind_at) {
    const [d, hm] = t.remind_at.split('T');
    const [y, mo, da] = d.split('-').map(Number);
    const [hh, mi] = (hm || '00:00').split(':').map(Number);
    target = new Date(y, mo - 1, da, hh, mi);
  } else if (t.due) {
    const [y, mo, da] = t.due.split('-').map(Number);
    target = new Date(y, mo - 1, da, 23, 59, 59);
  }
  if (!target || Number.isNaN(target.getTime())) return null;
  const now = new Date();
  const DAY = 86400000, HOUR = 3600000, MIN = 60000;
  const diff = target.getTime() - now.getTime();
  if (diff > 0) {
    if (!t.remind_at && t.due === localDateStr(now)) return { text: '今天到期', cls: 'bg-warning-lt' };
    const cls = diff <= DAY ? 'bg-warning-lt' : 'bg-secondary-lt';
    if (diff > DAY) return { text: `还剩 ${Math.floor(diff / DAY)} 天`, cls };
    if (diff > HOUR) return { text: `还剩 ${Math.floor(diff / HOUR)} 小时`, cls };
    return { text: `还剩 ${Math.max(1, Math.floor(diff / MIN))} 分钟`, cls };
  }
  const over = -diff;
  if (over >= DAY) return { text: `已逾期 ${Math.floor(over / DAY)} 天`, cls: 'bg-danger-lt' };
  if (over >= HOUR) return { text: `已逾期 ${Math.floor(over / HOUR)} 小时`, cls: 'bg-danger-lt' };
  return { text: `已逾期 ${Math.max(1, Math.floor(over / MIN))} 分钟`, cls: 'bg-danger-lt' };
}

let todoNewPicker = null;
let todoEditPicker = null;
// Whether the 已完成 group is expanded. Kept in a variable (not read
// back from the DOM) so re-renders — including silent refreshes —
// preserve it exactly.
let doneGroupOpen = false;
// Same for the 已删除 (soft-delete bin) group under it.
let deletedGroupOpen = false;

// [todo-grouping:start]
// Pure display grouping for the dashboard todo list. `today` is a local
// YYYY-MM-DD string. Unfinished todos group by due date as before. A
// finished todo stays in its date group (struck through) until its
// anchor date has fully passed; only then does it move into 已完成.
// Anchor date: due when set, otherwise the local (browser) date of
// done_at. Group counts are simply the rendered row counts.
function groupTodosForDisplay(todos, today) {
  const anchorOf = (t) => {
    if (t.due) return t.due;
    if (t.done && t.done_at) {
      const d = new Date(t.done_at);
      if (!Number.isNaN(d.getTime())) {
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      }
    }
    return '';
  };
  const settled = (t) => Boolean(t.done) && anchorOf(t) < today;
  return [
    { key: 'overdue', label: '已逾期', cls: 'text-danger', rows: todos.filter((t) => !t.done && t.due && t.due < today) },
    { key: 'today', label: '今天', cls: '', rows: todos.filter((t) => t.due === today && !settled(t)) },
    { key: 'upcoming', label: '未来', cls: '', rows: todos.filter((t) => t.due && t.due > today && !settled(t)) },
    { key: 'nodate', label: '无日期', cls: '', rows: todos.filter((t) => !t.due && !settled(t)) },
    { key: 'done', label: '已完成', cls: 'text-secondary', rows: todos.filter(settled), collapsed: true },
  ];
}
// [todo-grouping:end]

async function refreshTodos() {
  const { todos } = await api('/api/todos?include_deleted=1');
  todosCache = todos;
  renderTodos();
}

// The single edit form lives in the card body by default and is MOVED
// directly under the row being edited (in-place editing). Because it is
// the same DOM node being relocated, its inputs and tag picker keep
// their state; only one row can be open at a time by construction.
function placeTodoEditForm() {
  const form = $('todo-edit-form');
  if (!form || form.hidden || !state.editingTodoId) return;
  const row = document.querySelector(`[data-todo-row="${CSS.escape(state.editingTodoId)}"]`);
  if (row) row.after(form);
  else { form.hidden = true; state.editingTodoId = null; }
}

// Same single-node relocation trick for the inline delete confirmation
// bar: it lives in the card body and is moved directly under the row
// whose trash button was clicked. Only one row can be in the confirming
// state at a time (state.confirmingDeleteId holds its id).
function placeTodoDeleteConfirm() {
  const bar = $('todo-delete-confirm');
  if (!bar) return;
  if (!state.confirmingDeleteId) { bar.hidden = true; return; }
  const row = document.querySelector(`[data-todo-row="${CSS.escape(state.confirmingDeleteId)}"]`);
  if (row) {
    bar.hidden = false;
    row.after(bar);
    // The same bar serves both questions; its wording follows the mode
    // (soft delete of a live row vs. permanent destruction of a binned one).
    $('todo-delete-text').innerHTML = state.confirmDestroy
      ? '<i class="ti ti-alert-triangle me-1"></i>彻底删除后不可恢复，确定？'
      : '<i class="ti ti-alert-triangle me-1"></i>确定删除这条待办？';
    $('todo-delete-yes').textContent = state.confirmDestroy ? '彻底删除' : '确认删除';
  }
  else { bar.hidden = true; state.confirmingDeleteId = null; }
}

// Renders from todosCache only — mutations update the cache optimistically
// and call this, so the UI reacts instantly without any refetch.
function renderTodos() {
  const todos = todosCache || [];
  // The edit form and the delete-confirm bar may currently sit inside
  // #todo-groups (under their rows); pull them back out before the
  // innerHTML wipe so they are not destroyed, then the place*()
  // functions below put them back under their rows.
  const editForm = $('todo-edit-form');
  const groupsEl = $('todo-groups');
  if (editForm && groupsEl.contains(editForm)) groupsEl.before(editForm);
  const confirmBar = $('todo-delete-confirm');
  if (confirmBar && groupsEl.contains(confirmBar)) groupsEl.before(confirmBar);
  // Soft-deleted todos live in their own bin group; the date groups and
  // the open count only ever see live todos.
  const liveTodos = todos.filter((t) => !t.deleted_at);
  const deletedTodos = todos.filter((t) => t.deleted_at);
  $('todo-open-count').textContent = `${liveTodos.filter((t) => !t.done).length} 条未完成`;
  // The 待整理 shortcut can switch the dashboard list to untagged-only;
  // the date groups then run over just those todos and the deleted bin
  // (not part of the untagged count) stays out of the way.
  const untaggedOnly = state.todoTagFilter === '__none__';
  const displayTodos = untaggedOnly ? liveTodos.filter((t) => !(t.tags || []).length) : liveTodos;
  const today = localDateStr();
  const nowStr = localDateTimeStr();
  const groups = groupTodosForDisplay(displayTodos, today);
  // Rows are Tabler list-group items (the template's list pattern):
  // .list-group-item inside .list-group-flush supplies borders and
  // rhythm; .todo-row only adds the flex slot layout on top.
  const rowHtml = (t, i) => {
    const remindOverdue = t.remind_at && !t.done && t.remind_at <= nowStr;
    const cd = todoCountdown(t);
    const busy = busyKeys.has(`todo:${t.id}`);
    return `
    <div class="list-group-item todo-row px-0" data-todo-row="${esc(t.id)}" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      <input type="checkbox" class="form-check-input todo-check" data-todo-toggle="${esc(t.id)}" ${t.done ? 'checked' : ''} aria-label="完成">
      <div class="todo-main">
        <div class="todo-title ${t.done ? 'is-done text-secondary' : ''}"><span class="todo-title-text">${esc(t.title)}</span>${t.example ? '<span class="badge bg-yellow-lt ms-1">示例</span>' : ''}</div>
        ${(t.note || (t.tags || []).length) ? `<div class="todo-sub">${(t.tags || []).map((tag) => `<span class="badge ${tagColor(tag)} me-1">${esc(tag)}</span>`).join('')}${t.note ? `<span class="todo-note">${esc(t.note)}</span>` : ''}</div>` : ''}
      </div>
      <div class="todo-side">
        ${t.due ? `<span class="todo-when ${!t.done && t.due < today ? 'text-danger' : 'text-secondary'}"><i class="ti ti-calendar me-1"></i>${esc(t.due)}</span>` : ''}
        ${t.remind_at ? `<span class="todo-when ${remindOverdue ? 'text-danger fw-bold' : 'text-secondary'}"><i class="ti ti-alarm me-1"></i>${esc(t.remind_at.slice(11, 16))}</span>` : ''}
        ${cd ? `<span class="badge ${cd.cls}">${esc(cd.text)}</span>` : ''}
        <button type="button" class="btn btn-sm btn-outline-secondary" data-todo-edit="${esc(t.id)}" aria-label="编辑" ${busy ? 'disabled' : ''}><i class="ti ti-pencil"></i></button>
        <button type="button" class="btn btn-sm btn-outline-danger" data-todo-delete="${esc(t.id)}" aria-label="删除" ${busy ? 'disabled' : ''}><i class="ti ti-trash"></i></button>
      </div>
    </div>`;
  };
  // Binned rows: greyed, no checkbox/edit — just restore / destroy.
  const deletedRowHtml = (t, i) => {
    const busy = busyKeys.has(`todo:${t.id}`);
    return `
    <div class="list-group-item todo-row todo-row-deleted px-0" data-todo-row="${esc(t.id)}" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      <div class="todo-main">
        <div class="todo-title text-secondary"><span class="todo-title-text">${esc(t.title)}</span>${t.example ? '<span class="badge bg-yellow-lt ms-1">示例</span>' : ''}</div>
        ${(t.note || (t.tags || []).length) ? `<div class="todo-sub">${(t.tags || []).map((tag) => `<span class="badge ${tagColor(tag)} me-1">${esc(tag)}</span>`).join('')}${t.note ? `<span class="todo-note">${esc(t.note)}</span>` : ''}</div>` : ''}
      </div>
      <div class="todo-side">
        <span class="todo-when text-secondary"><i class="ti ti-trash me-1"></i>删除于 ${esc(String(t.deleted_at || '').slice(0, 10))}</span>
        <button type="button" class="btn btn-sm btn-outline-secondary" data-todo-restore="${esc(t.id)}" ${busy ? 'disabled' : ''}><i class="ti ti-arrow-back-up me-1"></i>恢复</button>
        <button type="button" class="btn btn-sm btn-outline-danger" data-todo-destroy="${esc(t.id)}" ${busy ? 'disabled' : ''}><i class="ti ti-trash-x me-1"></i>彻底删除</button>
      </div>
    </div>`;
  };
  // Collapsible groups （已完成 / 已删除） share one shape: not a native
  // <details> but a header button + container the slide helpers can
  // height-animate both ways (details snaps shut).
  const collapsibleGroup = (key, label, cls, rowsHtml, count, open) => `
      <div class="todo-group">
        <button type="button" class="todo-group-toggle todo-group-title ${cls}" data-group-toggle="${key}" aria-expanded="${open}">
          <span class="todo-group-chevron"><i class="ti ti-chevron-down"></i></span>${label}（${count}）
        </button>
        <div class="todo-group-rows" ${open ? '' : 'hidden'}>${rowsHtml}</div>
      </div>`;
  const listOf = (rows, render) => `<div class="list-group list-group-flush${viewEnterPending ? ' stagger' : ''}">${rows.map(render).join('')}</div>`;
  const groupsHtml = groups.map((g) => {
    if (!g.rows.length) return '';
    if (g.collapsed) return collapsibleGroup('done', g.label, g.cls, listOf(g.rows, rowHtml), g.rows.length, doneGroupOpen);
    return `<div class="todo-group"><div class="todo-group-title ${g.cls}">${g.label}（${g.rows.length}）</div>${listOf(g.rows, rowHtml)}</div>`;
  }).join('');
  const deletedHtml = !untaggedOnly && deletedTodos.length
    ? collapsibleGroup('deleted', '已删除', 'text-secondary', listOf(deletedTodos, deletedRowHtml), deletedTodos.length, deletedGroupOpen)
    : '';
  const filterBanner = untaggedOnly ? `
    <div class="d-flex align-items-center gap-2 mb-2">
      <span class="badge bg-warning-lt"><i class="ti ti-tag-off me-1"></i>未打标签的待办 · ${displayTodos.length} 条</span>
      <button type="button" class="btn btn-sm btn-outline-secondary" data-todo-filter-clear><i class="ti ti-x me-1"></i>清除筛选</button>
    </div>` : '';
  $('todo-groups').innerHTML = filterBanner + ((groupsHtml + deletedHtml)
    || (untaggedOnly ? '<p class="text-secondary mb-0">没有未打标签的待办。</p>' : '<p class="text-secondary mb-0">还没有待办，在上面添加第一条。</p>'));
  $('todo-groups').querySelectorAll('[data-todo-filter-clear]').forEach((b) =>
    b.addEventListener('click', () => { state.todoTagFilter = ''; renderTodos(); }));
  $('todo-groups').querySelectorAll('[data-group-toggle]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const key = btn.dataset.groupToggle; // 'done' | 'deleted'
      const getOpen = () => (key === 'done' ? doneGroupOpen : deletedGroupOpen);
      const setOpen = (v) => { if (key === 'done') doneGroupOpen = v; else deletedGroupOpen = v; };
      const container = btn.closest('.todo-group').querySelector('.todo-group-rows');
      if (getOpen()) {
        btn.setAttribute('aria-expanded', 'false');
        slideUp(container).then(() => { setOpen(false); renderTodos(); });
      } else {
        setOpen(true);
        renderTodos();
        const fresh = [...$('todo-groups').querySelectorAll('[data-group-toggle]')]
          .find((b) => b.dataset.groupToggle === key);
        if (fresh) expandInPlace(fresh.closest('.todo-group').querySelector('.todo-group-rows'));
      }
    }));

  $('todo-groups').querySelectorAll('[data-todo-toggle]').forEach((cb) =>
    cb.addEventListener('change', () => {
      const t = todosCache.find((x) => x.id === cb.dataset.todoToggle);
      if (t) toggleTodo(t, cb.checked);
    }));
  placeTodoEditForm();
  placeTodoDeleteConfirm();
  $('todo-groups').querySelectorAll('[data-todo-edit]').forEach((b) =>
    b.addEventListener('click', () => openTodoEditor(todosCache.find((t) => t.id === b.dataset.todoEdit))));
  $('todo-groups').querySelectorAll('[data-todo-delete]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.todoDelete;
      // No native confirm(): clicking the trash only OPENS the inline
      // confirmation bar under this row; nothing is deleted yet.
      // Clicking the same row's trash again folds the bar away.
      if (state.confirmingDeleteId === id && !state.confirmDestroy) {
        state.confirmingDeleteId = null;
        renderTodos();
      } else {
        state.confirmingDeleteId = id;
        state.confirmDestroy = false;
        // One inline panel at a time: opening the delete bar closes
        // the in-place editor if it was open.
        if (state.editingTodoId) { $('todo-edit-form').hidden = true; state.editingTodoId = null; }
        renderTodos();
        slideDown($('todo-delete-confirm')); // smooth height reveal under the row
      }
    }));
  $('todo-groups').querySelectorAll('[data-todo-restore]').forEach((b) =>
    b.addEventListener('click', () => restoreTodoById(b.dataset.todoRestore)));
  $('todo-groups').querySelectorAll('[data-todo-destroy]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.todoDestroy;
      // Same inline bar as a normal delete, in its destroy mode.
      if (state.confirmingDeleteId === id && state.confirmDestroy) {
        state.confirmingDeleteId = null;
        renderTodos();
      } else {
        state.confirmingDeleteId = id;
        state.confirmDestroy = true;
        renderTodos();
        slideDown($('todo-delete-confirm'));
      }
    }));
}

// ---------- todo toggling: optimistic + coalesced ----------
// The checkbox flips locally at once (and the strike-through line
// sweeps across via WAAPI). Network sync is COALESCED per todo: the
// toggle endpoint flips server state, so the queued sync task loops
// until the server's confirmed state equals the local one — a burst
// of rapid clicks collapses into the minimum number of requests, and
// clicks that cancel each other out send nothing at all. Because all
// mutations share the serial queue, a toggle can also never race an
// edit or delete of the same todo.
const todoToggleSync = new Map(); // id -> { serverDone, queued }

function animateTodoStrike(t) {
  if (prefersReducedMotion()) return;
  const row = document.querySelector(`[data-todo-row="${CSS.escape(t.id)}"]`);
  if (!row) return;
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 2000);
  const text = row.querySelector('.todo-title-text');
  if (text && text.animate) {
    text.animate(
      { backgroundSize: t.done ? ['0% 0.09em', '100% 0.09em'] : ['100% 0.09em', '0% 0.09em'] },
      { duration: 250, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
    );
  }
}

function toggleTodo(t, checked) {
  markLocalMutation();
  let rec = todoToggleSync.get(t.id);
  if (!rec) {
    rec = { serverDone: t.done, queued: false };
    todoToggleSync.set(t.id, rec);
  }
  t.done = checked;
  t.done_at = checked ? new Date().toISOString() : null;
  renderTodos();
  animateTodoStrike(t);
  if (rec.queued) return; // the running sync will pick up the new state
  rec.queued = true;
  busyKeys.add(`todo:${t.id}`);
  enqueueMutation(async () => {
    const startDone = rec.serverDone;
    try {
      while (t.done !== rec.serverDone) {
        if (!todosCache || !todosCache.includes(t)) break; // deleted meanwhile
        const saved = await api(`/api/todos/${encodeURIComponent(t.id)}/toggle`, { method: 'POST' });
        rec.serverDone = saved.done;
        // Merge the server's entity but never let it clobber a newer
        // local flip that landed while the request was in flight.
        const localDone = t.done;
        const localDoneAt = t.done_at;
        Object.assign(t, saved);
        t.done = localDone;
        t.done_at = localDoneAt;
      }
      if (rec.serverDone !== startDone) {
        noteLocalMutation({ section: 'todos', action: 'update', title: t.title, wasDone: startDone, isDone: rec.serverDone });
      }
    } catch (e) {
      // Roll back to the last server-confirmed state.
      t.done = rec.serverDone;
      if (!rec.serverDone) t.done_at = null;
      else if (!t.done_at) t.done_at = new Date().toISOString();
      renderTodos();
      alert('操作失败，已恢复原状：' + e.message);
    } finally {
      rec.queued = false;
      busyKeys.delete(`todo:${t.id}`);
      if (t.done === rec.serverDone) todoToggleSync.delete(t.id);
      renderTodos();
    }
  });
}

// The actual soft deletion, run only from the inline bar's 确认删除
// button. Optimistic: the row moves into the 已删除 bin at once (it
// stays in todosCache with deleted_at stamped) and moves back if the
// request fails. The record itself survives until a destroy.
async function deleteTodoById(id) {
  const t = (todosCache || []).find((x) => x.id === id);
  if (!t || t.deleted_at) return;
  if (id === state.editingTodoId) { $('todo-edit-form').hidden = true; state.editingTodoId = null; }
  if (id === state.confirmingDeleteId) state.confirmingDeleteId = null;
  t.deleted_at = new Date().toISOString();
  markLocalMutation();
  renderTodos();
  busyKeys.add(`todo:${t.id}`);
  try {
    await apiMut(`/api/todos/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
    noteLocalMutation({ section: 'todos', action: 'soft_delete', title: t.title, wasDone: t.done, oldTags: t.tags || [] });
    showToast('待办已移入已删除');
  } catch (e) {
    t.deleted_at = null;
    alert('删除失败，已恢复：' + e.message);
  } finally {
    busyKeys.delete(`todo:${t.id}`);
    renderTodos();
  }
}

// Restore a binned todo: one click, optimistic, no confirmation.
async function restoreTodoById(id) {
  const t = (todosCache || []).find((x) => x.id === id);
  if (!t || !t.deleted_at) return;
  const prevDeletedAt = t.deleted_at;
  t.deleted_at = null;
  markLocalMutation();
  renderTodos();
  busyKeys.add(`todo:${t.id}`);
  try {
    await apiMut(`/api/todos/${encodeURIComponent(t.id)}/restore`, { method: 'POST' });
    noteLocalMutation({ section: 'todos', action: 'restore', title: t.title, wasDone: t.done, newTags: t.tags || [] });
    showToast('待办已恢复');
  } catch (e) {
    t.deleted_at = prevDeletedAt;
    alert('恢复失败，已还原：' + e.message);
  } finally {
    busyKeys.delete(`todo:${t.id}`);
    renderTodos();
  }
}

// Permanent destruction of a binned todo, run only from the inline
// bar in its destroy mode. Optimistic splice, restored on failure.
async function destroyTodoById(id) {
  const idx = (todosCache || []).findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [removed] = todosCache.splice(idx, 1);
  if (removed.id === state.confirmingDeleteId) state.confirmingDeleteId = null;
  markLocalMutation();
  renderTodos();
  busyKeys.add(`todo:${removed.id}`);
  try {
    await apiMut(`/api/todos/${encodeURIComponent(removed.id)}?permanent=1`, { method: 'DELETE' });
    noteLocalMutation({ section: 'todos', action: 'destroy', title: removed.title });
    showToast('待办已彻底删除');
  } catch (e) {
    todosCache.splice(idx, 0, removed);
    alert('彻底删除失败，已恢复：' + e.message);
  } finally {
    busyKeys.delete(`todo:${removed.id}`);
    renderTodos();
  }
}
$('todo-delete-yes').addEventListener('click', () => {
  const id = state.confirmingDeleteId;
  const destroy = state.confirmDestroy;
  state.confirmingDeleteId = null;
  state.confirmDestroy = false;
  if (!id) { placeTodoDeleteConfirm(); return; }
  if (destroy) destroyTodoById(id);
  else deleteTodoById(id);
});
$('todo-delete-no').addEventListener('click', () => {
  state.confirmingDeleteId = null;
  state.confirmDestroy = false;
  slideUp($('todo-delete-confirm'));
});
// Clicking anywhere else folds the bar away without deleting. The
// trash buttons manage the state themselves, and clicks inside the
// bar belong to its two buttons, so both are exempt here. (This runs
// on bubble, after the trash handler has updated the state.)
document.addEventListener('click', (e) => {
  if (!state.confirmingDeleteId) return;
  if (!(e.target instanceof Element)) return;
  if (e.target.closest('#todo-delete-confirm') || e.target.closest('[data-todo-delete]') || e.target.closest('[data-todo-destroy]')) return;
  state.confirmingDeleteId = null;
  state.confirmDestroy = false;
  slideUp($('todo-delete-confirm'));
});

function openTodoEditor(todo) {
  if (!todo) return;
  // One inline panel at a time: opening the editor folds the delete
  // confirmation bar if it was open.
  state.confirmingDeleteId = null;
  state.confirmDestroy = false;
  const confirmBar = $('todo-delete-confirm');
  if (confirmBar) confirmBar.hidden = true;
  state.editingTodoId = todo.id;
  $('todo-edit-title').value = todo.title || '';
  $('todo-edit-due').value = todo.due || '';
  $('todo-edit-remind').value = todo.remind_at || '';
  $('todo-edit-note').value = todo.note || '';
  todoEditPicker?.setSelected(todo.tags || []);
  // In-place: the form opens directly under the row being edited (moving
  // the single form node also closes whichever row was open before).
  $('todo-edit-form').hidden = false;
  placeTodoEditForm();
  slideDown($('todo-edit-form'));
  $('todo-edit-form').scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
}
$('todo-edit-cancel').addEventListener('click', () => {
  state.editingTodoId = null;
  slideUp($('todo-edit-form'));
});
$('todo-edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.editingTodoId) return;
  const t = (todosCache || []).find((x) => x.id === state.editingTodoId);
  if (!t) { $('todo-edit-form').hidden = true; state.editingTodoId = null; return; }
  const payload = {
    title: $('todo-edit-title').value,
    due: $('todo-edit-due').value,
    remind_at: $('todo-edit-remind').value,
    note: $('todo-edit-note').value,
    tags: todoEditPicker ? todoEditPicker.getSelected() : [],
  };
  // Optimistic: apply to the cache, close the form, re-render now.
  markLocalMutation();
  const snapshot = { ...t };
  Object.assign(t, payload);
  $('todo-edit-form').hidden = true;
  state.editingTodoId = null;
  renderTodos();
  busyKeys.add(`todo:${t.id}`);
  renderTodos();
  try {
    const saved = await apiMut(`/api/todos/${encodeURIComponent(t.id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    Object.assign(t, saved);
    noteLocalMutation({ section: 'todos', action: 'update', title: t.title, oldTags: snapshot.tags, newTags: t.tags });
    showToast('待办已保存');
  } catch (err) {
    Object.assign(t, snapshot);
    renderTodos();
    openTodoEditor(t);
    alert('保存失败，已恢复原状：' + err.message);
  } finally {
    busyKeys.delete(`todo:${t.id}`);
    renderTodos();
  }
});
// The add form is collapsed behind the "+" button in the card header;
// it opens on demand and folds away again on submit or cancel.
$('todo-add-toggle').addEventListener('click', () => {
  const wrap = $('todo-add-wrap');
  if (wrap.hidden) {
    slideDown(wrap);
    $('todo-new-title').focus();
  } else {
    slideUp(wrap);
  }
});
$('todo-add-cancel').addEventListener('click', () => {
  slideUp($('todo-add-wrap'));
  $('todo-new-title').value = '';
  $('todo-new-due').value = '';
  $('todo-new-remind').value = '';
  $('todo-new-note').value = '';
  todoNewPicker?.setSelected([]);
});
$('todo-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('todo-new-title').value.trim();
  if (!title) { alert('先填待办内容'); return; }
  const payload = {
    title,
    due: $('todo-new-due').value,
    remind_at: $('todo-new-remind').value,
    note: $('todo-new-note').value,
    tags: todoNewPicker ? todoNewPicker.getSelected() : [],
  };
  // Optimistic: show the new row immediately under a temporary id.
  if (!todosCache) todosCache = [];
  const temp = {
    id: `tmp-${Date.now()}`, title: payload.title, due: payload.due, remind_at: payload.remind_at,
    note: payload.note, done: false, done_at: null, tags: payload.tags,
    created: new Date().toISOString(), updated: new Date().toISOString(),
  };
  todosCache.push(temp);
  markLocalMutation();
  $('todo-new-title').value = '';
  $('todo-new-due').value = '';
  $('todo-new-remind').value = '';
  $('todo-new-note').value = '';
  todoNewPicker?.setSelected([]);
  slideUp($('todo-add-wrap'));
  renderTodos();
  try {
    const saved = await apiMut('/api/todos', { method: 'POST', body: JSON.stringify(payload) });
    const idx = todosCache.indexOf(temp);
    if (idx >= 0) todosCache[idx] = saved;
    noteLocalMutation({ section: 'todos', action: 'create', title: saved.title, newTags: saved.tags });
    renderTodos();
    showToast('待办已添加');
  } catch (err) {
    const idx = todosCache.indexOf(temp);
    if (idx >= 0) todosCache.splice(idx, 1);
    renderTodos();
    alert('添加失败：' + err.message);
  }
});

// ---------- section view ----------
let itemPicker = null;
let accountPicker = null;
let sourcePicker = null;

// The Asia/Shanghai calendar day ('YYYY-MM-DD') of a timestamp — used
// for the `created` display. Date-only strings are taken as-is;
// unparseable/missing values return ''.
function dayInShanghai(ts) {
  const s = String(ts || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// The day a memory BELONGS to: its own `date` field when set (the day
// the memory records — independent of when it was typed in), else the
// Shanghai day of `created` for legacy entries that predate the field.
// Date filtering and list ordering both run on this, never on the raw
// entry timestamp.
function memoryDateOf(item) {
  const d = String(item?.date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return dayInShanghai(item?.created);
}

// Memory ordering: memory date newest first, then entry time newest
// first — a backfilled old memory takes its place in the past instead
// of sitting on top just because it was entered today.
function compareMemory(a, b) {
  return memoryDateOf(b).localeCompare(memoryDateOf(a))
    || String(b.created).localeCompare(String(a.created))
    || String(b.updated).localeCompare(String(a.updated));
}

function syncDateFilterUi() {
  const isMemory = state.section === 'memory';
  $('date-filter-row').hidden = !isMemory;
  if (!isMemory) return;
  if ($('date-filter').value !== state.dateFilter) $('date-filter').value = state.dateFilter;
  $('date-filter-clear').hidden = !state.dateFilter;
}

function renderChipRows() {
  const section = state.section;
  const used = (tagPools[section] || []).filter((t) => t.count > 0);
  // Tag chips always wear their tag's colour; the active one keeps that
  // colour and grows slightly (.tag-picked) instead of turning primary
  // blue. The 全部/未打标签 chips and the source chips have no colour of
  // their own, so they keep the neutral outline / btn-primary styles.
  const chip = (value, label, active, colorCls = '', iconHtml = '') =>
    `<button type="button" class="btn btn-sm ${active ? (colorCls ? `${colorCls} tag-picked` : 'btn-primary tag-picked') : colorCls || 'btn-outline-secondary'} me-1" data-chip="${esc(value)}" aria-pressed="${active}"><i class="ti ti-check tag-check"></i>${iconHtml}${esc(label)}</button>`;
  $('tag-chips').innerHTML =
    chip('', '全部', state.tagFilter === '')
    + used.map((t) => chip(t.name, `# ${t.name}`, state.tagFilter === t.name, tagColor(t.name))).join('')
    + chip('__none__', '未打标签', state.tagFilter === '__none__');
  $('tag-chips').querySelectorAll('[data-chip]').forEach((b) =>
    b.addEventListener('click', () => { state.tagFilter = b.dataset.chip; state.listPage = 1; refreshSection(); }));

  if (section === 'memory') {
    $('source-chips').hidden = false;
    $('source-chips').innerHTML =
      chip('', '来源：全部', state.sourceFilter === '')
      + sourceRegistry.map((s) => chip(s.name, s.name, state.sourceFilter === s.name, '', sourceIconHtml(s.name))).join('')
      + chip('__none__', '未标来源', state.sourceFilter === '__none__');
    $('source-chips').querySelectorAll('[data-chip]').forEach((b) =>
      b.addEventListener('click', () => { state.sourceFilter = b.dataset.chip; state.listPage = 1; refreshSection(); }));
    // Level filter (长期 / 短期): display-only over sectionCache like
    // the date filter — no refetch, just a re-render.
    $('level-chips').hidden = false;
    $('level-chips').innerHTML =
      chip('', '层级：全部', state.levelFilter === '')
      + chip('long', '长期', state.levelFilter === 'long')
      + chip('short', '短期', state.levelFilter === 'short');
    $('level-chips').querySelectorAll('[data-chip]').forEach((b) =>
      b.addEventListener('click', () => { state.levelFilter = b.dataset.chip; state.listPage = 1; renderSectionList(); }));
  } else {
    $('source-chips').hidden = true;
    $('source-chips').innerHTML = '';
    $('level-chips').hidden = true;
    $('level-chips').innerHTML = '';
  }
  syncDateFilterUi();
}

async function refreshSection() {
  hideEditor();
  renderChipRows();
  showView();
  const q = encodeURIComponent($('search').value.trim());
  const tag = encodeURIComponent(state.tagFilter);
  if (state.section === 'accounts') {
    const { accounts } = await api(`/api/accounts?q=${q}&tag=${tag}`);
    sectionCache = accounts;
  } else {
    // full=1: the panel renders full bodies and opens editors from
    // this cache, so it must never receive the API's excerpt index
    // shape (that shape is for AI callers' context budgets).
    const source = state.section === 'memory' ? `&source=${encodeURIComponent(state.sourceFilter)}` : '';
    const { items } = await api(`/api/items/${state.section}?q=${q}&tag=${tag}${source}&full=1`);
    sectionCache = items;
  }
  renderSectionList();
}

// Pagination for the section lists (memory / resources / accounts):
// pageSlice runs AFTER the caller's filter + sort, clamps the current
// page into range (a shrunken result set pulls an out-of-range page
// back to the last one) and returns just the visible rows.
function pageSlice(rows) {
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (state.listPage > totalPages) state.listPage = totalPages;
  if (state.listPage < 1) state.listPage = 1;
  return rows.slice((state.listPage - 1) * PAGE_SIZE, state.listPage * PAGE_SIZE);
}

// Tabler pagination markup under the list: 上一页 / page numbers
// (first, last and the current neighbourhood, gaps as …) / 下一页.
// Renders nothing when everything fits on one page.
function renderPagination(total) {
  const el = $('list-pagination');
  if (!el) return;
  const totalPages = Math.ceil(total / PAGE_SIZE);
  if (totalPages <= 1) { el.innerHTML = ''; return; }
  const cur = state.listPage;
  const wanted = new Set([1, totalPages, cur - 1, cur, cur + 1]);
  const pages = [...wanted].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
  let last = 0;
  let nums = '';
  for (const n of pages) {
    if (last && n - last > 1) nums += '<li class="page-item disabled"><span class="page-link">…</span></li>';
    nums += `<li class="page-item ${n === cur ? 'active' : ''}"><button type="button" class="page-link" data-page="${n}">${n}</button></li>`;
    last = n;
  }
  el.innerHTML = `<nav aria-label="列表分页"><ul class="pagination justify-content-center mb-0">
    <li class="page-item ${cur <= 1 ? 'disabled' : ''}"><button type="button" class="page-link" data-page="${cur - 1}" ${cur <= 1 ? 'disabled' : ''}>上一页</button></li>
    ${nums}
    <li class="page-item ${cur >= totalPages ? 'disabled' : ''}"><button type="button" class="page-link" data-page="${cur + 1}" ${cur >= totalPages ? 'disabled' : ''}>下一页</button></li>
  </ul></nav>`;
  el.querySelectorAll('[data-page]').forEach((b) =>
    b.addEventListener('click', () => {
      const n = Number(b.dataset.page);
      if (n >= 1 && n <= totalPages && n !== state.listPage) {
        state.listPage = n;
        renderSectionList();
      }
    }));
}

// Renders the section list from sectionCache only (see renderTodos).
function renderSectionList() {
  // The single editor card and the entry delete-confirm bar may
  // currently sit inside #list (under the entry being edited/deleted);
  // pull them back out to their home slots before the innerHTML wipe
  // so they are not destroyed — the same trick renderTodos uses — then
  // the place*() functions below put them back under their cards.
  const listEl = $('list');
  const editorEl = $('editor');
  if (editorEl && listEl.contains(editorEl)) parkEntryEditor();
  const entryBar = $('entry-delete-confirm');
  if (entryBar && listEl.contains(entryBar)) parkEntryDeleteConfirm();
  $('list').classList.toggle('stagger', viewEnterPending);
  let totalRows = 0;
  if (state.section === 'accounts') {
    const accounts = pageSlice(sectionCache);
    totalRows = sectionCache.length;
    $('list').innerHTML = accounts.map((a, i) => `
      <div class="col-12" data-entry-card="${esc(a.id)}" ${viewEnterPending ? `style="--i:${i}"` : ''}>
      <article class="card">
        <div class="card-body">
          <h3 class="card-title d-flex align-items-center gap-2">${accountIconHtml(a)}<span>${esc(a.name)}${a.example ? '<span class="badge bg-yellow-lt ms-2">示例</span>' : ''}</span></h3>
          <div class="text-secondary small mb-2">${esc(a.category)}${a.username_hint ? ' · ' + esc(a.username_hint) : ''}${(a.tags || []).map((t) => `<span class="badge ${tagColor(t)} ms-1">${esc(t)}</span>`).join('')}</div>
          ${a.note ? `<div class="item-body">${esc(a.note)}</div>` : ''}
          <div class="mt-3 entry-actions">
            <a class="btn btn-sm btn-primary" href="${esc(a.login_url)}" target="_blank" rel="noopener">去登录</a>
            <a class="btn btn-sm btn-outline-secondary" href="https://vault.bitwarden.com/#/search/${encodeURIComponent(a.name)}" target="_blank" rel="noopener">看密码</a>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-edit-account="${esc(a.id)}" ${busyKeys.has(`entry:${a.id}`) ? 'disabled' : ''}>编辑</button>
            <button type="button" class="btn btn-sm btn-outline-danger" data-delete-account="${esc(a.id)}" ${busyKeys.has(`entry:${a.id}`) ? 'disabled' : ''}>删除</button>
          </div>
        </div>
      </article>
      </div>`).join('');
    $('empty').hidden = sectionCache.length > 0;
    $('list').querySelectorAll('[data-edit-account]').forEach((b) =>
      b.addEventListener('click', () => openAccountEditor(sectionCache.find((a) => a.id === b.dataset.editAccount))));
    $('list').querySelectorAll('[data-delete-account]').forEach((b) =>
      b.addEventListener('click', () => toggleEntryDeleteConfirm(b.dataset.deleteAccount)));
  } else {
    let items = sectionCache;
    if (state.section === 'memory') {
      // Order + filter both run on the day each memory BELONGS to
      // (memoryDateOf), never on when it was typed in: sort a copy so
      // sectionCache stays complete for editors / optimistic updates,
      // then the date filter narrows by that same day. The filters
      // stack on top of the q/tag/source fetch filters.
      items = [...items].sort(compareMemory);
      if (state.dateFilter) items = items.filter((i) => memoryDateOf(i) === state.dateFilter);
      if (state.levelFilter) items = items.filter((i) => (i.level === 'long' ? 'long' : 'short') === state.levelFilter);
    }
    const emptySub = document.querySelector('#empty .empty-subtitle');
    if (emptySub) emptySub.textContent = (state.section === 'memory' && state.dateFilter)
      ? `${state.dateFilter} 这一天没有记忆，点「清除」看全部。`
      : '点右上角「新建」添加第一条。';
    const pageItems = pageSlice(items);
    totalRows = items.length;
    $('list').innerHTML = pageItems.map((i, n) => `
      <div class="col-12" data-entry-card="${esc(i.id)}" ${viewEnterPending ? `style="--i:${n}"` : ''}>
      <article class="card">
        <div class="card-body">
          <h3 class="card-title">${esc(i.title)}${i.example ? '<span class="badge bg-yellow-lt ms-2">示例</span>' : ''}</h3>
          <div class="text-secondary small mb-2">${i.source ? `<span class="badge bg-purple-lt me-1">${sourceIconHtml(i.source)}${esc(i.source)}</span>` : ''}${state.section === 'memory' && i.level === 'long' ? '<span class="badge bg-blue-lt me-1">长期</span>' : ''}${(i.tags || []).map((t) => `<span class="badge ${tagColor(t)} me-1">${esc(t)}</span>`).join('')}${state.section === 'memory' ? `记忆日期 ${esc(memoryDateOf(i) || (i.created || '').slice(0, 10))}${i.created ? ` · 创建于 ${esc(dayInShanghai(i.created) || (i.created || '').slice(0, 10))}` : ''} · ` : ''}更新于 ${esc((i.updated || '').slice(0, 10))}</div>
          <div class="item-body">${esc(i.body)}</div>
          <div class="mt-3 entry-actions"><button type="button" class="btn btn-sm btn-outline-secondary" data-edit-item="${esc(i.id)}" ${busyKeys.has(`entry:${i.id}`) ? 'disabled' : ''}>编辑</button><button type="button" class="btn btn-sm btn-outline-danger" data-delete-item="${esc(i.id)}" ${busyKeys.has(`entry:${i.id}`) ? 'disabled' : ''}>删除</button></div>
        </div>
      </article>
      </div>`).join('');
    $('empty').hidden = items.length > 0;
    $('list').querySelectorAll('[data-edit-item]').forEach((b) =>
      b.addEventListener('click', () => {
        const cached = sectionCache.find((i) => i.id === b.dataset.editItem);
        if (cached) openItemEditor(cached);
      }));
    $('list').querySelectorAll('[data-delete-item]').forEach((b) =>
      b.addEventListener('click', () => toggleEntryDeleteConfirm(b.dataset.deleteItem)));
  }
  renderPagination(totalRows);
  // Put the editor / delete bar back under their cards (no-ops when
  // neither is open).
  placeEntryEditor();
  placeEntryDeleteConfirm();
}

let sectionSearchTimer;
$('search').addEventListener('input', () => {
  state.listPage = 1;
  clearTimeout(sectionSearchTimer);
  sectionSearchTimer = setTimeout(() => refreshSection().catch(() => {}), 250);
});

// Date filter is display-only over sectionCache, so no refetch is needed.
$('date-filter').addEventListener('change', () => {
  state.dateFilter = $('date-filter').value || '';
  state.listPage = 1;
  syncDateFilterUi();
  renderSectionList();
});
$('date-filter-clear').addEventListener('click', () => {
  state.dateFilter = '';
  $('date-filter').value = '';
  state.listPage = 1;
  syncDateFilterUi();
  renderSectionList();
});

// ---------- editors ----------
// The section editor follows the todo in-place pattern exactly: ONE
// form node (the #editor card) that is MOVED directly under the entry
// card being edited, and ONE delete-confirmation bar (#entry-delete-
// confirm) relocated the same way. Because the nodes are relocated
// rather than rebuilt, the tag/source pickers inside keep their state,
// and only one inline panel can be open at a time by construction.

// Home slots: the editor parks right after #empty (its original spot
// in the markup, used for 新建 and as a fallback), the bar after it.
function parkEntryEditor() {
  const editor = $('editor');
  if (!editor) return;
  editor.classList.remove('col-12');
  $('empty').after(editor);
}
function parkEntryDeleteConfirm() {
  const bar = $('entry-delete-confirm');
  if (!bar) return;
  bar.classList.remove('col-12');
  bar.hidden = true;
  $('editor').after(bar);
}

// Move the editor directly under the card being edited (it needs
// col-12 while it lives inside the #list grid row). When the card is
// not rendered (e.g. filtered out by the memory date filter), fall
// back to the home slot so an open edit is never lost from view.
function placeEntryEditor() {
  const editor = $('editor');
  if (!editor || editor.hidden || !state.editingId) return;
  const card = document.querySelector(`[data-entry-card="${CSS.escape(state.editingId)}"]`);
  if (card) {
    editor.classList.add('col-12');
    card.after(editor);
  } else {
    parkEntryEditor();
  }
}

// Same relocation for the inline delete bar, mirroring
// placeTodoDeleteConfirm.
function placeEntryDeleteConfirm() {
  const bar = $('entry-delete-confirm');
  if (!bar) return;
  if (!state.confirmingEntryDeleteId) { bar.hidden = true; return; }
  const card = document.querySelector(`[data-entry-card="${CSS.escape(state.confirmingEntryDeleteId)}"]`);
  if (card) {
    bar.hidden = false;
    bar.classList.add('col-12');
    card.after(bar);
  } else {
    bar.hidden = true;
    state.confirmingEntryDeleteId = null;
  }
}

// Card 删除 button: clicking it only OPENS the inline confirmation
// bar under this card (nothing is deleted yet); clicking the same
// card's button again folds the bar away. Mirrors the todo rows.
function toggleEntryDeleteConfirm(id) {
  if (state.confirmingEntryDeleteId === id) {
    state.confirmingEntryDeleteId = null;
    renderSectionList();
    return;
  }
  // One inline panel at a time: opening the delete bar closes the
  // in-place editor if it was open (same as the todo rows).
  if (state.editingId) {
    state.editingId = null;
    $('editor').hidden = true;
    parkEntryEditor();
  }
  state.confirmingEntryDeleteId = id;
  renderSectionList();
  slideDown($('entry-delete-confirm')); // smooth height reveal under the card
}

function showEditor(title) {
  $('editor-title').textContent = title;
  const wasHidden = $('editor').hidden;
  $('editor').hidden = false;
  // Editing an existing entry: the form opens inline under its card.
  // Creating a new one keeps its established home slot under the list.
  if (state.editingId) placeEntryEditor();
  else parkEntryEditor();
  if (wasHidden) slideDown($('editor'));
  $('editor').scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
}
function hideEditor() {
  $('editor').hidden = true;
  state.editingId = null;
  parkEntryEditor();
  state.confirmingEntryDeleteId = null;
  parkEntryDeleteConfirm();
}

// Opening the editor folds the delete bar if it was open (one inline
// panel at a time — same rule as openTodoEditor).
function closeEntryDeleteBar() {
  state.confirmingEntryDeleteId = null;
  const bar = $('entry-delete-confirm');
  if (bar) bar.hidden = true;
}

function openItemEditor(item) {
  closeEntryDeleteBar();
  state.editingId = item?.id || null;
  $('item-fields').hidden = false; $('account-fields').hidden = true;
  $('source-field').hidden = state.section !== 'memory';
  $('date-field').hidden = state.section !== 'memory';
  $('level-field').hidden = state.section !== 'memory';
  $('f-title').value = item?.title || '';
  $('f-body').value = item?.body || '';
  itemPicker?.setSelected(item?.tags || []);
  if (state.section === 'memory') {
    sourcePicker?.setSelected(item?.source || '手动录入');
    // The date input edits the day the memory BELONGS to: the stored
    // `date` when editing (created-day fallback for legacy entries),
    // today for a new memory.
    $('f-date').value = (item && memoryDateOf(item)) || dayInShanghai(new Date().toISOString());
    $('f-level').value = item?.level === 'long' ? 'long' : 'short';
  }
  $('btn-delete').hidden = !item;
  showEditor(item ? '编辑' : '新建');
}
function openAccountEditor(account) {
  closeEntryDeleteBar();
  state.editingId = account?.id || null;
  $('item-fields').hidden = true; $('account-fields').hidden = false;
  $('a-name').value = account?.name || ''; $('a-category').value = account?.category || '';
  $('a-login').value = account?.login_url || ''; $('a-hint').value = account?.username_hint || ''; $('a-note').value = account?.note || '';
  accountPicker?.setSelected(account?.tags || []);
  $('btn-delete').hidden = !account;
  showEditor(account ? '编辑账号' : '新建账号');
}
async function openEditorById(section, id) {
  if (section === 'accounts') {
    const { accounts } = await api('/api/accounts');
    openAccountEditor(accounts.find((a) => a.id === id) || null);
  } else {
    openItemEditor(await api(`/api/items/${section}/${encodeURIComponent(id)}`));
  }
}

$('btn-new').addEventListener('click', () => (state.section === 'accounts' ? openAccountEditor(null) : openItemEditor(null)));
$('btn-cancel').addEventListener('click', () => {
  // Same as the todo editor's cancel: fold the form away with the
  // slide-up motion instead of an instant hide.
  state.editingId = null;
  slideUp($('editor'));
});

$('btn-save').addEventListener('click', async () => {
  const section = state.section;
  const isAccount = section === 'accounts';
  const payload = isAccount
    ? { name: $('a-name').value, category: $('a-category').value, login_url: $('a-login').value, username_hint: $('a-hint').value, note: $('a-note').value, tags: accountPicker ? accountPicker.getSelected() : [] }
    : { title: $('f-title').value, tags: itemPicker ? itemPicker.getSelected() : [], body: $('f-body').value };
  if (!isAccount && section === 'memory') {
    payload.source = sourcePicker ? sourcePicker.getSelected() : '手动录入';
    payload.date = $('f-date').value || '';
    payload.level = $('f-level').value || 'short';
  }
  const base = isAccount ? '/api/accounts' : `/api/items/${section}`;
  const editingId = state.editingId;
  const existing = editingId ? sectionCache.find((x) => x.id === editingId) : null;
  const oldTags = existing ? (existing.tags || []) : [];
  const oldSource = existing ? existing.source : undefined;
  // Optimistic: patch (or insert) the cache entry, close the editor and
  // re-render now; swap in the server's entity when it answers.
  const snapshot = existing ? { ...existing } : null;
  let tempEntry = null;
  if (existing) {
    Object.assign(existing, payload);
  } else {
    tempEntry = { id: `tmp-${Date.now()}`, ...payload, updated: new Date().toISOString() };
    sectionCache.unshift(tempEntry);
  }
  const optimisticEntry = existing || tempEntry;
  markLocalMutation();
  hideEditor();
  busyKeys.add(`entry:${optimisticEntry.id}`);
  renderSectionList();
  try {
    const saved = editingId
      ? await apiMut(`${base}/${encodeURIComponent(editingId)}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await apiMut(base, { method: 'POST', body: JSON.stringify(payload) });
    const idx = sectionCache.indexOf(optimisticEntry);
    if (idx >= 0) sectionCache[idx] = saved;
    noteLocalMutation({
      section, action: editingId ? 'update' : 'create', title: isAccount ? saved.name : saved.title,
      oldTags, newTags: saved.tags || [], oldSource, newSource: saved.source,
    });
    renderChipRows();
    showToast(editingId ? '已保存' : '已添加');
  } catch (e) {
    // Roll back: restore the pre-edit snapshot / drop the temporary entry.
    if (existing && snapshot) {
      Object.assign(existing, snapshot);
    } else {
      const idx = sectionCache.indexOf(tempEntry);
      if (idx >= 0) sectionCache.splice(idx, 1);
    }
    renderSectionList();
    if (isAccount) openAccountEditor(existing || { ...payload });
    else openItemEditor(existing || { ...payload });
    alert('保存失败，已恢复原状：' + e.message);
  } finally {
    busyKeys.delete(`entry:${optimisticEntry.id}`);
    renderSectionList();
  }
});

// The editor's 删除 button no longer pops a native confirm(): it
// closes the editor and opens the same inline confirmation bar the
// card 删除 buttons use, under that entry's card.
$('btn-delete').addEventListener('click', () => {
  if (!state.editingId) return;
  const id = state.editingId; // capture now: hideEditor() clears it
  hideEditor();
  state.confirmingEntryDeleteId = id;
  renderSectionList();
  slideDown($('entry-delete-confirm'));
});

// The actual deletion, run only from the inline bar's 确认删除
// button. Optimistic: the card disappears at once and comes back if
// the request fails (same feedback pattern as the todo saves).
async function deleteEntryById(targetId) {
  const section = state.section;
  const isAccount = section === 'accounts';
  const base = isAccount ? '/api/accounts' : `/api/items/${section}`;
  const idx = sectionCache.findIndex((x) => x.id === targetId);
  const removed = idx >= 0 ? sectionCache[idx] : null;
  if (idx >= 0) sectionCache.splice(idx, 1);
  if (state.confirmingEntryDeleteId === targetId) state.confirmingEntryDeleteId = null;
  markLocalMutation();
  busyKeys.add(`entry:${targetId}`);
  renderSectionList();
  try {
    await apiMut(`${base}/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
    if (removed) {
      noteLocalMutation({
        section, action: 'delete', title: isAccount ? removed.name : removed.title,
        oldTags: removed.tags || [], oldSource: removed.source,
      });
      renderChipRows();
      showToast('已删除');
    }
  } catch (e) {
    if (removed) sectionCache.splice(Math.min(idx, sectionCache.length), 0, removed);
    alert('删除失败，已恢复：' + e.message);
  } finally {
    busyKeys.delete(`entry:${targetId}`);
    renderSectionList();
  }
}
$('entry-delete-yes').addEventListener('click', () => {
  const id = state.confirmingEntryDeleteId;
  state.confirmingEntryDeleteId = null;
  if (!id) { placeEntryDeleteConfirm(); return; }
  deleteEntryById(id);
});
$('entry-delete-no').addEventListener('click', () => {
  state.confirmingEntryDeleteId = null;
  slideUp($('entry-delete-confirm'));
});
// Clicking anywhere else folds the bar away without deleting. The
// card delete buttons and the editor's 删除 button manage the state
// themselves, and clicks inside the bar belong to its two buttons,
// so all of those are exempt here. (Runs on bubble, after the
// buttons' own handlers have updated the state.)
document.addEventListener('click', (e) => {
  if (!state.confirmingEntryDeleteId) return;
  if (!(e.target instanceof Element)) return;
  if (e.target.closest('#entry-delete-confirm') || e.target.closest('[data-delete-item]')
    || e.target.closest('[data-delete-account]') || e.target.closest('#btn-delete')) return;
  state.confirmingEntryDeleteId = null;
  slideUp($('entry-delete-confirm'));
});

// ---------- settings: tag & source administration ----------
// Tags live in per-section pools; the admin UI picks a section first and
// only ever manages that section's pool.
//
// Rename / merge / delete here use the SAME inline pattern as the four
// content sections — there is no native prompt() or confirm() anywhere
// in the panel: clicking a row's 改名 / 合并到… / 删除 button expands
// an action panel directly under that row (rename = input + 保存/取消,
// merge = one button per target tag, delete = the shared
// .entry-delete-confirm danger bar), clicking the same button again
// folds it away, and only one admin panel is open at a time across
// both lists. Success feedback is the shared toast; failures keep the
// sections' alert style.
let tagAdminSection = 'memory';
let tagAdminAction = null;    // { name, mode: 'rename' | 'merge' | 'delete' }
let sourceAdminAction = null; // { name, mode: 'rename' }

// The rename panel shared by the tag and source admin lists; `kind`
// ('tag' | 'source') routes its 保存/取消 buttons.
function adminRenamePanelHtml(kind, name) {
  return `
    <div class="admin-action-panel" data-admin-panel="${kind}">
      <label class="form-label mb-1">改名为</label>
      <div class="d-flex gap-2 flex-wrap align-items-center">
        <input type="text" class="form-control form-control-sm admin-rename-input" data-admin-rename-input value="${esc(name)}">
        <button type="button" class="btn btn-sm btn-primary" data-admin-rename-save="${kind}">保存</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" data-admin-action-cancel="${kind}">取消</button>
      </div>
    </div>`;
}

function tagAdminPanelHtml(t, pool) {
  if (!tagAdminAction || tagAdminAction.name !== t.name) return '';
  if (tagAdminAction.mode === 'rename') return adminRenamePanelHtml('tag', t.name);
  if (tagAdminAction.mode === 'merge') {
    const others = pool.map((x) => x.name).filter((n) => n !== t.name);
    return `
    <div class="admin-action-panel" data-admin-panel="tag">
      <div class="small text-secondary mb-2">把「${esc(t.name)}」合并到哪个标签？引用它的内容会改用目标标签，此操作不可撤销。</div>
      <div class="d-flex gap-2 flex-wrap align-items-center">
        ${others.map((n) => `<button type="button" class="btn btn-sm btn-outline-primary" data-tag-merge-into="${esc(n)}">${esc(n)}</button>`).join('')}
        <button type="button" class="btn btn-sm btn-outline-secondary" data-admin-action-cancel="tag">取消</button>
      </div>
    </div>`;
  }
  // mode === 'delete': the same danger bar the section cards use.
  return `
    <div class="entry-delete-confirm" data-admin-panel="tag">
      <span class="text-danger fw-bold"><i class="ti ti-alert-triangle me-1"></i>删除标签「${esc(t.name)}」？它正被本区 ${t.count} 条内容引用，删除后这些内容会失去这个标签。</span>
      <span class="ms-auto d-flex gap-2">
        <button type="button" class="btn btn-sm btn-danger" data-tag-delete-yes>确认删除</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" data-admin-action-cancel="tag">取消</button>
      </span>
    </div>`;
}

// Opening one admin panel folds the other list's panel (one inline
// panel at a time, the rule the content sections follow). Re-rendering
// produces the panel node; expandInPlace gives it the shared slide
// reveal, and a rename panel focuses its input.
function openTagAdminAction(name, mode) {
  if (sourceAdminAction) { sourceAdminAction = null; renderSourceAdmin(); }
  tagAdminAction = { name, mode };
  renderTagAdmin();
  const panel = document.querySelector('#tag-admin-list [data-admin-panel]');
  if (panel) {
    expandInPlace(panel);
    const input = panel.querySelector('[data-admin-rename-input]');
    if (input) { input.focus(); input.select(); }
  }
}
function closeTagAdminAction() {
  const panel = document.querySelector('#tag-admin-list [data-admin-panel]');
  tagAdminAction = null;
  if (panel) slideUp(panel).then(() => renderTagAdmin());
  else renderTagAdmin();
}
function toggleTagAdminAction(name, mode) {
  if (tagAdminAction && tagAdminAction.name === name && tagAdminAction.mode === mode) closeTagAdminAction();
  else openTagAdminAction(name, mode);
}
function openSourceAdminAction(name) {
  if (tagAdminAction) { tagAdminAction = null; renderTagAdmin(); }
  sourceAdminAction = { name, mode: 'rename' };
  renderSourceAdmin();
  const panel = document.querySelector('#source-admin-list [data-admin-panel]');
  if (panel) {
    expandInPlace(panel);
    const input = panel.querySelector('[data-admin-rename-input]');
    if (input) { input.focus(); input.select(); }
  }
}
function closeSourceAdminAction() {
  const panel = document.querySelector('#source-admin-list [data-admin-panel]');
  sourceAdminAction = null;
  if (panel) slideUp(panel).then(() => renderSourceAdmin());
  else renderSourceAdmin();
}

async function saveTagRename() {
  const action = tagAdminAction;
  if (!action) return;
  const input = document.querySelector('#tag-admin-list [data-admin-rename-input]');
  const next = (input?.value || '').trim();
  if (!next || next === action.name) { closeTagAdminAction(); return; }
  try {
    await apiMut(`/api/tags/${encodeURIComponent(action.name)}?section=${tagAdminSection}`, { method: 'PUT', body: JSON.stringify({ name: next }) });
    tagAdminAction = null;
    await reloadRegistries(); renderTagAdmin();
    showToast('标签已改名');
  } catch (e) { alert('改名失败：' + e.message); }
}
async function doTagMerge(into) {
  const action = tagAdminAction;
  if (!action || !into || into === action.name) return;
  try {
    const r = await apiMut(`/api/tags/${encodeURIComponent(action.name)}/merge?section=${tagAdminSection}`, { method: 'POST', body: JSON.stringify({ into }) });
    tagAdminAction = null;
    await reloadRegistries(); renderTagAdmin();
    showToast(`已合并到「${into}」，更新了 ${r.affected} 条引用`);
  } catch (e) { alert('合并失败：' + e.message); }
}
async function doTagDelete() {
  const action = tagAdminAction;
  if (!action) return;
  try {
    const r = await apiMut(`/api/tags/${encodeURIComponent(action.name)}?section=${tagAdminSection}`, { method: 'DELETE' });
    tagAdminAction = null;
    await reloadRegistries(); renderTagAdmin();
    showToast(`标签已删除，清理了 ${r.affected} 条引用`);
  } catch (e) { alert('删除失败：' + e.message); }
}
async function saveSourceRename() {
  const action = sourceAdminAction;
  if (!action) return;
  const input = document.querySelector('#source-admin-list [data-admin-rename-input]');
  const next = (input?.value || '').trim();
  if (!next || next === action.name) { closeSourceAdminAction(); return; }
  try {
    await apiMut(`/api/sources/${encodeURIComponent(action.name)}`, { method: 'PUT', body: JSON.stringify({ name: next }) });
    sourceAdminAction = null;
    await reloadRegistries(); renderSourceAdmin();
    showToast('来源已改名');
  } catch (e) { alert('改名失败：' + e.message); }
}

function renderTagAdmin() {
  const section = tagAdminSection;
  const pool = tagPools[section] || [];
  const sel = $('tag-admin-section');
  if (sel && sel.value !== section) sel.value = section;
  // An open panel belongs to the pool it was opened in; if the pool no
  // longer holds that tag (section switch, registry reload), drop it.
  if (tagAdminAction && !pool.some((t) => t.name === tagAdminAction.name)) tagAdminAction = null;
  $('tag-admin-list').innerHTML = pool.length ? pool.map((t) => `
    <div class="py-2 border-bottom">
      <div class="d-flex align-items-center gap-2 flex-wrap">
        <span class="badge ${tagColor(t.name)}"># ${esc(t.name)}</span>
        <span class="badge bg-secondary-lt">本区 ${t.count} 条引用</span>
        <span class="ms-auto d-flex gap-1">
          <button type="button" class="btn btn-sm btn-outline-secondary" data-tag-rename="${esc(t.name)}">改名</button>
          <button type="button" class="btn btn-sm btn-outline-secondary" data-tag-merge="${esc(t.name)}">合并到…</button>
          <button type="button" class="btn btn-sm btn-outline-danger" data-tag-delete="${esc(t.name)}">删除</button>
        </span>
      </div>
      ${tagAdminPanelHtml(t, pool)}
    </div>`).join('') : `<p class="text-secondary mb-0">${esc(TAG_SECTION_LABELS[section])}区还没有标签。</p>`;
  const list = $('tag-admin-list');
  list.querySelectorAll('[data-tag-rename]').forEach((b) =>
    b.addEventListener('click', () => toggleTagAdminAction(b.dataset.tagRename, 'rename')));
  list.querySelectorAll('[data-tag-merge]').forEach((b) =>
    b.addEventListener('click', () => toggleTagAdminAction(b.dataset.tagMerge, 'merge')));
  list.querySelectorAll('[data-tag-delete]').forEach((b) =>
    b.addEventListener('click', () => toggleTagAdminAction(b.dataset.tagDelete, 'delete')));
  list.querySelectorAll('[data-admin-action-cancel="tag"]').forEach((b) =>
    b.addEventListener('click', () => closeTagAdminAction()));
  list.querySelectorAll('[data-admin-rename-save="tag"]').forEach((b) =>
    b.addEventListener('click', () => saveTagRename()));
  list.querySelectorAll('[data-tag-merge-into]').forEach((b) =>
    b.addEventListener('click', () => doTagMerge(b.dataset.tagMergeInto)));
  list.querySelectorAll('[data-tag-delete-yes]').forEach((b) =>
    b.addEventListener('click', () => doTagDelete()));
  list.querySelectorAll('[data-admin-rename-input]').forEach((input) =>
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveTagRename(); } }));
}
$('tag-admin-section')?.addEventListener('change', (e) => { tagAdminSection = e.target.value; tagAdminAction = null; renderTagAdmin(); });
$('tag-create').addEventListener('click', async () => {
  const name = $('tag-new-name').value.trim();
  if (!name) return;
  try {
    await apiMut('/api/tags', { method: 'POST', body: JSON.stringify({ section: tagAdminSection, name }) });
    $('tag-new-name').value = '';
    await reloadRegistries(); renderTagAdmin();
  } catch (e) { alert('新建失败：' + e.message); }
});

function renderSourceAdmin() {
  if (sourceAdminAction && !sourceRegistry.some((s) => s.name === sourceAdminAction.name)) sourceAdminAction = null;
  $('source-admin-list').innerHTML = sourceRegistry.length ? sourceRegistry.map((s) => `
    <div class="py-2 border-bottom">
      <div class="d-flex align-items-center gap-2 flex-wrap">
        <span class="fw-bold">${sourceIconHtml(s.name)}${esc(s.name)}</span>
        <span class="badge bg-secondary-lt">${s.count} 条记忆</span>
        <span class="ms-auto">
          <button type="button" class="btn btn-sm btn-outline-secondary" data-source-rename="${esc(s.name)}">改名</button>
        </span>
      </div>
      ${sourceAdminAction && sourceAdminAction.name === s.name ? adminRenamePanelHtml('source', s.name) : ''}
    </div>`).join('') : '<p class="text-secondary mb-0">还没有来源。</p>';
  const list = $('source-admin-list');
  list.querySelectorAll('[data-source-rename]').forEach((b) =>
    b.addEventListener('click', () => {
      if (sourceAdminAction && sourceAdminAction.name === b.dataset.sourceRename) closeSourceAdminAction();
      else openSourceAdminAction(b.dataset.sourceRename);
    }));
  list.querySelectorAll('[data-admin-action-cancel="source"]').forEach((b) =>
    b.addEventListener('click', () => closeSourceAdminAction()));
  list.querySelectorAll('[data-admin-rename-save="source"]').forEach((b) =>
    b.addEventListener('click', () => saveSourceRename()));
  list.querySelectorAll('[data-admin-rename-input]').forEach((input) =>
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSourceRename(); } }));
}
$('source-create').addEventListener('click', async () => {
  const name = $('source-new-name').value.trim();
  if (!name) return;
  try {
    await apiMut('/api/sources', { method: 'POST', body: JSON.stringify({ name }) });
    $('source-new-name').value = '';
    await reloadRegistries(); renderSourceAdmin();
  } catch (e) { alert('新建失败：' + e.message); }
});

// ---------- cross-cutting ----------
// Registry-level writes (tag/source rename, merge, delete, create in the
// settings page) rewrite references across many records, so those still
// reload the registries. Ordinary content mutations do NOT come through
// here any more — they update the local caches via noteLocalMutation().
async function reloadRegistries() {
  await loadRegistries();
  renderSubNavs();
  itemPicker?.refresh();
  accountPicker?.refresh();
  sourcePicker?.refresh();
  todoNewPicker?.refresh();
  todoEditPicker?.refresh();
}

// ---------- silent auto-refresh ----------
// Most writes arrive through the AI (chat), not this page, so an open tab
// re-reads the current view when it regains focus and every 60 s while
// visible — that is what makes AI-written memories/todos simply appear.
// A refresh is skipped while the user is in the middle of anything (an
// open editor, the in-place todo form, a half-filled add form, or focus
// inside a form control) and for a few seconds after a local mutation
// whose request may still be in flight, so it can never clobber typing
// or optimistic state. Scroll position is restored afterwards.
let lastSilentRefresh = 0;
let lastLocalMutation = 0;
function markLocalMutation() { lastLocalMutation = Date.now(); }

function userIsEditing() {
  if (state.editingTodoId) return true;
  if (state.confirmingDeleteId) return true;
  if (state.confirmingEntryDeleteId) return true;
  if (tagAdminAction || sourceAdminAction) return true;
  if (!$('todo-edit-form').hidden) return true;
  if (!$('editor').hidden) return true;
  const wrap = $('todo-add-wrap');
  if (wrap && !wrap.hidden
    && ($('todo-new-title').value.trim() || $('todo-new-due').value
      || $('todo-new-remind').value || $('todo-new-note').value.trim()
      || (todoNewPicker && todoNewPicker.getSelected().length))) return true;
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')
    && a.type !== 'checkbox') return true;
  return false;
}

async function silentRefresh() {
  const now = Date.now();
  if (now - lastSilentRefresh < 5000) return; // focus + visibilitychange fire together
  if (now - lastLocalMutation < 5000) return;
  if (userIsEditing()) return;
  lastSilentRefresh = now;
  const y = window.scrollY;
  try {
    if (state.view === 'dashboard') {
      // The done group's open state lives in the doneGroupOpen
      // variable, so re-rendering preserves it on its own.
      await refreshDashboard();
    } else if (state.view === 'section') {
      await refreshSection();
    } else if (state.view === 'settings') {
      if ($('tag-new-name').value.trim() || $('source-new-name').value.trim()) return;
      await reloadRegistries();
      renderTagAdmin();
      renderSourceAdmin();
    }
  } catch { /* stay silent: keep showing the cached data */ }
  window.scrollTo(0, y);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) silentRefresh(); });
window.addEventListener('focus', () => silentRefresh());
setInterval(() => { if (!document.hidden) silentRefresh(); }, 60000);

// ---------- back to top ----------
// Floating button (all views, todos included): appears once the page
// has scrolled past about one viewport, and returns with the panel's
// shared scroll behaviour — smooth normally, instant when the OS asks
// for reduced motion (scrollBehavior() already encodes that).
const backTopBtn = $('btn-back-top');
function syncBackTop() {
  if (backTopBtn) backTopBtn.hidden = !(window.scrollY > window.innerHeight);
}
window.addEventListener('scroll', syncBackTop, { passive: true });
window.addEventListener('resize', syncBackTop);
syncBackTop();
backTopBtn?.addEventListener('click', () => window.scrollTo({ top: 0, behavior: scrollBehavior() }));

// ---------- init ----------
(async function init() {
  try {
    await loadRegistries();
    itemPicker = mountTagPicker($('f-tags-picker'), () => state.section);
    accountPicker = mountTagPicker($('a-tags-picker'), () => 'accounts');
    sourcePicker = mountSourcePicker($('f-source-picker'));
    todoNewPicker = mountTagPicker($('todo-new-tags'), () => 'todos');
    todoEditPicker = mountTagPicker($('todo-edit-tags'), () => 'todos');
    renderSubNavs();
    showView();
    await refreshDashboard();
    viewEnterPending = false;
  } catch (e) {
    document.querySelector('.page-body').insertAdjacentHTML('afterbegin',
      `<div class="alert alert-danger">加载失败：${esc(e.message)}</div>`);
  }
})();
