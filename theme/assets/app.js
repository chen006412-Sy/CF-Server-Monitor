'use strict';
/* CF-Server-Monitor custom theme — data rules per theme-develop.md:
   config once, servers once, realtime via WS (throttled 1s), detail subscribe=<id>. */
const $ = (s, el) => (el || document).querySelector(s);
const app = $('#app');
const apiBase = (() => {
  const m = document.querySelector('meta[name="apiBase"]');
  return (m && m.content ? m.content.split(',')[0].trim() : location.origin).replace(/\/$/, '');
})();
const state = {
  config: null, servers: new Map(), stats: null, sysConfig: {},
  filter: 'all', query: '', ws: null, wsRetry: 0, wsTimer: null, wsDeadline: null,
  pending: new Map(), flushTimer: null, route: 'home', detailId: null, history: [], range: 0.167,
  globe: null,
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
function fmtBytes(b) {
  b = num(b); if (b === null) return '—';
  const u = ['B','KB','MB','GB','TB','PB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (b >= 100 ? b.toFixed(0) : b >= 10 ? b.toFixed(1) : b.toFixed(b < 1 && i ? 2 : 1)) + ' ' + u[i];
}
const fmtMB = mb => fmtBytes((num(mb) || 0) * 1048576);
const fmtSpeed = b => fmtBytes(b) + '/s';
const pct = (used, total) => (num(used) !== null && num(total) > 0 ? Math.min(100, used / total * 100) : null);
const barCls = p => (p === null ? '' : p >= 85 ? 'high' : p >= 65 ? 'mid' : '');
function onlineOf(s) {
  if (typeof s.is_online === 'boolean') return s.is_online;
  const t = num(s.last_updated) || num(s.timestamp);
  return t ? (Date.now() - t < 5 * 60 * 1000) : false;
}
function uptimeText(s) {
  const boot = parseInt(s.boot_time, 10);
  if (!boot) return '';
  const days = Math.floor((Date.now() - boot) / 86400000);
  if (days >= 1) return '在线 ' + days + ' 天';
  const h = Math.floor((Date.now() - boot) / 3600000);
  return h >= 1 ? '在线 ' + h + ' 小时' : '刚刚启动';
}
function priceText(s) {
  if (state.sysConfig.show_price === false) return '';
  const p = String(s.price ?? '').trim();
  if (!p) return '';
  if (p === '0' || p === '-1') return '免费';
  const cycle = { month: '/月', year: '/年', quarter: '/季', half_year: '/半年' }[s.billing_cycle] || '';
  return (s.currency || '¥') + p + cycle;
}
function expireInfo(s) {
  if (state.sysConfig.show_expire === false || !s.expire_date) return null;
  const d = new Date(s.expire_date + 'T23:59:59');
  if (isNaN(d)) return null;
  const days = Math.ceil((d - Date.now()) / 86400000);
  return { days, text: days < 0 ? '已到期' : '剩余 ' + days + ' 天' };
}
function trafficLimitBytes(s) {
  const m = String(s.traffic_limit || '').trim().match(/^([\d.]+)\s*(TB|GB|MB|B)?$/i);
  if (!m) return null;
  const mult = { B: 1, MB: 1048576, GB: 1073741824, TB: 1099511627776 }[(m[2] || 'GB').toUpperCase()];
  return parseFloat(m[1]) * mult;
}
function authHeaders() {
  const h = {};
  const jwt = localStorage.getItem('jwt_token');
  if (jwt) h.Authorization = 'Bearer ' + jwt;
  const tv = localStorage.getItem('turnstile_verified');
  if (tv && state.config && state.config.turnstile_enabled) h['X-Turnstile-Verified'] = tv;
  return h;
}
async function api(path) {
  const res = await fetch(apiBase + path, { headers: authHeaders() });
  if (res.status === 401) { localStorage.removeItem('jwt_token'); location.href = '/admin#/admin'; throw new Error('unauthorized'); }
  if (res.status === 403) { localStorage.removeItem('turnstile_verified'); }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 3600);
}

/* ---------- theme (dark/light) ---------- */
function applyThemeMode(mode) {
  const dark = mode === 'dark' || (mode !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
applyThemeMode(localStorage.getItem('cfsm_theme_mode') || 'auto');
$('#themeToggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('cfsm_theme_mode', next); applyThemeMode(next);
});

/* ---------- websocket ---------- */
function setLive(on, text) {
  $('#liveDot').classList.toggle('on', !!on);
  $('#liveText').textContent = text;
}
function wsUrl(subscribe) {
  const u = new URL(apiBase.replace(/^http/, 'ws') + '/api/ws');
  u.searchParams.set('subscribe', subscribe);
  if (u.host !== location.host) {
    const jwt = localStorage.getItem('jwt_token');
    if (jwt) u.searchParams.set('token', jwt);
  }
  return u.toString();
}
function closeWs() {
  clearTimeout(state.wsTimer); clearTimeout(state.wsDeadline);
  if (state.ws) { state.ws.onclose = null; try { state.ws.close(); } catch (e) {} state.ws = null; }
}
function connectWs() {
  closeWs();
  const subscribe = state.route === 'detail' ? state.detailId : 'all';
  if (!subscribe) return;
  let ws;
  try { ws = new WebSocket(wsUrl(subscribe)); } catch (e) { scheduleReconnect(); return; }
  state.ws = ws;
  ws.onopen = () => {
    state.wsRetry = 0; setLive(true, '实时');
    if (subscribe === 'all') {
      ws.send(JSON.stringify({ type: 'subscribe', scope: 'all', ids: [...state.servers.keys()] }));
    }
    const mins = state.config && num(state.config.frontend_ws_timeout_minutes);
    if (mins > 0) {
      state.wsDeadline = setTimeout(() => {
        closeWs(); setLive(false, '已暂停');
        if (confirm('实时连接已达到设定时长，是否继续？')) connectWs();
      }, mins * 60000);
    }
  };
  ws.onmessage = ev => {
    let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type !== 'batchUpdate' || !Array.isArray(msg.updates)) return;
    for (const u of msg.updates) {
      const samples = u.samples || [];
      if (!samples.length) continue;
      const merged = {};
      for (const s of samples) Object.assign(merged, s.data || s.payload || s.metrics || {});
      state.pending.set(u.serverId, merged);
    }
    if (!state.flushTimer) {
      state.flushTimer = setTimeout(flushPending, 1000);
    }
  };
  ws.onclose = () => { setLive(false, '重连中'); scheduleReconnect(); };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
function scheduleReconnect() {
  if (document.hidden || state.wsRetry >= 8) { setLive(false, '已断开'); return; }
  const delay = Math.min(30000, 1000 * Math.pow(2, state.wsRetry++));
  clearTimeout(state.wsTimer);
  state.wsTimer = setTimeout(connectWs, delay);
}
function flushPending() {
  state.flushTimer = null;
  let changed = false;
  for (const [id, data] of state.pending) {
    const cur = state.servers.get(id);
    if (cur) { Object.assign(cur, data); cur.last_updated = Date.now(); changed = true; }
    if (state.route === 'detail' && id === state.detailId && state.detail) {
      Object.assign(state.detail, data); changed = true;
    }
  }
  state.pending.clear();
  if (!changed) return;
  if (state.route === 'home') renderHome(false);
  else renderDetail(false);
}
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) { closeWs(); setLive(false, '后台暂停'); return; }
  try {
    if (state.route === 'home') await loadServers();
    else if (state.detailId) await loadDetail(state.detailId, false);
  } catch (e) {}
  connectWs();
});

