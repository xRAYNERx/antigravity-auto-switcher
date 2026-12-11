/* Antigravity account switcher panel (injected into the AG window).
 * - shows 5h / weekly limits with the time until reset inside the bars
 * - active account is always on top, list can be sorted by remaining limit or reset time
 * - switching asks for a second click; auto-switch happens in the daemon
 * - colours come from the app's own theme variables
 */
(function () {
  if (window.__agSwitcherInstalled) return;
  window.__agSwitcherInstalled = true;

  var HOST_ID = 'ag-switcher-host';
  var old = document.getElementById(HOST_ID);
  if (old) old.remove();

  var host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;left:303px;bottom:12px;z-index:4000;';
  document.body.appendChild(host);

  /* ---------- dock & drag positioning ---------- */
  var DOCK_INSET = 6;
  var LS_POS = 'agp2-pos';
  var LS_LOCK = 'agp2-locked';
  var paneEl = null;

  function loadPos() {
    try {
      var raw = localStorage.getItem(LS_POS);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (p && typeof p.left === 'number' && typeof p.bottom === 'number' && isFinite(p.left) && isFinite(p.bottom)) {
        return { left: p.left, bottom: p.bottom };
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  var customPos = loadPos();
  var locked = localStorage.getItem(LS_LOCK) === '1';

  function clampPos(left, bottom) {
    var r = host.getBoundingClientRect();
    var w = r.width || 220;
    var h = r.height || 34;
    var maxL = Math.max(DOCK_INSET, window.innerWidth - w - DOCK_INSET);
    var maxB = Math.max(DOCK_INSET, window.innerHeight - h - DOCK_INSET);
    return {
      left: Math.round(Math.max(DOCK_INSET, Math.min(maxL, left))),
      bottom: Math.round(Math.max(DOCK_INSET, Math.min(maxB, bottom))),
    };
  }

  function applyPos(left, bottom) {
    var p = clampPos(left, bottom);
    host.style.left = p.left + 'px';
    host.style.bottom = p.bottom + 'px';
    return p;
  }

  function findPane() {
    var best = null;
    var bestArea = 0;
    var all = document.body.querySelectorAll('div');
    var max = Math.min(all.length, 5000);
    for (var i = 0; i < max; i++) {
      var el = all[i];
      var cs = getComputedStyle(el);
      var r = parseFloat(cs.borderTopLeftRadius) || 0;
      if (r < 8 || r > 28) continue;
      var b = el.getBoundingClientRect();
      if (b.width < window.innerWidth * 0.35) continue;
      if (b.height < window.innerHeight * 0.35) continue;
      var area = b.width * b.height;
      if (area > bestArea) { bestArea = area; best = el; }
    }
    return best;
  }

  function dock() {
    if (customPos) {
      applyPos(customPos.left, customPos.bottom);
      return;
    }
    if (!paneEl || !paneEl.isConnected) paneEl = findPane();
    var b = paneEl ? paneEl.getBoundingClientRect() : null;
    if (!b || !b.width) {
      applyPos(303, 12);
      return;
    }
    // keep the same 6px gap from the pane's corner: concentric rounding
    applyPos(b.left + DOCK_INSET, window.innerHeight - b.bottom + DOCK_INSET);
  }

  dock();
  window.addEventListener('resize', dock);
  var dockTimer = setInterval(dock, 2000);
  var root = host.attachShadow({ mode: 'open' });

  /* ---------- theme ---------- */
  function pick(name, fallback) {
    var v = getComputedStyle(document.body).getPropertyValue(name);
    if (!v) v = getComputedStyle(document.documentElement).getPropertyValue(name);
    v = (v || '').trim();
    return v || fallback;
  }

  function applyTheme() {
    var bg = pick('--background', '#282A36');
    var fg = pick('--foreground', '#F8F8F2');
    var card = pick('--card', 'color-mix(in srgb, #ffffff 5%, #282A36)');
    var border = pick('--border', 'rgba(255,255,255,.06)');
    var muted = pick('--muted-foreground', 'rgba(248,248,242,.55)');
    var primary = pick('--primary', '#BD93F9');
    var font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
    host.style.setProperty('--agp-card', card);
    host.style.setProperty('--agp-bg', bg);
    host.style.setProperty('--agp-fg', fg);
    host.style.setProperty('--agp-border', border);
    host.style.setProperty('--agp-muted', muted);
    host.style.setProperty('--agp-primary', primary);
    host.style.setProperty('--agp-font', font);
    host.style.setProperty('--agp-track', 'color-mix(in srgb, ' + fg + ' 10%, transparent)');
    host.style.setProperty('--agp-soft', 'color-mix(in srgb, ' + fg + ' 7%, transparent)');
    host.style.setProperty('--agp-hover', 'color-mix(in srgb, ' + fg + ' 6%, transparent)');
  }
  applyTheme();
  var themeObserver = null;
  try {
    themeObserver = new MutationObserver(applyTheme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  } catch (e) { /* ignore */ }

  /* ---------- persisted ui prefs ---------- */
  var LS_COLLAPSED = 'agp2-collapsed';
  var LS_SORT = 'agp2-sort';
  var LS_HIDE = 'agp2-hide';
  var LS_MODEL = 'agp2-model';

  var collapsed = localStorage.getItem(LS_COLLAPSED) !== '0'; // collapsed by default
  var sortMode = localStorage.getItem(LS_SORT) || 'fiveh';
  var hideEmails = localStorage.getItem(LS_HIDE) === '1';
  var modelTab = localStorage.getItem(LS_MODEL) === 'claude' ? 'claude' : 'gemini';

  var SORTS = [
    { id: 'fiveh', label: 'Остаток 5ч', short: '5ч' },
    { id: 'weekly', label: 'Остаток недели', short: 'нед' },
    { id: 'reset5h', label: 'Сброс 5ч', short: '5ч ↻' },
    { id: 'resetweek', label: 'Сброс недели', short: 'нед ↻' },
  ];

  var current = { active: '', accounts: [], switching: null, error: '', warn: '', autoSwitching: '' };
  var pendingEmail = '';
  var pendingRemoveEmail = '';
  var pendingTimer = null;
  var noteOverride = '';
  var noteTimer = null;
  var expandedForUpdate = '';

  var EYE_ON =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z"/>' +
    '<circle cx="8" cy="8" r="1.8"/></svg>';
  var EYE_OFF =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z"/>' +
    '<circle cx="8" cy="8" r="1.8"/><path d="m2.6 13.4 10.8-10.8"/></svg>';
  var LOCK_OPEN =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    'stroke-linecap="round" stroke-linejoin="round"><rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.6"/>' +
    '<path d="M5.4 7.2V5.1a2.6 2.6 0 0 1 5-1"/></svg>';
  var LOCK_CLOSED =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
    'stroke-linecap="round" stroke-linejoin="round"><rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.6"/>' +
    '<path d="M5.4 7.2V5.1a2.6 2.6 0 0 1 5.2 0v2.1"/></svg>';

  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:var(--agp-font)}',
    '.wrap{position:relative;display:flex;flex-direction:column;align-items:flex-start}',
    '.card{width:460px;background:var(--agp-card);border:1px solid var(--agp-border);border-radius:12px;',
    ' border-bottom-left-radius:6px;',
    ' box-shadow:0 18px 44px rgba(0,0,0,.5);overflow:hidden}',
    '.head{display:flex;align-items:center;gap:5px;height:34px;padding:0 8px 0 12px;',
    ' border-bottom:1px solid var(--agp-border);user-select:none}',
    '.wrap:not(.locked) .head{cursor:grab}',
    '.wrap.dragging .head,.wrap.dragging .pill{cursor:grabbing !important}',
    '.ic.on{color:var(--agp-primary);background:color-mix(in srgb, var(--agp-primary) 14%, transparent)}',
    '.title{font-size:10px;font-weight:700;letter-spacing:.09em;color:var(--agp-muted);text-transform:uppercase}',
    '.spacer{flex:1}',
    '.update{display:none;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid var(--agp-border);',
    ' background:color-mix(in srgb, var(--agp-primary) 10%, transparent)}',
    '.update.show{display:flex}',
    '.update .ut{flex:1;font-size:11px;line-height:1.35;color:var(--agp-fg)}',
    '.update .ut b{color:var(--agp-primary);font-weight:600}',
    '.update .ub{flex:0 0 auto;height:24px;padding:0 10px;border-radius:7px;font-size:11px;cursor:pointer;',
    ' border:1px solid color-mix(in srgb, var(--agp-primary) 50%, transparent);',
    ' background:color-mix(in srgb, var(--agp-primary) 16%, transparent);color:var(--agp-primary)}',
    '.update .ub:hover{background:color-mix(in srgb, var(--agp-primary) 26%, transparent)}',
    '.update .ub:disabled{opacity:.7;cursor:default}',
    '.update .ue{font-size:10px;color:#FF6E6E;margin-top:3px}',
    '.qbar{display:none;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--agp-border);',
    ' background:color-mix(in srgb, #F1FA8C 8%, transparent);font-size:11px;line-height:1.35;color:var(--agp-fg)}',
    '.qbar.show{display:flex}',
    '.qbar b{color:var(--agp-fg);font-weight:600}',
    '.qbar .qi{flex:0 0 auto;font-size:13px;line-height:1;opacity:.85}',
    '.qbar .qt{flex:1;min-width:0}',
    '.qbar .qx{flex:0 0 auto;border:0;background:transparent;color:var(--agp-muted);font-size:13px;',
    ' line-height:1;cursor:pointer;padding:2px 5px;border-radius:5px}',
    '.qbar .qx:hover{color:var(--agp-fg);background:var(--agp-hover)}',
    '.qbar.ok{background:color-mix(in srgb, #50FA7B 10%, transparent);',
    ' border-bottom-color:color-mix(in srgb, #50FA7B 32%, transparent)}',
    '.qbar.ok .qt{color:color-mix(in srgb, #50FA7B 78%, var(--agp-fg))}',
    '.qbar.ok .qx{color:#50FA7B;font-size:14px}',
    '.qbar.ok .qx:hover{color:#50FA7B;background:color-mix(in srgb, #50FA7B 16%, transparent)}',
    '.sortbtn{display:flex;align-items:center;gap:3px;height:21px;padding:0 6px;border-radius:6px;',
    ' border:1px solid var(--agp-border);background:transparent;color:var(--agp-muted);font-size:10px;cursor:pointer}',
    '.sortbtn:hover{color:var(--agp-fg);background:var(--agp-hover)}',
    '.sortbtn svg{opacity:.7}',
    '.ic{width:24px;height:24px;border:0;border-radius:7px;background:transparent;color:var(--agp-muted);',
    ' font-size:13px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}',
    '.ic:hover{background:var(--agp-hover);color:var(--agp-fg)}',
    '.list{max-height:min(52vh,430px);overflow-y:auto;overflow-x:hidden}',
    '.list::-webkit-scrollbar{width:8px}',
    '.list::-webkit-scrollbar-thumb{background:var(--agp-soft);border-radius:4px}',
    '.row{display:flex;gap:10px;padding:9px 12px 10px;border-top:1px solid var(--agp-border)}',
    '.row:first-child{border-top:0}',
    '.row.active{background:color-mix(in srgb, var(--agp-primary) 4.5%, transparent)}',
    '.ava{width:26px;height:26px;border-radius:50%;flex:0 0 auto;display:flex;align-items:center;',
    ' justify-content:center;font-size:11px;font-weight:600;background:var(--agp-soft);',
    ' color:var(--agp-muted);margin-top:1px}',
    '.row.active .ava{background:color-mix(in srgb, var(--agp-primary) 20%, transparent);color:var(--agp-primary)}',
    '.body{flex:1;min-width:0}',
    '.l1{display:flex;align-items:center;gap:8px;min-height:20px}',
    '.email{font-size:12.5px;font-weight:500;color:var(--agp-fg);white-space:nowrap;overflow:hidden;',
    ' text-overflow:ellipsis;letter-spacing:.005em}',
    '.chip,.sw{margin-left:auto;flex:0 0 auto;font-size:11px;padding:3px 10px;border-radius:7px;line-height:1.2}',
    '.chip{color:var(--agp-primary);border:1px solid color-mix(in srgb, var(--agp-primary) 45%, transparent);',
    ' background:color-mix(in srgb, var(--agp-primary) 10%, transparent)}',
    '.warnchip{flex:0 0 auto;margin-left:6px;font-size:10px;padding:3px 8px;border-radius:7px;line-height:1.2;',
    ' color:#FF8A8A;border:1px solid color-mix(in srgb, #FF5555 40%, transparent);',
    ' background:color-mix(in srgb, #FF5555 10%, transparent)}',
    '.row.broken .meters{opacity:.75}',
    '.mnote{font-size:10.5px;line-height:1.3;color:var(--agp-muted);padding:2px 0 1px}',
    '.sw{color:color-mix(in srgb, var(--agp-fg) 72%, transparent);background:transparent;',
    ' border:1px solid var(--agp-border);cursor:pointer}',
    '.sw:hover{color:var(--agp-primary);border-color:color-mix(in srgb, var(--agp-primary) 45%, transparent);',
    ' background:color-mix(in srgb, var(--agp-primary) 10%, transparent)}',
    '.sw:disabled{opacity:.6;cursor:default}',
    '.del{flex:0 0 auto;width:22px;height:22px;border:0;border-radius:6px;background:transparent;',
    ' color:var(--agp-muted);opacity:0;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}',
    '.row:hover .del,.del.confirm{opacity:1}',
    '.del:hover,.del.confirm{color:#FF6E6E;background:color-mix(in srgb, #FF5555 14%, transparent)}',
    '.meters{display:flex;gap:14px;margin-top:5px}',
    '.meter{display:flex;flex-direction:column;gap:3px;width:188px}',
    '.mhead{display:flex;align-items:baseline;gap:3px;font-size:9.5px;color:var(--agp-muted);line-height:1.2}',
    '.mhead i{font-style:normal;flex:0 0 auto}',
    '.mhead u{text-decoration:none;color:var(--agp-muted);white-space:nowrap}',
    '.mrow{display:flex;align-items:center;gap:4px}',
    '.bar{position:relative;flex:1;height:8px;border-radius:4px;background:var(--agp-track);overflow:hidden}',
    '.bar s{position:absolute;left:0;top:0;bottom:0;border-radius:4px;display:block;transition:width .35s ease}',
    '.mrow em{font-style:normal;font-size:10px;color:var(--agp-muted);width:30px;text-align:left;flex:0 0 auto}',
    '.note{margin:0 12px 9px;padding:6px 8px;border-radius:7px;font-size:10.5px;line-height:1.35;',
    ' display:none;align-items:flex-start;gap:8px}',
    '.note.show{display:flex}',
    '.note .ntext{flex:1;color:var(--agp-fg)}',
    '.note .nx{border:0;background:transparent;color:var(--agp-muted);font-size:14px;line-height:1;',
    ' cursor:pointer;padding:0 2px;border-radius:4px;flex:0 0 auto}',
    '.note .nx:hover{color:var(--agp-fg);background:var(--agp-hover)}',
    '.note .nactions{display:flex;gap:6px;margin-top:5px}',
    '.note .nbtn{border:1px solid var(--agp-border);background:transparent;color:var(--agp-fg);',
    ' font-size:10px;padding:2px 7px;border-radius:5px;cursor:pointer}',
    '.note .nbtn:hover{background:var(--agp-hover)}',
    '.note .nbtn.pri{border-color:color-mix(in srgb, var(--agp-primary) 50%, transparent);color:var(--agp-primary)}',
    '.note.info{background:color-mix(in srgb, var(--agp-primary) 9%, transparent);',
    ' border:1px solid color-mix(in srgb, var(--agp-primary) 26%, transparent)}',
    '.note.warn{background:color-mix(in srgb, #F1FA8C 9%, transparent);border:1px solid color-mix(in srgb, #F1FA8C 26%, transparent)}',
    '.note.err{background:color-mix(in srgb, #FF5555 9%, transparent);border:1px solid color-mix(in srgb, #FF5555 28%, transparent)}',
    '.empty{padding:12px;font-size:11px;color:var(--agp-muted)}',
    '.foot{display:flex;align-items:center;justify-content:space-between;padding:4px 10px 5px;',
    ' border-top:1px solid var(--agp-border)}',
    '.ghbtn,.quitbtn{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;',
    ' color:var(--agp-muted);font-size:10px;padding:2px 6px;border-radius:5px;cursor:pointer;line-height:1.2}',
    '.ghbtn:hover{color:var(--agp-fg);background:var(--agp-hover)}',
    '.quitbtn:hover{color:#FF6E6E;background:color-mix(in srgb, #FF5555 14%, transparent)}',
    '.menu{position:absolute;top:36px;right:8px;min-width:150px;padding:4px;border-radius:8px;',
    ' background:var(--agp-card);border:1px solid var(--agp-border);box-shadow:0 14px 34px rgba(0,0,0,.55);',
    ' display:none;z-index:5}',
    '.menu.addmenu{right:58px;min-width:190px}',
    '.menu.show{display:block}',
    '.menu button{display:flex;align-items:center;width:100%;border:0;background:transparent;',
    ' color:var(--agp-fg);font-size:11px;padding:6px 8px;border-radius:6px;cursor:pointer;text-align:left}',
    '.menu button:hover{background:var(--agp-hover)}',
    '.menu button .tick{margin-left:auto;color:var(--agp-primary);opacity:0;font-size:10px}',
    '.menu button.on .tick{opacity:1}',
    '.pill{display:none;align-items:center;gap:7px;height:30px;padding:0 11px;border-radius:999px;',
    ' background:var(--agp-card);border:1px solid var(--agp-border);color:var(--agp-fg);',
    ' font-size:11px;cursor:pointer;box-shadow:0 10px 26px rgba(0,0,0,.45);max-width:520px}',
    '.pill:hover{border-color:color-mix(in srgb, var(--agp-primary) 35%, var(--agp-border))}',
    '.pill .pdot{width:6px;height:6px;border-radius:50%;background:var(--agp-primary);flex:0 0 auto}',
    '.pill.warn{border-color:color-mix(in srgb, #F1FA8C 45%, var(--agp-border))}',
    '.pill.warn .pdot{background:#F1FA8C}',
    '.pill b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px}',
    '.pill .pv{color:var(--agp-muted);white-space:nowrap}',
    '.pill .pchev{color:var(--agp-muted);margin-left:2px;display:flex;flex:0 0 auto}',
    '.wrap.collapsed .pill{display:flex}',
    '.wrap.collapsed .card{display:none}'
  ].join('');

  var wrap = document.createElement('div');
  wrap.className = 'wrap' + (collapsed ? ' collapsed' : '') + (locked ? ' locked' : '');

  var pill = document.createElement('button');
  pill.className = 'pill';

  var card = document.createElement('div');
  card.className = 'card';

  var head = document.createElement('div');
  head.className = 'head';
  head.innerHTML =
    '<span class="title" title="Перетащите, чтобы переместить (двойной клик — сброс позиции)">Аккаунты</span>' +
    '<span class="spacer"></span>' +
    '<button class="sortbtn" id="modelbtn" title="Показать лимиты: Gemini / Claude">' +
      '<span id="modellabel">' + (modelTab === 'claude' ? 'Claude' : 'Gemini') + '</span>' +
    '</button>' +
    '<button class="sortbtn" id="sortbtn" title="Сортировка">' +
      '<span id="sortlabel">5ч</span>' +
      '<svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.2 8 10l4-3.8"/></svg>' +
    '</button>' +
    '<button class="ic" id="lock"></button>' +
    '<button class="ic" id="eye" title="Скрыть почты"></button>' +
    '<button class="ic" id="add" title="Добавить аккаунт">' +
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>' +
    '</button>' +
    '<button class="ic" id="refresh" title="Обновить лимиты">' +
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7"/>' +
      '<path d="M13.4 2.8v3.4h-3.4"/></svg>' +
    '</button>' +
    '<button class="ic" id="collapse" title="Свернуть">' +
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 6.2 8 10.4l4.5-4.2"/></svg>' +
    '</button>';

  var eyeBtn = head.querySelector('#eye');
  eyeBtn.innerHTML = hideEmails ? EYE_OFF : EYE_ON;
  var lockBtn = head.querySelector('#lock');
  function syncLockUi() {
    wrap.classList.toggle('locked', locked);
    lockBtn.classList.toggle('on', locked);
    lockBtn.innerHTML = locked ? LOCK_CLOSED : LOCK_OPEN;
    lockBtn.title = locked ? 'Открепить положение' : 'Закрепить положение';
  }
  syncLockUi();

  var updateBar = document.createElement('div');
  updateBar.className = 'update';
  updateBar.innerHTML = '<div class="ut" id="ut"></div><button class="ub" id="ub">Обновить</button>';

  var quotaBar = document.createElement('div');
  quotaBar.className = 'qbar';
  quotaBar.innerHTML =
    '<svg class="qi" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/>' +
    '<circle cx="5.4" cy="6.2" r="1.1"/>' +
    '<path d="M2.6 11.6l3.4-3.1 2.5 2.2 2.3-1.9 2.6 2.4"/></svg>' +
    '<span class="qt" id="qt"></span>' +
    '<button class="qx" id="qc" title="Скрыть">✕</button>';

  var list = document.createElement('div');
  list.className = 'list';

  var note = document.createElement('div');
  note.className = 'note';

  var foot = document.createElement('div');
  foot.className = 'foot';
  foot.innerHTML =
    '<button class="quitbtn" id="quit" title="Остановить и закрыть Antigravity Switcher">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">' +
      '<path d="M8 2.2v5.2M4.4 4.3a5.2 5.2 0 1 0 7.2 0"/></svg>' +
      '<span>Отключить программу</span>' +
    '</button>' +
    '<button class="ghbtn" id="ghbtn" title="https://github.com/xRAYNERx/antigravity-auto-switcher">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">' +
      '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 ' +
      '0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 ' +
      '1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 ' +
      '0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 ' +
      '1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 ' +
      '3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>' +
      '<span>GitHub</span>' +
    '</button>';

  var menu = document.createElement('div');
  menu.className = 'menu';
  menu.innerHTML = SORTS.map(function (s) {
    return '<button data-sort="' + s.id + '">' + s.label + '<span class="tick">✓</span></button>';
  }).join('');

  var addMenu = document.createElement('div');
  addMenu.className = 'menu addmenu';
  addMenu.innerHTML =
    '<button data-add="oauth">Войти через браузер</button>' +
    '<button data-add="current">Сохранить текущий из АГ</button>';

  card.appendChild(head);
  card.appendChild(updateBar);
  card.appendChild(quotaBar);
  card.appendChild(list);
  card.appendChild(note);
  card.appendChild(foot);
  wrap.appendChild(card);
  wrap.appendChild(menu);
  wrap.appendChild(addMenu);
  wrap.appendChild(pill);
  root.appendChild(style);
  root.appendChild(wrap);

  function send(payload) {
    try {
      if (typeof window.__agSwitcherSend === 'function') window.__agSwitcherSend(JSON.stringify(payload));
    } catch (e) { /* noop */ }
  }

  function fmtPct(v) {
    if (v == null || isNaN(v)) return '—';
    var p = v * 100;
    return (p >= 10 ? Math.round(p) : Math.round(p * 10) / 10) + '%';
  }

  function barColor(v) {
    if (v == null) return 'var(--agp-track)';
    if (v >= 0.5) return '#50FA7B';
    if (v >= 0.2) return '#F1FA8C';
    return '#FF5555';
  }

  function timeLeft(iso) {
    if (!iso) return '';
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var m = Math.round((t - Date.now()) / 60000);
    if (m <= 0) return '0м';
    if (m < 60) return m + 'м';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'ч ' + (m % 60) + 'м';
    var d = Math.floor(h / 24);
    return d + 'д ' + (h % 24) + 'ч';
  }

  function pctOf(q) {
    return q && q.pct != null ? q.pct : -1;
  }

  function resetOf(q) {
    var t = q && q.reset ? Date.parse(q.reset) : NaN;
    return isNaN(t) ? Infinity : t;
  }

  function quotaOf(a) {
    if (!a) return { fiveh: null, weekly: null };
    if (modelTab === 'claude') return a.claude || { fiveh: null, weekly: null };
    return { fiveh: a.fiveh, weekly: a.weekly };
  }

  function compare(a, b) {
    var qa = quotaOf(a);
    var qb = quotaOf(b);
    if (sortMode === 'weekly') return pctOf(qb.weekly) - pctOf(qa.weekly);
    if (sortMode === 'reset5h') return resetOf(qa.fiveh) - resetOf(qb.fiveh);
    if (sortMode === 'resetweek') return resetOf(qa.weekly) - resetOf(qb.weekly);
    return pctOf(qb.fiveh) - pctOf(qa.fiveh);
  }

  function sortedAccounts() {
    var accounts = (current.accounts || []).slice();
    var active = accounts.filter(function (a) { return a.email === current.active; });
    var rest = accounts.filter(function (a) { return a.email !== current.active; });
    rest.sort(compare);
    return active.concat(rest);
  }

  function maskEmail(email) {
    if (!hideEmails || !email) return email;
    var at = email.indexOf('@');
    if (at < 0) return '•••';
    return email.charAt(0) + '•••' + email.slice(at);
  }

  function meter(label, q) {
    var v = q && q.pct != null ? q.pct : null;
    var w = v == null ? 0 : Math.max(2, Math.min(100, v * 100));
    var time = q && q.reset ? timeLeft(q.reset) : '';
    var tip = q && q.reset ? 'сброс через ' + timeLeft(q.reset) : 'нет данных';
    return '<span class="meter" title="' + tip + '">' +
      '<span class="mhead"><i>' + label + '</i>' + (time ? '<u>(' + time + ')</u>' : '') + '</span>' +
      '<span class="mrow">' +
        '<b class="bar"><s style="width:' + w + '%;background:' + barColor(v) + '"></s></b>' +
        '<em>' + fmtPct(v) + '</em>' +
      '</span></span>';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function paintNote(text, kind, actionsHtml) {
    note.className = 'note' + (text ? ' show ' + (kind || 'info') : '');
    if (!text) {
      note.innerHTML = '';
      return;
    }
    var close = kind === 'info' ? '<button class="nx" title="Закрыть">×</button>' : '';
    note.innerHTML = '<div class="ntext">' + escapeHtml(text) + (actionsHtml || '') + '</div>' + close;
  }

  function clearPending() {
    pendingEmail = '';
    pendingRemoveEmail = '';
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
  }

  function render() {
    root.getElementById('modellabel').textContent = modelTab === 'claude' ? 'Claude' : 'Gemini';
    root.getElementById('sortlabel').textContent =
      (SORTS.filter(function (s) { return s.id === sortMode; })[0] || SORTS[0]).short;

    menu.querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-sort') === sortMode);
    });

    var accounts = sortedAccounts();
    var html = '';
    if (!accounts.length) {
      html = '<div class="empty">Нет сохранённых аккаунтов. Войди в аккаунт в АГ и нажми «+».</div>';
    }
    accounts.forEach(function (a) {
      var active = a.email === current.active;
      var switching = current.switching === a.email;
      var confirmed = pendingEmail === a.email;
      var confirmDel = pendingRemoveEmail === a.email;
      var letter = (a.email || '?').charAt(0).toUpperCase();
      var safeEmail = escapeHtml(a.email);
      html += '<div class="row' + (active ? ' active' : '') + (a.broken ? ' broken' : '') + '">' +
        '<div class="ava">' + escapeHtml(letter) + '</div>' +
        '<div class="body">' +
          '<div class="l1">' +
            '<span class="email" title="' + (hideEmails ? 'почта скрыта' : safeEmail) + '">' +
              escapeHtml(maskEmail(a.email)) + '</span>' +
            (a.broken
              ? '<span class="warnchip" title="Antigravity не выдаёт квоту: у аккаунта нет активной лицензии">нет лицензии</span>'
              : '') +
            (active
              ? '<span class="chip">Активен</span>'
              : '<button class="sw" data-switch="' + safeEmail + '"' + (current.switching ? ' disabled' : '') + '>' +
                (switching ? 'переключаю…' : (confirmed ? 'Точно?' : 'Переключить')) + '</button>') +
            '<button class="del' + (confirmDel ? ' confirm' : '') + '" data-remove="' + safeEmail + '"' +
              (current.switching ? ' disabled' : '') +
              ' title="' + (confirmDel ? 'Нажмите ещё раз для удаления' : 'Удалить аккаунт из списка') + '">' +
              '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
              '<path d="M2.8 4.4h10.4M6 4.4V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4M4.5 4.4l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2"/></svg>' +
            '</button>' +
          '</div>' +
          '<div class="meters">' + (a.broken
            ? '<div class="mnote">Antigravity не выдаёт лимиты для этого аккаунта — нужна лицензия</div>'
            : (function () { var q = quotaOf(a); return meter('5ч', q.fiveh) + meter('нед', q.weekly); })()) + '</div>' +
        '</div>' +
      '</div>';
    });
    list.innerHTML = html;

    // collapsed pill: only the active account
    var act = (current.accounts || []).filter(function (a) { return a.email === current.active; })[0];
    pill.classList.toggle('warn', !!(current.pendingSwitch || current.warn));
    if (act) {
      var aq = quotaOf(act);
      var five = aq.fiveh && aq.fiveh.pct != null ? fmtPct(aq.fiveh.pct) : '—';
      var week = aq.weekly && aq.weekly.pct != null ? fmtPct(aq.weekly.pct) : '—';
      var mTag = modelTab === 'claude' ? 'C · ' : '';
      var warnTag = current.pendingSwitch ? ' · ⏳ смена' : '';
      pill.innerHTML = '<span class="pdot"></span><b>' + escapeHtml(maskEmail(act.email)) + '</b>' +
        '<span class="pv">' + mTag + '5ч ' + five + ' · нед ' + week + warnTag + '</span>' +
        '<svg class="pchev" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" ' +
        'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10 8 5.8l4.5 4.2"/></svg>';
    } else {
      pill.innerHTML = '<span class="pdot"></span><b>Нет активного аккаунта</b>' +
        '<svg class="pchev" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" ' +
        'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10 8 5.8l4.5 4.2"/></svg>';
    }

    // note area: error > warn > oauth > confirmation
    var text = '';
    var kind = 'info';
    var actionsHtml = '';
    if (current.error) { text = current.error; kind = 'err'; }
    else if (current.warn) {
      text = current.warn;
      kind = 'warn';
      if (current.pendingSwitch) {
        actionsHtml = '<div class="nactions">' +
          '<button class="nbtn pri" data-note-act="switchNow">Переключить сейчас</button>' +
          '<button class="nbtn" data-note-act="cancelAuto">Отмена</button>' +
          '</div>';
      }
    }
    else if (current.oauthPending) { text = 'Откройте браузер и войдите в Google-аккаунт…'; kind = 'info'; }
    else if (noteOverride) { text = noteOverride; kind = 'info'; }
    paintNote(text, kind, actionsHtml);

    var ut = root.getElementById('ut');
    var ub = root.getElementById('ub');
    if (current.update) {
      updateBar.classList.add('show');
      if (current.updateBusy) {
        ut.innerHTML = 'Скачиваю обновление <b>' + escapeHtml(current.update.version) + '</b>… ' +
          (current.updateProgress || 0) + '%';
        ub.disabled = true;
        ub.textContent = 'Обновляю…';
      } else {
        ut.innerHTML = 'Вышло обновление <b>' + escapeHtml(current.update.version) + '</b>';
        ub.disabled = false;
        ub.textContent = 'Обновить';
      }
      if (current.updateError) {
        ut.innerHTML += '<div class="ue">' + escapeHtml(current.updateError) + '</div>';
      }
    } else {
      updateBar.classList.remove('show');
    }

    renderQuotaBar();
  }

  var quotaMode = 'active';
  var quotaLastText = '';

  function renderQuotaBar() {
    var iq = current.imageQuota;
    var qt = root.getElementById('qt');
    var qc = root.getElementById('qc');
    var t = iq && iq.reset ? Date.parse(iq.reset) : NaN;
    if (!iq || !isFinite(t)) {
      quotaBar.classList.remove('show', 'ok');
      quotaLastText = '';
      return;
    }
    var leftMs = t - Date.now();
    var text;
    if (leftMs > 0) {
      if (quotaMode !== 'active') { quotaMode = 'active'; quotaBar.classList.remove('ok'); }
      var leftMin = Math.max(0, Math.round(leftMs / 60000));
      var leftTxt;
      if (leftMin >= 1) {
        var hh = Math.floor(leftMin / 60);
        var mm = leftMin % 60;
        leftTxt = hh > 0 ? hh + 'ч' + (mm ? ' ' + mm + 'м' : '') : mm + 'м';
      } else {
        leftTxt = Math.max(1, Math.round(leftMs / 1000)) + 'с';
      }
      var d = new Date(t);
      var clock = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      text = 'Картинки: лимит исчерпан · восстановится через <b>' + leftTxt + '</b> (' + clock + ')';
      qc.textContent = '✕';
      qc.title = 'Скрыть';
    } else {
      if (quotaMode !== 'ok') { quotaMode = 'ok'; quotaBar.classList.add('ok'); }
      text = '<b>Квота на картинки восстановлена</b>';
      qc.textContent = '✓';
      qc.title = 'Убрать';
    }
    quotaBar.classList.add('show');
    if (text !== quotaLastText) {
      quotaLastText = text;
      qt.innerHTML = text;
    }
  }

  root.getElementById('qc').addEventListener('click', function () {
    var iq = current.imageQuota;
    if (!iq || !iq.reset) return;
    send({ cmd: quotaMode === 'ok' ? 'quotaClear' : 'quotaDismiss', reset: iq.reset });
    current.imageQuota = null;
    renderQuotaBar();
  });

  var quotaTimer = setInterval(function () {
    if (current.imageQuota) renderQuotaBar();
  }, 1000);

  function update(next) {
    current = next || current;
    if (current.update && current.update.version !== expandedForUpdate) {
      expandedForUpdate = current.update.version;
      collapsed = false;
      wrap.classList.remove('collapsed');
    }
    render();
  }

  list.addEventListener('click', function (e) {
    var delBtn = e.target.closest('[data-remove]');
    if (delBtn && !delBtn.disabled) {
      var remEmail = delBtn.getAttribute('data-remove');
      if (pendingRemoveEmail === remEmail) {
        clearPending();
        noteOverride = '';
        send({ cmd: 'remove', email: remEmail });
        render();
        return;
      }
      clearPending();
      pendingRemoveEmail = remEmail;
      noteOverride = 'Нажми на корзину ещё раз, чтобы удалить ' + maskEmail(remEmail) + ' из списка.';
      pendingTimer = setTimeout(function () {
        pendingRemoveEmail = '';
        noteOverride = '';
        render();
      }, 10000);
      render();
      return;
    }
    var b = e.target.closest('[data-switch]');
    if (!b || b.disabled) return;
    var email = b.getAttribute('data-switch');
    if (pendingEmail === email) {
      clearPending();
      noteOverride = '';
      send({ cmd: 'switch', email: email });
      render();
      return;
    }
    clearPending();
    pendingEmail = email;
    noteOverride = 'Нажми «Точно?» ещё раз, чтобы сменить аккаунт.';
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(function () {
      pendingEmail = '';
      noteOverride = '';
      render();
    }, 15000);
    render();
  });

  note.addEventListener('click', function (e) {
    var actBtn = e.target.closest('[data-note-act]');
    if (actBtn) {
      var act = actBtn.getAttribute('data-note-act');
      if (act === 'switchNow') send({ cmd: 'switchNow' });
      else if (act === 'cancelAuto') send({ cmd: 'cancelAutoSwitch' });
      return;
    }
    if (!e.target.closest('.nx')) return;
    if (current.oauthPending) {
      current.oauthPending = false;
      send({ cmd: 'cancelOAuth' });
    }
    clearPending();
    noteOverride = '';
    render();
  });

  head.querySelector('#refresh').addEventListener('click', function () { send({ cmd: 'refresh' }); });
  foot.querySelector('#ghbtn').addEventListener('click', function () {
    send({ cmd: 'openUrl', url: 'https://github.com/xRAYNERx/antigravity-auto-switcher' });
  });
  root.getElementById('ub').addEventListener('click', function () { send({ cmd: 'update' }); });
  head.querySelector('#add').addEventListener('click', function (e) {
    e.stopPropagation();
    menu.classList.remove('show');
    addMenu.classList.toggle('show');
  });
  addMenu.addEventListener('click', function (e) {
    var b = e.target.closest('[data-add]');
    if (!b) return;
    var mode = b.getAttribute('data-add');
    addMenu.classList.remove('show');
    send({ cmd: mode === 'oauth' ? 'addOAuth' : 'add' });
  });
  foot.querySelector('#quit').addEventListener('click', function () {
    send({ cmd: 'quit' });
    if (window.__agSwitcher && window.__agSwitcher.destroy) window.__agSwitcher.destroy();
  });
  head.querySelector('#collapse').addEventListener('click', function () {
    collapsed = true;
    localStorage.setItem(LS_COLLAPSED, '1');
    wrap.classList.add('collapsed');
    requestAnimationFrame(dock);
  });

  var suppressPillClick = false;
  pill.addEventListener('click', function () {
    if (suppressPillClick) { suppressPillClick = false; return; }
    collapsed = false;
    localStorage.setItem(LS_COLLAPSED, '0');
    wrap.classList.remove('collapsed');
    requestAnimationFrame(dock);
  });

  lockBtn.addEventListener('click', function () {
    locked = !locked;
    localStorage.setItem(LS_LOCK, locked ? '1' : '0');
    syncLockUi();
  });

  head.querySelector('.title').addEventListener('dblclick', function () {
    if (locked) return;
    customPos = null;
    localStorage.removeItem(LS_POS);
    dock();
  });

  /* ---------- drag handling (head & collapsed pill) ---------- */
  var dragState = null;

  function startDrag(e) {
    if (locked || e.button !== 0) return;
    if (e.currentTarget === head && e.target.closest('button')) return;
    var r = host.getBoundingClientRect();
    dragState = {
      startX: e.clientX,
      startY: e.clientY,
      startLeft: r.left,
      startBottom: window.innerHeight - r.bottom,
      moved: false,
      fromPill: e.currentTarget === pill,
    };
  }

  function onDragMove(e) {
    if (!dragState) return;
    var dx = e.clientX - dragState.startX;
    var dy = e.clientY - dragState.startY;
    if (!dragState.moved) {
      if (Math.abs(dx) <= 4 && Math.abs(dy) <= 4) return;
      dragState.moved = true;
      wrap.classList.add('dragging');
      menu.classList.remove('show');
    }
    var p = applyPos(dragState.startLeft + dx, dragState.startBottom - dy);
    dragState.lastPos = p;
  }

  function onDragEnd() {
    if (!dragState) return;
    var wasMoved = dragState.moved;
    var fromPill = dragState.fromPill;
    var lastPos = dragState.lastPos;
    dragState = null;
    wrap.classList.remove('dragging');
    if (wasMoved && lastPos) {
      customPos = lastPos;
      try { localStorage.setItem(LS_POS, JSON.stringify(customPos)); } catch (e) { /* ignore */ }
      if (fromPill) {
        suppressPillClick = true;
        setTimeout(function () { suppressPillClick = false; }, 120);
      }
    }
  }

  head.addEventListener('pointerdown', startDrag);
  pill.addEventListener('pointerdown', startDrag);
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragEnd);
  head.querySelector('#eye').addEventListener('click', function () {
    hideEmails = !hideEmails;
    localStorage.setItem(LS_HIDE, hideEmails ? '1' : '0');
    this.innerHTML = hideEmails ? EYE_OFF : EYE_ON;
    this.title = hideEmails ? 'Показать почты' : 'Скрыть почты';
    render();
  });
  head.querySelector('#modelbtn').addEventListener('click', function () {
    modelTab = modelTab === 'claude' ? 'gemini' : 'claude';
    localStorage.setItem(LS_MODEL, modelTab);
    render();
  });
  head.querySelector('#sortbtn').addEventListener('click', function (e) {
    e.stopPropagation();
    addMenu.classList.remove('show');
    menu.classList.toggle('show');
  });
  menu.addEventListener('click', function (e) {
    var b = e.target.closest('[data-sort]');
    if (!b) return;
    sortMode = b.getAttribute('data-sort');
    localStorage.setItem(LS_SORT, sortMode);
    menu.classList.remove('show');
    render();
  });
  wrap.addEventListener('click', function (e) {
    if (!e.target.closest('#sortbtn') && !e.target.closest('.menu')) menu.classList.remove('show');
    if (!e.target.closest('#add') && !e.target.closest('.addmenu')) addMenu.classList.remove('show');
  });

  var activePromptFetches = 0;

  function hasStopButtonInDom() {
    try {
      var btns = document.body.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (host.contains(b)) continue;
        if (b.disabled || b.offsetParent === null) continue;
        var label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).trim();
        if (/^(stop|cancel|abort|остановить|стоп)(\s+(generat|respons|agent|cascade)\w*)?$/i.test(label)) {
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function isPromptBusyNow() {
    return activePromptFetches > 0 || hasStopButtonInDom();
  }

  var lastPromptBusy = false;
  var promptIdleTimer = null;

  function reportPromptState() {
    var busyNow = isPromptBusyNow();
    if (busyNow) {
      if (promptIdleTimer) { clearTimeout(promptIdleTimer); promptIdleTimer = null; }
      if (!lastPromptBusy) {
        lastPromptBusy = true;
        send({ cmd: 'promptBusy', busy: true });
      }
    } else if (lastPromptBusy && !promptIdleTimer) {
      promptIdleTimer = setTimeout(function () {
        promptIdleTimer = null;
        if (!isPromptBusyNow() && lastPromptBusy) {
          lastPromptBusy = false;
          send({ cmd: 'promptBusy', busy: false });
        }
      }, 1500);
    }
  }

  var promptCheckTimer = setInterval(reportPromptState, 1000);

  window.__agSwitcher = {
    update: update,
    isPromptBusy: isPromptBusyNow,
    destroy: function () {
      clearInterval(dockTimer);
      clearInterval(quotaTimer);
      clearInterval(promptCheckTimer);
      if (promptIdleTimer) clearTimeout(promptIdleTimer);
      clearPending();
      window.removeEventListener('resize', dock);
      window.removeEventListener('pointermove', onDragMove);
      window.removeEventListener('pointerup', onDragEnd);
      window.removeEventListener('pointercancel', onDragEnd);
      if (themeObserver) { try { themeObserver.disconnect(); } catch (e) { /* ignore */ } }
      window.__agSwitcherInstalled = false;
      host.remove();
    }
  };

  render();
  window.__agSwitcherQuotaHit = function (model, reset) {
    send({ cmd: 'imageQuota', model: model, reset: reset });
  };

  (function () {
    if (window.__agQuotaHooks) return;
    window.__agQuotaHooks = true;

    var lastHitKey = '';

    function reportHit(model, reset) {
      var t = Date.parse(reset);
      if (!isFinite(t) || t <= Date.now()) return;
      var iso = new Date(t).toISOString();
      var key = model + '|' + iso;
      if (key === lastHitKey) return;
      lastHitKey = key;
      try { window.__agSwitcherQuotaHit(model, iso); } catch (e) { /* ignore */ }
    }

    function clockToIso(hh, mm, tzOffsetHours) {
      var d = new Date();
      d.setUTCHours(parseInt(hh, 10) - (tzOffsetHours || 0), parseInt(mm, 10), 0, 0);
      // reset crossed midnight UTC (e.g. now 23:50, reset 00:10)
      if (d.getTime() - Date.now() < -12 * 3600 * 1000) d.setUTCDate(d.getUTCDate() + 1);
      return d.getTime() > Date.now() ? d.toISOString() : '';
    }

    function resetFromText(txt) {
      var m = txt.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(?:UTC|GMT)/i);
      if (m) return clockToIso(m[1], m[2], 0);
      m = txt.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*по\s*(?:МСК|MSK)/i);
      if (m) return clockToIso(m[1], m[2], 3);
      m = txt.match(/(?:через|in|after)\s*(?:(\d+)\s*(?:час\w*|ч\.?|hours?|hrs?|h)\s*)?(?:(\d+)\s*(?:мин\w*|min\w*|м\.?|m)\s*)?/i);
      if (m && (m[1] || m[2])) {
        var mins = (m[1] ? parseInt(m[1], 10) * 60 : 0) + (m[2] ? parseInt(m[2], 10) : 0);
        if (mins > 0) return new Date(Date.now() + mins * 60000).toISOString();
      }
      return '';
    }

    /** Message the model wrote into chat after the image API said "quota exhausted". */
    function parseQuotaText(txt) {
      if (!txt) return null;
      var re = /resource[_\s-]*exhausted|ошибка\s*429|error\s*(?:code\s*)?429|исчерпан\w*\s+(?:лимит|квот)|exhausted (?:your )?capacity|quota will reset|превышен\w*\s+(?:лимит|квот)/ig;
      var m;
      var guard = 0;
      while ((m = re.exec(txt)) && guard++ < 40) {
        var i = m.index;
        var seg = txt.slice(Math.max(0, i - 600), i + 1600);
        if (!/image|imagen|картин|изображен/i.test(seg)) continue;
        var model = (seg.match(/gemini-[a-z0-9.\-]*image[a-z0-9.\-]*/i) || [])[0] || 'image';
        var reset = resetFromText(seg);
        if (reset) return { model: model, reset: reset };
      }
      return null;
    }

    function scanJson(txt) {
      var re = /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/g;
      var m;
      while ((m = re.exec(txt))) {
        var around = txt.slice(Math.max(0, m.index - 800), m.index + 100);
        if (!/image/i.test(around)) continue;
        var model = (around.match(/"model"\s*:\s*"([^"]+)"/) || [])[1] ||
          (around.match(/gemini-[a-z0-9.\-]*image[a-z0-9.\-]*/i) || [])[0] || 'image';
        reportHit(model, m[1]);
      }
    }

    function scan(txt) {
      if (!txt) return;
      if (txt.indexOf('quotaResetTimeStamp') !== -1) scanJson(txt);
      if (/exhaust|429|исчерпан/i.test(txt)) {
        var q = parseQuotaText(txt);
        if (q) reportHit(q.model, q.reset);
      }
    }

    window.__agParseQuotaText = parseQuotaText;

    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function () {
        var reqUrl = '';
        try {
          reqUrl = typeof arguments[0] === 'string' ? arguments[0] : (arguments[0] && arguments[0].url) || '';
        } catch (e) { /* ignore */ }
        var isPromptCall = reqUrl.indexOf('LanguageServerService') !== -1 &&
          /SendUserCascadeMessage|StartCascade|HandleCascadeUserInteraction/i.test(reqUrl);
        if (isPromptCall) {
          activePromptFetches++;
          reportPromptState();
        }
        var p = origFetch.apply(this, arguments);
        if (isPromptCall) {
          p.finally(function () {
            activePromptFetches = Math.max(0, activePromptFetches - 1);
            reportPromptState();
          });
        }
        try {
          p.then(function (res) {
            try {
              var url = String(res.url || '');
              if (url.indexOf('LanguageServerService') === -1) return res;
              if (!/Cascade|Stream|Agent/i.test(url)) return res;
              var clone = res.clone();
              if (!clone.body) return res;
              var reader = clone.body.getReader();
              var dec = new TextDecoder();
              var buf = '';
              var total = 0;
              (function pump() {
                reader.read().then(function (r) {
                  if (r.done) return;
                  total += r.value.length;
                  if (total > 3 * 1024 * 1024) {
                    try { reader.cancel(); } catch (e) { /* ignore */ }
                    return;
                  }
                  buf += dec.decode(r.value, { stream: true });
                  scan(buf);
                  if (buf.length > 120000) buf = buf.slice(-60000);
                  pump();
                }).catch(function () {});
              })();
            } catch (e) { /* ignore */ }
            return res;
          }).catch(function () {});
        } catch (e) { /* ignore */ }
        return p;
      };
    }

    var OrigWS = window.WebSocket;
    if (OrigWS) {
      function PatchedWS(url, protocols) {
        var ws = new OrigWS(url, protocols);
        try {
          ws.addEventListener('message', function (ev) {
            if (typeof ev.data === 'string') scan(ev.data);
          });
        } catch (e) { /* ignore */ }
        return ws;
      }
      PatchedWS.prototype = OrigWS.prototype;
      ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) {
        try { PatchedWS[k] = OrigWS[k]; } catch (e) { /* ignore */ }
      });
      window.WebSocket = PatchedWS;
    }

    // The chat text is the only reliable signal: Antigravity reports the dead
    // image quota in the assistant's own message, not in an API response the
    // page can see. So watch the rendered chat, including messages from before
    // the panel was injected.
    var domTimer = 0;
    // right after an account switch the old account's chat is still on screen,
    // so its "quota exhausted" message must not be attributed to the new one
    function switchedRecently() {
      var t = current && current.switchedAt;
      return !!(t && Date.now() - t < 180000);
    }
    function scanPageText() {
      try {
        var q = parseQuotaText(document.body ? document.body.innerText : '');
        if (q) reportHit(q.model, q.reset);
      } catch (e) { /* ignore */ }
    }
    function queuePageScan() {
      if (domTimer) return;
      domTimer = setTimeout(function () { domTimer = 0; scanPageText(); }, 700);
    }
    try {
      new MutationObserver(queuePageScan).observe(document.body, {
        childList: true, subtree: true, characterData: true
      });
    } catch (e) { /* ignore */ }
    setTimeout(function () {
      if (!switchedRecently()) scanPageText();
    }, 2000);
    setTimeout(function () {
      if (!switchedRecently()) scanPageText();
    }, 7000);
  })();

  send({ cmd: 'hello' });
})();
