// protocol.js — decodificadores BLE (código puro, sem DOM).
// Cobre os 3 protocolos mais comuns de balanças vendidas com app "OKOK":
//  1. Chipsea  (serviço 0xFFF0 — app "OKOK International")
//  2. QN/FITINDEX (serviços 0xFFE0/0xFFF0 — Renpho, Etekcity, Arboleaf etc.)
//  3. Weight Scale Service padrão Bluetooth (0x181B / característica 0x2A9D)
// Protocolo Chipsea/QN documentados no projeto openScale (GPL) — reimplementado
// aqui de forma independente para leitura de peso no navegador.

const CA = 0xca; // header dos frames Chipsea

function newState() {
  return {
    chipseaLive: new Map(),  // remontagem de frames multi-pacote (pesagem ao vivo)
    chipseaHist: new Map(),  // idem, para registros do histórico da balança
    qnFactor: 100,           // escala de peso do protocolo QN (/100 padrão)
    qnProto: 0,              // "protocol type" QN, ecoado nas respostas
  };
}

// ---------- helpers ----------
const u16be = (b, i) => ((b[i] << 8) | b[i + 1]) >>> 0;
const u32be = (b, i) => (((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0);

// ---------- Chipsea ----------
// Frame 0x10 (20 bytes): byte4=propriedade, [5..6]=peso; se fechado, [7..17]=composição
function chipseaWeight(hi, lo, prop) {
  const unit = (prop >> 3) & 3;
  if (unit === 3) { // stone: byte alto = stones, byte baixo = libras (décimos)
    return ((hi & 0xff) * 14 + (lo & 0xff) / 10) * 0.4535924;
  }
  const d = (prop >> 1) & 3;
  const digits = d === 1 ? 0 : d === 2 ? 2 : 1;
  const v = u16be([hi, lo], 0) / 10 ** digits;
  if (unit === 1) return v * 0.5;        // jin (meio kg)
  if (unit === 2) return v * 0.4535924;  // lb
  return v;                              // kg
}

// Frame multi-pacote (subtipos 18/19): byte2 = len+2, byte4 = (índice<<4)|total
function chipseaReassemble(frame, chunks) {
  const len = (frame[2] & 0xff) - 2;
  if (len < 0 || frame.length < 5 + len) return null;
  const idx = (frame[4] >> 4) & 0x0f;
  const total = frame[4] & 0x0f;
  if (!total || !idx || idx > total) return null;
  if (idx === 1) chunks.clear();
  chunks.set(idx, frame.slice(5, 5 + len));
  if (idx !== total) return null;
  if (chunks.size !== total) { chunks.clear(); return null; }
  let out = [];
  for (let i = 1; i <= total; i++) out = out.concat(Array.from(chunks.get(i)));
  chunks.clear();
  return out;
}

function chipseaReading(payload, locked, ts) {
  const prop = payload[4];
  const w = chipseaWeight(payload[10], payload[11], prop);
  if (!locked) return { weight: w, locked: false, ts };
  return {
    weight: w, locked: true, ts,
    fat: u16be(payload, 12) / 10,        // gordura corporal %
    water: u16be(payload, 14) / 10,      // água %
    muscle: u16be(payload, 16) / 10,     // músculo %
    bmr: u16be(payload, 18),             // metabolismo basal kcal
    visceral: u16be(payload, 20) / 10,   // gordura visceral
    bone: (payload[22] & 0xff) / 10,     // massa óssea kg
  };
}

// Retorna um objeto reading ou null (frame não é medição)
function parseChipsea(frame, st) {
  if (frame.length < 4 || frame[0] !== CA) return null;
  if (frame[1] === 0x10) { // frame único
    if (frame.length < 7) return null;
    const prop = frame[4];
    const locked = !!(prop & 1);
    const w = chipseaWeight(frame[5], frame[6], prop);
    if (!locked || frame.length < 18) return { weight: w, locked };
    return {
      weight: w, locked: true,
      fat: u16be(frame, 7) / 10, water: u16be(frame, 9) / 10,
      muscle: u16be(frame, 11) / 10, bmr: u16be(frame, 13),
      visceral: u16be(frame, 15) / 10, bone: (frame[17] & 0xff) / 10,
    };
  }
  if (frame[1] === 0x11) {
    const sub = frame[3];
    if (sub === 0 || sub === 1) { // peso simples (subtipo = trava)
      if (frame.length < 12) return null;
      return { weight: chipseaWeight(frame[5], frame[6], frame[11]), locked: sub === 1 };
    }
    if (sub === 18 || sub === 19) { // multi-pacote: ao vivo (18) ou histórico (19)
      const payload = chipseaReassemble(frame, sub === 18 ? st.chipseaLive : st.chipseaHist);
      if (!payload || payload.length < 23) return null;
      const prop = payload[4];
      const ts = sub === 19 ? u32be(payload, 0) * 1000 : null;
      return chipseaReading(payload, !!(prop & 1), ts);
    }
  }
  return null;
}

// Perfil v1.0 enviado ao conectar (sincroniza relógio + usuário da balança)
function buildChipseaUserSync(userId, isMale, age, heightCm, now) {
  const f = new Uint8Array(20);
  f[0] = CA; f[1] = 0x10; f[2] = 14; f[3] = 1;
  f[4] = now.getFullYear() % 100;
  f[5] = now.getMonth() + 1;
  f[6] = now.getDate();
  f[7] = now.getHours(); f[8] = now.getMinutes(); f[9] = now.getSeconds();
  f[10] = (userId >>> 24) & 0xff; f[11] = (userId >>> 16) & 0xff;
  f[12] = (userId >>> 8) & 0xff; f[13] = userId & 0xff;
  f[14] = isMale ? 1 : 0;
  f[15] = age & 0xff; f[16] = heightCm & 0xff;
  let x = 0;
  for (let i = 1; i <= 16; i++) x ^= f[i];
  f[17] = x;
  return f;
}

// ---------- QN / FITINDEX ----------
// Frame 0x10: peso ao vivo. Dois formatos: original ([3,4]=peso BE, [5]=travado,
// [6..9]=impedâncias) e ES-30M ([4]=estado, [5,6]=peso, [7..10]=impedâncias).
function parseQN(frame, st) {
  if (frame.length < 3) return null;
  if (st.qnProto === 0) st.qnProto = frame[2];
  switch (frame[0]) {
    case 0x12: // info da balança → define fator de escala
      if (frame.length <= 10) return null;
      st.qnFactor = frame[10] === 1 ? 100 : 10;
      return { cmd: 'qn_config' };
    case 0x14: // ack de configuração → sincronizar relógio
      return { cmd: 'qn_time' };
    case 0x10: { // peso
      let stable, raw;
      if (frame[4] <= 2 && st.qnFactor === 10) { // formato ES-30M
        if (frame.length < 11) return null;
        stable = frame[4] >= 1;
        raw = u16be(frame, 5);
      } else { // formato original
        if (frame.length < 10) return null;
        stable = frame[5] === 1;
        raw = u16be(frame, 3);
      }
      if (!stable) return null;
      let kg = raw / st.qnFactor;
      if (kg <= 5 || kg >= 250) kg /= 10; // fallback: alguns aparelhos usam /10
      if (kg <= 0) return null;
      return { weight: kg, locked: true, cmd: st.qnProto === 0xff ? 'qn_ack' : null };
    }
    default:
      return null;
  }
}

// Checksum QN: soma dos bytes anteriores, truncada em 1 byte
function qnChecksum(bytes) {
  let s = 0;
  for (const b of bytes) s = (s + (b & 0xff)) & 0xff;
  return s;
}

// Resposta de sincronização de relógio (epoch = segundos desde 2000-01-01)
function buildQNTimeSync(protoType, now) {
  const t = ((now.getTime() / 1000) | 0) - 946684800;
  const msg = [0x20, 0x08, protoType & 0xff,
    t & 0xff, (t >>> 8) & 0xff, (t >>> 16) & 0xff, (t >>> 24) & 0xff, 0];
  msg[msg.length - 1] = qnChecksum(msg.slice(0, -1));
  return new Uint8Array(msg);
}

// Configuração (unidade kg) + relógio
function buildQNConfig(protoType, now) {
  const msg = [0x13, 0x09, protoType & 0xff, 0x01, 0x10, 0, 0, 0, 0]; // 0x01 = kg
  msg[msg.length - 1] = qnChecksum(msg.slice(0, -1));
  const t = ((now.getTime() / 1000) | 0) - 946684800;
  const time = [0x02, t & 0xff, (t >>> 8) & 0xff, (t >>> 16) & 0xff, (t >>> 24) & 0xff];
  return [new Uint8Array(msg), new Uint8Array(time)];
}

// Ack de leitura estável (apenas família "VA" / protocolType 0xFF)
function buildQNAck(protoType) {
  const msg = [0x1f, 0x05, protoType & 0xff, 0x10, 0];
  msg[msg.length - 1] = qnChecksum(msg.slice(0, -1));
  return new Uint8Array(msg);
}

// ---------- Weight Scale Service padrão (0x2A9D) ----------
function readSFloat(dv, off) {
  const raw = dv.getUint16(off, true);
  let mant = raw & 0x0fff, exp = raw >> 12;
  if (exp >= 8) exp -= 16;       // expoente com sinal de 4 bits
  if (mant >= 0x800) mant -= 0x1000; // mantissa com sinal de 12 bits
  return mant * 10 ** exp;
}

function parseStandard(dv) {
  const flags = dv.getUint8(0);
  let w = readSFloat(dv, 1);
  if (flags & 1) w *= 0.4535924; // bit 0: imperial (lb)
  if (!isFinite(w) || w <= 0) return null;
  return { weight: w, locked: true };
}

// ---------- OKOK em broadcast (frames no manufacturer data do anúncio BLE) ----------
// Variantes documentadas no openScale: V20 (0x20CA), V11 (0x11CA), VF0 (0xF0FF)
// e "C0" (qualquer chave com byte baixo 0xC0, MAC embutido). Sem conexão GATT.
function parseOkOkBroadcast(md) {
  if (!md || typeof md.get !== 'function') return null;
  const raw = (id) => {
    const v = md.get(id);
    if (!v) return null;
    return v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
  };
  const keys = typeof md.keys === 'function' ? [...md.keys()] : [];
  const be = (b, i) => ((b[i] << 8) | b[i + 1]) >>> 0;

  // V20: 19 bytes, flag final em [6]&1, XOR checksum (semente 0x20)
  const v20 = raw(0x20ca);
  if (v20 && v20.length === 19 && (v20[6] & 1)) {
    let cs = 0x20;
    for (let i = 0; i < 12; i++) cs ^= v20[i];
    if ((cs & 0xff) === v20[12]) {
      const div = (v20[6] & 4) ? 100 : 10;
      return { weight: be(v20, 8) / div, locked: true, impedance: be(v20, 10) / 10, src: 'OKOK V20' };
    }
  }

  // V11: 23 bytes, unidade/resolução em [9], XOR checksum (semente 0xCA^0x11)
  const v11 = raw(0x11ca);
  if (v11 && v11.length === 23) {
    let cs = 0xca ^ 0x11;
    for (let i = 0; i < 16; i++) cs ^= v11[i];
    if ((cs & 0xff) === v11[16]) {
      const props = v11[9];
      const div = [10, 1, 100][(props >> 1) & 3] ?? 10;
      const unit = (props >> 3) & 3;
      const w = be(v11, 3);
      let kg = null;
      if (unit === 0) kg = w / div;                       // kg
      else if (unit === 1) kg = w / (div * 2);            // jin
      else if (unit === 2) kg = (w / div) / 2.204623;     // lb
      else if (unit === 3) kg = ((w >> 8) * 6.350293) + ((w & 0xff) / div) * 0.453592; // stone+lb
      if (kg != null && kg > 0) return { weight: kg, locked: true, src: 'OKOK V11' };
    }
  }

  // VF0: peso simples /10 em [3..2] (MSB em 3)
  const vf0 = raw(0xf0ff);
  if (vf0 && vf0.length >= 4) {
    const kg = (((vf0[3] << 8) | vf0[2]) >>> 0) / 10;
    if (kg > 0) return { weight: kg, locked: true, src: 'OKOK VF0' };
  }

  // C0: [0..1]=peso BE, [2..3]=impedância, [6]=atrib (bit0=fechado, 1..2=escala, 3..4=unidade)
  const c0Key = keys.find((k) => (k & 0xff) === 0xc0);
  if (c0Key != null) {
    const c0 = raw(c0Key);
    if (c0 && c0.length >= 13 && (c0[6] & 1)) {
      const attrib = c0[6];
      const div = [10, 1, 100][(attrib >> 1) & 3] ?? 10;
      const unit = (attrib >> 3) & 3;
      const w = be(c0, 0);
      let kg = null;
      if (unit === 0) kg = w / div;
      else if (unit === 1) kg = w / div / 2;
      else if (unit === 2) kg = (w / div) * 0.4535924;
      else if (unit === 3) kg = (c0[0] * 6.350293) + ((c0[1] / div) * 0.453592);
      if (kg != null && kg > 0) {
        return { weight: kg, locked: true, impedance: be(c0, 2) / 10, src: 'OKOK C0' };
      }
    }
  }
  return null;
}

// MAC embutido em frames C0 (bytes 7..12) — confirma a identidade da balança
function okokC0Mac(md) {
  if (!md || typeof md.entries !== 'function') return null;
  for (const [k, v] of md.entries()) {
    if ((k & 0xff) !== 0xc0) continue;
    const b = v instanceof DataView ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
    if (b.length >= 13) return [...b.slice(7, 13)].map((x) => x.toString(16).padStart(2, '0')).join(':');
  }
  return null;
}

// ---------- Fórmulas OKOK V2 (bioimpedância) ----------
// Porta das fórmulas usadas pelo app OKOK/Leaone (documentadas no openScale a partir
// de engenharia reversa comunitária). IMPORTANTE: impedância é medida; a composição
// corporal é ESTIMATIVA por regressão — igual no app oficial.
// Entradas: peso (kg), impedância (Ω), idade, isMale, altura (cm).
function okokCompose(weight, imp, age, isMale, heightCm) {
  const M = isMale ? 1 : 0;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const minor = age <= 17;

  const fatMass = M
    ? heightCm * -0.3315 + weight * 0.6216 + age * 0.0183 + imp * 0.0085 + 22.554
    : heightCm * -0.3332 + weight * 0.7509 + age * 0.0196 + imp * 0.0072 + 22.7193;
  const fat = clamp((fatMass / weight) * 100, 5, 45);

  const muscleMass = (() => {
    if (fat > 45) return weight - weight * 0.05 - 4;
    if (fat < 5) return weight - weight * 0.05 - 1;
    const raw = M
      ? heightCm * 0.2867 + weight * 0.3894 - age * 0.0408 - imp * 0.01235 - 15.7665
      : heightCm * 0.3186 + weight * 0.1934 - age * 0.0206 - imp * 0.0132 - 16.4556;
    return clamp(raw, 20, 70);
  })();

  const waterKg = minor ? 0 : M
    ? heightCm * 0.0939 + weight * 0.3758 - age * 0.0032 - imp * 6.925e-3 + 0.097
    : heightCm * 0.0877 + weight * 0.2973 - age * 0.0128 - imp * 0.00603 + 0.5175;
  const water = minor ? 0 : clamp((waterKg / weight) * 100, 20, 85);

  const skeletalMuscle = clamp(
    (heightCm * 0.2573 + weight * 0.1745 - age * 0.0161 + M * 2.4269 - imp * 0.017 - 20.2165),
    20, 70,
  ) * 100 / weight; // % do peso

  const bone = clamp(weight - fatMass - muscleMass, 1, 4);

  const visceral = minor ? 0 : clamp(M
    ? heightCm * -0.2675 + weight * 0.42 + age * 0.1462 + imp * 0.0123 + 13.9871
    : heightCm * -0.1651 + weight * 0.2628 + age * 0.0649 + imp * 0.0024 + 12.3445,
  1, 60);

  const bmr = M
    ? 66 + weight * 13.7 + heightCm * 5 - age * 6.8
    : 655 + weight * 9.6 + heightCm * 1.8 - age * 4.7;

  const protein = minor ? 0 : ((muscleMass - waterKg) / weight) * 100;

  const bodyAge = Math.round(clamp(M
    ? heightCm * -0.7471 + weight * 0.9161 + age * 0.4184 + imp * 0.0517 + 54.2267
    : heightCm * -1.1165 + weight * 1.5784 + age * 0.4615 + imp * 0.0415 + 83.2548,
  18, 80));

  return {
    fat: +fat.toFixed(1),
    water: +water.toFixed(1),
    muscle: +skeletalMuscle.toFixed(1),
    bone: +bone.toFixed(2),
    visceral: +visceral.toFixed(1),
    bmr: Math.round(bmr),
    protein: +protein.toFixed(1),
    lbm: +(weight - fatMass).toFixed(1),
    bodyAge,
  };
}

// Export p/ teste em node
if (typeof module !== 'undefined') {
  module.exports = {
    newState, parseChipsea, buildChipseaUserSync,
    parseQN, buildQNTimeSync, buildQNConfig, buildQNAck, parseStandard,
    parseOkOkBroadcast, okokC0Mac, okokCompose,
  };
}
