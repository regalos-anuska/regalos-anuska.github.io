// Almacenamiento local (IndexedDB) + sincronización con Supabase.
import { CONFIG } from './config.js';

// ---------- Base de datos local ----------
const DB_NAME = 'regalos';
const DB_VER = 1;
let dbPromise;

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
        if (!d.objectStoreNames.contains('shared')) d.createObjectStore('shared', { autoIncrement: true });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbPromise;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function os(name, mode = 'readonly') { return (await openDB()).transaction(name, mode).objectStore(name); }

export const idb = {
  all: async n => req((await os(n)).getAll()),
  get: async (n, k) => req((await os(n)).get(k)),
  put: async (n, v, k) => req((await os(n, 'readwrite')).put(v, k)),
  del: async (n, k) => req((await os(n, 'readwrite')).delete(k)),
  clear: async n => req((await os(n, 'readwrite')).clear()),
};

// ---------- Estado en memoria ----------
export const items = new Map();       // id -> objeto
let dirty = new Set();                // ids pendientes de subir
const listeners = new Set();
export const onChange = fn => listeners.add(fn);
const emit = () => listeners.forEach(fn => fn());

export async function loadAll() {
  (await idb.all('items')).forEach(it => items.set(it.id, it));
  dirty = new Set((await idb.get('meta', 'dirty')) || []);
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    }));

export function list(kind) {
  return [...items.values()].filter(i => i.kind === kind && !i.deleted);
}

export async function save(obj) {
  // Copias "vistas" (p. ej. un regalo compartido con la persona y el evento de esta cuenta):
  // los campos de _map son solo para mostrar y no se guardan
  if (obj._map) { obj = { ...obj }; for (const k of obj._map) delete obj[k]; delete obj._map; }
  if (!obj.id) obj.id = uid();
  if (!obj.created_at) obj.created_at = new Date().toISOString();
  obj.updated_at = new Date().toISOString();
  // Quién lo ha cambiado (versión 88: para avisar de cambios en regalos compartidos)
  const me = userId(); if (me) obj.by = me;
  items.set(obj.id, obj);
  await idb.put('items', obj);
  dirty.add(obj.id);
  await idb.put('meta', [...dirty], 'dirty');
  emit();
  scheduleSync();
  return obj;
}

export async function remove(id) {
  const it = items.get(id);
  if (!it) return;
  await save({ ...it, deleted: true, photo: null, image: null });
}

// ---------- Sincronización ----------
const cfg = () => ({
  url: (localStorage.sbUrl || CONFIG.url || '').trim().replace(/\/$/, ''),
  key: (localStorage.sbKey || CONFIG.key || '').trim(),
});
export const syncConfig = cfg;
export const isConfigured = () => !!(cfg().url && cfg().key);
export const getSession = () => { try { return JSON.parse(localStorage.sbSession || 'null'); } catch { return null; } };

export const syncState = { status: 'off', message: '', last: localStorage.lastSync || '' };
// errDesde: desde cuándo falla la sincronización teniendo internet (para el aviso grande, versión 154)
function setStatus(status, message = '') {
  syncState.status = status; syncState.message = message;
  if (status === 'ok' || status === 'off' || !navigator.onLine) syncState.errDesde = 0;
  else if (status === 'error') syncState.errDesde ||= Date.now();
  emit();
}
// Este aparato tenía cuenta y la sesión se ha cerrado sola (no con «Salir»): lo que se apunta no se sube
export const sessionLost = () => !getSession() && !!localStorage.dataOwner && !localStorage.salioSolo;

