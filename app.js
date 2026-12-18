// app.js — Bluetooth + histórico + gráficos. Decodificadores em protocol.js.

const $ = (id) => document.getElementById(id);

// ---------- estado ----------
const LS_HIST_LEGACY = 'balanca.historico'; // migração: localStorage → IndexedDB
const LS_PROFILE = 'balanca.perfil';

let history = [];
let listMonth = null; // mês exibido na paginação do histórico
let listKeys = [];    // meses disponíveis (recente → antigo), preenchido no renderList

let state = newState();
let device = null;
let writable = [];      // características write (handshake/respostas)
let lastSaveKey = '';
let chartDays = 90;     // janela do gráfico (0 = tudo)

const profile = Object.assign(
  { sex: 'm', age: 30, height: '', name: '', mac: '78:66:a5:f9:da:32' },
  JSON.parse(localStorage.getItem(LS_PROFILE) || '{}'),
);
const saveProfile = () => localStorage.setItem(LS_PROFILE, JSON.stringify(profile));

// ---- impedância "placeholder": valor cravado em toda pesagem = a balança não
// transmite BIA por broadcast. Detecta, ignora e limpa a composição falsa.
let impPlaceholder = +(localStorage.getItem('balanca.impPh')) || null;
function initImp() {
  if (impPlaceholder == null) {
    const imps = history.filter((m) => m.imp != null).slice(-5).map((m) => Math.round(m.imp));
    if (imps.length >= 3 && imps.every((v) => v === imps[imps.length - 1])) impPlaceholder = imps[imps.length - 1];
    if (impPlaceholder != null) localStorage.setItem('balanca.impPh', String(impPlaceholder));
  }
  if (impPlaceholder != null) {
    let mudou = false;
    for (const m of history) {
      if (m.imp != null && Math.round(m.imp) === impPlaceholder) {
        Object.assign(m, { imp: null, fat: null, water: null, muscle: null, protein: null, bmr: null, visceral: null, bone: null, noBia: true });
        mudou = true;
      }
    }
    if (mudou) persist();
  }
}

// gordura estimada (fórmula de Deurenberg) sai do histórico salvo — aproximada demais;
// continua de referência só no card principal durante a pesagem
function stripEst() {
  let mudou = false;
  for (const m of history) {
    if (m.est) {
      m.fat = null;
      delete m.est;
      mudou = true;
    }
  }
  if (mudou) persist();
}

// Estimativa antropométrica publicada (Deurenberg) — SEM impedância, rotulada como chute
// (e só para pesos de humano: fórmula extrapola feio p/ objetos, vide computador -8% kkk)
function deurenberg(kg) {
  if (kg < 20 || kg > 300) return null;
  const b = bmi(kg);
  if (b == null) return null;
  const sex = profile.sex === 'm' ? 1 : 0;
  return +Math.min(70, Math.max(2, 1.2 * b + 0.23 * (profile.age || 30) - 10.8 * sex - 5.4)).toFixed(1);
}

// UUIDs completos (algumas versões do Chrome rejeitam alias curto tipo 'fff0')
const BASE = '-0000-1000-8000-00805f9b34fb';
const U = (x16) => `0000${x16}${BASE}`;
const OPTIONAL_SERVICES = ['fff0', 'ffe0', 'ae00', '181b', '180f', '180a'].map(U);

// ---------- utilidades ----------
const fmtKg = (w) => w.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
const DAY = 864e5;

function bmi(w) {
  const h = parseFloat(profile.height);
  if (!h || h < 0.5 || h > 2.5) return null;
  return w / (h * h);
}

function bmiLabel(b) {
  if (b < 18.5) return 'abaixo';
  if (b < 25) return 'ideal';
  if (b < 30) return 'sobrepeso';
  return 'obesidade';
}

function setStatus(msg, busy = false) {
  const el = $('status');
  el.textContent = msg;
  el.classList.toggle('err', /^(Falhou|Este navegador)/.test(msg));
  $('btnScan').disabled = busy;
}