/* ---------- home ---------- */
async function loadServers() {
  const data = await api('/api/servers');
  state.stats = data.stats || null;
  state.sysConfig = data.sysConfig || {};
  state.servers = new Map((data.servers || []).map(s => [s.id, s]));
  state.regionStats = data.regionStats || {};
}
function aggregates() {
  const list = [...state.servers.values()];
  const sum = f => list.reduce((a, s) => a + (num(f(s)) || 0), 0);
  return {
    list,
    online: state.stats ? state.stats.online : list.filter(onlineOf).length,
    total: state.stats ? state.stats.total : list.length,
    offline: state.stats ? state.stats.offline : list.filter(s => !onlineOf(s)).length,
    ramUsed: sum(s => s.ram_used), ramTotal: sum(s => s.ram_total),
    diskUsed: sum(s => s.disk_used), diskTotal: sum(s => s.disk_total),
    traffic: state.stats && num(state.stats.globalNetRx) !== null
      ? state.stats.globalNetRx + state.stats.globalNetTx
      : sum(s => (num(s.net_rx) || 0) + (num(s.net_tx) || 0)),
    speedIn: state.stats && num(state.stats.globalSpeedIn) !== null ? state.stats.globalSpeedIn : sum(s => s.net_in_speed),
    speedOut: state.stats && num(state.stats.globalSpeedOut) !== null ? state.stats.globalSpeedOut : sum(s => s.net_out_speed),
    highLoad: list.filter(s => onlineOf(s) && (num(s.cpu) >= 80 || pct(s.ram_used, s.ram_total) >= 90)).length,
    expiring: list.filter(s => { const e = expireInfo(s); return e && e.days >= 0 && e.days <= 30; }).length,
  };
}
function latencyBlock(s) {
  const show = state.sysConfig.show_three_net_details === true;
  const pingArr = Array.isArray(s.ping) ? s.ping : [];
  const lossArr = Array.isArray(s.loss) ? s.loss : [];
  const pick = (arr, keys) => arr.map(p => {
    for (const k of keys) { if (typeof p[k] === 'number') return p[k]; if (p[k] === null) return null; }
    return false;
  });
  const pings = pick(pingArr, ['ct', 'cu', 'cm', 'bd']);
  const losses = pick(lossArr, ['ct', 'cu', 'cm', 'bd']);
  const curPing = [s.ping_ct, s.ping_cu, s.ping_cm, s.ping_bd].find(v => typeof v === 'number');
  const curLoss = [s.loss_ct, s.loss_cu, s.loss_cm, s.loss_bd].find(v => typeof v === 'number');
  const anyPing = curPing !== undefined || pings.some(v => typeof v === 'number');
  const anyLoss = curLoss !== undefined || losses.some(v => typeof v === 'number');
  if (!anyPing && !anyLoss) return '';
  const ticks = (vals, kind) => {
    if (!show || !vals.length) return '';
    const cells = vals.slice(-28).map(v => {
      if (v === false || v === undefined) return '<i></i>';
      if (v === null) return '<i class="r" style="height:14px"></i>';
      const cls = kind === 'ping' ? (v < 80 ? 'g' : v < 160 ? 'y' : v < 280 ? 'o' : 'r')
                                  : (v === 0 ? 'g' : v < 2 ? 'y' : v < 6 ? 'o' : 'r');
      const h = kind === 'ping' ? Math.max(4, Math.min(14, 4 + v / 30)) : Math.max(4, Math.min(14, 4 + v * 1.6));
      return '<i class="' + cls + '" style="height:' + h.toFixed(0) + 'px"></i>';
    }).join('');
    return '<div class="ticks">' + cells + '</div>';
  };
  const pingText = curPing !== undefined ? Math.round(curPing) + ' ms'
    : ([s.ping_ct, s.ping_cu, s.ping_cm, s.ping_bd].includes(null) ? '超时' : '—');
  const lossText = curLoss !== undefined ? curLoss.toFixed(1) + '%' : '—';
  return '<div class="latency">'
    + '<div><div class="row"><span>延迟</span><b>' + pingText + '</b></div>' + ticks(pings, 'ping') + '</div>'
    + '<div><div class="row"><span>丢包</span><b>' + lossText + '</b></div>' + ticks(losses, 'loss') + '</div>'
    + '</div>';
}
function cardHtml(s) {
  const on = onlineOf(s);
  const cpu = num(s.cpu), ramP = pct(s.ram_used, s.ram_total), diskP = pct(s.disk_used, s.disk_total);
  const limit = trafficLimitBytes(s);
  const usedTraffic = (num(s.net_rx_monthly) ?? num(s.net_rx) ?? 0) + (num(s.net_tx_monthly) ?? num(s.net_tx) ?? 0);
  const trafficP = limit ? Math.min(100, usedTraffic / limit * 100) : null;
  const exp = expireInfo(s);
  const pills = [];
  if (on && uptimeText(s)) pills.push('<span class="pill">' + uptimeText(s) + '</span>');
  if (!on) pills.push('<span class="pill bad">离线</span>');
  if (priceText(s)) pills.push('<span class="pill">' + esc(priceText(s)) + '</span>');
  if (exp) pills.push('<span class="pill' + (exp.days < 0 ? ' bad' : exp.days <= 30 ? ' warn' : '') + '">' + exp.text + '</span>');
  if (s.server_group && s.server_group !== priceText(s)) pills.push('<span class="pill">' + esc(s.server_group) + '</span>');
  const load = String(s.load_avg || '').trim();
  const metric = (label, val, p, detail) =>
    '<div class="metric"><div class="row"><span>' + label + '</span><b>' + val + '</b></div>'
    + '<div class="bar"><i class="' + barCls(p) + '" style="width:' + (p === null ? 0 : p.toFixed(1)) + '%"></i></div>'
    + '<div class="detail">' + detail + '</div></div>';
  return '<a class="card' + (on ? '' : ' off') + '" href="#/server/' + encodeURIComponent(s.id) + '">'
    + '<div class="card-head"><span class="dot"></span><span class="card-name">' + esc(s.name || '未命名') + '</span>'
    + '<span class="flag">' + (s.os ? '<span class="os">' + esc(String(s.os).split(' ')[0]) + '</span>' : '')
    + (s.region ? '<img src="/flags/' + esc(String(s.region).toLowerCase()) + '.svg" alt="' + esc(s.region) + '" onerror="this.remove()">' : '')
    + '</span></div>'
    + '<div class="pills">' + pills.join('') + '</div>'
    + '<div class="metrics">'
    + metric('CPU', cpu === null ? '—' : cpu.toFixed(1) + '%', cpu, esc(load || (s.cpu_cores ? s.cpu_cores + ' 核' : '—')))
    + metric('内存', ramP === null ? '—' : ramP.toFixed(1) + '%', ramP, fmtMB(s.ram_used) + ' / ' + fmtMB(s.ram_total))
    + metric('硬盘', diskP === null ? '—' : diskP.toFixed(1) + '%', diskP, fmtMB(s.disk_used) + ' / ' + fmtMB(s.disk_total))
    + metric('流量', trafficP === null ? '∞' : trafficP.toFixed(1) + '%', trafficP, fmtBytes(usedTraffic) + ' / ' + (limit ? fmtBytes(limit) : '∞'))
    + '</div>'
    + '<div class="netrow"><span class="up">↑ ' + fmtSpeed(s.net_out_speed) + '</span>'
    + '<span class="down">↓ ' + fmtSpeed(s.net_in_speed) + '</span>'
    + '<span>↑ ' + fmtBytes(s.net_tx) + '</span><span>↓ ' + fmtBytes(s.net_rx) + '</span>'
    + (num(s.processes) !== null ? '<span class="sp">' + s.processes + ' 进程</span>' : '')
    + '</div>'
    + latencyBlock(s)
    + '</a>';
}
function filteredServers(agg) {
  let list = agg.list.slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  if (state.filter === 'online') list = list.filter(onlineOf);
  if (state.filter === 'offline') list = list.filter(s => !onlineOf(s));
  if (state.filter === 'high') list = list.filter(s => onlineOf(s) && (num(s.cpu) >= 80 || pct(s.ram_used, s.ram_total) >= 90));
  if (state.filter === 'expiring') list = list.filter(s => { const e = expireInfo(s); return e && e.days >= 0 && e.days <= 30; });
  if (state.query) {
    const q = state.query.toLowerCase();
    list = list.filter(s => [s.name, s.server_group, s.region, s.os, s.tags].join(' ').toLowerCase().includes(q));
  }
  return list;
}
function renderHome(full) {
  const agg = aggregates();
  const regions = Object.entries(state.regionStats || {}).filter(([, n]) => n > 0);
  const stat = (k, v, sub) => '<div class="stat"><div class="k"><span>' + k + '</span></div><div><div class="v">' + v + '</div><div class="sub">' + sub + '</div></div></div>';
  const chip = (key, label, n) => '<button class="chip' + (state.filter === key ? ' active' : '') + '" data-filter="' + key + '">' + label + '<b>' + n + '</b></button>';
  const list = filteredServers(agg);
  app.innerHTML =
    '<section class="hero"><div class="stats">'
    + stat('内存用量', fmtMB(agg.ramUsed).replace(/ (GB|MB|TB)$/, ' <small>$1</small>'), '总计 <b>' + fmtMB(agg.ramTotal) + '</b>')
    + stat('硬盘用量', fmtMB(agg.diskUsed).replace(/ (GB|MB|TB)$/, ' <small>$1</small>'), '总计 <b>' + fmtMB(agg.diskTotal) + '</b>')
    + stat('累计流量', fmtBytes(agg.traffic).replace(/ (GB|MB|TB)$/, ' <small>$1</small>'), '全部节点合计')
    + stat('实时上行', fmtSpeed(agg.speedOut).replace(/\/s$/, ' <small>/s</small>'), '当前总出口')
    + stat('实时下行', fmtSpeed(agg.speedIn).replace(/\/s$/, ' <small>/s</small>'), '当前总入口')
    + stat('节点状态', agg.online + ' <small>/ ' + agg.total + ' 在线</small>', agg.offline ? '<b>' + agg.offline + '</b> 台离线' : '全部正常')
    + '</div>'
    + '<div class="globe-card"><canvas id="globe"></canvas>'
    + '<div class="globe-meta"><div class="n">' + agg.online + '</div><div class="t">台节点在线 · 共 ' + agg.total + ' 台</div></div>'
    + '<div class="globe-regions">' + regions.map(([r, n]) => '<span>' + esc(r) + ' × ' + n + '</span>').join('') + '</div>'
    + '</div></section>'
    + '<div class="filters">'
    + chip('all', '全部节点', agg.total) + chip('online', '在线', agg.online)
    + chip('offline', '离线', agg.offline) + chip('high', '高负载', agg.highLoad)
    + chip('expiring', '即将到期', agg.expiring)
    + '<label class="search"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'
    + '<input id="searchInput" type="search" placeholder="搜索节点" value="' + esc(state.query) + '"></label></div>'
    + (list.length
        ? '<section class="grid">' + list.map(cardHtml).join('') + '</section>'
        : '<div class="empty">' + (agg.total ? '没有符合条件的节点' : '暂无服务器，请在后台管理中添加') + '</div>');
  app.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => {
    state.filter = b.dataset.filter; renderHome(false);
  }));
  const input = $('#searchInput');
  input.addEventListener('input', () => {
    state.query = input.value;
    const pos = input.selectionStart;
    renderHome(false);
    const again = $('#searchInput'); again.focus(); again.setSelectionRange(pos, pos);
  });
  startGlobe(agg.list);
}