async function authReq(path, body) {
  const r = await fetch(cfg().url + '/auth/v1/' + path, {
    method: 'POST',
    headers: { apikey: cfg().key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(traduce(j.error_description || j.msg || j.message || ('Error ' + r.status))), { status: r.status });
  return j;
}
function traduce(m) {
  if (/invalid login/i.test(m)) return 'Correo o contraseña incorrectos.';
  if (/email not confirmed/i.test(m)) return 'Falta confirmar el correo (mira tu bandeja de entrada).';
  if (/already registered/i.test(m)) return 'Ese correo ya tiene cuenta. Pulsa «Entrar».';
  if (/at least \d+/i.test(m)) return 'La contraseña debe tener al menos ' + m.match(/at least (\d+)/i)[1] + ' caracteres.';
  if (/should be different|same password/i.test(m)) return 'La contraseña nueva es igual que la anterior.';
  if (/you can only request this after|rate limit/i.test(m)) return 'Se han pedido demasiados correos seguidos. Espera un poco y vuelve a intentarlo.';
  if (/weak|pwned|leaked/i.test(m)) return 'Esa contraseña es demasiado fácil o ha aparecido en filtraciones de otras webs. Elige otra.';
  return m;
}
function storeSession(j, email) {
  const s = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: Date.now() + ((j.expires_in || 3600) - 60) * 1000,
    email: j.user?.email || email,
  };
  localStorage.sbSession = JSON.stringify(s);
  localStorage.removeItem('salioSolo');
  return s;
}
// Los datos del dispositivo son de UNA cuenta (dataOwner). Si se entra con otra, se quitan de aquí
// (siguen en la nube de su cuenta) para no mezclarlos: antes se mezclaban y la sincronización se atascaba.
export const pendingCount = () => dirty.size;
export const dataOwnerEmail = () => localStorage.dataOwnerEmail || '';
export async function wipeLocal() {
  items.clear(); dirty = new Set();
  await idb.clear('items'); await idb.put('meta', [], 'dirty'); await idb.del('meta', 'pulledUntil');
  ['listInfo', 'myListId', 'pulledLists', 'groupInfo', 'wishSnap'].forEach(k => localStorage.removeItem(k));
  emit();
}
function markOwner(email) {
  const me = userId();
  if (me) { localStorage.dataOwner = me; localStorage.dataOwnerEmail = email || getSession()?.email || ''; }
}
async function enter(j, email) {
  const prev = localStorage.dataOwner;
  storeSession(j, email);
  if (prev && userId() && prev !== userId()) await wipeLocal();
  markOwner(email);
  await resetPullMark();
  return syncNow();
}
export async function login(email, password) {
  return enter(await authReq('token?grant_type=password', { email, password }), email);
}
// Vuelve a bajar todo de la nube (borra lo de este dispositivo que no sea de la cuenta o ya no exista)
export async function redownload() {
  await syncNow();
  if (dirty.size) throw new Error(`Hay ${dirty.size} cambio${dirty.size === 1 ? '' : 's'} sin subir. Comprueba la conexión y vuelve a intentarlo.`);
  await wipeLocal();
  markOwner();
  return syncNow();
}
export async function signup(email, password) {
  const j = await authReq('signup', { email, password });
  if (!j.access_token) throw new Error('Cuenta creada. Confirma el correo que te ha llegado y después pulsa «Entrar».');
  return enter(j, email);
}
// Entrar con Google (u otro proveedor): Supabase vuelve a `redirect` con la sesión en la dirección (#access_token=…)
export const oauthUrl = (provider, redirect) => `${cfg().url}/auth/v1/authorize?provider=${provider}&redirect_to=${encodeURIComponent(redirect)}`;
// Recuperar la contraseña: Supabase manda un correo con un enlace que vuelve a `redirect` (#…&type=recovery)
export async function recover(email, redirect) {
  await authReq('recover?redirect_to=' + encodeURIComponent(redirect), { email });
}
// Sesión que llega en la dirección (Google o enlace del correo)
export async function loginWithTokens(p) {
  const r = await fetch(cfg().url + '/auth/v1/user', { headers: { apikey: cfg().key, Authorization: 'Bearer ' + p.access_token } });
  const u = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(traduce(u.msg || u.message || 'No se ha podido entrar'));
  return enter({ access_token: p.access_token, refresh_token: p.refresh_token, expires_in: +p.expires_in || 3600, user: u }, u.email);
}
// Poner o cambiar la contraseña de la cuenta con la que se está dentro
export async function setPassword(password) {
  const t = await token();
  const r = await fetch(cfg().url + '/auth/v1/user', {
    method: 'PUT', headers: { apikey: cfg().key, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(traduce(j.msg || j.error_description || j.message || ('Error ' + r.status)));
}
export async function logout() {
  localStorage.removeItem('sbSession');
  localStorage.salioSolo = '1';
  setStatus('off');
}
async function resetPullMark() { await idb.del('meta', 'pulledUntil'); }

// Renovar la sesión: una sola petición a la vez, y solo se cierra si el servidor dice que ya no vale
// (versión 154: antes bastaba un fallo pasajero de la red o del servidor para quedarse sin sesión)
let renovando = null;
function renovar(s) {
  return renovando ||= (async () => {
    try {
      return storeSession(await authReq('token?grant_type=refresh_token', { refresh_token: s.refresh_token }), s.email);
    } catch (e) {
      const now = getSession();
      if (now && now.refresh_token !== s.refresh_token) return now;   // la ha renovado otra pestaña, o se ha vuelto a entrar
      if (![400, 401, 403].includes(e.status)) throw new Error('No se ha podido conectar con la nube. Se volverá a intentar solo.');
      if (now) localStorage.removeItem('sbSession');
      throw new Error('La sesión ha caducado. Vuelve a entrar en Ajustes.');
    } finally { renovando = null; }
  })();
}
async function token() {
  let s = getSession();
  if (!s) return null;
  if (Date.now() > s.expires_at) s = await renovar(s);
  return s.access_token;
}

async function rest(path, opts = {}) {
  const t = await token();
  const r = await fetch(cfg().url + '/rest/v1/' + path, {
    ...opts,
    headers: { apikey: cfg().key, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error('Error ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

const DENIED = /42501|row-level security|Error 403/i;
// Cambios rechazados por el servidor: se vuelve a la versión del servidor (o se olvida si ya no la veo) y se apunta en el registro
async function dropRejected(rows) {
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  let server = [];
  try { server = await rest('items?select=id,data&id=in.(' + ids.join(',') + ')'); } catch { }
  for (const r of rows) {
    const it = items.get(r.id), s = server.find(x => x.id === r.id);
    dirty.delete(r.id);
    if (s) { items.set(r.id, s.data); await idb.put('items', s.data); }
    else { items.delete(r.id); await idb.del('items', r.id); }
    const l = JSON.parse(localStorage.diag || '[]');
    l.push(new Date().toLocaleTimeString('es-ES') + ` Sincronización: descartado un cambio sin permiso en ${r.kind} «${it?.title || it?.name || r.id}» (listId ${it?.listId || '—'}, groupId ${it?.groupId || '—'})`);
    localStorage.diag = JSON.stringify(l.slice(-30));
  }
  await idb.put('meta', [...dirty], 'dirty');
  emit();
}

let syncing = null;
let timer = null;
export function scheduleSync(ms = 1500) {
  clearTimeout(timer);
  timer = setTimeout(() => syncNow().catch(() => {}), ms);
}

export function syncNow() {
  if (!isConfigured() || !getSession()) { setStatus('off'); return Promise.resolve(); }
  if (syncing) return syncing.then(() => syncNow());
  syncing = (async () => {
    setStatus('busy');
    try {
      // 1) Subir cambios locales
      const ids = [...dirty];
      for (let i = 0; i < ids.length; i += 20) {
        const rows = ids.slice(i, i + 20).map(id => items.get(id)).filter(Boolean).map(it => ({
          id: it.id, kind: it.kind, data: it, updated_at: it.updated_at, deleted: !!it.deleted,
        }));
        if (rows.length) {
          const up = rs => rest('items?on_conflict=id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(rs),
          });
          try { await up(rows); }
          catch (e) {
            // El servidor rechaza cambios en cosas que no son mías (p. ej. un deseo de una lista ajena).
            // Antes eso paraba toda la sincronización: ahora se sube uno a uno y los rechazados se descartan.
            if (!DENIED.test(e.message)) throw e;
            const bad = [];
            for (const r of rows) { try { await up([r]); } catch (e2) { if (!DENIED.test(e2.message)) throw e2; bad.push(r); } }
            await dropRejected(bad);
          }
        }
        rows.forEach(r => { if (items.get(r.id)?.updated_at === r.updated_at) dirty.delete(r.id); });
        await idb.put('meta', [...dirty], 'dirty');
      }
      // 2) Bajar cambios de otros dispositivos
      let since = (await idb.get('meta', 'pulledUntil')) || '1970-01-01T00:00:00Z';
      let changed = false;
      for (;;) {
        const rows = await rest('items?select=id,data,updated_at,synced_at&order=synced_at.asc&limit=200&synced_at=gt.' + encodeURIComponent(since));
        for (const row of rows) {
          const local = items.get(row.id);
          const keepLocal = local && dirty.has(row.id) && local.updated_at > row.updated_at;
          if (!keepLocal && (!local || local.updated_at !== row.data.updated_at)) {
            items.set(row.id, row.data);
            await idb.put('items', row.data);
            dirty.delete(row.id);
            changed = true;
          }
          since = row.synced_at;
        }
        await idb.put('meta', since, 'pulledUntil');
        if (rows.length < 200) break;
      }
      syncState.last = localStorage.lastSync = new Date().toISOString();
      if (!localStorage.dataOwner) markOwner();
      setStatus('ok');
      if (changed) emit();
    } catch (e) {
      setStatus('error', navigator.onLine ? e.message : 'Sin conexión. Se sincronizará al volver la conexión.');
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

// ---------- Compartir (grupos) ----------
export const api = (path, opts) => rest(path, opts);
export const rpc = (fn, args) => rest('rpc/' + fn, { method: 'POST', body: JSON.stringify(args) });
// Identificador de la cuenta conectada (va dentro del token)
export function userId() {
  try {
    const t = getSession()?.access_token;
    return t ? JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub : null;
  } catch { return null; }
}
// Baja todos los elementos de un grupo (al unirse, los antiguos no llegan con la sincronización normal)
export const pullGroup = groupId => pullWhere('group_id', groupId);
// Igual, para una lista de deseos que me han compartido
export const pullList = listId => pullWhere('list_id', listId);
// Baja unos elementos concretos (los que faltan de una lista que sigo)
export async function pullIds(ids) {
  for (let i = 0; i < ids.length; i += 40) await applyRows(await rest('items?select=id,data,updated_at&id=in.(' + ids.slice(i, i + 40).join(',') + ')'));
}
const pullWhere = async (col, id) => applyRows(await rest(`items?select=id,data,updated_at&${col}=eq.` + encodeURIComponent(id)));
async function applyRows(rows) {
  let changed = false;
  for (const row of rows) {
    const local = items.get(row.id);
    if (!local || (local.updated_at || '') < (row.data.updated_at || '')) {
      items.set(row.id, row.data); await idb.put('items', row.data); changed = true;
    }
  }
  if (changed) emit();
  return rows.length;
}

// Olvida elementos solo en este dispositivo, sin tocar el servidor (p. ej. de una lista que ya no sigo)
export async function forget(ids) {
  let n = 0;
  for (const id of ids) { if (dirty.has(id)) continue; items.delete(id); await idb.del('items', id); n++; }
  if (n) emit();
}

// ---------- Copias de seguridad ----------
export function exportJSON() {
  return JSON.stringify({ app: 'regalos', version: 1, exported: new Date().toISOString(), items: [...items.values()] });
}
export async function importJSON(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data.items)) throw new Error('El archivo no es una copia de esta app.');
  let n = 0;
  for (const it of data.items) {
    // Los deseos de listas ajenas no se pueden subir (no son míos)
    if (it.kind === 'mywish' && it.listId && it.listId !== localStorage.myListId) continue;
    const cur = items.get(it.id);
    if (!cur || (it.updated_at || '') > (cur.updated_at || '')) {
      items.set(it.id, it);
      await idb.put('items', it);
      dirty.add(it.id);
      n++;
    }
  }
  await idb.put('meta', [...dirty], 'dirty');
  emit();
  scheduleSync(100);
  return n;
}