// ---------- log de diagnóstico ----------
const dbg = [];
function log(msg) {
  dbg.push(`[${new Date().toLocaleTimeString('pt-BR')}] ${msg}`);
  if (dbg.length > 300) dbg.splice(0, dbg.length - 300);
  const out = $('debugOut');
  if (out) out.textContent = dbg.join('\n');
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

// captura erros globais no log
window.addEventListener('error', (e) => log(`ERRO global: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => log(`ERRO promise: ${e.reason}`));

// ---------- armazenamento: IndexedDB (localStorage estoura quota fácil) ----------
const DB_NAME = 'balanca', DB_STORE = 'historico';
let dbPromise = null;
function idb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => {
        if (!rq.result.objectStoreNames.contains(DB_STORE)) rq.result.createObjectStore(DB_STORE);
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }
  return dbPromise;
}

function persist() {
  idb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(history.slice(), 'todos');
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  })).catch((e) => log(`ERRO salvando: ${e && e.message}`));
}

async function loadHistory() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const rq = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get('todos');
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
}

// ---------- cartão principal + chips ----------
function chipsHtml(m) {
  const parts = [];
  if (m.fat != null) parts.push(`<span class="chip">Gordura <b>${m.est ? '~' : ''}${fmtKg(m.fat)}%${m.est ? '*' : ''}</b></span>`);
  if (m.water != null) parts.push(`<span class="chip">Água <b>${fmtKg(m.water)}%</b></span>`);
  if (m.muscle != null) parts.push(`<span class="chip">Músculo <b>${fmtKg(m.muscle)}%</b></span>`);
  if (m.protein) parts.push(`<span class="chip">Proteína <b>${fmtKg(m.protein)}%</b></span>`);
  if (m.bone) parts.push(`<span class="chip">Osso <b>${fmtKg(m.bone)} kg</b></span>`);
  if (m.visceral) parts.push(`<span class="chip">Visceral <b>${fmtKg(m.visceral)}</b></span>`);
  if (m.bmr) parts.push(`<span class="chip">BMR <b>${m.bmr} kcal</b></span>`);
  if (m.bodyAge) parts.push(`<span class="chip">Idade corp. <b>${m.bodyAge}</b></span>`);
  if (m.imp != null) parts.push(`<span class="chip">Z <b>${fmtKg(m.imp)} Ω</b></span>`);
  if (m.noBia) parts.push(`<span class="chip">🚫 BIA não disponível — sua balança não transmite bioimpedância no broadcast</span>`);
  if (m.est) parts.push(`<span class="chip">*estimativa por peso/altura/idade (sem impedância)</span>`);
  if (m.noContact) parts.push(`<span class="chip">🩴 sem contato elétrico — suba descalço p/ bioimpedância</span>`);
  const b = bmi(m.kg);
  if (b) parts.push(`<span class="chip">IMC <b>${b.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}</b> (${bmiLabel(b)})</span>`);
  return parts.join('');
}

function showMain(m, live) {
  $('weight').innerHTML = fmtKg(m.kg || m.weight) + '<small> kg</small>';
  $('liveLabel').textContent = live ? 'Pesando agora' : 'Última pesagem';
  if (m.ts) {
    const d = new Date(m.ts);
    const hoje = new Date().toDateString() === d.toDateString();
    $('liveDate').textContent = hoje
      ? 'hoje, ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }) + ', ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }
  if (m.fat != null || m.water != null || m.muscle != null || m.bmr || m.bone || m.visceral || bmi(m.kg)) {
    $('chips').innerHTML = chipsHtml(m);
  }
  $('estNote').hidden = !m.est; // estimativa explícita no quadro principal
}

// ---------- leituras BLE ----------
function showLive(r) {
  showMain({ kg: r.weight, ts: Date.now(), fat: r.fat, water: r.water, muscle: r.muscle, bmr: r.bmr, visceral: r.visceral, bone: r.bone, protein: r.protein, bodyAge: r.bodyAge, imp: r.impedance, noContact: r.noContact }, !r.locked);
}

// flash verdinho no card principal (2s) quando chega pesagem nova
let flashTimer = null;
function flashLive() {
  const el = $('live');
  el.classList.add('flash');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove('flash'), 2000);
}

function saveReading(r) {
  const ts = r.ts || Date.now();
  const key = `${Math.round(ts / 60000)}|${r.weight.toFixed(1)}`;
  if (key === lastSaveKey && ts - (saveReading._last || 0) < 60000) return; // frame travado repetido
  lastSaveKey = key;
  saveReading._last = ts;
  history.push({
    ts, kg: +r.weight.toFixed(2),
    fat: r.est ? null : (r.fat ?? null), water: r.water ?? null, muscle: r.muscle ?? null,
    bmr: r.bmr ?? null, visceral: r.visceral ?? null, bone: r.bone ?? null,
    protein: r.protein ?? null, imp: r.impedance ?? null,
    noBia: r.impFixed ?? false,
  });
  persist();
  render();
}

// ---------- acompanhamento (estatísticas por data) ----------
function refAt(days) {
  // medição mais recente antes de "days" dias atrás — a base da comparação
  const t = Date.now() - days * DAY;
  const older = history.filter((m) => m.ts <= t);
  return older.length ? older[older.length - 1] : null;
}

function deltaCard(id, days) {
  const latest = history[history.length - 1];
  const ref = days == null ? history[0] : refAt(days);
  const el = $(id);
  if (!latest || !ref || latest === ref) { el.innerHTML = '<i>sem base</i>'; el.className = ''; return; }
  const d = latest.kg - ref.kg;
  if (Math.abs(d) < 0.05) { el.textContent = '0 kg'; el.className = 'flat'; return; }
  const arrow = d < 0 ? '↓' : '↑';
  el.textContent = `${arrow} ${fmtKg(Math.abs(d))} kg`;
  el.className = d < 0 ? 'down' : 'up';
}

// ---------- gráfico ----------
function renderChart() {
  const svg = $('chart'), empty = $('chartEmpty');
  const cutoff = chartDays ? Date.now() - chartDays * DAY : 0;
  const pts = history.filter((m) => m.ts >= cutoff);
  const W = 640, H = 240, PAD = { t: 16, r: 14, b: 22, l: 14 };

  if (pts.length < 2) {
    svg.innerHTML = ''; svg.style.display = 'none'; empty.hidden = false;
    return;
  }
  svg.style.display = ''; empty.hidden = true;

  let min = Math.min(...pts.map((p) => p.kg));
  let max = Math.max(...pts.map((p) => p.kg));
  if (max - min < 1) { min -= 0.5; max += 0.5; }
  min = Math.floor(min); max = Math.ceil(max);

  // eixo X proporcional ao tempo real (não ao índice da medição): pesagens no
  // mesmo dia não esticam a escala
  const t0 = pts[0].ts;
  const span = (pts[pts.length - 1].ts - t0) || 1;
  const x = (ts) => PAD.l + ((ts - t0) * (W - PAD.l - PAD.r)) / span;
  const y = (v) => H - PAD.b - ((v - min) * (H - PAD.t - PAD.b)) / (max - min);
  const line = pts.map((p) => `${x(p.ts).toFixed(1)},${y(p.kg).toFixed(1)}`).join(' ');

  // média móvel (janela 5): tendência sem o ruído de cada pesagem avulsa
  const trend = pts.map((_, i) => {
    const a = Math.max(0, i - 2), b = Math.min(pts.length - 1, i + 2);
    let s = 0;
    for (let j = a; j <= b; j++) s += pts[j].kg;
    return s / (b - a + 1);
  });
  const trendLine = trend.map((v, i) => `${x(pts[i].ts).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  // marcas de tempo no eixo (início, meio, fim)
  const mid = Math.floor((pts.length - 1) / 2);
  const label = (ts, anchor) => {
    const txt = new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
    return `<text x="${x(ts).toFixed(1)}" y="${H - 6}" fill="#6b7280" font-size="11" text-anchor="${anchor}">${txt}</text>`;
  };

  svg.innerHTML =
    `<defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#5aa2f7" stop-opacity=".25"/>
      <stop offset="1" stop-color="#5aa2f7" stop-opacity="0"/>
    </linearGradient></defs>` +
    `<polyline fill="none" stroke="#7c5cff" stroke-width="1.5" stroke-dasharray="5 4" opacity=".9" points="${trendLine}"><title>média móvel — tendência</title></polyline>` +
    `<polyline fill="none" stroke="#5aa2f7" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${line}"/>` +
    `<polygon fill="url(#fill)" points="${x(pts[0].ts).toFixed(1)},${y(min)} ${line} ${x(pts[pts.length - 1].ts).toFixed(1)},${y(min)}"/>` +
    pts.map((p) =>
      `<circle cx="${x(p.ts).toFixed(1)}" cy="${y(p.kg).toFixed(1)}" r="3" fill="#14171e" stroke="#5aa2f7" stroke-width="2"><title>${new Date(p.ts).toLocaleString('pt-BR')} — ${fmtKg(p.kg)} kg</title></circle>`).join('') +
    `<text x="${PAD.l}" y="${PAD.t + 2}" fill="#7c5cff" font-size="10">- - média</text>` +
    `<text x="${W - PAD.r}" y="${y(max) + 12}" fill="#9aa3ad" font-size="11" text-anchor="end">${fmtKg(max)}</text>` +
    `<text x="${W - PAD.r}" y="${y(min) - 4}" fill="#9aa3ad" font-size="11" text-anchor="end">${fmtKg(min)}</text>` +
    label(pts[0].ts, 'start') + label(pts[mid].ts, 'middle') + label(pts[pts.length - 1].ts, 'end');
}

// ---------- histórico agrupado por mês ----------
const MONTH_FMT = { month: 'long', year: 'numeric' };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function renderList() {
  const box = $('history');
  box.innerHTML = '';
  if (!history.length) { $('empty').hidden = false; return; }
  $('empty').hidden = true;

  // grupos por mês, do mais recente pro mais antigo
  const asc = [...history].sort((a, b) => a.ts - b.ts);
  const groups = new Map();
  for (const m of asc) {
    const d = new Date(m.ts);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  listKeys = [...groups.keys()].reverse(); // recente → antigo
  if (!listMonth || !groups.has(listMonth)) listMonth = listKeys[0]; // mais recente por default
  const idx = listKeys.indexOf(listMonth);
  const entries = groups.get(listMonth).slice().reverse(); // recentes primeiro
  const avg = entries.reduce((s, m) => s + m.kg, 0) / entries.length;
  const d = new Date(entries[0].ts);
  const monthName = cap(d.toLocaleDateString('pt-BR', MONTH_FMT));

  let sub = `média ${fmtKg(avg)} kg · ${entries.length} ${entries.length > 1 ? 'medições' : 'medição'}`;
  if (idx + 1 < listKeys.length) { // mês anterior (mais antigo)
    const g = groups.get(listKeys[idx + 1]);
    const ref = g.reduce((s, m) => s + m.kg, 0) / g.length;
    const diff = avg - ref;
    const cls = Math.abs(diff) < 0.05 ? 'flat' : diff < 0 ? 'down' : 'up';
    const arrow = cls === 'down' ? '↓' : cls === 'up' ? '↑' : '±';
    sub += ` · <span class="${cls}">${arrow} ${fmtKg(Math.abs(diff))} kg</span> vs mês anterior`;
  }

  // paginação por mês: setas grandes ‹ (mais antigo) › (mais recente)
  const head = document.createElement('div');
  head.className = 'monthNav';
  head.innerHTML =
    `<button class="navArrow" data-nav="older" ${idx + 1 >= listKeys.length ? 'hidden' : ''} aria-label="mês mais antigo">‹</button>` +
    `<div class="mHead"><h2>${monthName}</h2><small>${sub}</small></div>` +
    `<button class="navArrow" data-nav="newer" ${idx === 0 ? 'hidden' : ''} aria-label="mês mais recente">›</button>`;
  box.appendChild(head);

  const ul = document.createElement('ul');
  for (const m of entries) {
    const li = document.createElement('li');
    const extras = [
      m.fat != null && `G ${fmtKg(m.fat)}%`,
      m.muscle != null && `M ${fmtKg(m.muscle)}%`,
      m.imp != null && `Z ${fmtKg(m.imp)} Ω`,
    ].filter(Boolean).join(' · ');
    li.innerHTML =
      `<time>${d0(m.ts)}</time>` +
      `<span style="flex:1"><strong>${fmtKg(m.kg)} kg</strong>${extras ? `<small>${extras}</small>` : ''}</span>` +
      `<button data-i="${history.indexOf(m)}" title="apagar" aria-label="apagar">✕</button>`;
    ul.appendChild(li);
  }
  box.appendChild(ul);
}

const d0 = (ts) => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// ---------- render geral ----------
function render() {
  history.sort((a, b) => a.ts - b.ts);
  const latest = history[history.length - 1];

  if (latest) showMain(latest, false);
  else {
    $('weight').innerHTML = '—';
    $('liveDate').textContent = '';
    $('chips').innerHTML = '';
    $('estNote').hidden = true;
  }
  $('stats').hidden = !latest;
  $('chartbox').hidden = !latest;
  if (latest) {
    deltaCard('d7', 7);
    deltaCard('d30', 30);
    deltaCard('dAll', null);
    renderChart();
  }
  renderList();
}

// ---------- Bluetooth ----------
async function connect() {
  log(`clique Conectar — bluetooth: ${!!navigator.bluetooth}, contexto seguro: ${window.isSecureContext}, https: ${location.protocol === 'https:'}`);
  if (!navigator.bluetooth) {
    setStatus('Este navegador não suporta Web Bluetooth. Abra a página no Chrome ou Edge (Android/PC).');
    return;
  }
  try {
    setStatus('Procurando balança… acenda/pise nela e escolha o aparelho na janela', true);
    const req = { optionalServices: OPTIONAL_SERVICES };
    if ((profile.name || '').trim()) {
      req.filters = [{ namePrefix: profile.name.trim() }]; // mostra só a balança do usuário
      log(`filtrando por nomePrefix="${profile.name.trim()}"`);
    } else {
      req.acceptAllDevices = true;
    }
    device = await navigator.bluetooth.requestDevice(req);
    log(`escolhida: ${device.name || '(sem nome)'} (id interno: ${device.id})`);
    device.addEventListener('gattserverdisconnected', onDisconnect);
    setStatus('Conectando…', true);
    refreshRemembered();
    await startSession();
  } catch (e) {
    const nome = e && e.name ? `${e.name}: ` : '';
    log(`ERRO conectar: ${nome}${e.message || e}`);
    setStatus('Falhou: ' + (e.message || e));
  }
}

// Balanças já autorizadas antes — reconexão de um toque, sem escolher de novo
async function refreshRemembered() {
  if (!navigator.bluetooth.getDevices) { log('getDevices() indisponível neste navegador'); return; }
  try {
    const devs = await navigator.bluetooth.getDevices();
    const box = $('remembered');
    box.innerHTML = '';
    for (const d of devs) {
      const b = document.createElement('button');
      b.className = 'ghost';
      b.textContent = `⚖️ ${d.name || 'balança (sem nome)'}`;
      b.addEventListener('click', () => {
        device = d;
        d.addEventListener('gattserverdisconnected', onDisconnect);
        log(`reconectando balança salva: ${d.name || '(sem nome)'}`);
        setStatus(`Conectando à balança salva (${d.name || 'sem nome'})…`, true);
        startSession();
      });
      box.appendChild(b);
    }
    $('rememberedBox').hidden = devs.length === 0;
  } catch (e) { log(`getDevices falhou: ${e.message || e}`); }
}

async function startSession() {
  try {
    state = newState();
    writable = [];
    startSession._ok = false;
    log(`sessão: ${device.name || '(sem nome)'}`);
    let gattOk = false;

    // Modo GATT (Chipsea/QN/padrão)
    try {
      const server = await device.gatt.connect();
      const services = await server.getPrimaryServices();
      log(`serviços permitidos: ${services.length}`);
      for (const svc of services) {
        let chars;
        try { chars = await svc.getCharacteristics(); } catch { log(`sem acesso a ${svc.uuid}`); continue; }
        for (const c of chars) {
          const props = Object.entries(c.properties).filter(([, v]) => v).map(([k]) => k).join(',');
          log(`  ${svc.uuid.split('-')[0]} → ${c.uuid.split('-')[0]} [${props}]`);
          if (c.properties.notify || c.properties.indicate) {
            try {
              await c.startNotifications();
              c.addEventListener('characteristicvaluechanged', onNotify);
            } catch { /* característica sem notificação utilizável */ }
          }
          if (c.properties.write || c.properties.writeValue || c.properties.writeValueWithoutResponse) {
            writable.push(c);
          }
        }
      }
      gattOk = writable.length > 0;

      if (gattOk) {
        // Handshake Chipsea (app OKOK): perfil + relógio no serviço 0xFFF0 (característica 0xFFF2).
        // Sem esse sync a balança não entra em modo medição.
        const chipSvc = services.find((s) => s.uuid.includes('fff0'));
        const isWrite = (c) => c.properties.write || c.properties.writeValue || c.properties.writeValueWithoutResponse;
        if (chipSvc) {
          const svcChars = await chipSvc.getCharacteristics();
          const tx = svcChars.find((c) => c.uuid.includes('fff2') && isWrite(c)) || svcChars.find(isWrite);
          if (tx) {
            const sync = buildChipseaUserSync(1, profile.sex === 'm', profile.age || 30, Math.round((parseFloat(profile.height) || 1.7) * 100), new Date());
            log(`→ sync Chipsea p/ ${tx.uuid.split('-')[0]}: ${hex(sync)}`);
            await write(tx, sync);
          } else {
            log('serviço FFF0 presente, mas sem característica de escrita');
          }
        }
        setStatus(`Conectado a "${device.name || 'balança'}". Agora SUBA na balança!`);
      }
    } catch (e) {
      log(`GATT indisponível (${e.message || e}) — tentando modo broadcast`);
    }

    // Modo broadcast (família OKOK V20/V11/VF0/C0): lê os anúncios BLE direto
    if (device.watchAdvertisements) {
      try {
        const ac = new AbortController();
        device.addEventListener('advertisementreceived', (e) => handleAdvertisement(e, 'adv'), { signal: ac.signal });
        await device.watchAdvertisements({ signal: ac.signal });
        if (!gattOk) setStatus(`"${device.name || 'Balança'}" em modo broadcast — suba na balança!`);
      } catch (e) {
        log(`watchAdvertisements falhou: ${e.message || e}`);
      }
    } else {
      log('watchAdvertisements indisponível neste navegador');
      if (!gattOk) {
        setStatus('⚠ Este navegador não suporta escutar os anúncios da balança. Instale/atualize o Google Chrome pela Play Store — ou use o botão 📡 Modo scanner.');
      }
    }

    if (!gattOk) {
      log('sem GATT utilizável — dependendo do modo broadcast');
    }
  } catch (e) {
    log(`ERRO sessão: ${e.message || e}`);
    setStatus('Falhou: ' + (e.message || e));
  }
}

function pickWritable(prefer) {
  for (const frag of prefer) {
    const c = writable.find((c) => c.uuid.includes(frag));
    if (c) return c;
  }
  return writable[0] || null;
}

async function write(c, bytes) {
  try {
    if (c.properties.writeValueWithoutResponse) await c.writeValueWithoutResponse(bytes);
    else await c.writeValue(bytes);
  } catch (e) { log(`escrita em ${c.uuid.split('-')[0]} falhou: ${e.message || e}`); }
}

function onNotify(e) {
  const c = e.target;
  const bytes = new Uint8Array(e.target.value.buffer, e.target.value.byteOffset, e.target.value.byteLength);
  try {
    if (c.uuid.includes('2a9d')) { // serviço padrão
      const r = parseStandard(e.target.value);
      log(`← ${c.uuid.split('-')[0]}: ${hex(bytes)} → padrão ${r ? r.weight + ' kg' : 'inválido'}`);
      if (r) { showLive(r); saveReading(r); }
      return;
    }
    log(`← ${c.uuid.split('-')[0]}: ${hex(bytes)}`);

    const chip = parseChipsea(bytes, state);
    if (chip) {
      if (chip.weight > 0) showLive(chip);
      if (chip.locked && chip.weight > 0) saveReading(chip);
      return;
    }
    const qn = parseQN(bytes, state);
    if (qn) {
      if (qn.weight != null) {
        showLive(qn);
        saveReading(qn);
        if (qn.cmd === 'qn_ack') write(pickWritable(['fff2', 'ffe3']), buildQNAck(state.qnProto));
      } else if (qn.cmd === 'qn_config') {
        log(`QN 0x12 → fator /${state.qnFactor}, enviando config`);
        const tx = pickWritable(['fff2', 'ffe3', 'ffe4']);
        for (const msg of buildQNConfig(state.qnProto, new Date())) write(tx, msg);
      } else if (qn.cmd === 'qn_time') {
        log('QN 0x14 → enviando time sync');
        write(pickWritable(['fff2', 'ffe4', 'ffe3']), buildQNTimeSync(state.qnProto, new Date()));
      }
    }
  } catch (err) {
    log(`ERRO no parse: ${err.message || err}`);
  }
}

function onDisconnect() {
  setStatus('Desconectado. Toque em 📡 Scanner para pesar de novo.');
}

// --- processa um anúncio recebido (qualquer fonte) ---
function handleAdvertisement(e, tag) {
  const dump = [...e.manufacturerData.entries()]
    .map(([k, v]) => `${k.toString(16)}: ${hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))}`)
    .join(' | ');
  log(`${tag}${e.name ? ` "${e.name}"` : ''}: ${dump || '(sem manufacturer data)'}`);

  // confirma identidade: frames C0 carregam o MAC da própria balança
  const seu = (profile.mac || '').trim().toLowerCase();
  const mac = okokC0Mac(e.manufacturerData);
  if (mac && seu && mac !== seu) {
    log(`MAC ${mac} ✗ NÃO é a sua balança (${seu})`);
    if (tag === 'adv') {
      setStatus('⚠ O aparelho escolhido não é a sua balança (MAC ' + mac + '). Toque em Conectar e escolha outro.');
      return;
    }
  }
  if (mac && seu && mac === seu && !startSession._ok) {
    startSession._ok = true;
    log(`MAC ${mac} ✓ CONFIRMADO — é a sua balança`);
    setStatus(`✓ Balança certa! Suba nela que o peso aparece aqui. (${mac})`);
  }

  const r = parseOkOkBroadcast(e.manufacturerData);
  if (r) {
    // impedância: valor fixo em toda pesagem = placeholder, não é BIA real
    if (r.impedance != null && impPlaceholder != null && Math.round(r.impedance) === impPlaceholder) {
      log(`Z=${r.impedance} Ω é o valor fixo (placeholder) — bioimpedância ignorada`);
      r.impedance = null;
      r.impFixed = true;
    } else if (r.impedance != null && impPlaceholder != null && r.impedance > 0) {
      impPlaceholder = null; // valor diferente apareceu → o flag era mesmo um placeholder
      localStorage.removeItem('balanca.impPh');
      log(`Z=${r.impedance} Ω difere do placeholder — BIA real detectada!`);
    }

    // bioimpedância real: só com contato elétrico (descalço nos sensores)
    if (r.impedance > 0 && parseFloat(profile.height) > 0.5) {
      const c = okokCompose(r.weight, r.impedance, profile.age || 30, profile.sex === 'm', Math.round(parseFloat(profile.height) * 100));
      Object.assign(r, c);
    } else if (r.impedance === 0) {
      r.noContact = true;
    }

    // sem impedância confiável → estimativa antropométrica (Deurenberg), rotulada
    if (r.fat == null && !r.impedance && parseFloat(profile.height) > 0.5) {
      const est = deurenberg(r.weight);
      if (est != null) { r.fat = est; r.est = true; }
    }

    log(`OKOK broadcast ${r.src}: ${r.weight} kg${r.impedance != null ? `, Z=${r.impedance} Ω` : ''}${r.fat != null ? `, gordura ${r.est ? '~' : ''}${r.fat}%${r.est ? ' (estimativa)' : ''}` : ''}`);
    showLive(r);
    flashLive(); // verdinho por 2s
    saveReading(r);
  }
}

// --- modo scanner: escuta TODOS os anúncios e acha a balança pelo MAC, sem janela ---
let scanner = null;
let scanHandler = null;
async function startScan() {
  if (scanner) { // liga/desliga
    try { scanner.stop(); } catch {}
    scanner = null;
    if (scanHandler) navigator.bluetooth.removeEventListener('advertisementreceived', scanHandler);
    setStatus('📡 Scanner desligado.');
    return;
  }
  if (!navigator.bluetooth.requestLEScan) {
    log('requestLEScan indisponível — requer flag experimental');
    setStatus('⚠ Modo scanner precisa do flag experimental: abra chrome://flags/#enable-experimental-web-platform-features no Chrome, ative e reinicie. Ou use o botão ⌁ Conectar aparelho (GATT).');
    return;
  }
  try {
    scanner = await navigator.bluetooth.requestLEScan({ acceptAllAdvertisements: true });
    localStorage.setItem('balanca.scanAuto', 'on'); // scan funcionou → auto-scan religado no boot
    log(`scanner ligado — procurando MAC ${profile.mac || 'não configurado'}`);
    setStatus('📡 Escutando tudo… suba na balança! (aqui ela é achada pelo MAC, sem escolher nada)');
    startSession._ok = false;
    scanHandler = (e) => {
      // filtra: só processa anúncios que trazem o MAC da balança do usuário
      const seu = (profile.mac || '').trim().toLowerCase();
      const mac = okokC0Mac(e.manufacturerData);
      if (seu && mac && mac !== seu) return; // ruído de outros aparelhos
      if (!seu && !mac) return; // sem MAC configurado e sem MAC no frame → ignora
      handleAdvertisement(e, 'scan');
    };
    navigator.bluetooth.addEventListener('advertisementreceived', scanHandler);
  } catch (err) {
    log(`scanner falhou: ${err.message || err}`);
    if (/blocked by user/i.test(String(err && err.message))) {
      // Chrome salvou "Bloquear" pro site e nem reabre o pedido (lição de 18/12):
      // para de tentar no boot e ensina a destravar na mão
      localStorage.setItem('balanca.scanAuto', 'off');
      setStatus('🔒 A permissão de scan deste site ficou BLOQUEADA no Chrome (ele nem reabre o pedido). Destrava: toque no ⓘ ao lado do endereço → Configurações → "Verificação de Bluetooth" → Permitir, e reinicie o Chrome (Forçar parada). NÃO use "Limpar e redefinir" — apaga o histórico!');
    } else if (/user activation|gesture/i.test(String(err && err.message))) {
      setStatus('O scanner precisa de um toque seu no botão 📡 pra liberar a permissão do Chrome.');
    } else {
      setStatus('Falhou: ' + (err.message || err));
    }
  }
}

// ---------- ações ----------
$('btnGatt').addEventListener('click', connect);
$('btnScan').addEventListener('click', startScan);

$('btnAdd').addEventListener('click', () => {
  const w = parseFloat($('addWeight').value.replace(',', '.'));
  const t = $('addTime').value;
  if (!w || w <= 0 || w > 500) return alert('Peso inválido.');
  history.push({ ts: t ? new Date(t).getTime() : Date.now(), kg: w });
  persist(); render();
  $('addWeight').value = ''; $('addTime').value = '';
});

$('history').addEventListener('click', (e) => {
  const nav = e.target.closest('button[data-nav]');
  if (nav) { // paginação do histórico por mês
    const i = listKeys.indexOf(listMonth);
    if (nav.dataset.nav === 'older' && i < listKeys.length - 1) listMonth = listKeys[i + 1];
    if (nav.dataset.nav === 'newer' && i > 0) listMonth = listKeys[i - 1];
    renderList();
    return;
  }
  const btn = e.target.closest('button[data-i]');
  if (!btn) return;
  if (!confirm('Apagar esta medição?')) return;
  history.splice(+btn.dataset.i, 1);
  persist(); render();
});

$('periods').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-days]');
  if (!btn) return;
  chartDays = +btn.dataset.days;
  for (const b of $('periods').children) b.classList.toggle('on', b === btn);
  renderChart();
});

$('btnCsv').addEventListener('click', () => {
  const rows = [['data', 'peso_kg', 'gordura_pct', 'agua_pct', 'musculo_pct', 'proteina_pct', 'bmr_kcal', 'gordura_visceral', 'osso_kg', 'impedancia_ohm']];
  for (const m of [...history].sort((a, b) => a.ts - b.ts)) {
    rows.push([new Date(m.ts).toISOString(), m.kg, m.fat ?? '', m.water ?? '', m.muscle ?? '', m.protein ?? '', m.bmr ?? '', m.visceral ?? '', m.bone ?? '', m.imp ?? '']);
  }
  const csv = rows.map((r) => r.join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'balanca.csv' });
  a.click(); URL.revokeObjectURL(url);
});