/* dotted globe */
const REGION_COORDS = { SG:[1.35,103.8], FR:[46.6,2.4], RO:[45.9,25.0], CN:[35,105], HK:[22.3,114.2], JP:[36.2,138.25], US:[39.8,-98.6], DE:[51.1,10.4], GB:[54,-2.5], NL:[52.2,5.3], KR:[36.5,127.9], TW:[23.7,121], AU:[-25.3,133.8], CA:[56.1,-106.3], IN:[20.6,78.9], RU:[60,90], BR:[-14.2,-51.9], IT:[42.8,12.8], ES:[40.2,-3.6], SE:[62,15], CH:[46.8,8.2], PL:[51.9,19.1], TR:[39,35.2], AE:[24.2,54.3], ID:[-2.2,118], VN:[14.1,108.3], TH:[15.9,101], MY:[4.2,102], PH:[12.9,121.8], NZ:[-41.8,172.8], ZA:[-29,24.7] };
function startGlobe(servers) {
  const canvas = $('#globe');
  if (!canvas) return;
  if (state.globe) cancelAnimationFrame(state.globe);
  const ctx = canvas.getContext('2d');
  const markers = servers.filter(s => REGION_COORDS[s.region]).map(s => ({
    lat: REGION_COORDS[s.region][0], lon: REGION_COORDS[s.region][1], on: onlineOf(s),
  }));
  const dots = [];
  for (let lat = -72; lat <= 72; lat += 4.5) {
    const n = Math.max(8, Math.round(56 * Math.cos(lat * Math.PI / 180)));
    for (let i = 0; i < n; i++) dots.push([lat, i / n * 360 - 180]);
  }
  let rot = 105;
  const draw = () => {
    if (!document.body.contains(canvas)) return;
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const cx = w * 0.62, cy = h * 0.56, R = Math.min(w, h) * 0.52;
    const grad = ctx.createRadialGradient(cx - R * .4, cy - R * .45, R * .1, cx, cy, R * 1.15);
    grad.addColorStop(0, 'rgba(94,180,150,.34)'); grad.addColorStop(1, 'rgba(20,60,45,.05)');
    ctx.fillStyle = grad; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.fill();
    const project = (lat, lon) => {
      const la = lat * Math.PI / 180, lo = (lon + rot) * Math.PI / 180;
      const x = Math.cos(la) * Math.sin(lo), y = Math.sin(la), z = Math.cos(la) * Math.cos(lo);
      return [cx + x * R, cy - y * R, z];
    };
    for (const [lat, lon] of dots) {
      const [x, y, z] = project(lat, lon);
      if (z < 0.04) continue;
      ctx.fillStyle = 'rgba(190,235,214,' + (0.14 + z * 0.5).toFixed(2) + ')';
      ctx.beginPath(); ctx.arc(x, y, 1.15, 0, 7); ctx.fill();
    }
    for (const m of markers) {
      const [x, y, z] = project(m.lat, m.lon);
      if (z < 0.05) continue;
      ctx.fillStyle = m.on ? '#2fce9e' : '#8aa398';
      ctx.beginPath(); ctx.arc(x, y, 3.4, 0, 7); ctx.fill();
      ctx.strokeStyle = 'rgba(47,206,158,.45)'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(x, y, 7.5, 0, 7); ctx.stroke();
    }
    rot += 0.045;
    state.globe = requestAnimationFrame(draw);
  };
  draw();
}

/* ---------- detail ---------- */
async function loadDetail(id, withHistory) {
  state.detail = await api('/api/server?id=' + encodeURIComponent(id));
  if (withHistory) {
    try { state.history = await api('/api/history/all?id=' + encodeURIComponent(id) + '&hours=' + state.range); }
    catch (e) { state.history = []; }
    if (!Array.isArray(state.history)) state.history = [];
  }
}
function drawChart(canvas, series) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
  canvas.width = w * dpr; canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const dark = document.documentElement.dataset.theme === 'dark';
  ctx.strokeStyle = dark ? 'rgba(220,240,230,.09)' : 'rgba(20,50,38,.08)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = h * i / 4;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  const all = series.flatMap(s => s.values.filter(v => v !== null));
  if (!all.length) {
    ctx.fillStyle = dark ? '#64766d' : '#93a49a'; ctx.font = '13px sans-serif';
    ctx.textAlign = 'center'; ctx.fillText('暂无历史数据', w / 2, h / 2);
    return;
  }
  let max = Math.max(...all), min = Math.min(0, ...all);
  if (max === min) max = min + 1;
  for (const s of series) {
    ctx.strokeStyle = s.color; ctx.lineWidth = 1.8; ctx.lineJoin = 'round';
    ctx.beginPath();
    let started = false;
    s.values.forEach((v, i) => {
      if (v === null) { started = false; return; }
      const x = s.values.length < 2 ? w / 2 : i / (s.values.length - 1) * (w - 8) + 4;
      const y = h - 10 - (v - min) / (max - min) * (h - 24);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    if (s.fill) {
      ctx.lineTo(w - 4, h); ctx.lineTo(4, h); ctx.closePath();
      ctx.fillStyle = s.fill; ctx.fill();
    }
  }
}
function renderDetail(full) {
  const s = state.detail;
  if (!s) return;
  const on = onlineOf(s);
  const hist = state.history || [];
  const ranges = [[0.167, '10分钟'], [1, '1小时'], [6, '6小时'], [24, '24小时'], [168, '7天']];
  const kv = (k, v) => v ? '<div><span>' + k + '</span><b>' + esc(v) + '</b></div>' : '';
  const exp = expireInfo(s);
  app.innerHTML =
    '<a class="back" href="#/">← 全部节点</a>'
    + '<div class="detail-head"><span class="dot" style="' + (on ? '' : 'background:var(--faint);box-shadow:none') + '"></span>'
    + '<h1>' + esc(s.name || '未命名') + '</h1>'
    + (s.region ? '<img src="/flags/' + esc(String(s.region).toLowerCase()) + '.svg" alt="" width="26" height="19" style="border-radius:4px" onerror="this.remove()">' : '')
    + '<span class="pill' + (on ? '' : ' bad') + '">' + (on ? uptimeText(s) || '在线' : '离线') + '</span>'
    + (priceText(s) ? '<span class="pill">' + esc(priceText(s)) + '</span>' : '')
    + (exp ? '<span class="pill">' + exp.text + '</span>' : '')
    + '</div>'
    + '<section class="detail-grid">'
    + [['CPU', num(s.cpu) === null ? '—' : s.cpu.toFixed(1) + '%', esc(s.load_avg || '')],
       ['内存', pct(s.ram_used, s.ram_total)?.toFixed(1) + '%', fmtMB(s.ram_used) + ' / ' + fmtMB(s.ram_total)],
       ['硬盘', pct(s.disk_used, s.disk_total)?.toFixed(1) + '%', fmtMB(s.disk_used) + ' / ' + fmtMB(s.disk_total)],
       ['上行', fmtSpeed(s.net_out_speed), '累计 ' + fmtBytes(s.net_tx)],
       ['下行', fmtSpeed(s.net_in_speed), '累计 ' + fmtBytes(s.net_rx)],
       ['进程 / 连接', (num(s.processes) ?? '—') + '', 'TCP ' + (num(s.tcp_conn) ?? '—') + ' · UDP ' + (num(s.udp_conn) ?? '—')]]
      .map(([k, v, sub]) => '<div class="stat"><div class="k"><span>' + k + '</span></div><div><div class="v" style="font-size:23px">' + v + '</div><div class="sub">' + sub + '</div></div></div>').join('')
    + '</section>'
    + '<section class="panel"><h2>CPU / 内存趋势<span class="ranges">'
    + ranges.map(([h, label]) => '<button data-range="' + h + '" class="' + (state.range === h ? 'active' : '') + '">' + label + '</button>').join('')
    + '</span></h2><canvas class="chart" id="chartCpu"></canvas>'
    + '<div class="legend"><span><i style="background:#0da678"></i>CPU %</span><span><i style="background:#2f7fd0"></i>内存 %</span></div></section>'
    + '<section class="panel"><h2>网络速率</h2><canvas class="chart" id="chartNet"></canvas>'
    + '<div class="legend"><span><i style="background:#0da678"></i>上行</span><span><i style="background:#2f7fd0"></i>下行</span></div></section>'
    + '<section class="panel"><h2>系统信息</h2><div class="kv">'
    + kv('系统', s.os) + kv('架构', s.arch) + kv('内核', s.kernel_version)
    + kv('CPU', s.cpu_info) + kv('核心数', s.cpu_cores) + kv('地区', s.region)
    + kv('分组', s.server_group) + kv('标签', s.tags)
    + kv('探针版本', s.agent_version)
    + kv('到期', s.expire_date)
    + kv('最后上报', s.last_updated ? new Date(s.last_updated).toLocaleString('zh-CN') : '')
    + '</div></section>';
  app.querySelectorAll('[data-range]').forEach(b => b.addEventListener('click', async () => {
    state.range = parseFloat(b.dataset.range);
    await loadDetail(state.detailId, true);
    renderDetail(false);
  }));
  drawChart($('#chartCpu'), [
    { color: '#0da678', fill: 'rgba(13,166,120,.10)', values: hist.map(r => num(r.cpu)) },
    { color: '#2f7fd0', values: hist.map(r => pct(r.ram_used, r.ram_total ?? s.ram_total)) },
  ]);
  drawChart($('#chartNet'), [
    { color: '#0da678', fill: 'rgba(13,166,120,.10)', values: hist.map(r => num(r.net_out_speed)) },
    { color: '#2f7fd0', values: hist.map(r => num(r.net_in_speed)) },
  ]);
}

/* ---------- routing / boot ---------- */
async function route() {
  const m = location.hash.match(/^#\/server\/(.+)$/);
  closeWs(); state.wsRetry = 0;
  if (m) {
    state.route = 'detail'; state.detailId = decodeURIComponent(m[1]); state.range = 0.167;
    app.innerHTML = '<div class="skeleton"></div>';
    try {
      await loadDetail(state.detailId, true);
      renderDetail(true);
      connectWs();
    } catch (e) {
      if (e.message !== 'unauthorized') app.innerHTML = '<div class="error-box">加载失败：' + esc(e.message) + '<br><a href="#/">返回列表</a></div>';
    }
  } else {
    state.route = 'home'; state.detailId = null;
    if (!state.servers.size) {
      app.innerHTML = '<div class="grid"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>';
      try { await loadServers(); }
      catch (e) {
        if (e.message !== 'unauthorized') app.innerHTML = '<div class="error-box">加载失败：' + esc(e.message) + '</div>';
        return;
      }
    }
    renderHome(true);
    connectWs();
  }
  window.scrollTo(0, 0);
}
(async function boot() {
  try {
    state.config = await api('/api/config');
    if (state.config.site_title) {
      document.title = state.config.site_title;
      $('#siteTitle').textContent = state.config.site_title;
    }
    if (state.config.version) $('#poweredBy').title = state.config.version;
    if (!localStorage.getItem('cfsm_theme_mode') && state.config.preferred_theme) {
      applyThemeMode(state.config.preferred_theme);
    }
    if (state.config.turnstile_enabled && !state.config.verified && !localStorage.getItem('turnstile_verified')) {
      toast('站点已开启人机验证，请先在后台完成验证');
    }
  } catch (e) {
    if (e.message === 'unauthorized') return;
    app.innerHTML = '<div class="error-box">无法连接面板 API：' + esc(e.message) + '</div>';
    return;
  }
  addEventListener('hashchange', route);
  route();
})();