$('btnClear').addEventListener('click', () => {
  if (!confirm('Apagar TODO o histórico? Isso não tem volta.')) return;
  history = []; persist(); render();
});

$('btnCopy').addEventListener('click', () => {
  navigator.clipboard.writeText(dbg.join('\n'))
    .then(() => setStatus('Log copiado! Cole aqui no chat pra eu analisar.'))
    .catch(() => setStatus('Não consegui copiar — tire um print do painel de diagnóstico.'));
});

// perfil (sexo/idade/altura/nome da balança)
for (const [id, key] of [['sex', 'sex'], ['age', 'age'], ['height', 'height'], ['nameFilter', 'name'], ['macFilter', 'mac']]) {
  const el = $(id);
  el.value = profile[key];
  el.addEventListener('change', () => {
    profile[key] = el.value;
    saveProfile(); render();
  });
}

// campo manual: pré-preenche com agora
$('addTime').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

// boot: carrega o histórico do IndexedDB (migra do localStorage na 1ª visita),
// então renderiza e liga o scanner
(async function boot() {
  try {
    const dados = await loadHistory();
    history.splice(0, history.length, ...dados);
  } catch (e) {
    log(`IndexedDB indisponível (${e && e.message || e})`);
  }
  try {
    const legado = JSON.parse(localStorage.getItem(LS_HIST_LEGACY) || '[]');
    if (Array.isArray(legado) && legado.length && !history.length) {
      history.push(...legado);
      persist();
      localStorage.removeItem(LS_HIST_LEGACY);
      log(`migradas ${legado.length} medições do localStorage p/ IndexedDB`);
    }
  } catch { /* sem legado */ }

  initImp();
  stripEst();
  render();
  refreshRemembered();
  log(`navegador: ${navigator.userAgent}`);

  // abre já escutando — mas SEM martelar o pedido de permissão: se o Chrome
  // bloqueou o scan alguma vez (balanca.scanAuto = off), o boot não tenta de novo
  // (foi o auto-scan repetido que levou o Chrome à blacklist na 1ª tentativa);
  // o botão 📡 continua lá, e a falha manual ensina a destravar.
  const scanAuto = localStorage.getItem('balanca.scanAuto') !== 'off';
  if (navigator.bluetooth?.requestLEScan && scanAuto) startScan();
  else setStatus('Toque em 📡 Scanner e suba na balança. 😄');
})();

// service worker: app instalável e offline
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
