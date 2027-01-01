import * as db from './db.js';
import { CONFIG } from './config.js';

// ---------- Utilidades ----------
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eurFmt = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
const eur = n => eurFmt.format(n || 0);
// Precio fijo o aproximado entre dos cifras («20-30», «20 a 30», «entre 20 y 30»).
// Con rango se guardan priceMin/priceMax y en price el punto medio (es lo que cuentan los totales).
const isRange = x => x?.priceMax != null && x?.priceMin != null && +x.priceMax !== +x.priceMin;
const priceTxt = x => isRange(x) ? `${eurFmt.format(x.priceMin).replace(/\s?€$/, '')}–${eur(x.priceMax)}` : eur(num(x.price));
const hasPrice = x => isRange(x) || (x?.price !== null && x?.price !== undefined && x?.price !== '');
const priceVal = x => isRange(x) ? `${String(x.priceMin).replace('.', ',')}-${String(x.priceMax).replace('.', ',')}` : (x?.price ?? '');
function parsePrice(s) {
  s = String(s ?? '').trim().replace(/€/g, '');
  if (!s) return { price: null, priceMin: null, priceMax: null };
  const m = s.match(/^(?:entre\s+)?(\d+(?:[.,]\d+)?)\s*(?:-|–|a|y|hasta)\s*(\d+(?:[.,]\d+)?)$/i);
  if (m) {
    let [a, b] = [num(m[1]), num(m[2])]; if (a > b) [a, b] = [b, a];
    if (a !== b) return { price: Math.round((a + b) / 2 * 100) / 100, priceMin: a, priceMax: b };
    return { price: a, priceMin: null, priceMax: null };
  }
  if (!/^\d+(?:[.,]\d+)?$/.test(s)) throw new Error('Precio no válido. Escribe un número (25) o un rango (20-30).');
  return { price: num(s), priceMin: null, priceMax: null };
}
// Al pasar un regalo de idea a comprado: ¿a qué precio? (si era fijo, se propone ese). Devuelve null si se cancela.
// Ventana propia (no prompt): en la app Android el prompt no muestra el valor propuesto.
// 💡 Idea → ¿pedido o ya en casa? (versión 121): lo pedido por internet pasa por «Pedido»; lo comprado en tienda va directo a «En casa»
function askIdeaNext(g) {
  return new Promise(res => {
    const d = document.createElement('dialog'); d.className = 'mini-dialog';
    d.innerHTML = `<p style="margin-top:0"><b>«${esc(g.title)}»: ¿cómo lo has comprado?</b></p>
      <div class="idea-next"><button type="button" class="btn" data-v="pedido">📦 Pedido<small>Por internet: aún no ha llegado</small></button>
      <button type="button" class="btn" data-v="casa">🏠 En casa<small>Comprado en tienda o ya ha llegado</small></button></div>
      <button type="button" class="btn secondary" data-x style="width:100%;margin-top:8px">Cancelar</button>`;
    document.body.append(d);
    let hecho = false; const fin = v => { if (hecho) return; hecho = true; if (d.open) d.close(); d.remove(); res(v); };
    d.querySelectorAll('[data-v]').forEach(b => b.onclick = () => fin(b.dataset.v));
    d.querySelector('[data-x]').onclick = () => fin(null);
    d.addEventListener('close', () => fin(null));
    d.showModal();
  });
}
// 🚚 Seguimiento de un pedido (versión 121): campo `track` del regalo. Solo se enseña en «Pedido»; al pasar a otro estado no se borra.
const trackOk = u => /^https?:\/\/\S+\.\S+/i.test(u) ? u : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(u) ? 'https://' + u : null;
// Varios seguimientos (versión 147): si el envío cambia de empresa, se añade otro. `track` = el más reciente (lo que abre
// «Ver seguimiento»; así todo lo demás sigue igual), `trackD` = su fecha, `trackOld` = [{u, d}] los anteriores, el más nuevo primero.
const trackList = g => g.track ? [{ u: g.track, d: g.trackD || '' }, ...(g.trackOld || [])] : [];
const trackNombre = u => { try { return new URL(u).hostname.replace(/^(www|m|t|track|tracking|global)\./, ''); } catch { return u; } };
// Pone un enlace nuevo como el más reciente (el que había pasa a «anteriores»)
const trackPoner = (g, u) => u === g.track ? {} : { track: u, trackD: todayISO(), trackOld: g.track ? [{ u: g.track, d: g.trackD || '' }, ...(g.trackOld || [])].filter(t => t.u !== u) : (g.trackOld || []).filter(t => t.u !== u) };
// Quita uno (el n.º i de trackList); si era el más reciente, pasa a serlo el siguiente
const trackQuitar = (g, i) => { const l = trackList(g); l.splice(i, 1); return { track: l[0]?.u || '', trackD: l[0]?.d || '', trackOld: l.slice(1) }; };
// 🚚 Compartir un enlace de seguimiento con la app (versión 148): se reconoce por la web o por las palabras del enlace o del texto
const TRACK_RE = /track|seguim|localiza|rastre|envio|envío|shipment|parcel|paquete|delivery|cainiao|17track|aftership|correos|seur|\bgls|mrw|dhl|ups\.com|fedex|nacex|ctt\.|tipsa|zeleris|celeritas|inpost|packlink|yunexpress|4px|parcelsapp|ontime|spring-gds|asendia|logistic|progress-tracker|ship-track/i;
// Solo la web y la ruta del enlace (no lo de después de «?»: muchas tiendas ponen «tracking=…» en los enlaces de productos)
const esSeguimiento = (url, texto) => { let w = url; try { const x = new URL(url); w = x.hostname + x.pathname; } catch { } return TRACK_RE.test(w) || /seguimiento|tracking|n[úu]mero de env[ií]o|rastre/i.test((texto || '').replace(/https?:\/\/\S+/g, '')); };
// Pedidos a los que se puede poner: primero los que no tienen seguimiento, luego por fecha del evento
const pedidosParaTrack = () => gifts().filter(g => g.status === 'pedido')
  .sort((a, b) => (!!a.track - !!b.track) || String(eventOf(a.eventId)?.date || '9').localeCompare(String(eventOf(b.eventId)?.date || '9')));
function trackRecibido(url, otraCosa) {
  const u = trackOk(url) || url, ps = pedidosParaTrack();
  openSheet({
    title: '🚚 ¿De qué pedido es?',
    body: `<p class="muted small" style="margin-top:0;word-break:break-all">Enlace de seguimiento de <b>${esc(trackNombre(u))}</b>. Toca el regalo al que pertenece:</p>
      ${ps.map(g => `<button type="button" class="card row clickable trk-pick" data-pick="${g.id}" style="width:100%;text-align:left">
        ${g.photo ? `<img class="thumb" src="${g.photo}" alt="">` : '<div class="thumb">🎁</div>'}
        <div class="grow"><div class="title">${esc(g.title)}</div><div class="muted small">${esc([person(g.personId)?.name, eventOf(g.eventId) && evName(eventOf(g.eventId))].filter(Boolean).join(' · '))}</div>
        <div class="muted small">${g.track ? `🚚 Ya tiene ${trackList(g).length === 1 ? 'un seguimiento' : trackList(g).length + ' seguimientos'}: este será el más reciente` : '⏳ Sin seguimiento'}</div></div></button>`).join('')}
      <p class="muted small">¿No está? Si aún es una 💡 idea, pásala antes a 📦 Pedido y vuelve a compartir el enlace.</p>
      <div class="btn-row"><button type="button" class="btn secondary" id="trkOtra">No es un seguimiento: otras opciones</button></div>`,
    onOpen: form => {
      form.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', async () => {
        const g = db.items.get(b.dataset.pick); if (!g) return;
        if (g.track === u) { closeSheet(); return toast('Ese enlace ya estaba en «' + g.title + '»'); }
        await db.save({ ...g, ...trackPoner(g, u) }); closeSheet();
        toast(`🚚 Seguimiento añadido a «${g.title}»${g.track ? ' (el anterior queda guardado)' : ''}`, 3500);
      }));
      form.querySelector('#trkOtra').onclick = () => otraCosa();
    },
  });
}
// 🔗 Compartir un enlace de tienda que es de un regalo que ya tengo (versión 158): se elige el regalo y el enlace se suma a los suyos.
// `foto`: la que venga con lo compartido; solo se usa si el regalo no tiene ninguna.
function enlaceARegalo(url, pid, foto, volver) {
  const orden = g => (g.status === 'entregado' || g.final ? 2 : isPast(eventOf(g.eventId)) ? 1 : 0);
  const todos = gifts().sort((a, b) => orden(a) - orden(b) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  let quien = person(pid) && todos.some(g => isFor(g, pid)) ? pid : '';
  openSheet({
    title: '🔗 ¿De qué regalo es?', cancelLabel: 'Volver',
    body: `<p class="muted small" style="margin-top:0;overflow-wrap:anywhere">Enlace de <b>${esc(trackNombre(url))}</b>. Toca el regalo y se añade a los enlaces que ya tenga:</p>
      <input class="search" type="search" id="egQ" placeholder="🔍 Buscar regalo o persona…" autocomplete="off">
      <div id="egWho"></div><div id="egL"></div>`,
    onOpen: form => {
      const pinta = () => {
        const q = normText(form.querySelector('#egQ').value);
        const l = todos.filter(g => (!quien || isFor(g, quien)) && (!q || normText([g.title, forNames(g), evName(eventOf(g.eventId))].join(' ')).includes(q)));
        form.querySelector('#egWho').innerHTML = quien ? `<div class="chips wrap" style="padding:0 0 10px"><button type="button" class="chip" id="egTodos">Solo los de ${esc(person(quien).name)} · ver todos</button></div>` : '';
        form.querySelector('#egTodos')?.addEventListener('click', () => { quien = ''; pinta(); });
        form.querySelector('#egL').innerHTML = l.map(g => `<button type="button" class="card row clickable" data-pick="${g.id}" style="width:100%;text-align:left;border:0">
          ${g.photo ? `<img class="thumb" src="${g.photo}" alt="">` : '<div class="thumb">🎁</div>'}
          <div class="grow"><div class="title">${esc(g.title)}</div><div class="muted small">${esc([forNames(g), eventOf(g.eventId) && evName(eventOf(g.eventId))].filter(Boolean).join(' · '))}</div>
          <div class="muted small">${statusOf(g.status)[2]} ${statusOf(g.status)[1]}${g.links?.length ? ` · 🔗 ${g.links.length}` : ''}</div></div></button>`).join('') || '<p class="muted small">Ningún regalo con ese nombre.</p>';
      };
      form.querySelector('#egQ').oninput = pinta; pinta();
      let guardando = false;
      form.querySelector('#egL').addEventListener('click', async e => {
        const b = e.target.closest('[data-pick]'), g = b && db.items.get(b.dataset.pick); if (!g || guardando) return;
        const ls = (g.links || []).filter(Boolean);
        if (ls.includes(url)) return toast(`Ese enlace ya estaba en «${g.title}»`, 3500);
        // Misma página y solo cambia lo de después de «?»: casi siempre es el mismo artículo, pero en alguna tienda no
        if (ls.some(x => normLink(x) === normLink(url)) && !confirm(`Parece que ese enlace ya está en «${g.title}». ¿Añadirlo de todas formas?`)) return;
        guardando = true;
        const photo = g.photo || foto || null;
        await db.save({ ...g, links: [...ls, url], photo }); closeSheet(); render();
        toast(`🔗 Enlace añadido a «${g.title}»`, 3500);
        if (!photo && CAN_READ) fotoDeEnlace(g.id, url);
      });
      sheet.querySelector('[data-close]').onclick = volver;
    },
  });
}
// Foto de la tienda para un regalo que no tiene (solo la foto: el precio no se toca)
async function fotoDeEnlace(id, url) {
  try {
    const pv = await withTimeout(linkPreview(url), 15000), ph = pv?.image && await imageFromUrl(pv.image).catch(() => null);
    const cur = db.items.get(id);
    if (!ph || !cur || cur.deleted || cur.photo) return;
    await db.save({ ...cur, photo: ph, previewTried: true }); render();
  } catch { }
}
function trackForm(g) {
  const l = trackList(g);
  openSheet({
    title: '🚚 Seguimiento del pedido',
    body: `<p class="muted small" style="margin-top:0">${esc(g.title)}</p>
      ${l.length ? `<div class="trk-list">${l.map((t, i) => `<div class="trk-row">
        <div class="grow"><b>${esc(trackNombre(t.u))}</b>${i === 0 && l.length > 1 ? ' <span class="chip track trk-new">el más reciente</span>' : ''}<div class="muted small">${t.d ? 'Añadido el ' + fmtDate(t.d) : 'Añadido antes'}</div></div>
        <button type="button" class="chip track" data-trk-go="${i}">🚚 Ver</button><button type="button" class="chip" data-trk-del="${i}" title="Quitar este enlace">🗑</button></div>`).join('')}</div>` : ''}
      <label class="field"><span>${l.length ? '＋ Añadir otro enlace (si el envío ha cambiado de empresa)' : 'Enlace de seguimiento (cópialo del correo o de la app de la tienda)'}</span>
        <input name="track" placeholder="https://…" inputmode="url" autocomplete="off"></label>
      ${l.length > 1 ? '<p class="muted small">«Ver seguimiento» en la lista abre siempre el más reciente.</p>' : ''}`,
    onOpen: form => {
      form.querySelectorAll('[data-trk-go]').forEach(b => b.addEventListener('click', () => openExternal(l[+b.dataset.trkGo].u)));
      form.querySelectorAll('[data-trk-del]').forEach(b => b.addEventListener('click', async () => {
        const g2 = db.items.get(g.id), t = trackList(g2)[+b.dataset.trkDel];
        if (!t || !confirm(`¿Quitar el enlace de ${trackNombre(t.u)}?`)) return;
        await db.save({ ...g2, ...trackQuitar(g2, +b.dataset.trkDel) }); toast('Enlace quitado');
        const g3 = db.items.get(g.id); if (trackList(g3).length) trackForm(g3); else closeSheet();
      }));
      setTimeout(() => { if (!l.length) form.elements.track.focus(); }, 80);
    },
    onSave: async fd => {
      const v = String(fd.get('track') || '').trim(), u = v ? trackOk(v) : '';
      if (u === null) throw new Error('Eso no parece un enlace. Pega la dirección completa (empieza por https://).');
      if (!u) return;
      const g2 = db.items.get(g.id);
      await db.save({ ...g2, ...trackPoner(g2, u) }); toast('Seguimiento guardado 🚚');
    },
  });
}

function askBoughtPrice(g) {
  return new Promise(res => {
    const sug = isRange(g) || !hasPrice(g) ? '' : String(g.price).replace('.', ',');
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<form>
      <p style="margin-top:0"><b>¿A qué precio has comprado «${esc(g.title)}»?</b>${isRange(g) ? `<br><span class="muted small">Lo tenías apuntado a ${priceTxt(g)}</span>` : ''}</p>
      <input name="p" inputmode="decimal" value="${esc(sug)}" placeholder="Ej: 25,90" autocomplete="off" style="width:100%;font-size:1.2rem">
      <p class="small" id="mdErr" style="color:var(--red);min-height:1em;margin:6px 0"></p>
      <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button><button class="btn">Guardar</button></div>
      ${hasPrice(g) && !isRange(g) ? '' : `<button type="button" class="link small" data-nose style="display:block;margin:10px auto 0">🤷 Aún no lo sé (lo pondré luego)</button>`}</form>`;
    document.body.append(d);
    let out = null;
    const f = d.querySelector('form'), inp = f.p;
    f.onsubmit = e => {
      e.preventDefault();
      let p; try { p = parsePrice(inp.value); } catch (err) { d.querySelector('#mdErr').textContent = err.message; return; }
      if (p.price === null || p.priceMax != null) { d.querySelector('#mdErr').textContent = 'Escribe el precio exacto al que lo has comprado.'; return; }
      out = p; d.close();
    };
    d.querySelector('[data-x]').onclick = () => d.close();
    // Sin precio (versión 126): se guarda igual y el regalo sale con «💶 Falta el precio»
    d.querySelector('[data-nose]')?.addEventListener('click', () => { out = { price: null, priceMin: null, priceMax: null }; d.close(); });
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
    setTimeout(() => { inp.focus(); inp.select(); }, 50);
  });
}
// Corazones (antes estrellas; desde la versión 85) de «Mis deseos»: cuánto lo deseo (1 a 5). Tocables en mi lista; solo se ven en las listas ajenas.
const starsHtml = w => {
  const n = +w.stars || 0, mine = isMyWish(w);
  if (!mine && !n) return '';
  return `<div class="stars${mine ? '' : ' ro'}" title="${n ? n + ' de 5' : 'Toca para decir cuánto lo deseas'}">${[1, 2, 3, 4, 5].map(k =>
    mine ? `<button type="button" class="${k <= n ? 'on' : ''}" data-act="star" data-id="${w.id}" data-n="${k}" aria-label="${k} corazones">♥︎</button>` : `<span class="${k <= n ? 'on' : ''}">♥︎</span>`).join('')}</div>`;
};
const num = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return isNaN(n) ? 0 : n; };
const sum = arr => arr.reduce((a, b) => a + b, 0);

const STATUS = [
  ['idea', 'Idea', '💡'],
  ['pedido', 'Pedido', '📦'],
  ['casa', 'En casa', '🏠'],
  ['envuelto', 'Envuelto', '🎀'],
  ['entregado', 'Entregado', '✅'],
];
// Filtros de estado (versión 155): se pueden marcar varios a la vez; volver a tocar uno lo desmarca; vacío = todos
const marcar = (l, v) => !v ? [] : l.includes(v) ? l.filter(x => x !== v) : [...l, v];
const conEstado = (g, l) => !l.length || l.includes(g.status || 'idea');
const statusOf = k => STATUS.find(s => s[0] === k) || STATUS[0];
// Orden por estado (idea → pedido → en casa → envuelto → entregado), y dentro, por nombre
const statusIdx = g => Math.max(0, STATUS.findIndex(s => s[0] === (g.status || 'idea')));
const byStatus = (a, b) => statusIdx(a) - statusIdx(b) || (a.title || '').localeCompare(b.title || '', 'es');
const sortByStatus = () => localStorage.giftSort === 'status';
const sortChip = () => `<button class="chip ${sortByStatus() ? 'on' : ''}" data-act="gift-sort">↕ Ordenar por estado</button>`;
const OCAS = [
  ['nochebuena', 'Nochebuena', '🎄'],
  ['reyes', 'Reyes', '👑'],
  ['', 'Sin decidir', '❔'],
];
const ocasOf = k => OCAS.find(o => o[0] === (k || '')) || OCAS[2]; // solo para pasar los datos antiguos a eventos

// ---------- Eventos (Nochebuena, Reyes, cumpleaños…) ----------
// { kind:'event', name, date:'AAAA-MM-DD', icon, people:[personId], budgets:{ personId: € } }
// Cada regalo y cada dinero de la familia lleva eventId ('' = sin evento).
const EV_ICONS = ['🎄', '👑', '🎂', '🎉', '🥳', '💝', '💍', '🎓', '👶', '🏠', '🎃', '🎁'];
const events = () => db.list('event').sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || (a.name || '').localeCompare(b.name || '', 'es'));
const eventOf = id => { const e = id ? db.items.get(id) : null; return e && !e.deleted && e.kind === 'event' ? e : null; };
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// Un evento pasa a «pasado» un mes después de su fecha
// Pasado desde el día siguiente a su fecha (versión 97; antes, 30 días después): baja a «🕰 Pasados» y no cuenta en los totales
const isPast = ev => !!ev?.date && ev.date < todayISO();
const activeEvents = () => events().filter(e => !isPast(e));
// Los totales generales cuentan solo los eventos cercanos (pasados no, y los de dentro de más de 4 meses tampoco)
const isSoon = ev => !isPast(ev) && (!ev.date || ev.date <= new Date(Date.now() + 120 * 864e5).toISOString().slice(0, 10));
const soonEvents = () => activeEvents().filter(isSoon);
const inEvent = (ev, pid) => (ev?.people || []).includes(pid);
const evName = ev => ev ? `${ev.icon || '📅'} ${ev.name}` : '❔ Sin evento';
// Evento propuesto para un regalo nuevo: el próximo en el que está esa persona
const defaultEvent = pid => (pid && activeEvents().find(e => inEvent(e, pid))) || null;
// ¿Cuenta este regalo/dinero? evId = un evento concreto; sin evId = los próximos (y los que no tienen evento)
function inScope(x, evId) {
  if (evId) return x.eventId === evId;
  const e = eventOf(x.eventId);
  return !e || isSoon(e);
}

// Regalo para varias personas (versión 105): personId = la primera; alsoFor = las demás. El precio se reparte a partes iguales.
const forPids = g => [...new Set([g.personId, ...(g.groupId ? [] : (g.alsoFor || []))].filter(Boolean))];
const isFor = (g, pid) => forPids(g).includes(pid);
const shareN = g => Math.max(1, forPids(g).length);
const forNames = g => { const ns = forPids(g).map(id => person(id)?.name).filter(Boolean); return ns.length > 1 ? ns.slice(0, -1).join(', ') + ' y ' + ns.at(-1) : ns[0] || ''; };
const isMine = g => { const x = (g.giver || '').trim().toLowerCase(); return !x || x === 'yo'; };
const giverName = g => isMine(g) ? 'Yo' : g.giver.trim();
const people = () => db.list('person').sort((a, b) => a.name.localeCompare(b.name, 'es'));
// Un regalo compartido (groupId) no guarda persona ni evento: cada cuenta los toma de su 'glink'
const viewGift = g => {
  if (!g?.groupId) return g;
  const l = glinkOf(g.groupId);
  return { ...g, personId: l?.personId || '', eventId: l?.eventId || '', _map: ['personId', 'eventId'] };
};
const gifts = () => db.list('gift').map(viewGift);
const person = id => { const p = db.items.get(id); return p && !p.deleted ? p : null; };
// ¿Estamos dentro de la app de Android?
const CAP = window.Capacitor;
const NATIVE = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
// Móvil o tablet (pantalla táctil): ahí tiene sentido el botón de la cámara
const TOUCH = NATIVE || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
// Leer tiendas: la app Android lo hace sola; en el navegador, con el «lector de tiendas» (lector-tiendas-worker.js)
const READER = (CONFIG.reader || '').replace(/\/+$/, '');
const CAN_READ = NATIVE || !!READER;
const nativeCall = (plugin, method, opts = {}) =>
  CAP.Plugins?.[plugin]?.[method] ? CAP.Plugins[plugin][method](opts) : CAP.nativePromise(plugin, method, opts);

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, ms);
}

const hueOf = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
function color(s) { return `hsl(${hueOf(s)} 42% 42%)`; }
// Tonos suaves en la ficha del evento (versión 98; desde la 99 por orden, no por el nombre: con el nombre salían tonos parecidos).
// 8 tonos bien distintos, ordenados para que dos seguidos no se parezcan: fondo de la cabecera, borde y línea de sus regalos
const PASTEL_HUES = [210, 25, 140, 330, 50, 180, 270, 95];
const pastel = i => { const h = PASTEL_HUES[i % PASTEL_HUES.length]; return `--pc-bg:hsl(${h} 55% 93%);--pc-bd:hsl(${h} 40% 82%);--pc-ln:hsl(${h} 45% 70%)`; };
function avatar(p, cls = '') {
  if (p?.photo) return `<img class="avatar ${cls}" src="${p.photo}" alt="">`;
  const name = p?.name || '?';
  const ini = name.split(/\s+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase();
  return `<div class="avatar ${cls}" style="background:${color(name)}">${esc(ini)}</div>`;
}

// Reduce una foto para que ocupe poco (y se sincronice rápido)
async function toDataURL(blob, max = 800, q = 0.72) {
  let src, w, h;
  try { src = await createImageBitmap(blob); w = src.width; h = src.height; }
  catch {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(blob); });
    w = src.naturalWidth; h = src.naturalHeight;
  }
  const s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', q);
}

// Un regalo en estado "Idea" todavía no está comprado: no cuenta como gasto
const isIdea = g => (g.status || 'idea') === 'idea';
const bought = g => !isIdea(g);

// Dinero que da la familia para los regalos de alguien: { kind:'money', personId, from, expected, received }
// Mientras no se ha recibido cuenta lo previsto; cuando se rellena lo recibido, cuenta lo recibido.
const moneys = () => db.list('money');
const moneyOf = pid => moneys().filter(m => m.personId === pid).sort((a, b) => (a.from || '').localeCompare(b.from || '', 'es'));
const isReceived = m => m.received !== null && m.received !== undefined && m.received !== '';
const moneyAmount = m => isReceived(m) ? num(m.received) : num(m.expected);

function personStats(pid, evId = null) {
  const gs = gifts().filter(g => isFor(g, pid) && inScope(g, evId));
  const part = g => myCost(g) / shareN(g);   // regalo para varias: a cada una le toca su parte
  const boughtSum = sum(gs.filter(g => isMine(g) && bought(g)).map(part));
  const ideas = sum(gs.filter(g => isMine(g) && isIdea(g)).map(part));
  const others = sum(gs.filter(g => !isMine(g) && bought(g)).map(g => num(g.price) / shareN(g)));
  const ms = moneyOf(pid).filter(m => inScope(m, evId));
  const family = sum(ms.map(moneyAmount));
  const evs = evId ? [eventOf(evId)].filter(Boolean) : soonEvents();
  const budget = sum(evs.map(e => num(e.budgets?.[pid])));
  // Rango (versión 105): budgets = máximo, budgetsMin = mínimo (opcional)
  const budgetMin = sum(evs.map(e => num(e.budgetsMin?.[pid])));
  // spent = lo que sale de tu bolsillo: lo comprado menos lo que pone la familia (nunca menos de 0).
  // Si la familia pone más de lo comprado, lo que sobra (famLeft) queda para sus próximos regalos.
  const famUsed = Math.min(family, boughtSum);
  return { gs, spent: boughtSum - famUsed, bought: boughtSum, family, famUsed, famLeft: family - famUsed, ms, ideas, others, budget, budgetMin };
}
const famLeftNote = st => st.famLeft ? `💶 te quedan ${eur(st.famLeft)} de la familia para sus regalos` : '';
const familyNote = st => st.family ? `<div class="muted small" style="margin-top:4px">${st.famUsed ? `🛍 Comprado ${eur(st.bought)} − 💶 familia ${eur(st.famUsed)}${st.ms.some(m => !isReceived(m)) ? ' (previsto)' : ''} = <b>tu parte ${eur(st.spent)}</b>` : ''}${st.famUsed && st.famLeft ? '<br>' : ''}${famLeftNote(st)}</div>` : '';

// Hasta el 100 %, verde; hasta un 10 % de más, naranja; más, rojo (versión 152)
const B_MARGEN = 0.10;
function bNivel(spent, max) { return !max || spent <= max + 0.005 ? '' : spent <= max * (1 + B_MARGEN) + 0.005 ? 'poco' : 'mucho'; }
const bTinta = (spent, max) => ({ poco: 'var(--orange-txt)', mucho: 'var(--red)' })[bNivel(spent, max)] || 'inherit';
// Degradado de la barra entera (versión 153): el oscuro está en el 100 % del presupuesto y se va destapando al gastar
function bFondo(spent, max) {
  const n = bNivel(spent, max), v = '#8fcba8 0%, #1f4d3a';
  if (n === 'poco') return `linear-gradient(90deg, ${v} 65%, var(--orange) 88%)`;
  if (n === 'mucho') return `linear-gradient(90deg, ${v} 45%, var(--orange) 68%, var(--red) 88%)`;
  const pct = Math.max(0.1, Math.min(100, spent / max * 100));
  return `linear-gradient(90deg, ${v} 100%) 0 0 / ${10000 / pct}% 100% no-repeat`;
}
// Con rango: aviso si aún no se llega al mínimo
const bFalta = (spent, min, max) => min && min < max && spent < min - 0.005 ? `<b class="b-falta">⚠️ faltan ${eur(min - spent)} para el mínimo</b>` : '';
// Barra de presupuesto: color = gastado (bFondo); rayado claro = lo que sumarían las ideas
function budgetBar(spent, budget, ideas = 0, min = 0) {
  if (!budget) return '';
  spent = Math.max(0, spent);
  const pct = Math.min(100, spent / budget * 100);
  const pctI = Math.min(100 - pct, ideas / budget * 100);
  return `<div class="bar"><i style="width:${pct}%;background:${bFondo(spent, budget)}"></i><i class="ideas" style="width:${pctI}%"></i>${min && min < budget ? `<b class="minmark" style="left:${min / budget * 100}%"></b>` : ''}</div>`;
}
// Presupuesto con rango (versión 105): «30–40 €» o «40 €»; y el estado: te pasas / te faltan para el mínimo / quedan
const bTxt = (min, max) => min && min < max ? `${eur(min).replace(/\s*€$/, '')}–${eur(max)}` : eur(max);
const bState = (spent, min, max) => bNivel(spent, max) ? `<b style="color:${bTinta(spent, max)}">te pasas ${eur(spent - max)}</b>`
  : bFalta(spent, min, max) || `quedan ${eur(max - spent)}`;
// «30-40» → { min: 30, max: 40 }; «40» → { min: 0, max: 40 }; vacío → null
function rangeIn(a, b) {
  a = num(String(a || '').replace(',', '.')); b = num(String(b || '').replace(',', '.'));
  if (!a && !b) return null;
  if (a && b) return { min: Math.min(a, b), max: Math.max(a, b) };
  return { min: 0, max: a || b };
}
const rangeField = (label, min, max, names = ['bmin', 'bmax']) => `<div class="field"><span>${label}</span><div class="range" style="display:flex;gap:8px;align-items:center">
  <span class="muted small">Desde</span><input name="${names[0]}" inputmode="decimal" value="${min ? esc(min) : ''}" placeholder="—" style="flex:1;min-width:0">
  <span class="muted small">hasta</span><input name="${names[1]}" inputmode="decimal" value="${max ? esc(max) : ''}" placeholder="€" style="flex:1;min-width:0"></div>
  <span class="muted small">Pon solo «hasta» si es un máximo.</span></div>`;

// ---------- Estado de la pantalla ----------
// personId: en la vista 'persona' es la persona; en la vista 'evento', el evento
const ui = { view: 'personas', personId: null, fStatus: [], fPlace: [], fEvent: [], cEvent: '', fPerson: [], hFin: [], hPerson: [], hYear: [], hTipo: [], hWho: [], search: '', showDiscarded: false };

function go(view, personId = null, push = true) {
  ui.view = view; ui.personId = personId;
  ui.hl = null;
  if (view === 'lista' && personId && personId !== 'me') takeListHighlights(personId);
  if (push) history.pushState({ view, personId }, '');
  render();
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', e => {
  const s = e.state || { view: 'personas' };
  ui.view = s.view; ui.personId = s.personId; ui.hl = null;
  if (ui.view === 'lista' && ui.personId && ui.personId !== 'me') takeListHighlights(ui.personId);
  render();
});

// ---------- Pintado ----------
function render() {
  const titles = { personas: 'A quién regalo', eventos: 'Eventos', regalos: 'Regalos', listas: 'Listas', cuentas: 'Cuentas y encargos', historial: '📜 Historial', ajustes: 'Ajustes' };
  const p = ui.view === 'persona' ? person(ui.personId) : null;
  const ev = ui.view === 'evento' ? eventOf(ui.personId) : null;
  if (ui.view === 'persona' && !p) ui.view = 'personas';
  if (ui.view === 'evento' && !ev) ui.view = 'eventos';
  // Vista 'lista': personId = 'me' (mi lista) o el id de una lista que me han compartido
  const lst = ui.view === 'lista' ? (ui.personId === 'me' ? 'me' : listInfo.lists?.[ui.personId]) : null;
  if (ui.view === 'lista' && !lst) ui.view = 'listas';
  const ss = ui.view === 'amigo' ? ssOf(ui.personId) : null;
  if (ui.view === 'amigo' && !ss) ui.view = 'eventos';
  $('#title').textContent = p ? p.name : ev ? evName(ev) : lst === 'me' ? '⭐ Mis deseos' : lst ? 'Lista de ' + (lst.owner_name || '¿?') : ss ? '🎅 ' + ss.name : titles[ui.view];
  $('#back').hidden = !p && !ev && !lst && !ss;
  $('#brand').hidden = !$('#back').hidden;   // logo pequeño en la barra (versión 106); en las fichas, la flecha de volver
  $('#fab').hidden = ui.view === 'ajustes' || ui.view === 'historial' || !!(lst && lst !== 'me') || !!ss;
  // Botón ＋ con una palabra según la pantalla (versión 102)
  const fabTxt = { personas: 'Persona', persona: 'Regalo', evento: 'Regalo', regalos: 'Regalo', listas: 'Deseo', lista: 'Deseo', cuentas: 'Dinero' }[ui.view] || (ui.view === 'eventos' ? (localStorage.evTab === 'amigo' ? 'Sorteo' : 'Evento') : 'Regalo');
  $('#fab').innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/></svg><span>${fabTxt}</span>`;
  $('#fab').setAttribute('aria-label', 'Añadir ' + fabTxt.toLowerCase());
  const tab = { persona: 'personas', evento: 'eventos', lista: 'listas', amigo: 'eventos' }[ui.view] || ui.view;
  document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === tab));
  const v = $('#view');
  if (ui.view === 'personas') v.innerHTML = movedCard() + noAccountCard() + alexaCard() + (people().length ? tipCard('personas') : '') + viewPersonas();
  else if (ui.view === 'persona') v.innerHTML = tipCard('persona') + viewPersona(p);
  else if (ui.view === 'eventos') { v.innerHTML = tipCard('eventos') + evTabs() + (localStorage.evTab === 'amigo' ? amigoSection() : viewEventos()); setTimeout(() => refreshAmigo(), 0); }
  else if (ui.view === 'amigo') { v.innerHTML = viewAmigo(ss); setTimeout(() => refreshAmigo(), 0); }
  else if (ui.view === 'evento') v.innerHTML = viewEvento(ev);
  else if (ui.view === 'regalos') { v.innerHTML = tipCard('regalos') + viewRegalos(); renderGiftList(); }
  else if (ui.view === 'listas') v.innerHTML = tipCard('listas') + viewListas();
  else if (ui.view === 'lista') { v.innerHTML = lst === 'me' ? viewMyList() : viewOtherList(lst); if (lst !== 'me') paintListHighlights(); }
  else if (ui.view === 'cuentas') v.innerHTML = tipCard('cuentas') + viewCuentas();
  else if (ui.view === 'ajustes') v.innerHTML = viewAjustes();
  else if (ui.view === 'historial') { v.innerHTML = viewHistorial(); bindHistorial(); }
  renderSyncDot();
  renderBell();
}

// Aviso grande en todas las pantallas (versión 154): la sesión se ha cerrado sola, o hace rato que no se puede subir nada.
// Sin internet no sale: eso se arregla solo al volver la conexión.
const sinSubir = () => db.sessionLost() || (navigator.onLine && db.syncState.errDesde && Date.now() - db.syncState.errDesde > 90000);
function renderCloudWarn() {
  let c = $('#cloudWarn');
  if (!c) { c = document.createElement('div'); c.id = 'cloudWarn'; c.setAttribute('role', 'alert'); $('#view').before(c); }
  c.hidden = !sinSubir();
  if (c.hidden) { c.innerHTML = ''; return; }
  const lost = db.sessionLost(), n = db.pendingCount();
  const html = `<b>⚠️ Tus cambios no se están guardando en la nube</b>
    <div class="small">${lost ? 'Se ha cerrado tu sesión.' : 'Algo falla al conectar.'} Los demás no ven lo que añades${n ? ` (tienes <b>${n} cambio${n === 1 ? '' : 's'} sin subir</b>)` : ''}, y tú no ves lo suyo.${lost ? ' Entra con tu cuenta de siempre y se subirá todo.' : ''}</div>
    ${lost ? (ui.view === 'ajustes' ? '' : '<div class="btn-row"><button class="btn small" data-act="volver-entrar">Entrar</button></div>')
      : '<div class="btn-row"><button class="btn small" data-act="sync-now">Volver a intentarlo</button></div>'}`;
  if (c.dataset.h !== html || !c.innerHTML) { c.innerHTML = html; c.dataset.h = html; }
}
// Al guardar un deseo: si no se está subiendo, decirlo claro
function toastLista(msg, ms) {
  if (sinSubir()) toast('⚠️ Guardado solo en este aparato: los demás aún no lo ven.' + (db.sessionLost() ? ' Entra con tu cuenta en ⚙️ Ajustes.' : ''), 7000);
  else if (db.getSession() && !navigator.onLine) toast('Guardado. Los demás lo verán cuando vuelva la conexión.', 4000);
  else toast(msg, ms);
}

function renderSyncDot() {
  renderCloudWarn();
  const d = $('#syncDot');
  d.className = 'sync-dot ' + ({ ok: 'ok', busy: 'busy', error: 'error' }[db.syncState.status] || '');
  d.title = db.syncState.status === 'error' ? db.syncState.message : 'Sincronización';
}

// Sin cuenta: aviso fijo arriba en Personas
// Mudanza (versión 80; desde la 82, a Firebase Hosting): la app vive ahora en Firebase. La copia de Cloudflare solo avisa de que se ha mudado.
const NEW_HOME = 'https://miregalario.web.app';
const movedCard = () => !['regalos-anuska.pages.dev', 'regalos-anuska.github.io'].includes(location.host) ? '' : NATIVE
  ? `<div class="card" style="border:2px solid var(--gold);background:#fffbea"><b>📦 La app se ha mudado de dirección.</b>
      <div class="small" style="margin:4px 0 8px">Actualiza la app para seguir recibiendo las novedades (no se pierde nada).</div>
      <div class="btn-row"><button class="btn small" data-act="apk-update">⬆️ Actualizar la app</button></div></div>`
  : `<div class="card" style="border:2px solid var(--gold);background:#fffbea"><b>📦 La app se ha mudado a ${NEW_HOME.replace('https://', '')}</b>
      <div class="small" style="margin:4px 0 8px">Ábrela en la dirección nueva y entra con tu cuenta: verás lo mismo.${db.getSession() ? '' : ' <b>Si usas la app sin cuenta, crea una antes aquí</b> (Ajustes) para no perder tus datos al cambiar.'}</div>
      <div class="btn-row"><a class="btn small" href="${NEW_HOME}/">Ir a la dirección nueva</a></div></div>`;
const noAccountCard = () => db.getSession() || db.sessionLost() ? '' : `<div class="card" style="border:2px solid var(--gold);background:#fffbea">
  <b>⚠️ Estás usando la app sin cuenta.</b>
  <div class="small" style="margin:4px 0 8px">Tus datos solo están en este aparato: si lo pierdes o se borran, se pierden. Y sin cuenta no puedes compartir regalos ni listas de deseos, ni organizar un amigo invisible.</div>
  <div class="btn-row"><button class="btn small" data-act="welcome">Crear cuenta o entrar</button></div></div>`;

// Primera vez que se abre la app (sin cuenta y sin datos): bienvenida
// ---------- Primeros pasos y ayudas (versión 89) ----------
// Pantallitas al abrir la app por primera vez (con «Saltar»); se pueden volver a ver en Ajustes.
const INTRO = [
  ['🎁', 'Mi Regalario', 'Para organizar tus regalos de todo el año: cumpleaños, Navidad, Reyes, aniversarios… lo que sea.'],
  ['👪', 'Apunta a quién regalas', 'Cada persona tiene su ficha con sus ideas, sus regalos y lo que llevas gastado en ella.'],
  ['💡', 'Guarda ideas y lo que compras', 'Apunta una idea en cuanto la veas (con foto o enlace) y luego márcala: pedido, en casa, envuelto, entregado.'],
  ['💶', 'Controla lo que gastas', 'Pon un presupuesto por persona y por fecha, y la app te dice cuánto llevas y cuánto te queda.'],
  ['✨', 'Y cuando lo necesites', '⭐ Listas de deseos para compartir · 🤝 Regalos a medias · 🎅 Amigo invisible.<br><br>No hace falta usarlo todo: empieza por apuntar a una persona.'],
];
function introSheet(then) {
  localStorage.introSeen = '1';
  const d = document.createElement('dialog');
  d.className = 'mini-dialog intro';
  let i = 0;
  const paint = () => {
    const [ico, t, txt] = INTRO[i], last = i === INTRO.length - 1;
    d.innerHTML = `<div class="intro-ico">${ico}</div><h2>${t}</h2><p>${txt}</p>
      <div class="intro-dots">${INTRO.map((_, k) => `<span class="${k === i ? 'on' : ''}"></span>`).join('')}</div>
      <div class="btn-row">${i ? '<button type="button" class="btn secondary" data-k="-1">← Atrás</button>' : '<button type="button" class="btn secondary" data-x>Saltar</button>'}
        <button type="button" class="btn" ${last ? 'data-x' : 'data-k="1"'}>${last ? '¡Empezar!' : 'Siguiente →'}</button></div>`;
  };
  d.addEventListener('click', e => {
    const k = e.target.closest('[data-k]'); if (k) { i = Math.max(0, Math.min(INTRO.length - 1, i + +k.dataset.k)); paint(); }
    if (e.target.closest('[data-x]')) d.close();
  });
  // Pasar con el dedo
  let x0 = null;
  d.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  d.addEventListener('touchend', e => {
    if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 50) { i = Math.max(0, Math.min(INTRO.length - 1, i + (dx < 0 ? 1 : -1))); paint(); }
  });
  d.addEventListener('close', () => { d.remove(); then?.(); });
  paint(); document.body.append(d); d.showModal();
}
// Tarjetitas de ayuda: una por apartado, hasta que se cierran con la ✕ (localStorage.tipsDone, por aparato)
const TIPS = {
  personas: '👪 Aquí apuntas a las <b>personas a las que regalas</b> (familia, amigos…). Toca una para ver sus ideas, sus regalos y lo que llevas gastado.',
  persona: '🎁 Esta es su ficha: sus regalos (de 💡 idea a ✅ entregado) y lo que llevas gastado. Pulsa <b>+</b> para apuntarle un regalo o una idea.',
  eventos: '📅 Las <b>fechas en las que regalas</b>: un cumpleaños, Navidad, Reyes… En cada una eliges a quién regalas y cuánto quieres gastar. Aquí también se organiza el <b>amigo invisible</b>.',
  regalos: '🎁 <b>Todos tus regalos</b> juntos. Toca la etiqueta del estado (💡 Idea, 📦 Pedido…) para pasarlo al siguiente paso.',
  listas: '⭐ <b>Tu lista de deseos</b> (lo que te gustaría que te regalaran, para compartirla) y las listas que te comparten. 🕵️ Las <b>pistas</b> son lo que vas recogiendo tú de cada persona.',
  cuentas: '💶 Cuánto llevas gastado, el <b>dinero que te da la familia</b> para regalos y, en los regalos a medias, quién debe a quién.',
};
const tipsDone = () => JSON.parse(localStorage.tipsDone || '[]');
const tipCard = k => TIPS[k] && !tipsDone().includes(k)
  ? `<div class="card tip small"><button type="button" class="tip-x" data-act="tip-close" data-id="${k}" aria-label="Cerrar">✕</button>${TIPS[k]}</div>` : '';

function welcomeSheet() {
  localStorage.welcomed = '1';
  openSheet({
    title: '👋 Bienvenida a Mi Regalario', cancelLabel: 'Cerrar',
    body: `<p style="margin-top:0">Para apuntar los regalos de Navidad, Reyes y cumpleaños, con listas de deseos, presupuesto y amigo invisible.</p>
      <p><b>Lo primero, crea tu cuenta</b> (es gratis). Con ella tus datos se guardan en la nube, los ves también en el ordenador y puedes compartir con la familia.</p>
      <div class="btn-row"><button type="button" class="btn" id="wcAccount">✉️ Crear cuenta con mi correo</button></div>
      <div class="btn-row"><button type="button" class="btn secondary" id="wcGoogle"><b style="color:#4285f4">G</b> Entrar con Google</button></div>
      <div class="btn-row"><button type="button" class="btn secondary" id="wcLogin">Ya tengo cuenta: entrar</button></div>
      <div style="text-align:center;margin-top:8px"><button type="button" class="link" id="wcSkip">Seguir sin cuenta (solo en este aparato)</button></div>
      <p class="muted small">Puedes crearla o entrar cuando quieras en ⚙️ Ajustes. ¿Dudas? En Ajustes → «Guía y app» está la guía rápida.</p>`,
    onOpen: f => {
      const toLogin = () => { closeSheet(); go('ajustes'); setTimeout(() => $('#loginForm')?.email?.focus(), 300); };
      f.querySelector('#wcAccount').onclick = () => { toLogin(); toast('Escribe tu correo y una contraseña (mínimo 8) y pulsa «Crear cuenta»', 6000); };
      f.querySelector('#wcLogin').onclick = toLogin;
      f.querySelector('#wcGoogle').onclick = () => { closeSheet(); go('ajustes'); setTimeout(() => document.querySelector('[data-act="login-google"]')?.click(), 200); };
      f.querySelector('#wcSkip').onclick = closeSheet;
    },
  });
}

// ---------- 🎂 Cumpleaños (versión 90) ----------
// person.bday = { d, m, y? } (y opcional: para decir cuántos cumple). Aviso en la campanita X días antes
// (localStorage.bdayLead, por defecto 21; 0 = no avisar) si esa persona no tiene ya su evento de cumpleaños ese día.
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const bdayLead = () => localStorage.bdayLead === undefined ? 21 : +localStorage.bdayLead;
const isoOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Próximo cumpleaños (hoy incluido). El 29 de febrero, en años normales, se celebra el 28.
function nextBday(p) {
  const b = p?.bday; if (!b?.d || !b?.m) return null;
  const t = new Date(); t.setHours(12, 0, 0, 0);
  for (const y of [t.getFullYear(), t.getFullYear() + 1]) {
    let d = new Date(y, b.m - 1, b.d, 12);
    if (d.getMonth() !== b.m - 1) d = new Date(y, b.m - 1, 28, 12);
    if (d >= t) return { date: d, iso: isoOf(d), days: Math.round((d - t) / 864e5), age: b.y ? y - b.y : null };
  }
  return null;
}
const bdayTxt = p => p?.bday?.d && p?.bday?.m ? `${p.bday.d} ${MESES[p.bday.m - 1].slice(0, 3)}` : '';
const whenTxt = n => n === 0 ? '¡hoy!' : n === 1 ? 'mañana' : n < 14 ? `dentro de ${n} días` : `dentro de ${Math.round(n / 7)} semanas`;
// ¿Tiene ya su evento de cumpleaños? Solo cuenta un evento de cumpleaños (dibujo 🎂 o «cumple» en el nombre) con esa persona
// y en ese mismo día: otro evento el mismo día (p. ej. Navidad) es aparte (versión 91).
// Los creados con «Crear evento» llevan la marca bdayOf (versión 92): se reconocen aunque se cambie el nombre, el dibujo
// o la fecha (si se mueve la celebración, hasta un mes).
const isBdayEv = e => e.icon === '🎂' || /cumple/i.test(e.name || '');
const bdayEvent = (p, iso) => events().find(e => e.date && (e.bdayOf === p.id
  ? Math.abs(Date.parse(e.date) - Date.parse(iso)) <= 30 * 864e5
  : inEvent(e, p.id) && e.date === iso && isBdayEv(e)));
const upcomingBdays = days => people().map(p => [p, nextBday(p)]).filter(([, n]) => n && n.days <= days).sort((a, b) => a[1].days - b[1].days);
function bdayEventForm(p) {
  const n = nextBday(p); if (!n) return;
  eventForm({ name: `Cumpleaños de ${p.name}`, date: n.iso, icon: '🎂', people: [p.id], budgets: {}, bdayOf: p.id });
}
async function checkBirthdays() {
  const lead = bdayLead(); if (!lead) return;
  let added = 0;
  for (const [p, n] of upcomingBdays(lead)) {
    if (bdayEvent(p, n.iso)) continue;
    const text = `🎂 El ${n.date.getDate()} de ${MESES[n.date.getMonth()]} es el cumpleaños de ${p.name}${n.age ? ` (cumple ${n.age})` : ''}, ${whenTxt(n.days)}. ¿Creas un evento para regalarle?`;
    if (await addNotice(`bday:${p.id}:${n.date.getFullYear()}`, { src: 'bday', personId: p.id, text })) added++;
  }
  if (added && !upcomingBdays(lead).every(([, n]) => n.days === 0)) { toast(`🎂 ${added === 1 ? 'Se acerca un cumpleaños' : 'Se acercan ' + added + ' cumpleaños'}: míralo en los avisos 🔔`, 4500); }
  if (added) renderBell();
}
// 🎉 Hoy es su cumpleaños (versión 96): al abrir la app, una tarjeta grande con confeti, una vez al día por persona y aparato
// (desde la 101, localStorage.bdayParty = «fecha:id,id» de quién ya salió hoy; si se añade otra persona que cumple hoy, sale la suya).
// Espera a que no haya otra ventana abierta (novedades, bienvenida…).
function bdayParty(tries = 0) {
  const today = todayISO(), [day, ids = ''] = (localStorage.bdayParty || '').split(':');
  const seen = day === today ? ids.split(',') : [];
  const hoy = people().filter(p => nextBday(p)?.days === 0 && !seen.includes(p.id));
  if (!hoy.length) return;
  if ((sheet.open || document.querySelector('dialog[open]')) && tries < 40) return setTimeout(() => bdayParty(tries + 1), 1500);
  localStorage.bdayParty = today + ':' + [...seen, ...hoy.map(p => p.id)].join(',');
  const d = new Date(), fecha = `${d.getDate()} de ${MESES[d.getMonth()]}`;
  const dlg = document.createElement('dialog');
  dlg.className = 'bday-party';
  dlg.innerHTML = `<canvas></canvas><div class="bp-card">
    <div class="bp-cake">🎂</div>
    <h2>¡Hoy es ${hoy.length === 1 ? 'el cumpleaños de' : 'el cumpleaños de…'}</h2>
    ${hoy.map(p => { const n = nextBday(p); return `<div class="bp-person" data-p="${p.id}">${avatar(p, 'huge')}
      <div class="bp-name">${esc(p.name)}!</div><div class="bp-date">${fecha}${n.age ? ` · cumple ${n.age} años` : ''}</div></div>`; }).join('')}
    <div class="btn-row" style="justify-content:center">${hoy.length === 1 ? `<button type="button" class="btn" data-go="${hoy[0].id}">🎁 Ver su ficha</button>` : ''}<button type="button" class="btn secondary" data-x>Cerrar</button></div></div>`;
  document.body.append(dlg);
  const cv = dlg.querySelector('canvas'), cx = cv.getContext('2d');
  const W = () => (cv.width = innerWidth), H = () => (cv.height = innerHeight); W(); H();
  const cols = ['#e0435a', '#f2b01e', '#2f6b52', '#4aa3df', '#a35bd6', '#ff8a3d'];
  const bits = Array.from({ length: 160 }, () => ({ x: Math.random() * cv.width, y: -Math.random() * cv.height, w: 6 + Math.random() * 6, h: 8 + Math.random() * 8,
    vy: 1.6 + Math.random() * 2.6, vx: -1 + Math.random() * 2, r: Math.random() * 6, vr: -0.15 + Math.random() * 0.3, c: cols[Math.floor(Math.random() * cols.length)] }));
  let run = true; const t0 = Date.now();
  const frame = () => {
    if (!run) return;
    cx.clearRect(0, 0, cv.width, cv.height);
    const fresh = Date.now() - t0 < 6000;   // 6 s cayendo; luego se acaban los que quedan
    let alive = 0;
    for (const b of bits) {
      b.y += b.vy; b.x += b.vx + Math.sin((b.y + b.r * 40) / 40) * 0.6; b.r += b.vr;
      if (b.y > cv.height + 20) { if (!fresh) continue; b.y = -20; b.x = Math.random() * cv.width; }
      alive++;
      cx.save(); cx.translate(b.x, b.y); cx.rotate(b.r); cx.fillStyle = b.c; cx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h * Math.abs(Math.cos(b.r))); cx.restore();
    }
    if (alive) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const close = () => { run = false; dlg.close(); };
  dlg.querySelector('[data-x]').onclick = close;
  dlg.querySelector('[data-go]')?.addEventListener('click', e => { const id = e.target.dataset.go; close(); go('persona', id); });
  dlg.querySelectorAll('.bp-person').forEach(el => el.addEventListener('click', () => { close(); go('persona', el.dataset.p); }));
  dlg.addEventListener('close', () => { run = false; dlg.remove(); });
  dlg.showModal();
}
function bdaySection() {
  const list = upcomingBdays(60); if (!list.length) return '';
  return `<h2>🎂 Próximos cumpleaños</h2>${list.map(([p, n]) => {
    const ev = bdayEvent(p, n.iso);
    return `<div class="card row" style="padding:8px 10px">${avatar(p)}
      <div class="grow"><div class="title small">${esc(p.name)}${n.age ? ` <span class="muted">· cumple ${n.age}</span>` : ''}</div><div class="muted small">${n.date.getDate()} de ${MESES[n.date.getMonth()]} · ${whenTxt(n.days)}</div></div>
      ${ev ? `<button class="btn small secondary" data-act="open-event" data-id="${ev.id}">${ev.icon || '📅'} Ver evento</button>` : `<button class="btn small" data-act="bday-event" data-id="${p.id}">＋ Crear evento</button>`}</div>`;
  }).join('')}`;
}

function viewPersonas() {
  const ps = people();
  const contactsBtn = `<button class="btn secondary" data-act="import-contacts">📇 Añadir desde contactos</button>`;
  if (!ps.length) return `<div class="empty"><b>🎁</b>¿A quién vas a regalar?<br>Apunta a las personas a las que les haces regalos: por su cumpleaños, en Navidad o cuando sea.<br><span class="small">(No hace falta que tengan la app: es solo tu lista.)</span>
    <div class="btn-row" style="justify-content:center"><button class="btn" data-act="new-person">Añadir persona</button>${contactsBtn}</div></div>`;
  const stats = ps.map(p => [p, personStats(p.id)]);
  const evSt = soonEvents().map(eventStats);
  const totalBudget = sum(evSt.map(e => e.budget));
  const totalSpent = sum(stats.map(([, st]) => st.spent)) + sum(evSt.map(e => e.looseSpent));
  const totalIdeas = sum(stats.map(([, st]) => st.ideas));
  const totalFamily = sum(stats.map(([, st]) => st.family));
  const act = activeEvents();
  // Ordenar y buscar (versión 93): A-Z, por el evento más próximo o por el próximo cumpleaños (localStorage.peopleSort)
  const mode = localStorage.peopleSort || 'az', today = todayISO();
  const nextEv = p => act.filter(e => inEvent(e, p.id) && e.date && e.date >= today).map(e => e.date).sort()[0] || '9999';
  const nextBd = p => nextBday(p)?.days ?? 1e6;
  if (mode === 'event') stats.sort((a, b) => nextEv(a[0]).localeCompare(nextEv(b[0])) || a[0].name.localeCompare(b[0].name, 'es'));
  if (mode === 'bday') stats.sort((a, b) => nextBd(a[0]) - nextBd(b[0]) || a[0].name.localeCompare(b[0].name, 'es'));
  const sortBtn = (k, t) => `<button class="chip ${mode === k ? 'on' : ''}" data-act="people-sort" data-v="${k}">${t}</button>`;
  // Arriba: buscar (más de 6) y «📇 Contactos» en la misma línea (versión 94), y los botones de ordenar (más de 3)
  const tools = `<div style="margin:0 0 10px">
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
      ${ps.length > 6 ? `<input id="pSearch" type="search" placeholder="🔍 Buscar persona…" value="${esc(ui.pSearch || '')}" autocomplete="off" style="flex:1;min-width:0;padding:10px 12px;border:1px solid var(--line);border-radius:12px;font-size:1rem;background:#fff">` : '<span style="flex:1"></span>'}
      <button class="btn secondary small" data-act="import-contacts" style="flex:none">📇 Contactos</button></div>
    ${ps.length > 3 ? `<div class="chips" style="flex-wrap:wrap"><span class="muted small" style="align-self:center">↕ Ordenar:</span>${sortBtn('az', 'A-Z')}${sortBtn('event', '📅 Próximo evento')}${sortBtn('bday', '🎂 Próximo cumpleaños')}</div>` : ''}</div>`;
  const q = normText(ui.pSearch || '');
  // 📦 Pedidos que estoy esperando (versión 122): solo sale si hay alguno
  const ped = gifts().filter(g => g.status === 'pedido'), sinT = ped.filter(g => !g.track && !g.entrega?.d).length, hoyE = entregasHoy();
  const fl = faltan(), flP = new Set(fl.flatMap(x => x.pids)).size, flE = fl.filter(x => x.sinGente).length;
  return `
  ${eventosPorConfirmar().map(e => { const k = porConfirmar(e).length; return `<button type="button" class="ped-line" data-act="confirmar" data-id="${e.id}">${e.icon || '📅'} ¿Cómo fue ${esc(e.name)}? <b>${k} ${k === 1 ? 'regalo' : 'regalos'} por confirmar</b><span class="ped-go">›</span></button>`; }).join('')}
  ${hoyE.map(g => `<button type="button" class="ped-line entrega-hoy" data-act="edit-gift" data-id="${g.id}">${entregaTxt(g, true)}<span class="ped-go">›</span></button>`).join('')}
  ${ped.length ? `<button type="button" class="ped-line" data-act="pedidos">📦 Esperas <b>${ped.length} ${ped.length === 1 ? 'pedido' : 'pedidos'}</b>${sinT ? ` <span class="muted small">· ${sinT} sin seguimiento</span>` : ''}<span class="ped-go">›</span></button>` : ''}
  ${fl.length ? `<button type="button" class="ped-line" data-act="faltan">🤔 Te falta pensar algo para <b>${[flP ? `${flP} ${flP === 1 ? 'persona' : 'personas'}` : '', flE ? `${flE} ${flE === 1 ? 'evento' : 'eventos'}` : ''].filter(Boolean).join(' y ')}</b><span class="ped-go">›</span></button>` : ''}
  <div class="stats" style="margin-bottom:4px">
    <div class="stat"><span class="muted">Presupuesto</span><b>${eur(totalBudget)}</b></div>
    <div class="stat"><span class="muted">${totalFamily ? 'Tu parte' : 'Gastado (tuyo)'}</span><b style="color:${bTinta(totalSpent, totalBudget)}">${eur(totalSpent)}</b>
      ${totalIdeas ? `<span class="muted small">+ ${eur(totalIdeas)} en ideas</span>` : ''}</div>
  </div>
  <p class="muted small" style="margin:0 4px 10px">${soonEvents().length ? 'Cuentan los próximos eventos: ' + soonEvents().map(e => esc(evName(e))).join(', ') + '.' : 'No hay eventos en los próximos meses.'}</p>
  ${tools}
  <div class="card muted small" id="pNone" ${q && !ps.some(p => normText(p.name).includes(q)) ? '' : 'hidden'}>Nadie se llama así en tu lista.</div>
  ${stats.map(([p, st]) => {
    const { gs, spent, ideas, family, budget } = st;
    const evs = act.filter(e => inEvent(e, p.id));
    const pend = gs.filter(g => g.status !== 'envuelto' && g.status !== 'entregado').length;
    const nb = nextBday(p), cumpleHoy = nb?.days === 0;   // 🎉 Todo el día de su cumpleaños, con confeti (versión 115)
    return `<div class="card row clickable${cumpleHoy ? ' bday-today' : ''}" data-act="open-person" data-id="${p.id}" data-name="${esc(normText(p.name))}" ${q && !normText(p.name).includes(q) ? 'hidden' : ''}>
      ${avatar(p)}
      <div class="grow">
        <div class="title">${esc(p.name)}${!cumpleHoy && bdayTxt(p) ? ` <span class="chip" style="font-size:.72rem;padding:1px 7px;vertical-align:middle">🎂 ${bdayTxt(p)}</span>` : ''}</div>
        ${cumpleHoy ? `<div><span class="chip bday-chip">🎉 ¡Hoy cumple${nb.age ? ' ' + nb.age : ''}!</span></div>` : ''}
        <div class="muted small">${gs.length} regalo${gs.length === 1 ? '' : 's'}${evs.length ? ' · ' + evs.map(e => `${e.icon || '📅'}${gs.filter(g => g.eventId === e.id).length}`).join(' ') : ''}${pend ? ` · ${pend} sin envolver` : ''}</div>
        <div class="muted small">${eur(spent)}${budget ? ` de ${bTxt(st.budgetMin, budget)}` : ''}${bFalta(spent, st.budgetMin, budget) ? ` · ${bFalta(spent, st.budgetMin, budget)}` : ''}${family ? ` · 💶 ${eur(family)} de la familia${st.famLeft ? ` (te quedan ${eur(st.famLeft)})` : ''}` : ''}${ideas ? ` · 💡 ${eur(ideas)} en ideas` : ''}${(() => { const k = wishesOf(p.id).filter(w => w.status === 'pending').length; return k ? ` · 🕵️ ${k} pista${k === 1 ? '' : 's'} por revisar` : ''; })()}</div>
        ${budgetBar(spent, budget, ideas, st.budgetMin)}
      </div>
    </div>`;
  }).join('')}
  <div class="btn-row">${contactsBtn}</div>`;
}

// Corazones del deseo de su lista del que sale el regalo (versión 86): se leen del deseo, así se ven los cambios al momento
const wishHearts = g => { const w = g.fromWish && db.items.get(g.fromWish.wishId); return w && !w.deleted && +w.stars ? '♥︎'.repeat(+w.stars) : ''; };
// 🤔 Lo que falta por pensar (versión 124): en cada evento próximo, las personas sin ningún regalo (ni idea) para él;
// y los eventos marcados «sin destinatario» (`sinDest`: p. ej. un juego navideño) que no tienen ningún regalo. El más cercano primero.
function faltan() {
  return soonEvents().map(e => {
    const gs = gifts().filter(g => g.eventId === e.id), gente = (e.people || []).filter(person);
    if (e.sinDest) return { e, pids: [], sinGente: !gs.length };   // marcado al crearlo: regalos sin destinatario (p. ej. un juego navideño)
    return { e, pids: gente.filter(pid => !gs.some(g => isFor(g, pid))) };
  }).filter(x => x.pids.length || x.sinGente).sort((a, b) => (a.e.date || '9999').localeCompare(b.e.date || '9999'));
}
function faltanVentana() {
  const fl = faltan(); if (!fl.length) return toast('¡Ya tienes algo pensado para todos! 🎉');
  openSheet({
    title: '🤔 Te falta pensar algo', cancelLabel: 'Cerrar',
    body: `<p class="muted small" style="margin-top:0">Aún no hay ningún regalo (ni una idea). Toca uno para apuntarlo.</p>
      ${fl.map(({ e, pids, sinGente }) => `<h3 class="falta-h">${esc(evName(e))} <span class="muted small">${[e.date ? fmtDate(e.date) : '', daysTo(e)].filter(Boolean).join(' · ')}</span></h3>
        <div class="chips wrap">${sinGente ? `<button type="button" class="chip falta" data-act="falta-add" data-event="${e.id}" data-person="">🎁 Falta el regalo</button>`
          : pids.map(pid => `<button type="button" class="chip falta" data-act="falta-add" data-event="${e.id}" data-person="${pid}">＋ ${esc(person(pid).name)}</button>`).join('')}</div>`).join('')}
      <p class="muted small" style="margin-top:16px">Si a alguien no le vas a regalar en un evento, quítala de ese evento y dejará de salir aquí.</p>`,
  });
}

// Pedido y el evento está cerca → aviso: sin seguimiento (quizá sin enviar), 15 días antes; con seguimiento (ya enviado), 7 días antes (versión 123)
// Regalo a medias que pagó otra persona y aún sin enlace → a quién preguntar (versión 123). Si lo pega ella, se ve aquí también.
const preguntale = g => g.groupId && g.payer && g.payer !== db.userId() ? `<span class="chip" title="Lo compró ella: pregúntale cómo va el envío o que pegue el enlace">🙋 Pregúntale a ${esc(memberName(g.groupId, g.payer))}</span>` : '';
function pedTarde(g) {
  const e = eventOf(g.eventId); if (!e?.date || isPast(e)) return '';
  if (g.entrega?.d && !g.track) return g.entrega.d > e.date ? `<span class="chip ped-tarde" title="La fecha acordada es después del evento">⚠️ ${g.entrega.t === 'tienda' ? 'Lo recoges' : 'Llega'} después de ${esc(evName(e))}</span>` : '';
  const d = Math.round((new Date(e.date + 'T12:00') - new Date(todayISO() + 'T12:00')) / 864e5);
  return d <= (g.track ? 7 : 15) ? `<span class="chip ped-tarde" title="${g.track ? 'Mira en el seguimiento si llegará a tiempo' : 'Si aún no lo han enviado, puede que no llegue a tiempo'}">⚠️ ${d > 1 ? `El evento es en ${d} días` : d === 1 ? 'El evento es mañana' : '¡El evento es hoy!'}</span>` : '';
}
function giftRow(g, showPerson = true, showEvent = true) {
  const st = statusOf(g.status);
  const p = person(g.personId);
  const bits = [];
  if (showPerson) bits.push(forPids(g).some(person) ? esc(forNames(g)) : '<i>sin persona</i>');
  if (showEvent) bits.push(esc(evName(eventOf(g.eventId))));
  if (hasPrice(g)) bits.push(priceTxt(g) + (g.groupId && nMembers(g.groupId) > 1 ? ` (tu parte ${eur(myCost(g))})` : ''));
  return `<div class="card row clickable" data-act="edit-gift" data-id="${g.id}"${bought(g) ? ` data-share="${g.id}"` : ''}>
    ${g.photo ? `<img class="thumb" src="${g.photo}" alt="">` : `<div class="thumb">🎁</div>`}
    <div class="grow">
      <div class="title">${esc(g.title)}</div>
      <div class="muted small">${bits.join(' · ')}</div>
      <div class="chips wrap" style="padding:5px 0 0">
        <button class="chip st-${st[0]}" data-act="cycle" data-id="${g.id}" title="Pulsa para pasar al siguiente estado">${st[2]} ${st[1]}</button>
        ${g.groupId ? `<span class="chip giver">🤝 ${bought(g) && boteOf(g) ? '💰 del bote' : bought(g) && g.payer ? 'pagó ' + esc(memberName(g.groupId, g.payer)) : 'compartido'}</span>` : isMine(g) ? '' : `<span class="chip giver">de ${esc(giverName(g))}${g.reimbursed ? ' ✔' : ''}</span>`}
        ${g.status === 'pedido' ? (g.track ? `<button type="button" class="chip track" data-act="track-go" data-id="${g.id}" title="Abrir el seguimiento más reciente del envío">🚚 Ver seguimiento${g.trackOld?.length ? ` <small>·${g.trackOld.length + 1}</small>` : ''}</button><button type="button" class="chip" data-act="track" data-id="${g.id}" title="Ver todos los enlaces, añadir otro o quitarlos">✏️</button>${pedTarde(g)}`
          : g.entrega?.d ? `${entregaChip(g)}${pedTarde(g)}`
          : `<button type="button" class="chip" data-act="track" data-id="${g.id}" title="Pegar el enlace de seguimiento del envío">＋ 🚚 Seguimiento</button><button type="button" class="chip" data-act="entrega" data-id="${g.id}" title="Sin seguimiento: te lo traen o lo recoges un día acordado">＋ 📅 Entrega acordada</button>${preguntale(g)}${pedTarde(g)}`) : ''}
        ${g.luego && g.status !== 'entregado' && !g.final ? '<span class="chip" title="Me dijiste que aún no se lo habías dado">⏳ Aún sin dar</span>' : ''}
        ${g.final === 'nodado' ? '<span class="chip" title="No se llegó a dar (lo devolviste o ya no está)">🗑 No se dio</span>' : ''}
        ${g.eraPara ? `<span class="chip" title="No se dio en ese evento">↪ Era para ${esc(g.eraPara.n)}${g.eraPara.d ? ' ' + g.eraPara.d.slice(0, 4) : ''}${g.eraPara.p && g.eraPara.p !== g.personId && person(g.eraPara.p) ? ' de ' + esc(person(g.eraPara.p).name) : ''}</span>` : ''}
        ${guardChip(g)}
        ${!isIdea(g) && !hasPrice(g) ? `<button type="button" class="chip falta-precio" data-act="poner-precio" data-id="${g.id}" title="Poner el precio al que lo compraste">💶 Falta el precio</button>` : ''}
        ${hasShop(g) ? `<button type="button" class="chip shop-chip" data-act="map" data-id="${g.id}" title="Ver en Google Maps"><span class="shop-n">${shopTxt(g)}</span>${(g.shop || '').trim() ? ' ' + mapTag : ''}</button>` : ''}
        ${g.links?.length ? `<span class="chip">🔗 ${g.links.length}</span>` : ''}
        ${shareN(g) > 1 && !showPerson ? `<span class="chip" title="Regalo para varias personas: el precio se reparte">👫 Para ${esc(forNames(g))}</span>` : ''}
        ${g.fromWish?.gone && !dadoYa(g) ? '<span class="chip" title="Ya no está en la lista de deseos de donde lo sacaste">⚠️ ya no está en su lista</span>' : ''}
        ${g.fromWish && (!g.fromWish.gone || dadoYa(g)) ? `<span class="chip" title="${dadoYa(g) ? 'Lo sacaste de' : 'Está en'} su lista de deseos${wishHearts(g) ? ' (cuánto lo desea)' : ''}">⭐ De su lista${wishHearts(g) ? ` <span class="hearts">${wishHearts(g)}</span>` : ''}</span>` : ''}
      </div>
    </div>
  </div>`;
}

// ---------- Pistas (antes «Lista de deseos» de cada persona; desde la versión 85 se llaman Pistas) ----------
// Lo que voy recogiendo yo (WhatsApp, enlaces); solo lo veo yo. No confundir con la lista de deseos que comparte la persona.
// Estado real: si el regalo al que se pasó ya no existe, cuenta como pasado solo si hay otro regalo igual (mismo enlace o nombre) para esa persona; si no, vuelve a «por revisar».
const wishSt = w => {
  if (w.status !== 'gift' || !w.giftId) return w.status;
  const g = db.items.get(w.giftId); if (g && !g.deleted) return 'gift';
  return findDuplicate({ personId: w.personId, title: w.title || '', links: w.url ? [w.url] : [] }) ? 'gift' : 'pending';
};
// Cada deseo: { kind:'wish', personId, url, image, title, price, note, status:'pending'|'gift'|'discarded' }
const wishesOf = pid => db.list('wish').filter(w => w.personId === pid)
  .sort((a, b) => (b.date || b.created_at || '').localeCompare(a.date || a.created_at || ''));
const wishLabel = w => w.title || (w.url ? shortLink(w.url) : 'Foto' + (w.date ? ' del ' + fmtDate(w.date) : ''));

function wishRow(w) {
  const icon = w.url ? '🔗' : '🖼️';
  return `<div class="card row clickable" data-act="open-wish" data-id="${w.id}" style="padding:8px 10px">
    ${w.image ? `<img class="thumb" src="${w.image}" alt="">` : `<div class="thumb">${icon}</div>`}
    <div class="grow">
      <div class="title small">${esc(wishLabel(w))}</div>
      ${w.title && w.url ? `<div class="muted small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(shortLink(w.url))}</div>` : ''}
      ${w.note ? `<div class="muted small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">💬 ${esc(w.note)}</div>` : ''}
      ${hasPrice(w) ? `<div class="muted small">${priceTxt(w)}</div>` : ''}
    </div>
    ${w.status === 'discarded'
      ? `<div style="display:flex;flex-direction:column;gap:6px">
          <button class="btn small secondary" data-act="wish-restore" data-id="${w.id}">Recuperar</button>
          <button class="btn small danger" data-act="wish-delete" data-id="${w.id}">🗑 Borrar</button></div>`
      : `<div style="display:flex;flex-direction:column;gap:6px">
          <button class="btn small" data-act="wish-gift" data-id="${w.id}" title="Es un regalo">🎁</button>
          <button class="btn small danger" data-act="wish-discard" data-id="${w.id}" title="Descartar">✕</button></div>`}
  </div>`;
}

function wishSection(p) {
  const ws = wishesOf(p.id);
  if (!ws.length) return `<h2 id="wishes">🕵️ Pistas sobre ${esc(p.name)}</h2>
    <div class="card muted small">Lo que vas pillando que le gustaría (solo lo ves tú). Desde WhatsApp, comparte con <b>Mi Regalario</b> un chat exportado, una foto o un enlace y elige <b>🕵️ Añadir a sus pistas</b>. O copia varios mensajes en WhatsApp y pégalos aquí:</div>
    <button class="btn secondary small" data-act="paste-chat" data-id="${p.id}" style="margin-bottom:8px">📋 Pegar mensajes de WhatsApp</button>
    <button class="btn secondary small" data-act="chat-file" data-id="${p.id}" style="margin-bottom:8px">📂 Abrir chat exportado</button>`;
  const pend = ws.filter(w => wishSt(w) === 'pending'), gift = ws.filter(w => wishSt(w) === 'gift'), disc = ws.filter(w => w.status === 'discarded');
  const resumen = `${pend.length} por revisar · ${gift.length} pasada${gift.length === 1 ? '' : 's'} a regalo · ${disc.length} descartada${disc.length === 1 ? '' : 's'}`;
  // Sin nada por revisar: una sola tarjeta pequeña, para que no parezca otra lista igual de importante
  if (!pend.length && !ui.showDiscarded) return `<h2 id="wishes">🕵️ Pistas sobre ${esc(p.name)}</h2>
    <div class="card small"><div class="muted">Lo que vas pillando que le gustaría (solo lo ves tú). Nada por revisar 👍<br>${resumen}</div>
      <div class="btn-row"><button class="btn secondary small" data-act="paste-chat" data-id="${p.id}">📋 Pegar mensajes de WhatsApp</button>
    <button class="btn secondary small" data-act="chat-file" data-id="${p.id}">📂 Abrir chat exportado</button>${disc.length ? `<button class="btn secondary small" data-act="toggle-discarded">Ver descartadas (${disc.length})</button>` : ''}</div></div>`;
  return `<h2 id="wishes">🕵️ Pistas sobre ${esc(p.name)}</h2>
    <div class="muted small" style="margin:-4px 4px 8px">Lo que vas pillando que le gustaría (solo lo ves tú) · ${resumen}</div>
    <button class="btn secondary small" data-act="paste-chat" data-id="${p.id}" style="margin-bottom:8px">📋 Pegar mensajes de WhatsApp</button>
    <button class="btn secondary small" data-act="chat-file" data-id="${p.id}" style="margin-bottom:8px">📂 Abrir chat exportado</button>
    ${(() => { const k = pend.filter(w => w.url && !w.image).length;
      return CAN_READ && k ? `<button class="btn secondary small" data-act="wish-retry-all" data-id="${p.id}" style="margin-bottom:8px">🔄 ${k === 1 ? 'Buscar la foto que falta' : `Buscar las ${k} fotos que faltan`}</button>` : ''; })()}
    ${pend.length ? pend.map(wishRow).join('') : `<div class="card muted small">No queda nada por revisar 👍</div>`}
    ${disc.length ? `<button class="btn secondary small" data-act="toggle-discarded" style="margin-bottom:8px">${ui.showDiscarded ? 'Ocultar' : 'Ver'} descartadas (${disc.length})</button>
      ${ui.showDiscarded ? disc.map(wishRow).join('') + `<button class="btn danger small" data-act="wish-empty" data-id="${p.id}" style="margin-bottom:8px">🗑 Vaciar descartados (${disc.length})</button>` : ''}` : ''}`;
}

function wishView(w) {
  const p = person(w.personId);
  openSheet({
    title: 'Pista' + (p ? ' sobre ' + p.name : ''),
    cancelLabel: 'Cerrar',
    body: `
      ${w.image ? `<img class="big-img wish-img" src="${w.image}" alt="">` : ''}
      <div class="card" style="margin-top:10px">
        <div class="title" style="white-space:normal">${esc(wishLabel(w))}</div>
        ${hasPrice(w) ? `<div>${priceTxt(w)}</div>` : ''}
        ${w.url ? `<a class="link small" href="${esc(w.url)}" target="_blank" rel="noopener">↗ Abrir ${esc(shortLink(w.url))}</a>` : ''}
        ${w.title ? compareRow(w.title, !!w.image) : ''}
        ${w.note ? `<div class="small" style="white-space:pre-wrap;margin-top:6px">💬 ${esc(w.note)}</div>` : ''}
        ${w.date ? `<div class="muted small" style="margin-top:6px">${fmtDate(w.date)}</div>` : ''}
      </div>
      ${wishSt(w) === 'gift' ? `<p class="muted small">Ya lo pasaste a la lista de regalos.</p>` : ''}
      <div class="btn-row">
        ${wishSt(w) !== 'gift' ? `<button type="button" class="btn" id="wGift">🎁 Es un regalo</button>` : ''}
        ${w.status === 'discarded' ? `<button type="button" class="btn secondary" id="wRestore">Recuperar</button>` : `<button type="button" class="btn danger" id="wDiscard">✕ Descartar</button>`}
      </div>
      <div class="btn-row">
        ${CAN_READ && w.url ? `<button type="button" class="btn secondary" id="wRefetch">🔄 Buscar la foto otra vez</button>` : ''}
        <button type="button" class="btn secondary" id="wIcon">🎨 Poner un dibujo</button>
      </div>
      <div class="btn-row"><button type="button" class="btn danger" id="wDelete">🗑 Borrar para siempre</button></div>`,
    onOpen: form => {
      form.querySelector('#wGift')?.addEventListener('click', () => wishToGift(w.id));
      form.querySelector('#wDiscard')?.addEventListener('click', async () => { await setWish(w.id, 'discarded'); closeSheet(); });
      form.querySelector('#wRestore')?.addEventListener('click', async () => { await setWish(w.id, 'pending'); closeSheet(); });
      form.querySelector('#wIcon').addEventListener('click', async () => {
        const ph = await pickIcon(wishLabel(w) + ' ' + (w.note || ''));
        if (!ph) return;
        await db.save({ ...db.items.get(w.id), image: ph });
        wishView(db.items.get(w.id));
      });
      form.querySelector('#wRefetch')?.addEventListener('click', async e => {
        e.target.disabled = true; e.target.textContent = '🔍 Buscando…';
        const ok = await fetchWishPreview(w.id, true);
        toast(ok ? 'Foto actualizada' : 'La tienda no ha dado la foto. Prueba más tarde.', 3500);
        wishView(db.items.get(w.id));
      });
      form.querySelector('#wDelete').addEventListener('click', async () => {
        if (!confirm('¿Borrar esta idea para siempre? No se podrá recuperar.')) return;
        await db.remove(w.id); closeSheet(); toast('Idea borrada');
      });
    },
  });
}

const setWish = (id, status, extra = {}) => db.save({ ...db.items.get(id), status, ...extra });

function wishToGift(id) {
  const w = db.items.get(id);
  giftForm({}, {
    personId: w.personId, title: w.title || '', links: w.url ? [w.url] : [],
    photo: w.image || null, price: w.price ?? null, notes: w.note || '',
  }, { onSaved: g => setWish(id, 'gift', { giftId: g.id }) });
}

// Crea deseos evitando repetir enlaces que esa persona ya tenga
async function addWishes(personId, list) {
  const have = new Set(db.list('wish').filter(w => w.personId === personId && w.url).map(w => normLink(w.url)));
  gifts().filter(g => g.personId === personId).forEach(g => (g.links || []).forEach(l => have.add(normLink(l))));
  let n = 0;
  for (const it of list) {
    if (it.url) { const k = normLink(it.url); if (have.has(k)) continue; have.add(k); }
    await db.save({ kind: 'wish', personId, status: 'pending', url: it.url || '', image: it.image || null, title: it.title || '', price: it.price ?? null, note: it.note || '', date: it.date || '' });
    n++;
  }
  enrichWishes();
  return n;
}

// Igual, para Mis deseos
async function addMyWishes(list) {
  const have = new Set(allMyWishes().filter(w => w.url && !isGot(w)).map(w => normLink(w.url)));
  let n = 0;
  for (const it of list) {
    if (it.url) { const k = normLink(it.url); if (have.has(k)) continue; have.add(k); }
    const ya = gotDup(it.title, it.url ? [it.url] : []);
    if (ya && !gotAsk(it.title || '', ya)) continue;
    await db.save({ kind: 'mywish', listId: myListId(), url: it.url || '', image: it.image || null, title: it.title || '', price: it.price ?? null, note: it.note || '', previewTried: !it.url || !!it.image });
    n++;
  }
  enrichWishes();
  return n;
}

// En segundo plano: intenta coger foto, nombre y precio de los enlaces de la lista de deseos
let enriching = false;
// Si en la web (lector de tiendas) no sale la foto, se marca solo para la web (webTried): el móvil Android lo intentará después
const tried = gotPhoto => NATIVE || gotPhoto ? { previewTried: true } : { previewTried: false, webTried: true };
const toTry = x => !x.previewTried && (NATIVE || !x.webTried);

async function enrichWishes() {
  if (!CAN_READ || enriching) return;
  enriching = true;
  try {
    for (;;) {
      const w = db.list('wish').find(x => x.url && toTry(x) && x.status === 'pending');
      if (w) { await fetchWishPreview(w.id); continue; }
      const mw = db.list('mywish').find(x => isMyWish(x) && x.url && toTry(x) && !x.image);
      if (mw) { await fetchWishPreview(mw.id); continue; }
      // Regalos con enlace pero sin foto (por ejemplo, añadidos desde el ordenador)
      const g = gifts().find(x => !x.photo && toTry(x) && (x.links || []).some(Boolean));
      if (g) { await fetchGiftPreview(g.id); continue; }
      break;
    }
  } finally { enriching = false; }
}

// Completa la foto (y el precio si falta) de un regalo a partir de su primer enlace
async function fetchGiftPreview(id) {
  const g = db.items.get(id);
  const upd = { previewTried: true };
  try {
    const pv = await withTimeout(linkPreview(g.links.find(Boolean)), 15000);
    if (pv?.image) { const ph = await imageFromUrl(pv.image).catch(() => null); if (ph) upd.photo = ph; }
    if (pv?.price) upd.price = pv.price;
  } catch { }
  const cur = db.items.get(id);
  // Solo se rellena lo que siga vacío (por si se ha cambiado algo mientras tanto)
  const photo = cur.photo || upd.photo || null;
  await db.save({ ...cur, ...tried(!!photo), photo, price: cur.price ?? upd.price ?? null });
  diag(`Regalo «${cur.title}»: foto ${upd.photo ? 'completada' : 'no encontrada'}`);
}

// Lee la tienda de un deseo. Con force, sustituye la foto si encuentra otra.
async function fetchWishPreview(id, force = false) {
  const w = db.items.get(id);
  const upd = { previewTried: true };
  let ok = false;
  try {
    const pv = await withTimeout(linkPreview(w.url), 15000);
    if (pv?.title) upd.title = pv.title;
    if (pv?.price) upd.price = pv.price;
    if (pv?.image && (force || !w.image)) { const ph = await imageFromUrl(pv.image).catch(() => null); if (ph) { upd.image = ph; ok = true; } }
  } catch { }
  const cur = db.items.get(id);
  await db.save({ ...cur, ...upd, ...tried(!!(upd.image || cur.image)), title: cur.title || upd.title || '', price: cur.price ?? upd.price ?? null });
  return ok;
}

// Botón "Buscar fotos que faltan": vuelve a intentarlo con los deseos sin foto
async function retryMissingWishPhotos(pid) {
  const list = wishesOf(pid).filter(w => w.status === 'pending' && w.url && !w.image);
  toast(`Buscando ${list.length} foto${list.length === 1 ? '' : 's'}…`, 2500);
  let n = 0;
  for (const w of list) if (await fetchWishPreview(w.id)) n++;
  toast(n ? `He encontrado ${n} de ${list.length} fotos` : 'Ninguna tienda ha dado la foto esta vez', 3500);
}

function viewPersona(p) {
  const st = personStats(p.id);
  const { spent, ideas, others, budget } = st;
  const allP = gifts().filter(g => isFor(g, p.id));
  if (ui.pStatus?.pid !== p.id) ui.pStatus = { pid: p.id, v: [] };
  const fv = ui.pStatus.v;
  const all = allP.filter(g => conEstado(g, fv));
  if (sortByStatus()) all.sort(byStatus);
  const pcnt = k => allP.filter(g => (g.status || 'idea') === k).length;
  const filterBar = allP.length > 1 ? `<h2>🎁 Regalos (${allP.length})</h2>
    <div class="chips" style="flex-wrap:wrap">
      <button class="chip ${!fv.length ? 'on' : ''}" data-act="p-status" data-v="">Todos</button>
      ${STATUS.filter(s => pcnt(s[0]) || fv.includes(s[0])).map(s => `<button class="chip ${fv.includes(s[0]) ? 'on' : ''}" aria-pressed="${fv.includes(s[0])}" data-act="p-status" data-v="${s[0]}">${s[2]} ${s[1]} (${pcnt(s[0])})</button>`).join('')}
      ${sortChip()}
    </div>${fv.length > 1 && all.length ? marcados(all.length) : ''}${fv.length && !all.length ? `<div class="muted small" style="margin:0 4px 10px">Ningún regalo «${fv.map(k => statusOf(k)[1]).join('» ni «')}».</div>` : ''}` : '';
  const letters = db.list('letter').filter(l => l.personId === p.id)
    .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  // Regalos agrupados por evento: próximos, sin evento y, al final, los de eventos pasados
  const evs = events().filter(e => inEvent(e, p.id) || allP.some(g => g.eventId === e.id));
  const groups = [...evs.filter(e => !isPast(e)), null, ...evs.filter(isPast).reverse()]
    .map(e => [e, all.filter(g => e ? g.eventId === e.id : !eventOf(g.eventId))])
    .filter(([e, l]) => l.length || (e && !isPast(e) && !fv.length));
  const myEvents = activeEvents().filter(e => inEvent(e, p.id));
  // 🕰 Historial (1.ª tanda): los eventos pasados van plegados al final, por años; las ideas de eventos pasados, aparte («💡 Ideas sin usar»)
  const futuros = groups.filter(([e]) => !e || !isPast(e));
  const pasados = groups.filter(([e]) => e && isPast(e)).map(([e, l]) => [e, l.filter(bought)]).filter(([, l]) => l.length);
  const sinUsar = all.filter(g => isIdea(g) && isPast(eventOf(g.eventId)));
  return `
  <div class="card" style="text-align:center">
    <div style="display:flex;justify-content:center;margin-bottom:8px">${avatar(p, 'big')}</div>
    <div class="muted">${budget ? `${st.family ? 'Tu parte' : 'Gastado'} ${eur(spent)} de ${bTxt(st.budgetMin, budget)} · ${bState(spent, st.budgetMin, budget)}` : `Gastado ${eur(spent)} (sin presupuesto)`}</div>
    ${budgetBar(spent, budget, ideas, st.budgetMin)}
    ${familyNote(st)}
    ${ideas ? `<div class="muted small" style="margin-top:6px">💡 Ideas sin comprar: ${eur(ideas)}${budget ? ` · si las compras todas: ${eur(spent + ideas)} de ${eur(budget)}${bNivel(spent + ideas, budget) ? ` <b style="color:${bTinta(spent + ideas, budget)}">(te pasarías)</b>` : ''}` : ''}</div>` : ''}
    ${others ? `<div class="muted small" style="margin-top:6px">Además, encargos de otros: ${eur(others)}</div>` : ''}
    <div class="chips" style="justify-content:center;flex-wrap:wrap;margin-top:8px">${myEvents.length ? myEvents.map(e => `<button class="chip" data-act="open-event" data-id="${e.id}">${esc(evName(e))}</button>`).join('') : '<span class="muted small">No está en ningún evento próximo</span>'}</div>
    ${(n => n ? `<div class="small" style="margin-top:8px">🎂 Cumple el ${p.bday.d} de ${MESES[p.bday.m - 1]}${n.age ? ` (${n.age} años)` : ''} · ${whenTxt(n.days)}${!bdayEvent(p, n.iso) && n.days <= 90 ? ` <button class="chip" data-act="bday-event" data-id="${p.id}">＋ Crear evento</button>` : ''}</div>` : '')(nextBday(p))}
    ${p.notes ? `<div class="small" style="margin-top:8px;white-space:pre-wrap">${esc(p.notes)}</div>` : ''}
    <div class="btn-row"><button class="btn secondary small" data-act="edit-person" data-id="${p.id}">Editar persona</button><button class="btn secondary small" data-act="new-money" data-id="${p.id}">💶 Dinero de la familia</button></div>
    ${listsOfPerson(p.id).map(l => `<div class="btn-row"><button class="btn small" data-act="open-list" data-id="${l.listId}">⭐ Lista de deseos de ${esc(p.name)} (${visibleWishes(l.listId).length})</button></div>`).join('')}
  </div>

  <h2>✉️ Cartas</h2>
  <div class="letters">
    ${letters.map(l => l.image
      ? `<img class="thumb" src="${l.image}" data-act="open-letter" data-id="${l.id}" alt="carta">`
      : `<div class="letter-text" data-act="open-letter" data-id="${l.id}">${l.chat ? '<b>💬 WhatsApp</b><br>' : ''}${esc((l.text || '').slice(0, 200))}</div>`).join('')}
    <button class="thumb" style="border:2px dashed var(--line);width:72px;height:92px;font-size:.75rem" data-act="add-letter">＋<br>Añadir carta</button>
  </div>

  ${filterBar}
  ${futuros.length || pasados.length || sinUsar.length || hgifts().some(h => h.personId === p.id) ? futuros.map(grp).join('') + histPersona(pasados, sinUsar, grp, !!fv.length) + histPersonaBoton(p.id)
    : fv.length ? '' : `<div class="empty">Todavía no hay regalos para ${esc(p.name)}.<br>Pulsa <b style="display:inline;font-size:1rem">+</b> para añadir uno.</div>`}

  ${wishSection(p)}
  `;
  function grp([e, l]) {
    if (!e) return `<h2>❔ Sin evento (${l.length})</h2>${l.map(g => giftRow(g, false, false)).join('')}`;
    const s = personStats(p.id, e.id);
    return `<h2><span class="clickable" data-act="open-event" data-id="${e.id}">${esc(evName(e))}</span> (${l.length})${isPast(e) ? ' <span class="muted small">· pasado</span>' : ''}</h2>
      <div class="muted small" style="margin:-4px 4px 8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${s.budget || s.bought ? `<span>${eur(s.spent)}${s.budget ? ` de ${bTxt(s.budgetMin, s.budget)}` : ''}${!isPast(e) && bFalta(s.spent, s.budgetMin, s.budget) ? ` · ${bFalta(s.spent, s.budgetMin, s.budget)}` : ''}${s.family ? ` (💶 ${eur(s.family)} de la familia)` : ''}</span>` : ''}
        ${isPast(e) ? '' : `<button class="chip" data-act="edit-budget" data-person="${p.id}" data-event="${e.id}">€ ${s.budget ? 'Presupuesto' : 'Poner presupuesto'}</button>${shareChip(p.id, e.id)}`}
      </div>
      ${l.map(g => giftRow(g, false, false)).join('') || '<div class="muted small" style="margin:0 4px 10px">Sin regalos todavía.</div>'}`;
  }
}

// ---------- Eventos ----------
// Presupuesto general del evento (versión 105): ev.budget (máximo) y ev.budgetMin. Si lo tiene, es el tope y manda en los totales;
// los de cada persona son un reparto dentro de él. También cuentan los regalos del evento sin persona del evento («Sin decidir»).
function eventStats(ev) {
  const st = (ev.people || []).filter(person).map(pid => personStats(pid, ev.id));
  const loose = gifts().filter(g => g.eventId === ev.id && !forPids(g).some(pid => inEvent(ev, pid) && person(pid)));
  const looseSpent = sum(loose.filter(g => isMine(g) && bought(g)).map(myCost)), looseIdeas = sum(loose.filter(g => isMine(g) && isIdea(g)).map(myCost));
  const persons = sum(st.map(s => s.budget)), personsMin = sum(st.map(s => s.budgetMin)), own = num(ev.budget);
  return {
    n: st.length, gifts: new Set([...st.flatMap(s => s.gs.map(g => g.id)), ...loose.map(g => g.id)]).size,   // un regalo para varios cuenta una vez
    spent: sum(st.map(s => s.spent)) + looseSpent, ideas: sum(st.map(s => s.ideas)) + looseIdeas, looseSpent,
    budget: own || persons, budgetMin: own ? num(ev.budgetMin) : personsMin, own, persons,
  };
}
function daysTo(ev) {
  if (!ev.date) return '';
  const d = Math.round((new Date(ev.date + 'T12:00') - new Date(todayISO() + 'T12:00')) / 864e5);
  return d > 1 ? `faltan ${d} días` : d === 1 ? 'es mañana' : d === 0 ? '¡es hoy!' : '';
}
function eventCard(ev) {
  const s = eventStats(ev);
  const when = [ev.date ? fmtDate(ev.date) : 'Sin fecha', daysTo(ev)].filter(Boolean).join(' · ');
  return `<div class="card row clickable" data-act="open-event" data-id="${ev.id}"${isPast(ev) ? ' style="opacity:.55;filter:grayscale(.6)"' : ''}>
    <div class="thumb" style="font-size:1.9rem">${ev.icon || '📅'}</div>
    <div class="grow">
      <div class="title">${esc(ev.name)}</div>
      <div class="muted small">${when}</div>
      <div class="muted small">${s.n} persona${s.n === 1 ? '' : 's'} · ${s.gifts} regalo${s.gifts === 1 ? '' : 's'} · ${eur(s.spent)}${s.budget ? ` de ${bTxt(s.budgetMin, s.budget)}` : ''}${!isPast(ev) && bFalta(s.spent, s.budgetMin, s.budget) ? ` · ${bFalta(s.spent, s.budgetMin, s.budget)}` : ''}${s.ideas ? ` · 💡 ${eur(s.ideas)}` : ''}</div>
      ${budgetBar(s.spent, s.budget, s.ideas, s.budgetMin)}
    </div>
  </div>`;
}
function viewEventos() {
  const act = activeEvents(), past = events().filter(isPast).reverse();
  if (!act.length && !past.length) return `<div class="empty"><b>📅</b>No hay eventos.<br>Crea uno (Navidad, Reyes, un cumpleaños…) y elige a quién regalas.
    <div class="btn-row" style="justify-content:center"><button class="btn" data-act="new-event">Crear evento</button></div></div>${bdaySection()}`;
  return `${act.length ? act.map(eventCard).join('') : '<div class="card muted">No hay eventos próximos.</div>'}
  <div class="btn-row"><button class="btn secondary" data-act="new-event">＋ Nuevo evento (cumpleaños, fiesta…)</button><button class="btn secondary" data-act="join-group">🤝 Unirme con un código</button></div>
  ${bdaySection()}
  ${past.length ? `<h2>🕰 Pasados</h2>${past.map(eventCard).join('')}` : ''}`;
}
// Borra un evento; sus regalos y su dinero pasan a «Sin evento»
async function removeEvent(ev) {
  for (const g of gifts().filter(g => g.eventId === ev.id)) await db.save({ ...db.items.get(g.id), eventId: '' });
  for (const m of moneys().filter(m => m.eventId === ev.id)) await db.save({ ...m, eventId: '' });
  await db.remove(ev.id);
}

// Plegado de cada persona en la ficha del evento (versión 98): por defecto desplegadas si son 4 o menos; se recuerda en esta sesión
const evFold = {};
const evFolded = (ev, pid, n) => (evFold[ev.id] && pid in evFold[ev.id]) ? evFold[ev.id][pid] : n > 4;
function viewEvento(ev) {
  const s = eventStats(ev);
  const ps = (ev.people || []).map(person).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const loose = gifts().filter(g => g.eventId === ev.id && !inEvent(ev, g.personId));
  return `
  ${ev.amigoGone ? `<div class="card" style="border:2px solid var(--red)">⚠️ <b>Este amigo invisible ya no existe:</b> la organización lo ha borrado y el sorteo <b>ya no es válido</b>. Te recomendamos borrar este evento (si tiene regalos, no se pierden: pasan a «Sin evento»).
    <div class="btn-row"><button class="btn danger small" data-act="gone-amigo-del" data-id="${ev.id}">🗑️ Borrar este evento</button></div></div>` : ''}
  <div class="card" style="text-align:center">
    <div style="font-size:2.6rem;line-height:1.2">${ev.icon || '📅'}</div>
    <div class="muted">${[ev.date ? fmtDate(ev.date) : 'Sin fecha', daysTo(ev)].filter(Boolean).join(' · ')}</div>
    <div class="muted" style="margin-top:6px">${s.budget ? `Tu parte ${eur(s.spent)} de ${bTxt(s.budgetMin, s.budget)}${s.own ? ' (presupuesto del evento)' : ''} · ${bState(s.spent, s.budgetMin, s.budget)}` : `Gastado ${eur(s.spent)}`}</div>
    ${budgetBar(s.spent, s.budget, s.ideas, s.budgetMin)}
    ${s.own && s.persons ? (s.persons > s.own ? `<div class="small" style="margin-top:6px;color:var(--red)">⚠️ Los presupuestos de cada persona suman ${eur(s.persons)}, más que los ${eur(s.own)} del evento.</div>`
      : `<div class="muted small" style="margin-top:6px">Repartido entre personas: ${eur(s.persons)} de ${eur(s.own)}${s.own - s.persons ? ` (${eur(s.own - s.persons)} sin asignar)` : ''}</div>`) : ''}
    ${s.ideas ? `<div class="muted small" style="margin-top:6px">💡 Ideas sin comprar: ${eur(s.ideas)}</div>` : ''}
    <div class="btn-row"><button class="btn secondary small" data-act="edit-event" data-id="${ev.id}">✏️ Editar evento</button><button class="btn secondary small" data-act="repeat-event" data-id="${ev.id}">🔁 Repetir el año que viene</button></div>
  </div>
  ${ps.length > 1 ? `<div class="btn-row" style="margin:0 0 8px"><button class="btn small secondary" data-act="ev-fold-all" data-id="${ev.id}" data-v="0">▾ Desplegar todos</button><button class="btn small secondary" data-act="ev-fold-all" data-id="${ev.id}" data-v="1">▸ Plegar todos</button></div>` : ''}
  ${ps.length ? ps.map((p, i) => {
    const st = personStats(p.id, ev.id), shut = evFolded(ev, p.id, ps.length);
    // Cada persona es un bloque (versión 98): cabecera de color (al tocarla se pliegan/despliegan sus regalos) y sus regalos debajo
    return `<div class="ev-block" style="${pastel(i)}">
      <div class="ev-head" data-act="ev-fold" data-id="${p.id}" data-ev="${ev.id}">
        <div class="row">${avatar(p)}
          <div class="grow"><div class="title">${esc(p.name)} <span class="muted small">· ${st.gs.length} regalo${st.gs.length === 1 ? '' : 's'}</span></div>
            <div class="muted small">${eur(st.spent)}${st.budget ? ` de ${bTxt(st.budgetMin, st.budget)}` : ' (sin presupuesto)'}${!isPast(ev) && bFalta(st.spent, st.budgetMin, st.budget) ? ` · ${bFalta(st.spent, st.budgetMin, st.budget)}` : ''}${st.family ? ` · 💶 ${eur(st.family)} de la familia${st.famLeft ? ` (te quedan ${eur(st.famLeft)})` : ''}` : ''}${st.ideas ? ` · 💡 ${eur(st.ideas)} en ideas` : ''}</div>
            ${budgetBar(st.spent, st.budget, st.ideas, st.budgetMin)}</div>
          <span class="ev-chev">${shut ? '▸' : '▾'}</span></div>
        <div class="chips" style="padding:8px 0 0;flex-wrap:wrap">
          <button class="chip" data-act="new-gift" data-person="${p.id}" data-event="${ev.id}">＋ Regalo</button>
          <button class="chip" data-act="edit-budget" data-person="${p.id}" data-event="${ev.id}">€ Presupuesto</button>
          ${shareChip(p.id, ev.id)}
          <button class="chip" data-act="open-person" data-id="${p.id}">👤 Su ficha</button>
        </div>
      </div>
      <div class="ev-gifts" ${shut ? 'hidden' : ''}>${st.gs.length ? st.gs.map(g => giftRow(g, false, false)).join('') : '<div class="muted small" style="padding:6px 4px">Aún no tiene regalos en este evento.</div>'}</div>
    </div>`;
  }).join('')
    : `<div class="empty">Todavía no hay nadie en este evento.<div class="btn-row" style="justify-content:center"><button class="btn" data-act="edit-event" data-id="${ev.id}">Elegir personas</button></div></div>`}
  ${loose.length ? `<h2>Otros regalos de este evento</h2>${loose.map(g => giftRow(g, true, false)).join('')}` : ''}`;
}

function eventForm(ev = {}) {
  const ps = people();
  const icon0 = ev.icon || '🎉';
  openSheet({
    title: ev.id ? 'Editar evento' : 'Nuevo evento',
    body: `
      <label class="field"><span>Nombre</span><input name="name" value="${esc(ev.name)}" placeholder="Ej: Cumpleaños de Katy" required></label>
      <label class="field"><span>Fecha</span><input type="date" name="date" value="${esc(ev.date)}"></label>
      <div class="field"><span>Dibujo</span><div class="seg">${EV_ICONS.map(i => `<label style="flex:0 0 auto"><input type="radio" name="icon" value="${i}" ${i === icon0 ? 'checked' : ''}><span style="font-size:1.4rem;padding:6px 10px">${i}</span></label>`).join('')}</div></div>
      <label class="check" style="margin:4px 0 14px"><input type="checkbox" name="sinDest" ${ev.sinDest ? 'checked' : ''}> <span>🎲 Sus regalos son <b>sin destinatario</b> (por ejemplo, un juego navideño). Te avisaré mientras no tengas ninguno.</span></label>
      ${rangeField('💶 Presupuesto del evento entero (opcional: si cada uno compra un regalo sin saber para quién, o para poner un tope)', ev.budgetMin, ev.budget, ['evMin', 'evMax'])}
      <div class="field"><span>¿A quién regalas? Marca a cada persona y, si quieres, ponle presupuesto</span>
        ${ps.length ? ps.map(p => `<div class="row ev-person" style="gap:10px;margin:8px 0">
          <input type="checkbox" name="pp" value="${p.id}" ${inEvent(ev, p.id) ? 'checked' : ''} style="width:22px;height:22px;flex:none">
          ${avatar(p)}<span class="grow clickable">${esc(p.name)}</span>
          <input name="b_${p.id}" inputmode="decimal" placeholder="€" value="${esc(ev.budgets?.[p.id] ?? '')}" style="width:84px;padding:9px;border-radius:10px;border:1px solid var(--line);background:#fff">
        </div>`).join('') : '<p class="muted small">Primero añade personas en la pestaña Personas.</p>'}
      </div>
      ${ev.id ? `<button type="button" class="btn danger" id="delEvent" style="width:100%;margin-top:10px">Borrar evento</button>` : ''}`,
    onOpen: form => {
      form.querySelectorAll('.ev-person').forEach(row => {
        const cb = row.querySelector('[name=pp]');
        row.querySelector('.grow').onclick = () => { cb.checked = !cb.checked; };
        row.querySelector('[name^="b_"]').addEventListener('input', e => { if (e.target.value.trim()) cb.checked = true; });
      });
      form.querySelector('#delEvent')?.addEventListener('click', async () => {
        const gs = gifts().filter(g => g.eventId === ev.id);
        if (!confirm(`¿Borrar «${ev.name}»?${gs.length ? `\n\nSus ${gs.length} regalos NO se borran: pasarán a «Sin evento».` : ''}`)) return;
        await removeEvent(ev); closeSheet(); go('eventos'); toast('Evento borrado');
      });
    },
    onSave: async fd => {
      const name = fd.get('name').trim();
      if (!name) throw new Error('Escribe el nombre del evento.');
      const sel = fd.getAll('pp');
      const withGifts = (ev.people || []).filter(pid => !sel.includes(pid) && person(pid) && gifts().some(g => g.personId === pid && g.eventId === ev.id));
      if (withGifts.length && !confirm(`${withGifts.map(pid => person(pid).name).join(', ')} ya tiene regalos en este evento. Si lo quitas, esos regalos pasarán a «Sin evento».\n\n¿Seguir?`)) return false;
      for (const pid of withGifts) for (const g of gifts().filter(g => g.personId === pid && g.eventId === ev.id)) await db.save({ ...g, eventId: '' });
      const budgets = {};
      sel.forEach(pid => { const v = (fd.get('b_' + pid) || '').trim(); if (v) budgets[pid] = num(v); });
      const evR = rangeIn(fd.get('evMin'), fd.get('evMax'));
      const budgetsMin = Object.fromEntries(Object.entries(ev.budgetsMin || {}).filter(([k]) => budgets[k]));
      const saved = await db.save({ ...ev, kind: 'event', name, date: fd.get('date') || '', icon: fd.get('icon') || '📅', people: sel, budgets, budgetsMin, budget: evR?.max || null, budgetMin: evR?.min || null, sinDest: fd.get('sinDest') === 'on' });
      toast('Guardado');
      if (!ev.id) go('evento', saved.id);
    },
  });
}

function budgetForm(evId, pid) {
  const ev = eventOf(evId), p = person(pid);
  if (!ev || !p) return;
  openSheet({
    title: 'Presupuesto',
    body: `<p><b>${esc(p.name)}</b> · ${esc(evName(ev))}</p>
      ${rangeField('Presupuesto para este evento (€)', ev.budgetsMin?.[pid], ev.budgets?.[pid])}
      ${num(ev.budget) ? (() => { const others = sum((ev.people || []).filter(x => x !== pid).map(x => num(ev.budgets?.[x]))); const left = num(ev.budget) - others;
        return `<p class="muted small">El evento tiene un presupuesto de ${eur(num(ev.budget))}: ${left > 0 ? `quedan ${eur(left)} sin repartir` : `<b style="color:var(--red)">ya está repartido${left < 0 ? ` (te pasas ${eur(-left)})` : ''}</b>`}.</p>`; })() : ''}`,
    onOpen: f => f.bmax.focus(),
    onSave: async fd => {
      const r = rangeIn(fd.get('bmin'), fd.get('bmax'));
      const budgets = { ...(ev.budgets || {}) }, budgetsMin = { ...(ev.budgetsMin || {}) };
      if (r) { budgets[pid] = r.max; if (r.min) budgetsMin[pid] = r.min; else delete budgetsMin[pid]; } else { delete budgets[pid]; delete budgetsMin[pid]; }
      await db.save({ ...ev, budgets, budgetsMin, people: inEvent(ev, pid) ? ev.people : [...(ev.people || []), pid] });
      toast('Guardado');
    },
  });
}

// Copia un evento al año siguiente: mismas personas y presupuestos, sin regalos
async function repeatEvent(ev) {
  const next = d => d ? (+d.slice(0, 4) + 1) + d.slice(4) : '';
  const name = /\b20\d\d\b/.test(ev.name) ? ev.name.replace(/\b(20\d\d)\b/g, y => +y + 1) : ev.name;
  const date = next(ev.date);
  const exists = events().find(e => e.name === name && (e.date || '') === date);
  if (exists) { toast('Ese evento ya existe'); return go('evento', exists.id); }
  if (!confirm(`Se creará «${name}»${date ? ` (${fmtDate(date)})` : ''} con las mismas personas y presupuestos, sin regalos.\n\n¿Crear?`)) return;
  const saved = await db.save({ kind: 'event', name, date, icon: ev.icon, people: [...(ev.people || [])], budgets: { ...(ev.budgets || {}) } });
  go('evento', saved.id); toast('Evento creado');
}

// ---------- Compartir ----------
// Un grupo = varias cuentas comparten los regalos de UNA persona en UN evento.
// En el servidor: tablas groups (código, nombres) y group_members (ver compartir.sql).
// Cada cuenta guarda en un 'glink' privado a qué persona y evento suyos corresponde el grupo.
let groupInfo = (() => { try { return JSON.parse(localStorage.groupInfo || '{}'); } catch { return {}; } })();
// OJO (versión 132): el glink lleva groupId, así que el servidor también lo manda a los demás del grupo.
// El mío es el que apunta a una persona que existe en esta cuenta; los de los demás se ignoran (y nunca se borran).
const isMyGlink = l => !!person(l.personId);
const glinkOf = gid => db.list('glink').find(l => l.groupId === gid && isMyGlink(l));
const glinkFor = (pid, evId) => pid && evId ? db.list('glink').find(l => l.personId === pid && l.eventId === evId && groupInfo[l.groupId]) : null;
const members = gid => [...(groupInfo[gid]?.members || []),
  ...(groupInfo[gid]?.guests || []).map(x => ({ user_id: 'guest:' + x.id, name: x.name, guestId: x.id, guest: true,
    invite: x.invite || null, pending: !!x.invite && !x.declined_at, declined: !!x.declined_at, invitedBy: x.invited_by || null, agreed: !!x.agreed_at, agreedBy: x.agreed_by || null, groupId: x.group_id }))];
// ¿Su parte aún no cuenta en Mi Cuentario? (pendiente de aceptar y nadie ha marcado «✔ Me ha dicho que sí»; versión 133)
const sinAceptar = m => !!m && m.pending && !m.agreed;
// Etiqueta de quien no tiene cuenta en el grupo (versión 130: invitados pendientes)
const guestTag = m => m.declined ? ' (no se apunta)' : m.pending && m.agreed ? '' : m.pending ? ' (pendiente de aceptar)' : m.guest ? ' (sin app)' : '';
// Botón ✔: «Me ha dicho que sí» o, ya marcado, «✔ Aceptado por ti / por X» (tocarlo = desmarcar). Versión 136
const okChip = (m, cls) => !m.pending ? '' : m.agreed
  ? ` <button type="button" class="chip ${cls} on" data-ok="${esc(m.guestId)}" data-undo="1" title="Lo marcaste porque te dijo que sí. Toca para desmarcarlo" style="padding:0 7px;font-size:.8rem;background:var(--green,#2e7d32);color:#fff">✔ Aceptado por ${m.agreedBy === db.userId() ? 'ti' : esc(memberName(m.groupId || '', m.agreedBy) || 'otra persona')}</button>`
  : ` <button type="button" class="chip ${cls}" data-ok="${esc(m.guestId)}" title="Te ha dicho que sí (por teléfono, en persona…)" style="padding:0 7px;font-size:.8rem">✔ Me ha dicho que sí</button>`;
const nMembers = gid => Math.max(1, members(gid).length);
const memberName = (gid, uid) => uid === db.userId() ? 'yo' : (members(gid).find(m => m.user_id === uid)?.name || 'otra persona');
// Lo que me toca pagar de un regalo: si es compartido, a partes iguales
// Parte de cada uno en un regalo compartido: a partes iguales o, si el regalo tiene reparto (split, en %), según él (versión 105)
// Versión 129: también en euros (splitEur = { user_id: € fijos }; los demás se reparten el resto a partes iguales).
// Las partes se calculan en céntimos y siempre suman el precio exacto (22 € entre 3 = 7,34 + 7,33 + 7,33).
// `split` (%) se sigue guardando para las versiones antiguas de la web.
// Versión 130: `fuera` = [user_id] de quienes no participan en ese regalo (pagan 0).
function repartoCent(price, ms, { split = null, splitEur = null, fuera = null } = {}) {
  const total = Math.round(num(price) * 100), out = {};
  const no = new Set(fuera || []), ids = ms.map(m => m.user_id).filter(u => !no.has(u));
  ms.forEach(m => { if (no.has(m.user_id)) out[m.user_id] = 0; });
  if (!ids.length) return out;
  const reparte = (quienes, cent, peso) => {   // por pesos, con los céntimos sueltos a los que más fracción tienen
    const tw = sum(quienes.map(peso)); if (!quienes.length) return;
    const raw = quienes.map(u => tw > 0 ? cent * peso(u) / tw : cent / quienes.length);
    const base = raw.map(Math.floor); let falta = cent - sum(base);
    raw.map((r, i) => [r - base[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).forEach(([, i]) => { if (falta > 0) { base[i]++; falta--; } });
    quienes.forEach((u, i) => { out[u] = base[i]; });
  };
  if (splitEur && Object.keys(splitEur).length) {
    const fijos = ids.filter(u => splitEur[u] != null && splitEur[u] !== '');
    fijos.forEach(u => { out[u] = Math.round(num(splitEur[u]) * 100); });
    reparte(ids.filter(u => !fijos.includes(u)), Math.max(0, total - sum(fijos.map(u => out[u]))), () => 1);
  } else if (split) reparte(ids, total, u => split[u] != null ? num(split[u]) : 100 / ids.length);
  else reparte(ids, total, () => 1);
  return out;
}
const splitOf = (g, uid) => {
  const total = Math.round(num(g.price) * 100), ms = members(g.groupId);
  if (total > 0 && ms.some(m => m.user_id === uid)) return (repartoCent(g.price, ms, g)[uid] || 0) / total;
  return g.split && g.split[uid] != null ? num(g.split[uid]) / 100 : 1 / nMembers(g.groupId);
};
const myCost = g => g.groupId ? num(g.price) * splitOf(g, db.userId()) : num(g.price);
// 💰 Bote (versión 150): dinero que el grupo da por adelantado a alguien (quien lo guarda) para comprar los regalos.
// Elemento `bote` {groupId, name, holder, otros:[gid], aportes:[{u, amount}], repartido}. En el regalo, `bote` = su id y
// `payer` = quien lo guarda (así Mi Cuentario y las versiones viejas siguen igual). Los regalos del bote no crean deudas.
const boteOf = g => { const b = g?.bote && db.items.get(g.bote); return b && !b.deleted && b.kind === 'bote' ? b : null; };
const delBote = g => !!boteOf(g);
// Un pago unido a un regalo del bote ya no salda ninguna deuda (ese regalo se pagó con el bote): no cuenta (versión 151)
const pagoDeBote = p => !!(p.giftId && delBote(db.items.get(p.giftId)));
const botesDe = gid => db.list('bote').filter(b => b.groupId === gid || (b.otros || []).includes(gid));
// La misma persona en distintos grupos: con cuenta, por su cuenta; sin app, por su nombre
const boteKey = (gid, uid) => { const m = members(gid).find(x => x.user_id === uid); return m?.guest ? 'n:' + normName(m.name) : uid; };
// Quién guarda el bote dentro de otro grupo (se busca por nombre)
const holderEn = (b, gid) => { if (gid === b.groupId) return b.holder; const n = normName(memberName(b.groupId, b.holder));
  return members(gid).find(m => m.user_id === b.holder || normName(m.name) === n)?.user_id || null; };
function boteCuentas(b) {
  const per = new Map(), P = (k, name) => { if (!per.has(k)) per.set(k, { name, puso: 0, parte: 0 }); return per.get(k); };
  for (const m of members(b.groupId)) P(boteKey(b.groupId, m.user_id), m.name);
  for (const a of b.aportes || []) P(boteKey(b.groupId, a.u), memberName(b.groupId, a.u)).puso += num(a.amount);
  const gs = gifts().filter(g => g.bote === b.id && bought(g) && !g.deleted);
  for (const g of gs) for (const m of members(g.groupId)) { const sh = num(g.price) * splitOf(g, m.user_id); if (sh > 0.0001) P(boteKey(g.groupId, m.user_id), m.name).parte += sh; }
  const puesto = sum((b.aportes || []).map(a => num(a.amount))), gastado = sum(gs.map(g => num(g.price)));
  return { gs, puesto, gastado, queda: Math.round((puesto - gastado) * 100) / 100, per: [...per.values()].filter(x => x.puso > 0 || x.parte > 0) };
}
// Lo que me deben (+) o debo (−) en un grupo: lo que pagué menos mi parte de lo comprado (sin los regalos pagados del bote)
const groupBalance = (gid, u = db.userId()) => { const bg = gifts().filter(g => g.groupId === gid && bought(g) && !delBote(g));
  const pays = db.list('gpay').filter(p => p.groupId === gid && !pagoDeBote(p));   // pagos entre miembros (versión 113): quien paga sube, quien recibe baja
  return sum(bg.filter(g => g.payer === u).map(g => num(g.price))) - sum(bg.map(g => num(g.price) * splitOf(g, u)))
    + sum(pays.filter(p => p.from === u).map(p => num(p.amount))) - sum(pays.filter(p => p.to === u).map(p => num(p.amount))); };
const normName = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

async function refreshGroups() {
  if (!db.getSession()) return;
  try {
    const [gs, ms, guests] = await Promise.all([
      db.api('groups?select=id,code,person_name,event_name,event_date,owner'),
      db.api('group_members?select=group_id,user_id,name&order=joined_at.asc'),
      // Participantes sin app (si aún no se ha ejecutado compartir-sin-app.sql, no hay)
      db.api('group_guests?select=id,group_id,name,invite,share,declined_at,invited_by,agreed_at,agreed_by&order=created_at.asc')   // agreed_at: invitar-acuerdo.sql
        .catch(() => db.api('group_guests?select=id,group_id,name,invite,share,declined_at,invited_by&order=created_at.asc'))
        .catch(() => db.api('group_guests?select=id,group_id,name&order=created_at.asc')).catch(() => []),
    ]);
    const info = {};
    // Solo los grupos en los que sigo (quien creó un grupo lo seguía viendo después de salir)
    gs.filter(g => ms.some(m => m.group_id === g.id && m.user_id === db.userId())).forEach(g => { info[g.id] = { ...g, members: ms.filter(m => m.group_id === g.id), guests: guests.filter(x => x.group_id === g.id) }; });
    const changed = JSON.stringify(info) !== JSON.stringify(groupInfo);
    groupInfo = info; localStorage.groupInfo = JSON.stringify(info);
    await dedupeLinks('glink', 'groupId');
    await recoverGlinks();
    await detectGroupChanges();
    if (changed && !sheet.open) render();
  } catch (e) { /* sin compartir.sql en Supabase o sin conexión */ }
}

function shareChip(pid, evId) {
  const l = glinkFor(pid, evId);
  if (l) {
    const others = members(l.groupId).filter(m => m.user_id !== db.userId());
    return `<button class="chip giver" data-act="open-group" data-id="${l.groupId}">🤝 ${others.length ? 'Con ' + esc(others.map(m => m.name).join(', ')) : 'Compartido · invita'}</button>`;
  }
  return `<button class="chip" data-act="share-person" data-person="${pid}" data-event="${evId}">🤝 Compartir</button>`;
}

const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map(b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

function startShare(pid, evId) {
  if (!db.getSession()) return toast('Para compartir tienes que entrar con tu cuenta (en Ajustes).', 4000);
  const p = person(pid), ev = eventOf(evId);
  if (!p || !ev) return;
  const gs = gifts().filter(g => g.personId === pid && g.eventId === evId && !g.groupId);
  openSheet({
    title: 'Compartir', saveLabel: 'Crear',
    body: `
      <p style="margin-top:0">Vas a compartir los regalos de <b>${esc(p.name)}</b> en <b>${esc(evName(ev))}</b> con otras personas que usen la app, por ejemplo para un regalo entre varios. Todo lo demás sigue siendo solo tuyo.</p>
      <label class="field"><span>Tu nombre (lo verán los demás)</span><input name="me" value="${esc(localStorage.myName || '')}" placeholder="Ej: Anuska" required></label>
      ${gs.length ? `<div class="field"><span>¿Compartir también alguno de los regalos que ya tienes? Los que no marques seguirán siendo solo tuyos.</span>
        ${gs.map(g => `<label class="check"><input type="checkbox" name="g" value="${g.id}"> ${esc(g.title)}${hasPrice(g) ? ' · ' + priceTxt(g) : ''}</label>`).join('')}</div>` : ''}
      <p class="muted small">Después te daré un código para mandárselo por WhatsApp. Lo que cuesten los regalos compartidos se reparte a partes iguales entre quienes participéis.</p>`,
    onSave: async fd => {
      const me = fd.get('me').trim();
      if (!me) throw new Error('Escribe tu nombre.');
      localStorage.myName = me;
      let gid;
      try {
        const [gr] = await db.api('groups?select=id', { method: 'POST', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ code: newCode(), person_name: p.name, event_name: ev.name, event_date: ev.date || '' }) });
        gid = gr.id;
        await db.api('group_members', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ group_id: gid, name: me }) });
      } catch (e) {
        throw new Error('No se ha podido crear. ¿Has ejecutado compartir.sql en Supabase? (' + e.message + ')');
      }
      await db.save({ id: await uuidMine('glink:' + gid), kind: 'glink', groupId: gid, personId: pid, eventId: evId });
      for (const id of fd.getAll('g')) {
        const { personId, eventId, ...rest } = db.items.get(id);
        await db.save({ ...rest, groupId: gid, payer: isIdea(rest) ? null : db.userId(), giver: 'Yo', reimbursed: false });
      }
      await refreshGroups();
      showGroup(gid);
      return false;
    },
  });
}

// ↩️ Dejar de compartir (versión 148): para un grupo en el que solo estoy yo (p. ej. se pulsó «🤝 Compartir» sin querer).
// Los regalos vuelven a ser míos, con su persona y evento (los del glink), y salgo del grupo (no se pueden borrar grupos; queda vacío).
const soloYo = gid => { const ms = members(gid); return ms.length === 1 && ms[0].user_id === db.userId(); };
async function dejarDeCompartir(gid) {
  const info = groupInfo[gid], l = glinkOf(gid);
  if (!info || !soloYo(gid)) return toast('Ya hay más gente en este grupo: no se puede dejar de compartir así.', 4000);
  if (!l) return toast('No encuentro a qué persona y evento pertenece este grupo. Prueba a sincronizar.', 4000);
  const gs = db.list('gift').filter(g => g.groupId === gid);
  if (!confirm(`¿Dejar de compartir los regalos de ${info.person_name || 'esta persona'}?\n\n${gs.length ? `${gs.length === 1 ? 'Su regalo vuelve' : `Sus ${gs.length} regalos vuelven`} a ser solo ${gs.length === 1 ? 'tuyo' : 'tuyos'}, en el mismo evento.` : 'No tiene regalos.'} El grupo se borra.`)) return;
  for (const g of gs) {
    const { groupId, payer, split, splitEur, fuera, cfPend, cfBy, _map, ...rest } = g;
    await db.save({ ...rest, personId: l.personId, eventId: l.eventId });
  }
  for (const p of db.list('gpay').filter(p => p.groupId === gid)) await db.remove(p.id);
  await db.remove(l.id);
  try { await db.api(`group_members?group_id=eq.${gid}&user_id=eq.${db.userId()}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
  catch (e) { toast('Los regalos ya son solo tuyos, pero no se ha podido borrar el grupo: ' + e.message, 5000); }
  closeSheet(); await refreshGroups(); render(); toast('↩️ Hecho: ya no está compartido');
}
function showGroup(gid) {
  const info = groupInfo[gid];
  if (!info) return toast('Todavía no tengo los datos de ese grupo. Prueba a sincronizar.');
  const uid = db.userId();
  const gs = gifts().filter(g => g.groupId === gid);
  const boughtGs = gs.filter(bought);
  const total = sum(boughtGs.map(g => num(g.price)));
  const ms = members(gid), n = nMembers(gid), share = total / n, uneven = boughtGs.some(g => g.split || g.splitEur || g.fuera);
  const paidBy = u => sum(boughtGs.filter(g => g.payer === u && !delBote(g)).map(g => num(g.price)));
  const balance = u => groupBalance(gid, u);
  const owner = info.owner === uid;
  const l = glinkOf(gid);
  // Versión 130: con invitaciones personales pendientes, el código general va plegado abajo (confundía: se mandaba a todos)
  const hayPend = ms.some(m => m.pending);
  const codeCard = `<div class="card" style="text-align:center">
        <div class="muted small">Código del grupo</div>
        <div style="font-size:1.9rem;font-weight:700;letter-spacing:4px;margin:4px 0">${esc(info.code)}</div>
        <div class="btn-row"><button type="button" class="btn${hayPend ? ' secondary' : ''}" id="sendCode">📤 Enviar por WhatsApp</button><button type="button" class="btn secondary" id="copyCode">Copiar</button></div>
      </div>`;
  // 🔗 Unir una pendiente (o sin app) con alguien que ya entró con cuenta
  const conCuenta = ms.filter(m => !m.guest && m.user_id !== uid);
  const mismo = m => conCuenta.find(x => normName(x.name) === normName(m.name));
  const msg = `Te invito a compartir los regalos de ${info.person_name} (${info.event_name}) en la app Mi Regalario 🎁\n👉 Pulsa aquí para unirte: ${codeLink('unirse', info.code)}\n\nO a mano, código: ${info.code}\n(En la app: Eventos → 🤝 Unirme con un código.)`;
  openSheet({
    title: '🤝 Compartido', cancelLabel: 'Cerrar',
    body: `
      <div class="card"><b>${esc(info.person_name)}</b> · ${esc(info.event_name)}${info.event_date ? ` · ${fmtDate(info.event_date)}` : ''}
        ${l ? `<div class="muted small">En tu lista: ${esc(person(l.personId)?.name || '¿?')} · ${esc(eventOf(l.eventId) ? evName(eventOf(l.eventId)) : '¿?')} <button type="button" class="link" id="linkIt">Cambiar</button></div>` : `<div class="btn-row"><button type="button" class="btn small" id="linkIt">Elegir dónde verlo en mi lista</button></div>`}</div>
      ${hayPend ? '' : codeCard}
      <h2>Quiénes participan (${ms.length})</h2>
      ${hayPend ? `<p class="small" style="margin:-4px 0 8px">📤 Manda a cada persona pendiente <b>su</b> invitación (botón «📤 Invitación» junto a su nombre): así, al aceptar, su parte pasa a su cuenta.</p>` : ''}
      <div class="card">${ms.map(m => `<div class="money-line"><span>${m.guest ? `<button type="button" class="chip" data-guest="${m.guestId}" title="Quitar" style="padding:0 7px">✕</button> ` : owner && m.user_id !== uid ? `<button type="button" class="chip" data-kick="${m.user_id}" title="Quitar del grupo" style="padding:0 7px">✕</button> ` : ''}${esc(m.name || '¿?')}${m.user_id === uid ? ' <span class="muted small">(tú)</span>' : m.guest ? ` <span class="muted small" ${m.declined ? 'style="color:var(--red)"' : ''}>${guestTag(m).trim()}</span>` : ''}${m.pending ? ` <button type="button" class="chip" data-inv="${m.guestId}" title="Enviarle la invitación" style="padding:0 7px">📤 Invitación</button>` : ''}${okChip(m, '')}${m.guest && conCuenta.length ? ` <button type="button" class="chip" data-merge="${m.guestId}" title="Ya está en el grupo con su cuenta" style="padding:0 7px">🔗 ${mismo(m) ? 'Es ' + esc(mismo(m).name) : 'Ya está en el grupo'}</button>` : ''}</span>
        <span class="small">${total ? `pagado ${eur(paidBy(m.user_id))} · ${Math.abs(balance(m.user_id)) < 0.01 ? 'al día ✔' : balance(m.user_id) > 0 ? `<b style="color:var(--green-2)">le deben ${eur(balance(m.user_id))}</b>` : `<b style="color:var(--red)">debe ${eur(-balance(m.user_id))}</b>`}` : ''}</span></div>`).join('')}
        ${ms.length < 2 ? '<p class="muted small" style="margin-bottom:0">Aún no se ha unido nadie más. Añádelos abajo con «📤 Invitar» o mándales el código.</p>' : ''}
        <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap"><input id="guestName" placeholder="Nombre de quien añades" maxlength="40" style="flex:1;min-width:140px;padding:9px 10px;border-radius:10px;border:1px solid var(--line);background:#fff"><button type="button" class="btn small" id="invGuest">📤 Invitar</button><button type="button" class="btn small secondary" id="addGuest">＋ Sin app</button></div>
        <p class="muted small" style="margin:6px 0 0"><b>📤 Invitar</b>: sale ya en el reparto como «pendiente de aceptar», así puedes ponerle su parte en cada regalo; luego le mandas su enlace con lo que le toca. <b>＋ Sin app</b>: solo cuenta en el reparto. Cualquiera del grupo puede añadirlas o quitarlas.</p></div>
      ${hayPend ? `<details class="card"><summary class="small" style="cursor:pointer">🔑 Otra forma de unirse: el código del grupo (sin su parte)</summary>
        <p class="muted small" style="margin:6px 0 0">Ojo: quien entre con este código entra como persona nueva y no recibe la parte que pusiste a las pendientes. Si pasa, usa «🔗 Es…» junto a la pendiente.</p>${codeCard}</details>` : ''}
      <h2>Cuentas</h2>
      <div class="card">
        <div class="money-line"><span>Comprado entre todos</span><b>${eur(total)}</b></div>
        <div class="money-line"><span>A cada uno (${n})</span><b>${uneven ? 'según el reparto de cada regalo' : eur(share)}</b></div>
        ${gs.filter(isIdea).length ? `<div class="money-line muted"><span>💡 Ideas sin comprar</span><span>${eur(sum(gs.filter(isIdea).map(g => num(g.price))))}</span></div>` : ''}
      </div>
      ${paysSection(gid)}
      ${boteSection(gid)}
      <p class="muted small">Los regalos compartidos llevan 🤝. Al abrir uno, en «Lo pagó» se elige quién lo pagó. En tus cuentas solo cuenta tu parte.</p>
      ${l && eventOf(l.eventId) ? `<div class="btn-row"><button type="button" class="btn secondary" id="goEvent">Ver los regalos</button></div>` : ''}
      ${soloYo(gid) ? `<div class="btn-row"><button type="button" class="btn secondary" id="unshareGroup">↩️ Dejar de compartir (quedármelo)</button></div>
      <p class="muted small" style="margin-top:4px">Solo estás tú en este grupo: sus regalos vuelven a ser solo tuyos, en ${esc(info.person_name || 'su persona')}${info.event_name ? ' · ' + esc(info.event_name) : ''}, y el grupo se borra.</p>` : ''}
      <div class="btn-row"><button type="button" class="btn danger small" id="leaveGroup">🚪 Salir de este grupo</button></div>`,
    onOpen: f => {
      bindPays(f, gid);
      bindBotes(f, gid);
      f.querySelector('#sendCode').onclick = () => {
        const url = 'https://wa.me/?text=' + encodeURIComponent(msg);
        if (!NATIVE && navigator.share) navigator.share({ text: msg }).catch(() => {}); else window.open(url, '_blank');
      };
      f.querySelector('#copyCode').onclick = async () => {
        try { await navigator.clipboard.writeText(msg); toast('Copiado. Pégalo en WhatsApp.'); } catch { toast('Código: ' + info.code, 5000); }
      };
      f.querySelector('#linkIt')?.addEventListener('click', () => linkGroupForm(gid));
      // Salir del grupo (versión 105): los regalos compartidos dejan de verse en este aparato; los demás siguen con ellos
      f.querySelector('#unshareGroup')?.addEventListener('click', () => dejarDeCompartir(gid));
      f.querySelector('#leaveGroup').onclick = async () => {
        const mine = balance(uid);
        if (!confirm(`¿Salir del grupo de ${info.person_name}?${Math.abs(mine) > 0.01 ? `\n\nOjo: ${mine > 0 ? `te deben ${eur(mine)}` : `debes ${eur(-mine)}`}. Arregladlo antes.` : ''}\n\nDejarás de ver sus regalos compartidos; los demás seguirán con ellos.`)) return;
        try { await db.api(`group_members?group_id=eq.${gid}&user_id=eq.${uid}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
        catch (e) { return toast('No se ha podido salir: ' + e.message, 5000); }
        const l2 = glinkOf(gid); if (l2) await db.remove(l2.id);
        await db.forget(db.list('gift').filter(g => g.groupId === gid).map(g => g.id));
        closeSheet(); await refreshGroups(); render(); toast('Has salido del grupo');
      };
      // Quien creó el grupo puede quitar a alguien (requiere compartir-quitar.sql)
      f.querySelectorAll('[data-kick]').forEach(b => b.onclick = async () => {
        const m = ms.find(x => x.user_id === b.dataset.kick), owes = balance(m.user_id);
        if (!confirm(`¿Quitar a ${m.name} del grupo?${Math.abs(owes) > 0.01 ? `\n\nOjo: ${owes > 0 ? `le deben ${eur(owes)}` : `debe ${eur(-owes)}`}.` : ''}`)) return;
        try { await db.api(`group_members?group_id=eq.${gid}&user_id=eq.${m.user_id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
        catch (e) { return toast('No se ha podido quitar. ¿Has ejecutado compartir-quitar.sql en Supabase? (' + e.message + ')', 6000); }
        toast(`${m.name} ya no está en el grupo`); reload();
      });
      const reload = async () => { await refreshGroups(); render(); showGroup(gid); };
      f.querySelector('#addGuest').onclick = async () => {
        const name = f.querySelector('#guestName').value.trim();
        if (!name) return toast('Escribe su nombre');
        try { await db.api('group_guests', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ group_id: gid, name }) }); }
        catch (e) { return toast('No se ha podido añadir. ¿Has ejecutado compartir-sin-app.sql en Supabase? (' + e.message + ')', 6000); }
        toast(`${name} añadida al reparto`); reload();
      };
      f.querySelector('#invGuest').onclick = async () => {
        const name = f.querySelector('#guestName').value.trim();
        if (!name) return toast('Escribe su nombre');
        const invite = newInviteToken();
        try { await db.api('group_guests', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ group_id: gid, name, invite }) }); }
        catch (e) { return toast('No se ha podido invitar. ¿Has ejecutado invitar.sql en Supabase? (' + e.message + ')', 6000); }
        await refreshGroups(); render();
        const m = members(gid).find(x => x.invite === invite);
        if (m && confirm(`${name} ya está en el reparto como «pendiente de aceptar».\n\nSi no pagáis a partes iguales, pon antes su parte en cada regalo (✏️ el regalo → ⚖️ Reparto).\n\n¿Le mandas ya la invitación? (Aceptar = mandarla ahora · Cancelar = más tarde, con 📤 Invitación)`)) await sendInvite(gid, m);
        showGroup(gid);
      };
      f.querySelectorAll('[data-merge]').forEach(b => b.onclick = () => {
        const m = ms.find(x => x.guestId === b.dataset.merge), igual = mismo(m);
        if (igual) { if (confirm(`¿«${m.name}${guestTag(m)}» es ${igual.name}, que ya ha entrado con su cuenta?\n\nSu parte en cada regalo, lo que pagó y sus pagos pasarán a ${igual.name}, y «${m.name}${guestTag(m)}» desaparecerá.`)) unirInvitado(gid, m, igual).then(ok => ok && showGroup(gid)); return; }
        openSheet({
          title: '🔗 ¿Quién es?', saveLabel: 'Unir', cancelLabel: '‹ Volver',
          body: `<p style="margin-top:0">«${esc(m.name)}${esc(guestTag(m))}» ya está en el grupo con su cuenta. ¿Quién es?</p>
            ${conCuenta.map((x, i) => `<label class="check"><input type="radio" name="quien" value="${esc(x.user_id)}" ${i ? '' : 'checked'}> ${esc(x.name)}</label>`).join('')}
            <p class="muted small">Su parte en cada regalo, lo que pagó y sus pagos pasarán a esa persona, y «${esc(m.name)}» desaparecerá de la lista.</p>`,
          onSave: async fd => { const x = conCuenta.find(y => y.user_id === fd.get('quien')); if (x && await unirInvitado(gid, m, x)) showGroup(gid); return false; },
          onOpen: f2 => f2.closest('#sheetBody').querySelector('[data-close]').addEventListener('click', e => { e.stopImmediatePropagation(); showGroup(gid); }, true),
        });
      });
      // ✔ Me ha dicho que sí (versión 133): cuenta como aceptada para Mi Cuentario; su enlace sigue valiendo
      f.querySelectorAll('[data-ok]').forEach(b => b.onclick = async () => { if (await dijoQueSi(gid, ms.find(x => x.guestId === b.dataset.ok))) showGroup(gid); });
      f.querySelectorAll('[data-inv]').forEach(b => b.onclick = () => { const m = ms.find(x => x.guestId === b.dataset.inv); if (m) sendInvite(gid, m); });
      f.querySelector('#guestName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); f.querySelector('#invGuest').click(); } });
      f.querySelectorAll('[data-guest]').forEach(b => b.onclick = async () => {
        const m = ms.find(x => x.guestId === b.dataset.guest);
        const paid = paidBy(m.user_id);
        if (!confirm(`¿Quitar a ${m.name} del reparto?${paid ? `\n\nOjo: figura que pagó ${eur(paid)}; esos regalos quedarán como pagados por «otra persona».` : ''}`)) return;
        try { await db.api('group_guests?id=eq.' + encodeURIComponent(m.guestId), { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
        catch (e) { return toast('No se ha podido quitar: ' + e.message, 5000); }
        reload();
      });
      f.querySelector('#goEvent')?.addEventListener('click', () => { closeSheet(); go('evento', l.eventId); });
    },
  });
}

// Guía (PDF) y .apk: van en la carpeta descargas/ de la web. En la app Android se abren en el navegador
// (la app no muestra PDF ni instala por sí misma); con un .apk anterior a la 1.8, se copia el enlace.
const DL = `${location.origin}/descargas/`;
// El .apk se descarga de GitHub: el plan gratis de Firebase no deja alojar archivos «ejecutables»
const APK_URL = 'https://regalos-anuska.github.io/descargas/Regalos.apk';
// Fecha de la guía: va en su enlace para que los móviles no enseñen una copia antigua. Cambiarla al rehacer la guía.
const GUIDE = DL + 'guia.pdf?v=20261207a';
const GUIDE_SHORT = DL + 'guia-corta.pdf?v=20261207a';   // guía de una hoja (versión 90)
async function openExternal(url) {
  if (!NATIVE) return window.open(url, '_blank');
  try { await nativeCall('ShareIn', 'openExternal', { url }); }
  catch {
    try { await navigator.clipboard.writeText(url); } catch { }
    alert(`Abre este enlace en Chrome (lo he copiado, solo tienes que pegarlo):\n\n${url}`);
  }
}

// Vuelta de «Entrar con Google» o del enlace del correo para recuperar la contraseña: la sesión llega en la dirección
async function handleAuthReturn() {
  const h = location.hash.slice(1);
  if (!/(^|&)(access_token|error)=/.test(h)) return;
  const q = new URLSearchParams(h);
  history.replaceState(history.state, '', location.pathname);
  if (q.get('error')) return toast('No se ha podido entrar: ' + (q.get('error_description') || q.get('error')), 7000);
  try { await db.loginWithTokens({ access_token: q.get('access_token'), refresh_token: q.get('refresh_token'), expires_in: q.get('expires_in') }); }
  catch (e) { return toast(e.message, 6000); }
  diag('Entrada ' + (q.get('type') === 'recovery' ? 'con el enlace del correo' : 'con Google'));
  if (q.get('type') === 'recovery') whenUnlocked(() => newPasswordForm(true));
  else toast('¡Dentro! ✔', 3000);
}
// Casilla de contraseña con 👁 para ver lo escrito (versión 108)
const pwField = (label, name, auto) => `<label class="field"><span>${label}</span><span class="pw-wrap"><input name="${name}" type="password" autocomplete="${auto}"><button type="button" class="pw-eye" aria-label="Ver la contraseña" title="Ver la contraseña">👁</button></span></label>`;
document.addEventListener('click', e => {
  const b = e.target.closest('.pw-eye'); if (!b) return;
  e.preventDefault();
  const box = b.closest('form, .card') || document, show = b.textContent === '👁';
  box.querySelectorAll('.pw-wrap input').forEach(i => { i.type = show ? 'text' : 'password'; });
  box.querySelectorAll('.pw-eye').forEach(x => { x.textContent = show ? '🙈' : '👁'; x.title = show ? 'Ocultar la contraseña' : 'Ver la contraseña'; });
});
function newPasswordForm(fromEmail) {
  openSheet({
    title: '🔑 ' + (fromEmail ? 'Contraseña nueva' : 'Cambiar contraseña'), saveLabel: 'Guardar',
    body: `${fromEmail ? '<p style="margin-top:0">Ya has entrado con el enlace del correo. Pon ahora tu contraseña nueva.</p>' : ''}
      ${pwField('Contraseña nueva (mínimo 8 caracteres)', 'p1', 'new-password')}
      ${pwField('Repítela', 'p2', 'new-password')}
      <p class="muted small">Mejor una que no uses en otras webs. Si entras con Google, no la necesitas, pero así también podrás entrar con tu correo.</p>`,
    onSave: async fd => {
      const p1 = fd.get('p1'), p2 = fd.get('p2');
      if (p1.length < 8) throw new Error('Debe tener al menos 8 caracteres.');
      if (p1 !== p2) throw new Error('Las dos no coinciden.');
      await db.setPassword(p1);
      toast('Contraseña guardada ✔', 3000);
    },
  });
}

// 🎁 Novedades: se enseñan una vez al abrir cuando hay algo nuevo desde la última vez (localStorage.newsSeen).
// Al cambiar la app con algo que se note, añadir una entrada arriba con el número de versión nuevo.
const WEB_V = 158;
const NEWS = [
  [157, ['🎁 En «Mis deseos», botón «🎁 Ya lo tengo» para lo que ya te han regalado: sale de tu lista, pero te queda guardado al final, con quién te lo regaló y cuándo. Solo lo ves tú, y si vuelves a pedir lo mismo, la app te avisa.', '🔕 Si alguien quita de su lista algo que ya le has regalado, no te llega el aviso.']],
  [150, ['💰 Nuevo: el Bote en los regalos a medias. Si dais dinero por adelantado a alguien para que compre los regalos, en 🤝 Compartido → «＋ Crear un bote» apuntas quién lo guarda y cuánto pone cada uno. En cada regalo, en «Lo pagó», eliges «💰 Del bote» y ese regalo no crea deudas; verás lo gastado y lo que queda. Sigue funcionando como siempre: si lo paga una persona, las demás le debéis vuestra parte.']],
  [147, ['🚚 Varios seguimientos en un mismo pedido: si el envío cambia de empresa (pasa mucho con los de China), toca el ✏️ junto a «Ver seguimiento» y añade el enlace nuevo. «Ver seguimiento» abre siempre el más reciente, y desde el ✏️ puedes abrir o quitar cualquiera de los guardados.']],
  [146, ['📜 Nuevo: el Historial de regalos, con su botón en la barra de abajo. Busca lo que ya has regalado (por ejemplo, «masajeador») y filtra por persona, año, evento, cómo acabó o quién lo regaló.', '🎄 Al día siguiente de cada evento te pregunta qué pasó con tus regalos: entregado, aún no, lo guardo para otra ocasión, es para otra persona o lo devolví. En la ficha de cada persona, lo de eventos pasados queda plegado por años, y aparte las 💡 ideas que no usaste.', '⚠️ Si apuntas algo parecido a lo que ya le regalaste a esa persona, te avisa.', '✍️ Puedes apuntar regalos de años anteriores, y 📄 enviar el historial en PDF por WhatsApp. Si quien lo recibe usa Mi Regalario, puede 📥 meterlo en su propio historial: le pregunta quién es quién y se acuerda para la próxima vez.']],
  [143, ['📅 Pedidos sin seguimiento con «Entrega acordada»: si te lo traen a casa o lo recoges en la tienda un día concreto, ponle la fecha (y la hora o el sitio). Sale aparte en «📦 Pedidos que espero», te avisa en la campanita el día antes y ese mismo día, y al abrir la app te sale un aviso grande. Con las notificaciones activadas, también te suena en el móvil ese día.']],
  [142, ['🧳 En «¿Dónde lo has guardado?», ✏️ Mis sitios: cambia el icono de cada sitio o bórralo. Tus sitios se ven igual en el móvil y en el PC.', '💻 En el ordenador, las filas de botones que no caben bajan a otra línea en vez de cortarse.']],
  [141, ['🧳 «Guardado en…»: «Maleta» y «Bolsa» salen siempre, y cada sitio lleva su icono según el nombre (🧳 maleta, 🛍️ bolsa, 📦 caja, 🚗 coche, 🚪 armario; los demás 📍).']],
  [140, ['🧳 Nuevo: «Guardado en…» (maleta, bolsa…). Es una marca aparte del estado: vale para regalos en casa o ya envueltos. Solo la ves tú. Ponla en la ficha del regalo o con el botón 🧳 de la lista, y filtra por sitio o por «Sin guardar» para ver qué te falta meter.']],
  [139, ['🎁 Al apuntar un pago en 🤝 Compartido, te pregunta de qué regalos es (con lo que falta de cada uno) y, si alguno está en Mi Cuentario, te ofrece marcarlo allí también.']],
  [138, ['✔ Los pagos que apuntas en 🤝 Compartido ya se ven también en la ficha de cada regalo (se reparten del regalo más antiguo al más nuevo).']],
  [137, ['💸 Regalos a medias y Mi Cuentario: si marcas en la ficha del regalo que alguien te ha pagado su parte, te ofrece marcarlo también en Mi Cuentario. Y si lo marcas allí, te ofrece marcarlo aquí.']],
  [136, ['✔ Si marcas que alguien te ha dicho que sí, su nombre sale normal y el botón pasa a «✔ Aceptado por ti» (tócalo para desmarcarlo). Y si luego dice que no se apunta, el aviso te recuerda borrar su parte en Mi Cuentario.']],
  [135, ['🤝 En la ficha de un regalo a medias (⚖️ Reparto) puedes hacer lo mismo que en 🤝 Compartido: apuntar «💸 Ya me lo ha pagado» (se ve si ya ha pagado su parte), mandar la 📤 Invitación y decir «🔗 Es la misma persona». En 🤝 Compartido, cada pago dice de qué regalo es.']],
  [134, ['✔ «Me ha dicho que sí» también sale en el reparto del regalo (⚖️ Reparto), junto a quien está pendiente de aceptar.']],
  [133, ['⏳ Regalos a medias y Mi Cuentario: quien aún no ha aceptado la invitación no se apunta en Mi Cuentario; cuando acepte, te sale un aviso para pasar su parte. Y si alguien te ha dicho que sí por teléfono, en 🤝 Compartido pulsa «✔ Me ha dicho que sí» junto a su nombre.']],
  [131, ['🔗 Regalos a medias: si alguien entró con el código del grupo y salía dos veces (una como «pendiente»), pulsa «🔗 Es…» junto a la pendiente: su parte, lo que pagó y sus pagos pasan a su cuenta. Y si hay invitaciones pendientes, el código del grupo queda plegado abajo, para no mandarlo por error en lugar de la invitación de cada persona.']],
  [130, ['📤 Regalos a medias: en 🤝 Compartido escribe un nombre y pulsa «📤 Invitar». Esa persona sale ya en el reparto como «pendiente de aceptar», así le pones su parte antes de mandarle nada. La invitación le dice lo que le toca, y puede apuntarse o decir «No me apunto» (te llega un aviso para que decidas qué hacer con su parte).', '☑ En el reparto de cada regalo puedes quitar la marca a quien no participa en ese regalo (no paga nada de él) y añadir a alguien sin salir del regalo: «📤 Invitar» o «＋ Sin app».']],
  [129, ['⚖️ Regalos a medias: al repartir puedes elegir «Iguales», «En %» o «En euros». En euros, pon lo que paga quien pone una cantidad fija y los demás se reparten el resto a partes iguales (por ejemplo, de 72 €: una persona 50 € y las otras tres 7,34 + 7,33 + 7,33). Las partes siempre suman el precio exacto.']],
  [128, ['🧑‍🎄 Encargos: cuando marques «Ya me ha pagado», puedes apuntar el cobro en Mi Cuentario con un toque. Y si lo marcas como pagado en Mi Cuentario, desde allí lo marcas aquí también.']],
  [127, ['🧑‍🎄 Si compras un regalo de parte de otra persona, marca «Es un encargo» y pon su nombre: no cuenta en tus gastos ni presupuestos. Cuando lo compres, el botón «💸 Apuntar en Mi Cuentario que me lo debe…» lo apunta allí como algo que te tiene que pagar.']],
  [126, ['💶 Si marcas un regalo como comprado y no recuerdas el precio, pulsa «🤷 Aún no lo sé»: se guarda igual y sale con «💶 Falta el precio» para ponerlo cuando quieras.', '🎁 Al añadir un regalo, en «Para» puedes elegir «＋ Persona nueva…» y escribir su nombre (o cogerla de tus contactos): se añade a tus personas al guardar, sin tener que ir antes a Personas.']],
  [125, ['🎲 Al crear o editar un evento puedes marcar «Sus regalos son sin destinatario» (por ejemplo, un juego navideño): mientras no tenga ningún regalo, te lo recordará en «Te falta pensar algo». Los eventos sin personas ya no avisan si no lo marcas.']],
  [124, ['🤔 En Personas, si en un evento próximo hay alguien sin ningún regalo (ni una idea), sale «Te falta pensar algo para…». Al tocarlo ves quién y para qué evento, y apuntas la idea en el momento. Y si al crear un evento marcas «🎲 Sus regalos son sin destinatario» (por ejemplo, un juego navideño), te avisa mientras no tenga ningún regalo.']],
  [123, ['⚠️ Pedidos: el aviso de que el evento está cerca sale 15 días antes si aún no tiene seguimiento y 7 días antes si ya está enviado.', '🙋 En los regalos a medias que compró otra persona, si falta el seguimiento te dice a quién preguntar.']],
  [122, ['📦 Si tienes regalos en «Pedido», en Personas sale «Esperas N pedidos». Al tocarlo los ves todos: primero los que no tienen seguimiento (puede que aún no se hayan enviado) y después los ya enviados. Si el evento está cerca, te avisa.']],
  [121, ['🏠 Al tocar «💡 Idea» en un regalo, eliges si está «📦 Pedido» (comprado por internet) o ya «🏠 En casa» (comprado en tienda).', '🚚 En los regalos pedidos puedes pegar el enlace de seguimiento del envío y abrirlo con «Ver seguimiento».']],
  [120, ['🔄 Con Mi Cuentario: si cambias el precio de un regalo compartido que ya habías pasado, pulsa «Actualizarlo en Mi Cuentario» y allí se corrigen el precio y el reparto, sin apuntarlo dos veces.']],
  [119, ['📄 Listas de deseos en PDF, para quien no tiene la app: dentro de una lista, pulsa «📄 Enviar en PDF» y mándala por WhatsApp o imprímela. Salen las fotos, los precios, los corazones y los enlaces para tocarlos; no sale lo que ya está cogido ni lo pausado. En Android hace falta la app 3.2.']],
  [118, ['🔔 Avisos: ya no salen repetidos. En los regalos compartidos cada una ve solo los suyos (antes te llegaban también los de las demás, incluso de lo que habías añadido tú), y en las listas de deseos no se repiten al usar la app en el móvil y en el ordenador.']],
  [116, ['📥 Pedidos de Shein: guarda el correo de confirmación como PDF (Gmail → ⋮ → Imprimir → Guardar como PDF) y compártelo con Mi Regalario. Te enseña los artículos uno a uno, con su foto y su precio, y eliges para quién es cada uno o si no es regalo. Si ya lo tenías como idea, pista o en la lista de deseos de alguien, te lo propone para unirlo en vez de crear otro. Necesita la app nueva (3.1).']],
  [115, ['🎉 El día del cumpleaños de alguien, en Personas sale resaltado con confeti todo el día, para acordarte a simple vista.']],
  [114, ['🤝 Regalos compartidos: al salir de un grupo creado por ti, ya desaparece de la lista. Y dentro del grupo se puede cambiar con qué persona y evento de tu lista se ve («Cambiar»).']],
  [113, ['💸 Regalos a medias: ahora se puede apuntar cuándo alguien paga su parte (un Bizum, en mano…) y las cuentas se ponen al día.', '🛒 Con Mi Cuentario: en un regalo compartido, «Repartirlo también en Mi Cuentario» lo apunta en vuestro grupo de gastos sin escribirlo dos veces (y al revés). Si ya lo tenías apuntado en las dos, te pregunta «¿Es este?» y los une.']],
  [112, ['🗣 Alexa: apunta ideas de regalo hablando («Alexa, abre Mi Regalario» → «apunta un pañuelo para mi hermana») y pregúntale qué te falta por comprar, cuánto llevas gastado o cuál es el próximo cumpleaños. Se enlaza en ⚙️ Ajustes → 🗣 Alexa.']],
  [111, ['🛒 Con la app Mi Cuentario: mantén pulsado un regalo comprado o pedido → Compartir → Mi Cuentario, y se apunta como gasto (lo revisas y guardas). Y al revés: un gasto que te mandan desde Mi Cuentario se abre aquí como regalo nuevo.']],
  [109, ['📇 Al elegir varios contactos, cada uno sale con su foto (o sus iniciales), y si tienes a alguien repetido con distinto teléfono salen los dos para que elijas.']],
  [107, ['🔔 Notificaciones en el móvil Android aunque la app esté cerrada: cambios en las listas que sigues y en los regalos compartidos (juntos cada 10 minutos), avisos del amigo invisible y cumpleaños. Actualiza la app y actívalas en Ajustes → 🔔 Notificaciones.']],
  [106, ['🎁 El logo de la app se ve arriba en la barra y en Ajustes.', '👫 En un regalo para varias personas, la persona elegida en «Para» ya sale marcada en la lista.']],
  [105, ['👫 Un regalo puede ser para varias personas (por ejemplo, papá y mamá): marca «Es para más personas» y el precio se reparte.', '💶 Presupuestos con rango («entre 30 y 40 €») para cada persona, para el evento entero y para el amigo invisible. El evento puede tener su propio presupuesto (útil si cada uno compra un regalo sin saber para quién).', '🤝 Regalos a medias: salir de un grupo, repartos que no sean a partes iguales y, en Cuentas, cuánto te deben o debes en total.', '📆 En Cuentas, lo gastado en Navidad (Nochebuena y Reyes juntos), en cumpleaños y en otros eventos.', '🎁 Logo nuevo.']],
  [104, ['✂️ Al elegir una foto (de una persona o de un regalo) puedes recortarla: arrástrala y acércala para que se vea lo que quieres. También con «✂️ Recortar la foto» en las opciones de la foto.']],
  [103, ['➕ Al bajar por una lista, el botón de añadir se hace pequeño para no tapar nada, y al final de cada pantalla queda un hueco para que se vea lo último.']],
  [102, ['➕ El botón de añadir dice qué añade en cada pantalla: Persona, Regalo, Evento, Sorteo, Deseo o Dinero.']],
  [98, ['🎅 El amigo invisible tiene su propio botón arriba en Eventos.', '👪 Dentro de un evento, cada persona tiene una cabecera de color; tócala para plegar o desplegar sus regalos.']],
  [97, ['🕰 Un evento pasa a «Pasados» (en gris, al final) al día siguiente de su fecha y deja de contar en el presupuesto de los próximos. En Cuentas, abajo, ves lo gastado cada año.']],
  [96, ['🎉 El día del cumpleaños de alguien de tu lista, al abrir la app te sale una tarjeta con su foto y confeti.']],
  [95, ['📇 En la app de Android, «Contactos» enseña todos tus contactos para marcar varios a la vez (en Personas y en el amigo invisible). La primera vez pide permiso para verlos.', '🎅 Al añadir participantes al amigo invisible puedes marcar «Añadir también a mis Personas».']],
  [94, ['📇 El botón «Contactos» está ahora arriba en Personas, junto a buscar. En el ordenador explica cómo sacar tus contactos de Google y te deja marcar solo a quienes quieres añadir (con su foto y su cumpleaños, si los tienen).']],
  [93, ['👪 En Personas puedes buscar por nombre (si tienes más de 6) y ordenar: A-Z, por el evento más próximo o por el próximo cumpleaños.']],
  [90, ['🎂 Cumpleaños: ponlo en la ficha de cada persona (al cogerla de los contactos del móvil se rellena solo, si lo tiene). Unas semanas antes te avisa la campanita para crear su evento, y en Eventos salen los próximos cumpleaños. El plazo del aviso se cambia en Ajustes.', '📄 Nueva guía en una sola hoja, con lo básico en 5 pasos, y la guía completa actualizada: las dos en Ajustes → «Guía y app». Al invitar a alguien se manda la de una hoja.']],
  [89, ['💬 Cada apartado tiene una pequeña ayuda arriba que explica para qué sirve (se quita con la ✕). Y en Ajustes, «👋 Primeros pasos» para ver la presentación de la app.']],
  [88, ['🔔 Regalos compartidos: la campanita te avisa cuando otra persona del grupo añade un regalo, lo pasa a comprado (y quién lo pagó), cambia el precio o lo quita.']],
  [87, ['🤝 En los regalos compartidos que aún son idea ya no hay que decir quién lo pagó: se pregunta al pasarlo a comprado.']],
  [86, ['♥ Los regalos que salen de la lista de deseos de alguien muestran también sus corazones (cuánto lo desea), junto a «⭐ De su lista».']],
  [85, ['🕵️ Lo que recoges tú de cada persona (de WhatsApp o enlaces) ahora se llama «Pistas», para no confundirlo con la lista de deseos que te comparte esa persona.', '⭐ Al pasar algo de su lista de deseos, si ya tenías ese regalo apuntado, te pregunta si es el mismo y los une en vez de repetirlo. En un regalo ya hecho puedes elegir «⭐ Es de su lista de deseos». Los regalos unidos llevan la etiqueta «⭐ De su lista».', '♥ Cuánto deseas algo ahora se marca con corazones en vez de estrellas: la ⭐ queda solo para las listas.']],
  [84, ['⏸ En «Mis deseos» puedes pausar un deseo (botón «⏸ Pausar»): nadie más lo ve hasta que lo actives, sin tener que borrarlo. Los pausados van en un apartado al final.']],
  [82, ['🎁 La app ahora se llama Mi Regalario y tiene dirección nueva: miregalario.web.app (la anterior dejaba de funcionar durante los partidos de fútbol).']],
  [77, ['📤 «Invitar a alguien» (en Ajustes) manda una imagen con lo mejor de la app y, debajo, los enlaces para descargarla.']],
  [71, ['📋 La ubicación de la tienda también se puede guardar sin estar allí: pegando el enlace de Google Maps o buscándola por su nombre.',
        '💰 El rango de precio se escribe en dos casillas: «Desde … hasta …».']],
  [69, ['🎁 Esta ventana de novedades: cuando haya cambios en la app, te los contará aquí.']],
  [68, ['💶 «Comparar precios»: busca el mismo artículo más barato (Google, idealo) o parecidos más baratos (AliExpress, Temu, Shein).',
        '📷 «Buscar por la foto»: Google Lens te enseña tiendas con ese artículo o parecidos.',
        '🖼 La foto tiene un solo botón con todas las opciones (cámara, galería, pegar, Google, dibujo).',
        '💰 Precio: «+ Poner un rango» para escribir «desde – hasta» con el teclado de números.',
        '📍 Tienda: «Estoy aquí» guarda dónde está, y con «📍 Mapa» la abres en Google Maps.']],
  [64, ['📷 Puedes hacer la foto directamente con la cámara.', '🏬 Puedes apuntar en qué tienda lo has visto.']],
  [63, ['⚡ Si la web va lenta o está bloqueada, la app abre la copia guardada en vez de quedarse cargando.']],
  [62, ['🔎 En la ficha de cada persona, filtrar y ordenar los regalos por estado (idea, pedido, en casa…).']],
  [61, ['🔑 Entrar con Google y recuperar la contraseña por correo.']],
];
function newsSheet(all) {
  const seen = +localStorage.newsSeen || 0;
  const list = NEWS.filter(([v]) => all || v > seen);
  localStorage.newsSeen = WEB_V;
  if (!list.length) return;
  openSheet({
    title: '🎁 Novedades', cancelLabel: 'Cerrar',
    body: `<p class="muted small" style="margin-top:0">${all ? 'Lo último que se ha añadido a la app:' : 'Desde la última vez que la abriste:'}</p>
      <ul style="padding-left:20px;margin:0">${list.flatMap(([, it]) => it).map(t => `<li style="margin-bottom:8px">${esc(t)}</li>`).join('')}</ul>`,
  });
}
function checkNews() {
  // Primera vez con esta función: a quien ya usaba la app se le enseñan las novedades recientes; a quien empieza, nada
  if (localStorage.newsSeen == null) localStorage.newsSeen = db.items.size ? 60 : WEB_V;
  if (+localStorage.newsSeen >= WEB_V) return;
  whenUnlocked(() => setTimeout(() => { if (!sheet.open) newsSheet(false); }, 1500));
}

// ¿Hay un .apk más nuevo? (solo en la app Android). descargas/version.json dice cuál es el último.
// Con un .apk anterior al 1.9 no se sabe cuál hay instalado: se da por antiguo.
let apkState = { installed: null, latest: null, checked: false };
const apkNewer = () => !!(apkState.latest && (!apkState.installed || apkState.installed.versionCode < apkState.latest.versionCode));
async function checkApkUpdate() {
  if (!NATIVE || !navigator.onLine) return;
  try { apkState.installed = await nativeCall('ShareIn', 'appInfo'); } catch { apkState.installed = null; }
  try { apkState.latest = await (await fetch(DL + 'version.json', { cache: 'no-store' })).json(); } catch { return; }
  apkState.checked = true;
  if (apkNewer()) {
    await addNotice(`apk:${apkState.latest.versionCode}`, { src: 'apk', text: `📲 Hay una versión nueva de la app (${apkState.latest.versionName}). Toca aquí para ver qué trae y pulsa «Actualizar».` });
    renderBell();
  }
  if (ui.view === 'ajustes' && !sheet.open) render();
}
// Qué trae la app nueva respecto a la instalada (descargas/version.json → changes)
const apkChanges = () => (apkState.latest?.changes || []).filter(c => !apkState.installed || c.code > apkState.installed.versionCode);
async function apkUpdate() {
  toast('Descargando la versión nueva…', 4000);
  try {
    const r = await nativeCall('ShareIn', 'installApk', { url: APK_URL });
    if (r?.needsPermission) alert('Android pide permiso para que Mi Regalario pueda instalar su actualización.\n\nActiva «Permitir de esta fuente» en la pantalla que se ha abierto, vuelve aquí y pulsa otra vez «Actualizar».');
  } catch (e) {
    // .apk anterior al 1.9 (sin instalador propio) o fallo: se descarga con el navegador
    if (!/not implemented|no implementado|is not implemented/i.test(e?.message || '')) toast(e?.message || 'No se ha podido descargar', 4000);
    openExternal(APK_URL);
  }
}

// 📤 Invitar a alguien: el flyer (descargas/flyer.jpg) con el texto y los enlaces como pie de foto.
// App Android: ShareIn.shareFile (.apk 2.5; con uno anterior, solo el texto). Navegador del móvil: menú de compartir.
// Ordenador (si no deja compartir imágenes): se descarga el flyer, se copia el texto y se explica qué hacer.
async function inviteApp() {
  const msg = `🎁 Te recomiendo la app Mi Regalario 👆

📲 Android: ${APK_URL}
🍏 iPhone u ordenador: ${location.origin}/
📘 Guía en una hoja: ${GUIDE_SHORT}`;
  const textOnly = () => window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
  let blob = null;
  try { const r = await fetch(DL + 'flyer.jpg', { cache: 'no-store' }); if (r.ok) blob = await r.blob(); } catch { }
  if (NATIVE) {
    if (!blob) return textOnly();
    try {
      const data = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
      expectReturn();
      await nativeCall('ShareIn', 'shareFile', { data, mime: 'image/jpeg', text: msg, title: 'Invitar con…' });
    } catch { textOnly(); }   // .apk anterior al 2.5: solo el texto
    return;
  }
  const file = blob && new File([blob], 'MiRegalario.jpg', { type: 'image/jpeg' });
  if (file && navigator.canShare?.({ files: [file], text: msg })) {
    try { await navigator.share({ files: [file], text: msg }); } catch { }
    return;
  }
  if (!file) { if (navigator.share) navigator.share({ text: msg }).catch(() => { }); else textOnly(); return; }
  // Ordenador: descargar la imagen y copiar el texto
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'MiRegalario.jpg'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  let copied = true; try { await navigator.clipboard.writeText(msg); } catch { copied = false; }
  const d = document.createElement('dialog');
  d.className = 'mini-dialog';
  d.innerHTML = `<p style="margin-top:0"><b>📤 Invitar a alguien</b></p>
    <p class="small">He descargado la imagen (<b>Regalos.jpg</b>, en Descargas)${copied ? ' y he copiado el texto' : ''}. En WhatsApp:</p>
    <ol class="small" style="padding-left:20px;margin:0 0 10px;line-height:1.5">
      <li>Abre el chat de la persona.</li>
      <li>Pulsa el <b>clip</b> 📎 → <b>Fotos y vídeos</b> y elige <b>Regalos.jpg</b>.</li>
      <li>En el comentario de la foto, ${copied ? 'pulsa <b>Ctrl + V</b> para pegar el texto' : 'pega este texto'}, y envía.</li></ol>
    ${copied ? '' : `<textarea readonly rows="5" style="width:100%">${esc(msg)}</textarea>`}
    <div class="btn-row"><button type="button" class="btn secondary" data-x>Cerrar</button><button type="button" class="btn" data-w>Abrir WhatsApp Web</button></div>`;
  document.body.append(d);
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('[data-w]').onclick = () => { window.open('https://web.whatsapp.com/', '_blank'); d.close(); };
  d.addEventListener('close', () => d.remove());
  d.showModal();
}

// Enlaces con el código ya puesto (https://…/?unirse=CÓDIGO o ?lista=CÓDIGO): abren la app Android (si está
// instalada y la dirección verificada, ver .well-known/assetlinks.json) o la web, con el formulario relleno.
const codeLink = (kind, code) => `${location.origin}/?${kind}=${encodeURIComponent(code)}`;
function handleCodeLink() {
  const q = new URLSearchParams(location.search), g = q.get('unirse'), l = q.get('lista');
  const inv = q.get('inv') || localStorage.pendingInv || '';
  if (inv) {   // invitación con nombre (versión 130): se puede ver sin cuenta; si se dejó a medias por no tener cuenta, se retoma al entrar
    if (q.get('inv')) history.replaceState(history.state, '', location.pathname);
    return whenUnlocked(() => { if (q.get('inv') || db.getSession()) inviteSheet(inv); });
  }
  if (!g && !l) return;
  history.replaceState(history.state, '', location.pathname);   // que no se vuelva a abrir al recargar
  whenUnlocked(() => {
    if (!db.getSession()) return toast('Para usar el código, primero entra con tu cuenta (⚙️ Ajustes) y vuelve a abrir el enlace.', 6000);
    if (g) joinGroupForm(g); else followListForm(l);
  });
}

// ---------- 📤 Invitar con nombre (versión 130, invitar.sql) ----------
// La persona invitada es un «participante sin app» con su propio enlace (invite): sale en el reparto como
// «pendiente de aceptar». Al aceptar (join_invite), lo suyo pasa a su cuenta. Si dice «No me apunto», se avisa a quien la invitó.
const newInviteToken = () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
// Lo que le toca a una persona en los regalos del grupo: [{ t, c (céntimos), idea }]
function partesDe(gid, uid) {
  const ms = members(gid);
  return gifts().filter(g => g.groupId === gid && num(g.price) > 0)
    .map(g => ({ t: g.title || 'Regalo', c: repartoCent(g.price, ms, g)[uid] || 0, idea: isIdea(g) }))
    .filter(x => x.c > 0);
}
function parteTxt(gid, uid) {
  const ps = partesDe(gid, uid);
  if (!ps.length) return '';
  return ps.map(x => `• ${x.t}: ${eur(x.c / 100)}${x.idea ? ' (idea, aún sin comprar)' : ''}`).join('\n') + (ps.length > 1 ? `\nTotal: ${eur(sum(ps.map(x => x.c)) / 100)}` : '');
}
async function sendInvite(gid, m) {
  const info = groupInfo[gid] || {}, share = parteTxt(gid, m.user_id);
  try { await db.api('group_guests?id=eq.' + encodeURIComponent(m.guestId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ share }) }); } catch { }
  const msg = `Hola, ${m.name} 👋 ${localStorage.myName || 'Te'} ${localStorage.myName ? 'te invita' : 'invito'} a compartir los regalos de ${info.person_name} (${info.event_name}) en la app Mi Regalario 🎁\n\n`
    + (share ? `💶 Lo que te toca:\n${share}\n\n` : '')
    + `👉 Pulsa aquí para apuntarte (o para decir que no): ${codeLink('inv', m.invite)}`;
  const sent = JSON.parse(localStorage.invSent || '{}'); sent[m.invite] = share; localStorage.invSent = JSON.stringify(sent);
  if (!NATIVE && navigator.share) navigator.share({ text: msg }).catch(() => {}); else window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
}
// Invitados pendientes a los que aún no se ha mandado lo que les toca ahora
const invPorMandar = gid => { const sent = JSON.parse(localStorage.invSent || '{}');
  return members(gid).filter(m => m.pending && sent[m.invite] !== parteTxt(gid, m.user_id)); };
// Lo que ve quien abre el enlace: quién le invita, a qué, lo que le toca; «Me apunto» o «No me apunto»
async function inviteSheet(tok) {
  let info = null;
  try {
    const c = db.syncConfig();
    const r = await fetch(c.url + '/rest/v1/rpc/invite_info', { method: 'POST', headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_tok: tok }) });
    if (r.ok) info = await r.json();
  } catch { }
  if (!info) { localStorage.removeItem('pendingInv'); return toast('Esta invitación ya no vale: puede que ya la hayas aceptado o que te hayan quitado del grupo.', 6000); }
  openSheet({
    title: '🤝 Te invitan', saveLabel: 'Me apunto',
    body: `
      <p style="margin-top:0">${info.by ? `<b>${esc(info.by)}</b> te invita` : 'Te invitan'} a compartir los regalos de <b>${esc(info.person)}</b> (${esc(info.event)}${info.date ? ' · ' + fmtDate(info.date) : ''}).</p>
      ${info.share ? `<div class="card"><b>💶 Lo que te toca</b><div style="white-space:pre-line;margin-top:4px">${esc(info.share)}</div></div>` : ''}
      ${info.declined ? '<p class="small" style="color:var(--red)">Dijiste que no te apuntabas. Si has cambiado de idea, pulsa «Me apunto».</p>' : ''}
      <label class="field"><span>Tu nombre (lo verán los demás)</span><input name="me" value="${esc(localStorage.myName || info.name || '')}" required></label>
      ${db.getSession() ? '' : '<p class="small">Para apuntarte necesitas una cuenta en la app (es gratis). Al pulsar «Me apunto» te lleva a crearla o a entrar; después vuelve a abrir el enlace.</p>'}
      <div class="btn-row"><button type="button" class="btn danger small" id="noVoy">🙅 No me apunto</button></div>`,
    onOpen: f => {
      f.querySelector('#noVoy').onclick = async () => {
        if (!confirm('¿Seguro que no te apuntas? Se lo diremos a quien te invitó para que reparta tu parte.')) return;
        try {
          const c = db.syncConfig();
          await fetch(c.url + '/rest/v1/rpc/decline_invite', { method: 'POST', headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_tok: tok }) });
        } catch (e) { return toast('No se ha podido enviar: ' + e.message, 5000); }
        localStorage.removeItem('pendingInv'); closeSheet(); toast('Hecho: se lo diremos.', 4000);
      };
    },
    onSave: async fd => {
      const me = String(fd.get('me') || '').trim();
      if (!me) throw new Error('Escribe tu nombre.');
      localStorage.myName = me;
      if (!db.getSession()) { localStorage.pendingInv = tok; closeSheet(); toast('Crea tu cuenta o entra en ⚙️ Ajustes. Después, la invitación se abrirá sola.', 7000); go('ajustes'); return false; }
      let gid;
      try { gid = await db.rpc('join_invite', { p_tok: tok, p_name: me }); }
      catch (e) { throw new Error(/no v[aá]lida/i.test(e.message) ? 'Esta invitación ya no vale.' : 'No se ha podido apuntar: ' + e.message); }
      localStorage.removeItem('pendingInv');
      await refreshGroups();
      if (glinkOf(gid)) { showGroup(gid); return false; }
      linkGroupForm(gid);
      return false;
    },
  });
}

// 🔗 «Es la misma persona» (versión 130): lo del invitado (guest:…) pasa a quien ya entró con su cuenta.
// Manda lo del invitado: su parte sustituye a la que tuviera esa persona. Luego se borra el invitado (y su enlace deja de valer).
async function unirInvitado(gid, m, x) {
  const gk = m.user_id, uk = x.user_id;
  const mover = obj => { if (!obj) return obj; const o = { ...obj }; delete o[uk]; if (gk in o) { o[uk] = o[gk]; delete o[gk]; } return Object.keys(o).length ? o : null; };
  try {
    for (const g of db.list('gift').filter(g => g.groupId === gid)) {
      const n = { ...g, payer: g.payer === gk ? uk : g.payer, split: mover(g.split), splitEur: mover(g.splitEur) };
      if (g.fuera) { const fz = g.fuera.filter(u => u !== uk && u !== gk); if (g.fuera.includes(gk)) fz.push(uk); n.fuera = fz.length ? fz : null; }
      if (g.cfPend?.includes(gk)) n.cfPend = [...new Set(g.cfPend.map(u => u === gk ? uk : u))];
      if (JSON.stringify(n) !== JSON.stringify(g)) await db.save(n);
    }
    for (const p of db.list('gpay').filter(p => p.groupId === gid && (p.from === gk || p.to === gk)))
      await db.save({ ...p, from: p.from === gk ? uk : p.from, to: p.to === gk ? uk : p.to });
    await db.api('group_guests?id=eq.' + encodeURIComponent(m.guestId), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  } catch (e) { toast('No se ha podido unir: ' + e.message, 6000); return false; }
  await refreshGroups(); render();
  toast(`Hecho: lo de «${m.name}» ahora es de ${x.name}`, 4000);
  return true;
}

function joinGroupForm(code = '') {
  if (!db.getSession()) return toast('Primero entra con tu cuenta (en Ajustes).', 4000);
  openSheet({
    title: 'Unirme con un código', saveLabel: 'Unirme',
    body: `
      <label class="field"><span>Código que te han mandado</span><input name="code" value="${esc(code)}" placeholder="Ej: K7P2QX9M" autocapitalize="characters" autocomplete="off" style="text-transform:uppercase;letter-spacing:3px;font-size:1.2rem" required></label>
      <label class="field"><span>Tu nombre (lo verán los demás)</span><input name="me" value="${esc(localStorage.myName || '')}" placeholder="Ej: Anuska" required></label>
      <p class="muted small">Verás los regalos compartidos de esa persona y podrás añadir más. Tus demás datos siguen siendo solo tuyos.</p>`,
    onSave: async fd => {
      const code = (fd.get('code') || '').replace(/[^a-z0-9]/gi, '').toUpperCase(), me = fd.get('me').trim();
      if (!code || !me) throw new Error('Escribe el código y tu nombre.');
      localStorage.myName = me;
      let gid;
      try { gid = await db.rpc('join_group', { p_code: code, p_name: me }); }
      catch (e) { throw new Error(/no v[aá]lido/i.test(e.message) ? 'Ese código no existe. Revísalo.' : 'No se ha podido unir: ' + e.message); }
      await refreshGroups();
      if (glinkOf(gid)) { showGroup(gid); return false; }
      linkGroupForm(gid);
      return false;
    },
  });
}

// Persona nueva al unirse a un grupo o abrir una lista: nombre a mano o cogida de mis contactos (con foto)
const canContacts = () => NATIVE || 'contacts' in navigator;
// Foto de un contacto elegido en Android. Si el contacto tiene varias (sus «copias» de Google, teléfono, Samsung…),
// se deja elegir cuál (ContactPhotosPlugin, .apk 1.7). Con un .apk anterior, la que da el selector, como antes.
async function nativeContactImage(c) {
  let img = c.image?.base64String || '';
  if (img && !img.startsWith('data:')) img = 'data:image/png;base64,' + img;
  if (!c.contactId) return img || null;
  let photos = [];
  try { photos = (await nativeCall('ContactPhotos', 'list', { contactId: String(c.contactId) }))?.photos || []; }
  catch (e) { return img || null; }
  // Quitar repetidas
  const seen = new Set();
  photos = photos.filter(p => { const k = p.image.length + p.image.slice(-80); if (seen.has(k)) return false; seen.add(k); return true; });
  if (photos.length === 0) return img || null;
  if (photos.length === 1) return photos[0].image;
  return choosePhoto(photos);
}
function choosePhoto(photos) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<p style="margin-top:0"><b>Este contacto tiene varias fotos.</b> ¿Cuál pongo?</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:10px">
        ${photos.map((p, i) => `<button type="button" data-i="${i}" style="background:none;border:2px solid ${p.primary ? '#f2b01e' : 'transparent'};border-radius:12px;padding:4px;cursor:pointer">
          <img src="${p.image}" alt="" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:50%">
          <div class="muted small">${esc(p.account || '')}${p.primary ? '<br>⭐ principal' : ''}</div></button>`).join('')}
      </div>
      <div class="btn-row" style="margin-top:12px"><button type="button" class="btn secondary" data-none>Sin foto</button></div>`;
    document.body.append(d);
    let out = null;
    d.addEventListener('click', e => {
      const b = e.target.closest('[data-i]');
      if (b) { out = photos[+b.dataset.i].image; d.close(); }
      else if (e.target.closest('[data-none]')) d.close();
    });
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
  });
}

// Cumpleaños del contacto (solo en la app Android; el navegador no lo da)
const contactBday = c => { const b = c?.birthday; return b?.day && b?.month ? { d: +b.day, m: +b.month, ...(b.year ? { y: +b.year } : {}) } : null; };
async function pickOneContact() {
  if (NATIVE) {
    expectReturn();
    const r = await nativeCall('Contacts', 'pickContact', { projection: { name: true, image: true, birthday: true } });
    const c = r?.contact || {}, nm = c.name || {};
    const name = (nm.display || [nm.given, nm.middle, nm.family].filter(Boolean).join(' ') || '').trim();
    if (!name) return null;
    const img = await nativeContactImage(c);
    let photo = null;
    if (img) try { photo = await withTimeout(fetch(img).then(x => x.blob()).then(b => toDataURL(b, 300, 0.8)), 4000); } catch { }
    return name ? { name, photo, bday: contactBday(c) } : null;
  }
  const [c] = (await pickContacts(false)) || [];
  const name = c && (c.name || []).map(x => (x || '').trim()).find(Boolean);
  return name ? { name, photo: await contactPhoto(c) } : null;
}
const newPersonBlock = name => `<div id="newP" hidden>
  <label class="field"><span>Nombre de la persona nueva</span><input name="newName" value="${esc(name || '')}"></label>
  <div style="display:flex;gap:10px;align-items:center;margin:-4px 0 12px"><span id="npPh"></span>
    ${canContacts() ? '<button type="button" class="btn small secondary" id="npC">📇 Cogerla de mis contactos</button>' : ''}</div></div>`;
function bindNewPerson(form, st) {
  const sel = form.pid, box = form.querySelector('#newP');
  const show = () => { form.querySelector('#npPh').innerHTML = st.photo ? `<img src="${st.photo}" alt="" style="width:44px;height:44px;border-radius:50%;object-fit:cover">` : ''; };
  const upd = () => { box.hidden = sel.value !== ''; };
  sel.addEventListener('change', upd); upd();
  form.querySelector('#npC')?.addEventListener('click', async () => {
    try {
      const c = await pickOneContact();
      if (!c) return toast('No ha llegado ningún contacto.', 3500);
      const same = people().find(p => normName(p.name) === normName(c.name));
      if (same) { sel.value = same.id; upd(); return toast(`${same.name} ya estaba en tu lista: la he elegido`, 3500); }
      form.newName.value = c.name; st.photo = c.photo; show();
    } catch (e) { toast(/permission/i.test(e?.message || '') ? 'Hace falta dar permiso para ver los contactos.' : 'Problema con los contactos: ' + (e?.message || e), 5000); }
  });
}
const saveNewPerson = (fd, st, fallback) => db.save({ kind: 'person', name: (fd.get('newName') || '').trim() || fallback || 'Sin nombre', budget: null, evMigrated: true, notes: '', photo: st.photo || null });

// Al unirse: ¿con qué persona y evento de mi lista corresponde?
function linkGroupForm(gid) {
  const info = groupInfo[gid] || {};
  const ps = people(), evs = activeEvents();
  const pm = ps.find(p => normName(p.name) === normName(info.person_name));
  const em = evs.find(e => normName(e.name) === normName(info.event_name)) || evs.find(e => info.event_date && e.date === info.event_date);
  const st = { photo: null };
  openSheet({
    title: '¿Dónde lo guardo?', saveLabel: 'Guardar',
    body: `
      <p style="margin-top:0">Te has unido a los regalos de <b>${esc(info.person_name)}</b> en <b>${esc(info.event_name)}</b>. ¿Con qué persona y evento de tu lista se corresponde?</p>
      <label class="field"><span>Persona</span><select name="pid">${ps.map(p => `<option value="${p.id}" ${p === pm ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="" ${pm ? '' : 'selected'}>＋ Persona nueva</option></select></label>
      ${newPersonBlock(info.person_name)}
      <label class="field"><span>Evento</span><select name="eid">${evs.map(e => `<option value="${e.id}" ${e === em ? 'selected' : ''}>${esc(evName(e))}</option>`).join('')}<option value="" ${em ? '' : 'selected'}>＋ Nuevo: ${esc(info.event_name)}</option></select></label>`,
    onOpen: form => bindNewPerson(form, st),
    onSave: async fd => {
      let pid = fd.get('pid'), eid = fd.get('eid');
      if (!pid) pid = (await saveNewPerson(fd, st, info.person_name)).id;
      if (!eid) eid = (await db.save({ kind: 'event', name: info.event_name || 'Evento', date: info.event_date || '', icon: '🎁', people: [pid], budgets: {} })).id;
      else { const e = eventOf(eid); if (!inEvent(e, pid)) await db.save({ ...e, people: [...(e.people || []), pid] }); }
      const old = glinkOf(gid);
      await db.save({ ...(old || {}), id: old?.id || await uuidMine('glink:' + gid), kind: 'glink', groupId: gid, personId: pid, eventId: eid });
      try { await db.pullGroup(gid); } catch { }
      closeSheet(); go('evento', eid); toast('¡Listo! Ya compartís los regalos 🤝', 3500);
      return false;
    },
  });
}

// ---------- Listas: «Mis deseos» y las listas que me han compartido ----------
// Mi lista: elementos 'mywish' { listId, title, url, image, price, note }. Una lista por cuenta (tabla wishlists, ver listas.sql).
// Las listas que sigo: sus 'mywish' llegan con la sincronización (solo lectura). 'wlink' (privado) = esa lista → una persona mía.
// Marcas «ya está cogido» (wish_marks): solo las ven quienes siguen la lista, sin saber quién fue; la dueña no las ve.
let listInfo = (() => { try { return JSON.parse(localStorage.listInfo || '{}'); } catch { return {}; } })();
const byNew = (a, b) => (b.created_at || '').localeCompare(a.created_at || '');
const myListId = () => listInfo.mine?.id || localStorage.myListId || '';
const isMyWish = w => !w.listId || w.listId === myListId();
// Pausados (versión 84): paused = true y listId vacío, así el servidor no los manda a quien sigue la lista (pausedList = la lista para volver)
const allMyWishes = () => db.list('mywish').filter(isMyWish).sort(byNew);
const myWishes = () => allMyWishes().filter(w => !w.paused);
const myPaused = () => allMyWishes().filter(w => w.paused && !w.got);
// 🎁 Ya me lo han regalado (versión 157): got = { q: quién, d: fecha, o: ocasión }. Va también con paused = true, así nadie más lo ve
// (ni en las apps sin actualizar) y a quien sigue la lista le consta como quitado, sin decirle el motivo.
const isGot = w => !!(w.paused && w.got);
const myGot = () => allMyWishes().filter(isGot).sort((a, b) => (b.got.d || '').localeCompare(a.got.d || ''));
const gotTxt = w => [w.got.q && `de ${w.got.q}`, w.got.o, w.got.d && fmtDate(w.got.d)].filter(Boolean).join(' · ');
// ¿Ya me regalaron esto? Por el mismo enlace o un nombre muy parecido
function gotDup(title, links = []) {
  const ls = links.map(normLink).filter(l => l.includes('/'));
  return myGot().find(w => wishLinks(w).some(l => ls.includes(normLink(l))) || (title && w.title && (normName(title) === normName(w.title) || pedParecido(title, w.title) >= .7)));
}
const gotAsk = (w, d) => confirm(`🎁 Esto ya te lo regalaron${d.got.q ? ` (${d.got.q})` : ''}: «${myWishLabel(d)}»${gotTxt({ got: { ...d.got, q: '' } }) ? '\n' + gotTxt({ got: { ...d.got, q: '' } }) : ''}.\n\n¿Quieres ponerlo${w ? ` («${w}»)` : ''} en tu lista igualmente?`);
function gotForm(w) {
  const g = w.got || { d: todayISO() }, ya = isGot(w);
  openSheet({
    title: '🎁 Ya me lo han regalado',
    body: `<div class="row" style="gap:10px;margin-bottom:12px">${w.image ? `<img class="thumb" src="${w.image}" alt="">` : '<div class="thumb">🎁</div>'}<div class="grow"><div class="title" style="white-space:normal">${esc(myWishLabel(w))}</div>${hasPrice(w) ? `<div class="muted small">${priceTxt(w)}</div>` : ''}</div></div>
      <p class="muted small" style="margin-top:0">${ya ? 'Solo lo ves tú.' : 'Sale de tu lista y los demás dejan de verlo, sin saber por qué. Aquí te queda guardado, solo para ti.'} Puedes dejar en blanco lo que quieras.</p>
      <label class="field"><span>¿Quién te lo regaló?</span><input name="q" list="gotQ" value="${esc(g.q || '')}" maxlength="60"><datalist id="gotQ">${people().map(p => `<option value="${esc(p.name)}">`).join('')}</datalist></label>
      <label class="field"><span>¿Por qué ocasión?</span><input name="o" list="gotO" value="${esc(g.o || '')}" placeholder="Navidad, cumpleaños…" maxlength="40"><datalist id="gotO">${OCASIONES.map(o => `<option value="${o[0]}">`).join('')}</datalist></label>
      <label class="field"><span>¿Cuándo?</span><input name="d" type="date" value="${esc(g.d || '')}"></label>
      ${ya ? `${linkList(wishLinks(w))}${w.note ? `<p class="small" style="white-space:pre-wrap">💬 ${esc(w.note)}</p>` : ''}
      <button type="button" class="btn secondary" id="gotBack" style="width:100%;margin-top:10px">↩️ Me equivoqué: devolverlo a mi lista</button>
      <button type="button" class="btn secondary" id="gotMore" style="width:100%;margin-top:10px">➕ Quiero otro igual (este se queda aquí)</button>
      <button type="button" class="btn danger" id="gotDel" style="width:100%;margin-top:10px">🗑 Borrarlo del todo</button>` : ''}`,
    onOpen: f => {
      const cur = () => db.items.get(w.id) || w;
      f.querySelector('#gotBack')?.addEventListener('click', async () => { await pauseWish(cur(), false); closeSheet(); });
      f.querySelector('#gotMore')?.addEventListener('click', async () => {
        const { id, got, paused, pausedList, created_at, updated_at, ...rest } = cur();
        await db.save({ ...rest, listId: pausedList || myListId() }); closeSheet(); toastLista('Otro igual, en tu lista para todos');
      });
      f.querySelector('#gotDel')?.addEventListener('click', async () => {
        if (!confirm(`¿Borrar «${myWishLabel(w)}» del todo? No quedará constancia de que ya te lo regalaron.`)) return;
        await db.remove(w.id); closeSheet(); toast('Borrado');
      });
    },
    onSave: async fd => {
      const c = db.items.get(w.id) || w, t = k => String(fd.get(k) || '').trim();
      await db.save({ ...c, got: { q: t('q'), o: t('o'), d: t('d') }, paused: true, pausedList: c.listId || c.pausedList || '', listId: '' });
      toast(ya ? 'Guardado' : '🎁 Guardado en «Ya me lo han regalado», al final de tu lista', 4000);
    },
  });
}
async function pauseWish(w, on) {
  if (on) await db.save({ ...w, paused: true, pausedList: w.listId || '', listId: '' });
  else { const { pausedList, got, ...rest } = w; await db.save({ ...rest, paused: false, listId: pausedList || myListId() }); }
  (on ? toast : toastLista)(on ? '⏸ Pausado: ya no lo ve nadie. Está al final de tu lista.' : '▶ Activado: vuelve a estar en tu lista para todos', 4000);
}
const followedLists = () => Object.values(listInfo.lists || {}).sort((a, b) => (a.owner_name || '').localeCompare(b.owner_name || '', 'es'));
const listWishes = lid => db.list('mywish').filter(w => w.listId === lid).sort(byNew);
const markOf = wid => listInfo.marks?.[wid];
const visibleWishes = lid => listWishes(lid).filter(w => !markOf(w.id));
const wlinkOf = lid => db.list('wlink').find(l => l.listId === lid);
const listsOfPerson = pid => db.list('wlink').filter((l, i, all) => l.personId === pid && listInfo.lists?.[l.listId] && all.findIndex(x => x.listId === l.listId && x.personId === pid) === i);
// Enlaces repetidos (mismo grupo o misma lista, creados en dos dispositivos): se deja uno y se borran los demás.
// Todos los dispositivos eligen el mismo (primero el que apunta a una persona que existe, luego por id).
// Versión 132: hasta ahora, al entrar alguien en un grupo, su móvil podía borrar mi glink (creía que estaba repetido)
// y mis regalos compartidos se quedaban sin persona. Si no tengo glink activo de un grupo, recupero el último mío borrado.
async function recoverGlinks() {
  for (const gid of Object.keys(groupInfo)) {
    if (glinkOf(gid)) continue;
    const c = [...db.items.values()].filter(i => i.kind === 'glink' && i.groupId === gid && i.deleted && isMyGlink(i) && eventOf(i.eventId))
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))[0];
    if (c) { await db.save({ ...c, deleted: false }); diag('Enlace de grupo recuperado: ' + (groupInfo[gid].person_name || gid)); }
  }
}
async function dedupeLinks(kind, key) {
  const by = {};
  for (const l of db.list(kind)) if (kind !== 'glink' || isMyGlink(l)) (by[l[key]] ||= []).push(l);   // los glink de otras cuentas no se tocan
  for (const ls of Object.values(by)) {
    if (ls.length < 2) continue;
    ls.sort((a, b) => (!!person(b.personId) - !!person(a.personId)) || a.id.localeCompare(b.id));
    for (const x of ls.slice(1)) await db.remove(x.id);
    diag(`Enlaces repetidos (${kind}) quitados: ${ls.length - 1}`);
  }
}
const giftFromWish = wid => gifts().find(g => g.fromWish?.wishId === wid);
const wishLinks = w => (w.links?.length ? w.links : (w.url ? [w.url] : [])).filter(Boolean);
const myWishLabel = w => w.title || (w.url ? shortLink(w.url) : 'Sin nombre');
const linkList = ls => ls.map(u => `<a class="link small" href="${esc(u)}" target="_blank" rel="noopener" style="display:block">↗ Abrir ${esc(shortLink(u))}</a>`).join('');

const pedidosYa = new Set();   // para no pedir sin parar el mismo
async function refreshLists() {
  if (!db.getSession()) return;
  try {
    const uid = db.userId();
    const [ls, fs, marks] = await Promise.all([
      db.api('wishlists?select=id,owner,code,owner_name'),
      db.api('wishlist_followers?select=list_id,user_id,name&order=joined_at.asc'),
      db.rpc('list_marks', {}),
    ]);
    const mine = ls.find(l => l.owner === uid) || null;
    const info = {
      mine,
      followers: mine ? fs.filter(f => f.list_id === mine.id && f.user_id !== uid) : [],
      lists: Object.fromEntries(ls.filter(l => l.owner !== uid).map(l => [l.id, l])),
      marks: Object.fromEntries((marks || []).map(m => [m.wish_id, { list: m.list_id, mine: m.mine }])),
    };
    if (mine) localStorage.myListId = mine.id;
    const changed = JSON.stringify(info) !== JSON.stringify(listInfo);
    listInfo = info; localStorage.listInfo = JSON.stringify(info);
    // Lista recién abierta (o en otro dispositivo): bajar también sus deseos antiguos
    const keep = new Set([...Object.keys(info.lists), mine?.id, localStorage.myListId].filter(Boolean));
    const pulled = JSON.parse(localStorage.pulledLists || '[]').filter(id => keep.has(id));
    for (const id of Object.keys(info.lists)) if (!pulled.includes(id)) { await db.pullList(id); pulled.push(id); }
    localStorage.pulledLists = JSON.stringify(pulled);
    // Deseos míos que se guardaron antes de saber cuál es mi lista: yo los veía, pero no salían para nadie (versión 154)
    if (mine) for (const w of db.list('mywish').filter(w => !w.listId && !w.paused)) await db.save({ ...w, listId: mine.id });
    // Deseos que la dueña ha pausado: el servidor ya no los manda; se olvidan aquí (vuelven si los activa)
    for (const id of Object.keys(info.lists)) {
      const srv = await db.api('items?select=id,updated_at,deleted&list_id=eq.' + encodeURIComponent(id)), have = new Set(srv.map(r => r.id));
      // Los que me faltan o tengo antiguos (la sincronización se los pudo saltar): se piden otra vez (versión 154)
      const falta = srv.filter(r => {
        const mio = db.items.get(r.id), k = r.id + r.updated_at;
        if (mio ? Date.parse(r.updated_at) - Date.parse(mio.updated_at || 0) <= 1000 : r.deleted) return false;
        return !pedidosYa.has(k) && pedidosYa.add(k);
      }).map(r => r.id);
      if (falta.length) { await db.pullIds(falta); diag(`Lista ${info.lists[id].owner_name || ''}: recuperados ${falta.length} cambios`); }
      const hid = listWishes(id).filter(w => !w.deleted && !have.has(w.id)).map(w => w.id);
      if (hid.length) await db.forget(hid);
    }
    // Listas que ya no veo: se olvidan sus deseos en este dispositivo
    const gone = [...db.items.values()].filter(i => i.kind === 'mywish' && i.listId && !keep.has(i.listId)).map(i => i.id);
    if (gone.length) await db.forget(gone);
    await dedupeLinks('wlink', 'listId');
    await checkGoneWishes();
    await detectListChanges();
    if (changed && !sheet.open) render();
  } catch (e) { /* sin listas.sql en Supabase o sin conexión */ }
}

async function markWish(w, on) {
  try { await db.rpc(on ? 'mark_wish' : 'unmark_wish', { p_list: w.listId, p_wish: w.id }); }
  catch (e) { toast(`No se ha podido ${on ? 'quitar' : 'deshacer'}: ${navigator.onLine ? e.message : 'no hay conexión'}`, 4000); return false; }
  await refreshLists(); render();
  return true;
}

function myWishRow(w, actions = '') {
  const line = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  return `<div class="card row clickable" data-act="${isMyWish(w) ? 'edit-mywish' : 'view-mywish'}" data-id="${w.id}" style="padding:8px 10px">
    ${w.image ? `<img class="thumb" src="${w.image}" alt="">` : `<div class="thumb">${w.url ? '🔗' : '⭐'}</div>`}
    <div class="grow">
      <div class="title small">${esc(myWishLabel(w))}</div>
      ${starsHtml(w)}
      ${hasPrice(w) ? `<div class="muted small">${priceTxt(w)}</div>` : ''}
      ${w.title && w.url ? `<div class="muted small" style="${line}">${esc(shortLink(w.url))}${wishLinks(w).length > 1 ? ` <b>+${wishLinks(w).length - 1}</b>` : ''}</div>` : ''}
      ${hasShop(w) ? `<div class="muted small" style="${line}">${shopTxt(w)} ${mapBtn(w)}</div>` : ''}
      ${w.note ? `<div class="muted small" style="${line}">💬 ${esc(w.note)}</div>` : ''}
      ${isGot(w) && gotTxt(w) ? `<div class="small">🎁 ${esc(gotTxt(w))}</div>` : ''}
    </div>${actions && isMyWish(w) ? `<div class="wish-acts">${actions}</div>` : actions}</div>`;
}

function viewListas() {
  const mine = myWishes(), fs = listInfo.followers || [];
  const per = people().map(p => [p, wishesOf(p.id)]).filter(([, ws]) => ws.length);
  return `
  <h2>⭐ Mis deseos</h2>
  <div class="card row clickable" data-act="open-list" data-id="me">
    <div class="thumb">⭐</div>
    <div class="grow"><div class="title">Mi lista de deseos</div>
      <div class="muted small">${mine.length} deseo${mine.length === 1 ? '' : 's'} · ${fs.length ? '👀 la ven ' + esc(fs.map(f => f.name || '¿?').join(', ')) : 'sin compartir'}</div></div>
  </div>
  <h2>🎁 Listas que me han compartido</h2>
  ${followedLists().map(l => {
    const n = visibleWishes(l.id).length, pl = wlinkOf(l.id), p = pl && person(pl.personId);
    return `<div class="card row clickable" data-act="open-list" data-id="${l.id}">
      ${p ? avatar(p) : '<div class="thumb">⭐</div>'}
      <div class="grow"><div class="title">Lista de ${esc(l.owner_name || '¿?')}</div>
        <div class="muted small">${n} deseo${n === 1 ? '' : 's'} disponible${n === 1 ? '' : 's'}</div></div></div>`;
  }).join('') || '<div class="card muted small">Nadie te ha compartido su lista todavía. Si te mandan un código, pulsa el botón de abajo.</div>'}
  <div class="btn-row"><button class="btn secondary" data-act="follow-list">🔗 Abrir una lista con un código</button></div>
  <h2>🕵️ Pistas sobre cada persona</h2>
  <p class="muted small" style="margin:-4px 4px 8px">Lo que vas pillando tú que le gustaría a cada persona (desde WhatsApp o con enlaces). Solo lo ves tú.</p>
  ${per.map(([p, ws]) => {
    const k = ws.filter(w => wishSt(w) === 'pending').length;
    return `<div class="card row clickable" data-act="open-person-wishes" data-id="${p.id}">${avatar(p)}
      <div class="grow"><div class="title">${esc(p.name)}</div><div class="muted small">${k ? `⭐ ${k} por revisar` : 'todo revisado 👍'} · ${ws.length} en total</div></div></div>`;
  }).join('') || '<div class="card muted small">Todavía no has recogido pistas de nadie.</div>'}`;
}

function viewMyList() {
  const ws = myWishes(), ps = myPaused(), gs = myGot(), fs = listInfo.followers || [];
  const gotBtn = w => `<button class="btn small secondary" data-act="wish-got" data-id="${w.id}" title="Ya me lo han regalado: guardarlo aparte">🎁 Ya lo tengo</button>`;
  return `<div class="card">
    <div class="muted small">Ve apuntando lo que te gustaría que te regalaran, en cualquier momento del año. No cuenta en ningún presupuesto.</div>
    <div class="small" style="margin-top:6px">${fs.length ? '👀 La ven: <b>' + esc(fs.map(f => f.name || '¿?').join(', ')) + '</b>' : '<span class="muted">Todavía no la has compartido con nadie.</span>'}</div>
    <div class="btn-row"><button class="btn small" data-act="share-list">📤 Compartir mi lista</button><button class="btn small secondary" data-act="reset-list">🔄 Actualizar para todos</button><button class="btn small secondary" data-act="pdf-list" data-id="me">📄 Enviar en PDF</button></div>
  </div>
  <button class="btn secondary small" data-act="paste-chat" data-id="__me" style="margin-bottom:8px">📋 Pegar mensajes de WhatsApp</button>
    <button class="btn secondary small" data-act="chat-file" data-id="__me" style="margin-bottom:8px">📂 Abrir chat exportado</button>
  ${ws.map(w => myWishRow(w, `<button class="btn small secondary" data-act="wish-pause" data-id="${w.id}" title="Pausar: que nadie lo vea por ahora">⏸ Pausar</button>${gotBtn(w)}`)).join('') || '<div class="empty">Aún no hay nada.<br>Pulsa <b style="display:inline;font-size:1rem">+</b> para añadir un deseo.</div>'}
  ${ps.length ? `<h2>⏸ Pausados (${ps.length})</h2>
    <p class="muted small" style="margin:-4px 4px 8px">Nadie más los ve, así que nadie te los regalará. Actívalos cuando te decidas.</p>
    <div class="paused">${ps.map(w => myWishRow(w, `<button class="btn small" data-act="wish-unpause" data-id="${w.id}">▶ Activar</button>${gotBtn(w)}`)).join('')}</div>` : ''}
  ${gs.length ? `<details class="hist" id="gotBox" ${ui.gotOpen ? 'open' : ''}><summary>🎁 Ya me lo han regalado (${gs.length})</summary>
    <p class="muted small" style="margin:8px 4px">Solo lo ves tú. Toca uno para cambiarlo o volver a pedirlo.</p>
    ${gs.map(w => myWishRow(w)).join('')}</details>` : ''}`;
}

function viewOtherList(l) {
  const all = listWishes(l.id), vis = all.filter(w => !markOf(w.id)), mineMarked = all.filter(w => markOf(w.id)?.mine);
  const pl = wlinkOf(l.id), p = pl && person(pl.personId), who = esc(l.owner_name || 'esta persona');
  const acts = w => {
    const g = giftFromWish(w.id);
    return `<div style="display:flex;flex-direction:column;gap:6px">
      ${g ? `<button class="btn small secondary" data-act="edit-gift" data-id="${g.id}" title="Ya está en tus regalos">💡✔</button>` : `<button class="btn small" data-act="wish-idea" data-id="${w.id}" title="Pasar a mis ideas">💡</button>`}
      <button class="btn small secondary" data-act="wish-mark" data-id="${w.id}" title="Ya está cogido: quitarlo para los demás">✔ Cogido</button></div>`;
  };
  return `<div class="card">
    <div class="muted small">Lo que a ${who} le gustaría que le regalaran.<br>💡 lo pasa a tus ideas${p ? ` para <b>${esc(p.name)}</b>` : ''}. ✔ Cogido lo quita para los demás que ven esta lista: ${who} lo sigue viendo y nadie sabe quién fue.</div>
    ${p ? '' : `<div class="btn-row"><button class="btn small" data-act="link-list" data-id="${l.id}">Elegir a quién corresponde en mi lista</button></div>`}
    ${vis.length ? `<div class="btn-row"><button class="btn small secondary" data-act="pdf-list" data-id="${l.id}">📄 Enviar en PDF (a quien no tiene la app)</button></div>` : ''}
  </div>
  ${vis.map(w => myWishRow(w, acts(w))).join('') || '<div class="card muted small">No queda nada disponible en esta lista.</div>'}
  ${mineMarked.length ? `<h2>✔ Quitados por ti (${mineMarked.length})</h2>
    <p class="muted small" style="margin:-4px 4px 8px">Los demás ya no los ven. Si fue un error, deshazlo.</p>
    ${mineMarked.map(w => myWishRow(w, `<button class="btn small secondary" data-act="wish-unmark" data-id="${w.id}">↩ Deshacer</button>`)).join('')}` : ''}
  <div class="btn-row"><button class="btn danger small" data-act="unfollow-list" data-id="${l.id}">Dejar de ver esta lista</button></div>`;
}

function myWishForm(w = {}) {
  const st = { photo: w.image || null, loc: w.shopLoc || null };
  openSheet({
    title: w.id ? 'Mi deseo' : 'Nuevo deseo',
    body: `
      ${photoField(st.photo, false, '⭐')}
      <label class="field"><span>¿Qué te gustaría?</span><input name="title" value="${esc(w.title || '')}" placeholder="Ej: Unos auriculares"></label>
${shopField(w)}
      <div class="field"><span class="muted small">Dónde comprarlo (enlaces, si los tienes)</span>
        <div id="links" style="margin-top:4px">${(wishLinks(w).length ? wishLinks(w) : ['']).map(linkRow).join('')}</div>
        ${linkList(wishLinks(w))}
        <button type="button" class="btn small secondary" id="addLink" style="margin-top:4px">+ Otro enlace</button>
        ${compareRow()}
      </div>
      <div class="field"><span>¿Cuánto lo deseas?</span><div class="stars big" id="wStars">${[1, 2, 3, 4, 5].map(k => `<button type="button" class="${k <= (+w.stars || 0) ? 'on' : ''}" data-k="${k}">♥︎</button>`).join('')}</div></div>
      ${priceField(w, 'Precio aproximado (€)')}
      <label class="field"><span>Notas (talla, color, modelo…)</span><textarea name="note">${esc(w.note || '')}</textarea></label>
      ${w.id ? `<button type="button" class="btn secondary" id="pauseW" style="width:100%;margin-top:10px">${w.paused ? '▶ Activar (que vuelvan a verlo)' : '⏸ Pausar (que nadie lo vea por ahora)'}</button>
      <button type="button" class="btn secondary" id="gotW" style="width:100%;margin-top:10px">🎁 Ya me lo han regalado</button>
      <button type="button" class="btn danger" id="delW" style="width:100%;margin-top:10px">Quitar de mi lista</button>` : ''}`,
    onOpen: form => {
      const show = bindPhoto(form, st, 800, '⭐');
      bindPrice(form); bindShopLoc(form, st);
      st.stars = +w.stars || 0;
      form.querySelector('#wStars').addEventListener('click', e => {
        const k = +e.target.closest('[data-k]')?.dataset.k; if (!k) return;
        st.stars = st.stars === k ? 0 : k;
        form.querySelectorAll('#wStars button').forEach(b => b.classList.toggle('on', +b.dataset.k <= st.stars));
      });
      form.querySelector('.photo-pick').insertAdjacentHTML('afterend', '<p class="muted small" id="linkInfo" hidden style="margin:-4px 0 12px"></p>');
      form.querySelector('.ph-opts').insertAdjacentHTML('beforeend', '<button type="button" class="btn small secondary" id="pickIcon">🎨 Poner un dibujo</button>');
      form.querySelector('#pickIcon').onclick = async () => { const ph = await pickIcon(form.title.value); if (ph) { st.photo = ph; show(); } };
      const links = form.querySelector('#links');
      links.addEventListener('change', e => { const v = e.target.value?.trim(); if (e.target.name === 'link' && v && !st.photo) fillFromLink(form, st, show, v); });
      form.querySelector('#addLink').onclick = () => { links.insertAdjacentHTML('beforeend', linkRow()); links.lastElementChild.querySelector('input').focus(); };
      links.addEventListener('click', e => {
        if (e.target.closest('.rm-link')) { const r = e.target.closest('.link-row'); if (links.children.length > 1) r.remove(); else r.querySelector('input').value = ''; }
      });
      if (!w.id && w.url && !st.photo) fillFromLink(form, st, show, w.url);
      form.querySelector('#pauseW')?.addEventListener('click', async () => { await pauseWish(db.items.get(w.id) || w, !w.paused); closeSheet(); });
      form.querySelector('#gotW')?.addEventListener('click', () => gotForm(db.items.get(w.id) || w));
      form.querySelector('#delW')?.addEventListener('click', async () => {
        if (!confirm(`¿Quitar «${myWishLabel(w)}» de tu lista? Dejará de verse para todos.

Si alguien ya lo tenía apuntado, se le avisará.`)) return;
        await db.remove(w.id); closeSheet(); toast('Quitado de tu lista');
      });
    },
    onSave: async fd => {
      const title = fd.get('title').trim(), links = fd.getAll('link').map(x => x.trim()).filter(Boolean), url = links[0] || '';
      if (!title && !url) throw new Error('Escribe qué te gustaría (o pega un enlace).');
      const ya = (!w.id || title !== (w.title || '') || links.join() !== wishLinks(w).join()) && gotDup(title, links);
      if (ya && !gotAsk('', ya)) return false;
      await db.save({
        ...w, kind: 'mywish', listId: w.paused ? '' : (w.listId || myListId()), title, url, links,
        ...parsePrice(priceInput(fd)), stars: st.stars || 0, note: fd.get('note').trim(), shop: (fd.get('shop') || '').trim(), shopLoc: st.loc || null, image: st.photo,
        // En el móvil el formulario ya ha leído la tienda; si se guarda en el PC, el móvil lo intentará luego
        ...(st.photo || !url ? { previewTried: true } : tried(false)),
      });
      toastLista('Guardado en tu lista');
    },
  });
}

// Deseo de una lista ajena: solo se ve (no se puede cambiar)
function otherWishView(w) {
  const l = listInfo.lists?.[w.listId] || {}, g = giftFromWish(w.id), mk = markOf(w.id);
  openSheet({
    title: 'Deseo de ' + (l.owner_name || '¿?'), cancelLabel: 'Cerrar',
    body: `
      ${w.image ? `<img class="big-img wish-img" src="${w.image}" alt="">` : ''}
      <div class="card" style="margin-top:10px">
        <div class="title" style="white-space:normal">${esc(myWishLabel(w))}</div>
        ${starsHtml(w)}
        ${hasPrice(w) ? `<div>${priceTxt(w)}</div>` : ''}
        ${linkList(wishLinks(w))}
        ${hasShop(w) ? `<div class="small" style="margin-top:6px">${shopTxt(w)} ${mapBtn(w)}</div>` : ''}
        ${w.title ? compareRow(w.title, !!w.image) : ''}
        ${w.note ? `<div class="small" style="white-space:pre-wrap;margin-top:6px">💬 ${esc(w.note)}</div>` : ''}
      </div>
      ${g ? '<p class="muted small">Ya está en tus regalos.</p>' : ''}
      <div class="btn-row">
        ${g ? '' : '<button type="button" class="btn" id="oIdea">💡 Pasar a mis ideas</button>'}
        ${mk ? (mk.mine ? '<button type="button" class="btn secondary" id="oUnmark">↩ Deshacer «cogido»</button>' : '') : '<button type="button" class="btn secondary" id="oMark">✔ Ya está cogido</button>'}
      </div>`,
    onOpen: f => {
      f.querySelector('#oIdea')?.addEventListener('click', () => wishToIdea(w.id));
      f.querySelector('#oMark')?.addEventListener('click', async () => { if (await askMark(w)) closeSheet(); });
      f.querySelector('#oUnmark')?.addEventListener('click', async () => { if (await markWish(w, false)) { closeSheet(); toast('Vuelve a estar en la lista para todos'); } });
    },
  });
}

async function askMark(w) {
  const l = listInfo.lists?.[w.listId] || {};
  if (!confirm(`¿Quitar «${myWishLabel(w)}» de la lista para los demás?\n\n${l.owner_name || 'Su dueña'} lo seguirá viendo y nadie sabrá que fuiste tú. Podrás deshacerlo.`)) return false;
  const ok = await markWish(w, true);
  if (ok) toast('Quitado para los demás');
  return ok;
}

function wishToIdea(id) {
  const w = db.items.get(id), l = wlinkOf(w.listId);
  if (!l || !person(l.personId)) return linkListForm(w.listId, () => wishToIdea(id));
  // ¿Ya hay un regalo igual (mismo nombre o enlace) que no venga de esta lista? Entonces se une en vez de repetirlo
  const dup = findDuplicate({ personId: l.personId, title: w.title || '', links: wishLinks(w) });
  if (dup && dup.fromWish?.wishId !== w.id && confirm(`Ya tienes el regalo «${dup.title}» para ${person(l.personId).name}.\n\n¿Es el mismo que «${myWishLabel(w)}» de su lista de deseos?\n\nAceptar = unirlos (te avisará si cambia en su lista). Cancelar = crear otro regalo.`))
    return linkGiftToWish(dup, w);
  giftForm({}, {
    personId: l.personId, title: w.title || '', links: wishLinks(w), photo: w.image || null,
    price: w.price ?? null, priceMin: w.priceMin ?? null, priceMax: w.priceMax ?? null, notes: w.note || '', shop: w.shop || '', shopLoc: w.shopLoc || null, fromWish: { listId: w.listId, wishId: w.id },
  });
}

// Une un regalo que ya existía con un deseo de una lista compartida (versión 85)
async function linkGiftToWish(g, w) {
  const cur = db.items.get(g.id) || g, { _map, ...rest } = cur;
  await db.save({ ...rest, fromWish: { listId: w.listId, wishId: w.id }, photo: cur.photo || w.image || null, shop: cur.shop || w.shop || '' });
  toast(`Unido: «${cur.title}» es el de su lista de deseos. Te avisará si cambia.`, 4000);
  render();
}
// Elegir a mano de qué deseo de su lista sale un regalo (desde el formulario del regalo)
function pickWishFor(pid) {
  return new Promise(res => {
    const ws = listsOfPerson(pid).flatMap(l => listWishes(l.listId).filter(w => !w.deleted));
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<p style="margin-top:0"><b>¿Cuál de su lista de deseos es?</b></p>
      <div style="max-height:55vh;overflow:auto">${ws.map(w => `<button type="button" class="btn secondary" data-w="${w.id}" style="width:100%;margin-bottom:6px;text-align:left;display:flex;gap:8px;align-items:center">
        ${w.image ? `<img src="${w.image}" alt="" style="width:40px;height:40px;object-fit:cover;border-radius:8px">` : '⭐'}<span>${esc(myWishLabel(w))}</span></button>`).join('') || '<p class="muted small">Su lista está vacía.</p>'}</div>
      <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button></div>`;
    document.body.append(d);
    let out = null;
    d.addEventListener('click', e => { const b = e.target.closest('[data-w]'); if (b) { out = db.items.get(b.dataset.w); d.close(); } if (e.target.closest('[data-x]')) d.close(); });
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
  });
}

// Al comprar un regalo sacado de una lista compartida: ¿quitarlo de esa lista para los demás? (se pregunta una vez)
async function offerUnmark(g) {
  const fw = g?.fromWish;
  if (!fw || fw.asked || !bought(g)) return;
  const w = db.items.get(fw.wishId), l = listInfo.lists?.[fw.listId];
  if (!w || w.deleted || !l || markOf(w.id)) return;
  const cur = db.items.get(g.id);
  if (cur) await db.save({ ...cur, fromWish: { ...fw, asked: true } });
  if (confirm(`«${g.title}» está en la lista de deseos de ${l.owner_name}.\n\n¿Lo quito de su lista para los demás, para que nadie más lo compre? ${l.owner_name} lo seguirá viendo y nadie sabrá que fuiste tú. Podrás deshacerlo desde su lista.`)) {
    if (await markWish(w, true)) toast('Quitado de la lista para los demás', 3000);
  }
}

// ¿Ya se lo he dado? Entregado, o comprado para un evento que ya pasó (salvo «no se lo di», «aún sin dar» o guardado para otra vez)
const dadoYa = g => g.final !== 'nodado' && !g.eraPara && (g.status === 'entregado' || (bought(g) && !g.luego && isPast(eventOf(g.eventId))));
// ¿Este deseo de una lista ajena ya se lo he regalado yo? Entonces que lo quite de su lista es lo normal: sin avisos (versión 157).
// Por el enlace con el regalo; si lo apunté a mano, por la misma persona y el mismo nombre (y que lo pidiera antes de dárselo).
function deseoDado(lid, wid, title, creado = '') {   // creado: por si el deseo ya se ha olvidado en este aparato
  const linked = gifts().filter(g => g.fromWish?.wishId === wid);
  if (linked.length) return linked.every(dadoYa);
  const pid = wlinkOf(lid)?.personId, t = normName(title);
  if (!pid || !t) return false;
  const same = gifts().filter(g => isFor(g, pid) && normName(g.title) === t);
  if (!same.every(dadoYa)) return false;
  const desde = (db.items.get(wid)?.created_at || creado).slice(0, 10), aTiempo = d => !d || desde <= d;
  return same.some(g => aTiempo(eventOf(g.eventId)?.date || g.dadoEl))
    || hgifts().some(h => h.personId === pid && !h.de && (h.fin || 'dado') === 'dado' && normName(h.title) === t && aTiempo(h.d));
}

// Regalo sacado de una lista ajena cuyo deseo ya no está (la dueña lo borró u otra persona lo marcó como cogido).
// Mismo aviso en los dos casos, para no dar pistas del motivo. Se avisa una vez (fromWish.gone, se sincroniza).
async function checkGoneWishes() {
  const pulled = JSON.parse(localStorage.pulledLists || '[]'), news = [];
  for (const g0 of gifts()) {
    const fw = g0.fromWish;
    if (!fw?.listId || !listInfo.lists?.[fw.listId] || !pulled.includes(fw.listId) || dadoYa(g0)) continue;
    const w = db.items.get(fw.wishId), mk = w && markOf(w.id);
    const gone = !w || !!w.deleted || !!(mk && !mk.mine);
    if (gone === !!fw.gone) continue;
    const cur = db.items.get(g0.id); if (!cur) continue;
    const { gone: _, ...rest } = fw;
    await db.save({ ...cur, fromWish: gone ? { ...rest, gone: todayISO() } : rest });
    if (gone) news.push(g0);
  }
  if (!news.length) return;
  for (const g of news) await addNotice(`gift:${g.id}:gone:${todayISO()}`, { src: 'gift', giftId: g.id,
    text: `⚠️ «${g.title}» ya no está en la lista de deseos de ${listInfo.lists[g.fromWish.listId]?.owner_name || '¿?'}: ${bought(g) ? 'si ya lo has comprado, mira si puedes devolverlo o cambiarlo.' : 'mejor no lo compres.'} (Puede que ya no lo quiera o que alguien se haya adelantado.)` });
  renderBell();
  toast(`🔔 ${news.length === 1 ? 'Un regalo tuyo ya no está' : news.length + ' regalos tuyos ya no están'} en la lista de deseos de donde lo sacaste. Míralo en los avisos.`, 6000);
}

// ¿Con qué persona de mi lista se corresponde una lista compartida?
function linkListForm(lid, then) {
  const l = listInfo.lists?.[lid] || {}, ps = people();
  const pm = ps.find(p => normName(p.name) === normName(l.owner_name)), st = { photo: null };
  openSheet({
    title: '¿De quién es esta lista?', saveLabel: 'Guardar',
    body: `
      <p style="margin-top:0">Es la lista de deseos de <b>${esc(l.owner_name || '¿?')}</b>. ¿Con qué persona de tu lista se corresponde? Ahí irán las ideas que saques de ella.</p>
      <label class="field"><span>Persona</span><select name="pid">${ps.map(p => `<option value="${p.id}" ${p === pm ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="" ${pm ? '' : 'selected'}>＋ Persona nueva</option></select></label>
      ${newPersonBlock(l.owner_name)}`,
    onOpen: form => bindNewPerson(form, st),
    onSave: async fd => {
      let pid = fd.get('pid');
      if (!pid) pid = (await saveNewPerson(fd, st, l.owner_name)).id;
      const old = wlinkOf(lid);
      await db.save({ ...(old || {}), id: old?.id || await uuidMine('wlink:' + lid), kind: 'wlink', listId: lid, personId: pid });
      if (then) { then(); return false; }
      closeSheet(); go('lista', lid); toast(`Lista de ${l.owner_name} guardada ⭐`, 3000);
      return false;
    },
  });
}

async function createMyList(name) {
  const [l] = await db.api('wishlists?select=id,owner,code,owner_name', {
    method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ code: newCode(), owner_name: name }),
  });
  listInfo = { ...listInfo, mine: l, followers: [] };
  localStorage.myListId = l.id; localStorage.listInfo = JSON.stringify(listInfo);
  for (const w of db.list('mywish').filter(w => !w.listId)) await db.save(w.paused ? { ...w, pausedList: l.id } : { ...w, listId: l.id });
}

async function shareMyList() {
  if (!db.getSession()) return toast('Para compartir tu lista tienes que entrar con tu cuenta (en Ajustes).', 4000);
  if (!listInfo.mine) await refreshLists();
  if (listInfo.mine) return showMyListShare();
  openSheet({
    title: 'Compartir mi lista', saveLabel: 'Crear código',
    body: `
      <p style="margin-top:0">Te daré un código para mandarlo por WhatsApp. Quien lo tenga podrá ver tu lista, pero no cambiarla.</p>
      <label class="field"><span>Tu nombre (lo verán los demás)</span><input name="me" value="${esc(localStorage.myName || '')}" placeholder="Ej: Anuska" required></label>`,
    onSave: async fd => {
      const me = fd.get('me').trim();
      if (!me) throw new Error('Escribe tu nombre.');
      localStorage.myName = me;
      try { await createMyList(me); }
      catch (e) { throw new Error('No se ha podido crear. ¿Has ejecutado listas.sql en Supabase? (' + e.message + ')'); }
      showMyListShare();
      return false;
    },
  });
}

function showMyListShare() {
  const m = listInfo.mine, fs = listInfo.followers || [];
  const msg = `Te comparto mi lista de deseos de la app Mi Regalario ⭐\n👉 Pulsa aquí para verla: ${codeLink('lista', m.code)}\n\nO a mano, código: ${m.code}\n(En la app: Listas → 🔗 Abrir una lista con un código.)`;
  openSheet({
    title: '⭐ Compartir mi lista', cancelLabel: 'Cerrar',
    body: `
      <div class="card" style="text-align:center">
        <div class="muted small">Código de tu lista</div>
        <div style="font-size:1.9rem;font-weight:700;letter-spacing:4px;margin:4px 0">${esc(m.code)}</div>
        <div class="btn-row"><button type="button" class="btn" id="sendCode">📤 Enviar por WhatsApp</button><button type="button" class="btn secondary" id="copyCode">Copiar</button></div>
      </div>
      <h2>Quién la ve (${fs.length})</h2>
      <div class="card">${fs.map(f => `<div class="money-line"><span>${esc(f.name || '¿?')}</span><button type="button" class="chip" data-unshare="${f.user_id}">✕ Dejar de compartir</button></div>`).join('') || '<p class="muted small" style="margin:0">Todavía nadie. Mándales el código.</p>'}</div>
      <p class="muted small">La ven pero no pueden cambiarla. Si alguien marca que algo ya está cogido, desaparece para los demás; tú lo sigues viendo y no sabrás quién fue.</p>`,
    onOpen: f => {
      f.querySelector('#sendCode').onclick = () => {
        if (!NATIVE && navigator.share) navigator.share({ text: msg }).catch(() => {}); else window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
      };
      f.querySelector('#copyCode').onclick = async () => {
        try { await navigator.clipboard.writeText(msg); toast('Copiado. Pégalo en WhatsApp.'); } catch { toast('Código: ' + m.code, 5000); }
      };
      f.querySelectorAll('[data-unshare]').forEach(b => b.onclick = async () => {
        const who = fs.find(x => x.user_id === b.dataset.unshare);
        if (!confirm(`¿Dejar de compartir tu lista con ${who?.name || 'esta persona'}? Ya no la verá (podrás volver a mandarle el código).`)) return;
        try { await db.api(`wishlist_followers?list_id=eq.${m.id}&user_id=eq.${b.dataset.unshare}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
        catch (e) { return toast('No se ha podido: ' + e.message, 4000); }
        await refreshLists(); showMyListShare();
      });
    },
  });
}

function followListForm(code = '') {
  if (!db.getSession()) return toast('Primero entra con tu cuenta (en Ajustes).', 4000);
  openSheet({
    title: 'Abrir una lista', saveLabel: 'Abrir',
    body: `
      <label class="field"><span>Código que te han mandado</span><input name="code" value="${esc(code)}" placeholder="Ej: K7P2QX9M" autocapitalize="characters" autocomplete="off" style="text-transform:uppercase;letter-spacing:3px;font-size:1.2rem" required></label>
      <label class="field"><span>Tu nombre (lo verá quien te la compartió)</span><input name="me" value="${esc(localStorage.myName || '')}" placeholder="Ej: Anuska" required></label>
      <p class="muted small">Verás su lista de deseos y podrás pasar cosas a tus ideas o marcar que ya están cogidas.</p>`,
    onSave: async fd => {
      const code = (fd.get('code') || '').replace(/[^a-z0-9]/gi, '').toUpperCase(), me = fd.get('me').trim();
      if (!code || !me) throw new Error('Escribe el código y tu nombre.');
      localStorage.myName = me;
      let lid;
      try { lid = await db.rpc('follow_list', { p_code: code, p_name: me }); }
      catch (e) {
        throw new Error(/propia/i.test(e.message) ? 'Ese es el código de tu propia lista 🙂'
          : /no v[aá]lido/i.test(e.message) ? 'Ese código no existe. Revísalo (los de los regalos compartidos se ponen en Eventos).'
          : 'No se ha podido abrir: ' + e.message);
      }
      await refreshLists();
      if (wlinkOf(lid)) { closeSheet(); go('lista', lid); return false; }
      linkListForm(lid);
      return false;
    },
  });
}

// ---------- 🎅 Amigo invisible (requiere amigo.sql) ----------
// El sorteo vive solo en el servidor (tablas ss, ss_people, ss_excl). La organizadora nunca ve el resultado:
// cada participante lo descubre en amigo.html?c=CÓDIGO. Quien lo ve con su cuenta recibe un evento (ss_mine).
let ssInfo = { list: [], people: {}, excl: {}, loaded: 0, missing: false, sig: '' };
const ssOf = id => ssInfo.list.find(s => s.id === id);
const ssPeople = id => (ssInfo.people[id] || []).slice().sort((a, b) => a.name.localeCompare(b.name, 'es'));
const ssExcl = id => ssInfo.excl[id] || [];
const ssNotes = id => ssInfo.notes?.[id] || [];
const amigoUrl = s => new URL('amigo.html?c=' + s.code, location.href).href;
const ssMissing = e => /404|PGRST20|does not exist|schema cache/i.test(e?.message || '');

async function refreshAmigo(force) {
  if (!db.getSession()) return;
  if (!force && Date.now() - ssInfo.loaded < 15000) return;
  ssInfo.loaded = Date.now();
  try {
    const [list, ps, ex, ns] = await Promise.all([
      db.api('ss?select=*&order=created_at.desc'),
      db.api('ss_people?select=id,ss_id,name,photo,claimed_at,seen_before,user_id&order=created_at.asc'),
      db.api('ss_excl?select=*'),
      // Avisos de los participantes (versión 53; sin el amigo.sql nuevo, no hay)
      db.api('ss_notes?select=id,ss_id,from_person,about_person,kind,message,created_at&done_at=is.null&order=created_at.asc').catch(() => []),
    ]);
    list.forEach(x => { x.date = x.date ? String(x.date).slice(0, 10) : null; });
    const sig = JSON.stringify([list, ps, ex, ns]);
    const people = {}, excl = {}, notes = {};
    ps.forEach(p => (people[p.ss_id] ||= []).push(p));
    ex.forEach(x => (excl[x.ss_id] ||= []).push(x));
    ns.forEach(x => (notes[x.ss_id] ||= []).push(x));
    const changed = sig !== ssInfo.sig || ssInfo.missing;
    ssInfo = { list, people, excl, notes, loaded: Date.now(), missing: false, sig };
    // Aviso nuevo: se dice una vez
    const seenN = new Set(JSON.parse(localStorage.amigoNotesSeen || '[]'));
    const fresh = ns.filter(x => !seenN.has(x.id));
    if (fresh.length) {
      localStorage.amigoNotesSeen = JSON.stringify(ns.map(x => x.id));
      const s1 = list.find(x => x.id === fresh[0].ss_id);
      toast(`📨 ${fresh.length === 1 ? 'Tienes un aviso' : `Tienes ${fresh.length} avisos`} en el amigo invisible «${s1?.name || ''}». Míralo en Eventos.`, 6000);
    }
    if (changed && (ui.view === 'eventos' || ui.view === 'amigo')) render();
  } catch (e) {
    if (ssMissing(e)) { const was = ssInfo.missing; ssInfo.missing = true; if (!was && ui.view === 'eventos') render(); }
  }
}

// Sorteos que he desvelado con mi cuenta → evento con la persona que me tocó y el presupuesto
async function syncAmigoEvents() {
  if (!db.getSession() || ssInfo.missing) return;
  let rows;
  try { rows = await db.rpc('ss_mine', {}); } catch { return; }
  const mine = new Set();
  for (const r of rows || []) {
    const evId = await uuidFrom('amigo-ev:' + r.person_id);
    mine.add(evId);
    let ev = db.items.get(evId);
    if (ev?.deleted) continue;                       // lo borraste: no se vuelve a crear
    if (ev && r.ss_id && ev.amigoSs !== r.ss_id) ev = await db.save({ ...ev, amigoSs: r.ss_id, amigoGone: null });
    const tag = (r.round || 1) + ':' + (r.receiver_name || '');
    if (ev ? ev.amigoTag === tag : !r.receiver_name) continue;
    let pid = null;
    if (r.receiver_name) {
      const norm = normText(r.receiver_name);
      let p = people().find(x => normText(x.name) === norm);
      if (!p) {
        const id = await uuidFrom('amigo-p:' + r.person_id + ':' + norm);
        const cur = db.items.get(id);
        p = cur && !cur.deleted ? cur : await db.save({ id, kind: 'person', name: r.receiver_name, budget: null, evMigrated: true, notes: '', photo: r.receiver_photo || null });
      }
      pid = p.id;
    }
    const name = (/amigo/i.test(r.ss_name || '') ? r.ss_name : 'Amigo invisible ' + (r.ss_name || '')).trim();
    const b = num(r.budget), bm = num(r.budget_min);
    if (!ev) {
      await db.save({ id: evId, kind: 'event', name, date: r.ss_date || '', icon: '🎅', people: [pid], budgets: b ? { [pid]: b } : {}, budgetsMin: bm ? { [pid]: bm } : {}, amigoTag: tag, amigoPerson: pid, amigoSs: r.ss_id || null });
      toast(`🎅 ${name}: añadido a tus eventos`, 4000);
    } else {
      // Se repitió el sorteo: se quita a la persona de antes y se pone la nueva (si ya ha vuelto a entrar)
      const old = ev.amigoPerson;
      const ppl = (ev.people || []).filter(x => x !== old);
      if (pid && !ppl.includes(pid)) ppl.push(pid);
      const budgets = { ...(ev.budgets || {}) };
      if (old) delete budgets[old];
      if (pid && b) budgets[pid] = b;
      await db.save({ ...ev, people: ppl, budgets, amigoTag: tag, amigoPerson: pid });
      toast(pid ? `🎅 ${name}: con el sorteo repetido te toca ${r.receiver_name}` : `🎅 ${name}: se ha repetido el sorteo y lo anterior no vale. Vuelve a abrir el enlace.`, 7000);
    }
  }
  // Eventos de sorteos que ya no me salen: ¿se ha borrado el sorteo? (si solo me liberaron el nombre, sigue existiendo)
  const lost = db.list('event').filter(e => e.amigoSs && !e.amigoGone && !mine.has(e.id));
  if (!lost.length) return;
  let alive;
  try { alive = await db.rpc('ss_alive', { p_ids: [...new Set(lost.map(e => e.amigoSs))] }) || []; } catch { return; }
  for (const e of lost.filter(e => !alive.includes(e.amigoSs))) {
    await db.save({ ...e, amigoGone: todayISO() });
    await addNotice(`amigo-gone:${e.id}`, { src: 'amigo-gone', eventId: e.id, text: `🗑️ La organización ha borrado el amigo invisible «${e.name}»: ya no es válido.` });
    if (ui.view === 'evento' && ui.personId === e.id) render();
    askRemoveGoneAmigo(e);
  }
}

async function askRemoveGoneAmigo(e) {
  const n = gifts().filter(g => g.eventId === e.id).length;
  if (!confirm(`🗑️ La organización ha borrado el amigo invisible «${e.name}».\n\nEse sorteo ya NO es válido, así que se recomienda borrar este evento de tu lista.${n ? `\n\nSus ${n} regalo${n === 1 ? '' : 's'} no se borran: pasan a «Sin evento».` : ''}\n\n¿Lo borro ahora?`)) {
    return toast('Lo tienes marcado con ⚠️ en Eventos, por si lo quieres borrar luego.', 5000);
  }
  await removeEvent(db.items.get(e.id));
  if (ui.view === 'evento' && ui.personId === e.id) go('eventos'); else render();
  toast('Evento borrado');
}

// Arriba de la pestaña Eventos: elegir entre los eventos y el amigo invisible (versión 98)
function evTabs() {
  const n = ssInfo.list?.length || 0, notes = (ssInfo.list || []).some(s => ssNotes(s.id).length), on = localStorage.evTab === 'amigo';
  return `<div class="ev-tabs"><button class="${on ? '' : 'on'}" data-act="ev-tab" data-v="ev">📅 Eventos</button><button class="${on ? 'on' : ''}" data-act="ev-tab" data-v="amigo">🎅 Amigo invisible${n ? ` (${n})` : ''}${notes ? ' <span class="ev-dot"></span>' : ''}</button></div>`;
}
function amigoSection() {
  let body;
  if (!db.getSession()) body = '<div class="card muted small">Para organizar un amigo invisible hay que entrar con tu cuenta (⚙️ Ajustes).</div>';
  else if (ssInfo.missing) body = '<div class="card muted small">Falta preparar el servidor: ejecuta <b>amigo.sql</b> en Supabase (mira GUIA.md).</div>';
  else body = ssInfo.list.map(s => {
    const ps = ssPeople(s.id), seen = ps.filter(p => p.claimed_at).length;
    return `<div class="card clickable" data-act="open-amigo" data-id="${s.id}"><div class="row">
      <div style="font-size:2rem">🎅</div>
      <div class="grow"><div class="title">${esc(s.name || 'Sin nombre')}</div>
        <div class="muted small">${[s.date ? fmtDate(s.date) : '', `${ps.length} participante${ps.length === 1 ? '' : 's'}`, s.budget ? bTxt(s.budget_min, s.budget) : ''].filter(Boolean).join(' · ')}</div>
        <div class="small">${s.drawn_at ? `✅ Sorteado · lo han visto ${seen} de ${ps.length}` : '⏳ Sin sortear'}</div>
        ${ssNotes(s.id).length ? `<div class="small" style="color:var(--red);font-weight:600;margin-top:2px">📨 ${ssNotes(s.id).length} aviso${ssNotes(s.id).length === 1 ? '' : 's'} sin leer</div>` : ''}</div></div></div>`;
  }).join('') || `<div class="empty"><b>🎅</b>Aún no tienes ningún amigo invisible.<br>Pulsa <b style="display:inline;font-size:1rem">＋</b> para organizar uno.</div>`;
  return `<h2>🎅 Amigo invisible</h2>${body}`;
}

function viewAmigo(s) {
  const ps = ssPeople(s.id), ex = ssExcl(s.id);
  const seen = ps.filter(p => p.claimed_at).length, drawn = !!s.drawn_at;
  // En cuanto alguien ha visto su resultado (aunque luego se liberara su nombre), el sorteo ya no se puede tocar
  const locked = !!s.locked_at || ps.some(p => p.claimed_at || p.seen_before);
  const nameOf = id => ps.find(p => p.id === id)?.name || '¿?';
  const prev = s.avoid_prev ? ssOf(s.avoid_prev) : null;
  const others = ssInfo.list.filter(x => x.id !== s.id);
  const nts = ssNotes(s.id);
  const pOf = id => ps.find(p => p.id === id);
  const notesCard = nts.length ? `<div class="card" style="border:2px solid var(--red)">
    <div class="title">📨 Avisos de los participantes (${nts.length})</div>
    ${nts.map(n => { const ab = pOf(n.about_person); return `<div style="border-top:1px solid var(--line, #e4dfd6);padding-top:8px;margin-top:8px">
      <div class="small"><b>${esc(pOf(n.from_person)?.name || 'Alguien')}</b> · <span class="muted">${new Date(n.created_at).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></div>
      <div class="small" style="white-space:pre-wrap;margin:4px 0">${esc(n.message)}</div>
      <div class="chips" style="padding:0">
        ${n.kind === 'auto' ? ''
          : n.kind === 'error' && n.from_person && n.about_person && n.from_person !== n.about_person
          ? `<button class="chip" data-act="note-fix-amigo" data-id="${n.id}">🔄 Arreglar la equivocación</button>`
          : ab && ab.claimed_at ? `<button class="chip" data-act="note-release-amigo" data-id="${n.id}">🔓 Liberar «${esc(ab.name)}»</button>` : ''}
        <button class="chip" data-act="note-done-amigo" data-id="${n.id}">✔ Hecho</button></div></div>`; }).join('')}
    <p class="muted small" style="margin:8px 0 0">Liberar un nombre no desvela nada: esa persona vuelve a entrar con el enlace y le sale la misma persona de antes.</p></div>` : '';
  return `${notesCard}
  <div class="card">
    <div class="muted small">${[s.date ? '📅 ' + fmtDate(s.date) : 'Sin fecha', s.budget ? '💶 ' + bTxt(s.budget_min, s.budget) : 'Sin presupuesto'].join(' · ')}</div>
    ${s.description ? `<div class="small" style="white-space:pre-wrap;margin-top:6px">${esc(s.description)}</div>` : ''}
    <div class="btn-row"><button class="btn secondary small" data-act="edit-amigo" data-id="${s.id}">✏️ Editar</button></div>
  </div>
  ${drawn ? `<div class="card">
      <div><b>✅ Sorteo hecho.</b> Lo han visto ${seen} de ${ps.length}.</div>
      <div class="muted small">Nadie puede ver quién regala a quién, tampoco tú: cada uno lo descubre con el enlace.</div>
      <div class="btn-row"><button class="btn" data-act="share-amigo" data-id="${s.id}">📤 Enviar el enlace</button><button class="btn secondary" data-act="mine-amigo" data-id="${s.id}">🎁 Ver el mío</button></div>
    </div>`
    : s.round > 1 ? `<div class="card small" style="border:2px solid var(--red)">⚠️ <b>Has repetido el sorteo desde cero.</b> Cambia a la gente si hace falta, pulsa <b>🎲 Hacer el sorteo</b> y vuelve a enviar el enlace: el mensaje avisará de que lo anterior ya no vale.</div>`
    : `<div class="card muted small">Añade a los participantes (mínimo 3), pon las limitaciones si las hay y pulsa <b>🎲 Hacer el sorteo</b>. Después envías el enlace por WhatsApp.</div>`}
  <h2>Participantes (${ps.length})</h2>
  ${ps.map(p => {
    const no = ex.filter(x => x.giver === p.id).map(x => nameOf(x.receiver));
    return `<div class="card"><div class="row">${avatar(p)}
      <div class="grow"><div class="title">${esc(p.name)}</div>
        ${no.length ? `<div class="muted small">🚫 No regala a: ${esc(no.join(', '))}</div>` : ''}
        ${drawn ? `<div class="small">${p.claimed_at ? '✅ Ya lo ha visto' : p.seen_before ? '🔓 Nombre liberado: puede volver a entrar' : '⏳ Todavía no ha entrado'}</div>` : ''}</div></div>
      <div class="chips" style="padding:8px 0 0">
        ${!locked ? `<button class="chip" data-act="excl-amigo" data-id="${p.id}">🚫 Limitaciones</button><button class="chip" data-act="rm-amigo-person" data-id="${p.id}">✕ Quitar</button>` : ''}
        ${p.claimed_at ? `<button class="chip" data-act="release-amigo" data-id="${p.id}">🔓 Liberar su nombre</button>` : ''}
      </div></div>`;
  }).join('') || '<div class="card muted small">Todavía no hay nadie.</div>'}
  ${!locked ? `<div class="btn-row">
      <button class="btn secondary small" data-act="add-amigo-people" data-id="${s.id}">👪 De mis personas</button>
      ${NATIVE || 'contacts' in navigator ? `<button class="btn secondary small" data-act="add-amigo-contact" data-id="${s.id}">📇 De los contactos</button>` : ''}
      <button class="btn secondary small" data-act="add-amigo-name" data-id="${s.id}">✍️ Escribir un nombre</button></div>
    ${others.length ? `<div class="card small" style="margin-top:10px">🔁 No repetir parejas de: <b>${prev ? esc(prev.name) : 'ninguno'}</b>
      <button class="chip" data-act="prev-amigo" data-id="${s.id}" style="margin-left:6px">Cambiar</button></div>` : ''}
    <div class="btn-row"><button class="btn" data-act="draw-amigo" data-id="${s.id}" style="width:100%">🎲 ${drawn ? 'Repetir el sorteo' : 'Hacer el sorteo'}</button></div>`
    : `<p class="muted small">Como ya hay quien lo ha visto, no se pueden cambiar los participantes ni repetir el sorteo. Si alguien cambia de móvil o eligió un nombre que no era el suyo, pulsa <b>🔓 Liberar su nombre</b>: al volver a entrar le saldrá la misma persona.</p>
    <div class="card small">Si alguien se apunta o se borra a última hora, puedes <b>repetir el sorteo desde cero</b> (es excepcional: lo que salió antes deja de valer para todos).
      <div class="btn-row"><button class="btn danger small" data-act="reset-amigo" data-id="${s.id}">⚠️ Repetir el sorteo desde cero</button></div></div>`}
  <div class="btn-row" style="margin-top:18px">
    <button class="btn secondary small" data-act="copy-amigo" data-id="${s.id}">🔁 Preparar el del año que viene</button>
    <button class="btn danger small" data-act="del-amigo" data-id="${s.id}">🗑 Borrar sorteo</button></div>`;
}

function amigoForm(s = {}) {
  openSheet({
    title: s.id ? 'Editar amigo invisible' : '🎅 Nuevo amigo invisible',
    body: `
      <label class="field"><span>Nombre</span><input name="name" value="${esc(s.name || '')}" placeholder="Amigo invisible primos" required></label>
      <label class="field"><span>Fecha del intercambio</span><input type="date" name="date" value="${esc(s.date || '')}"></label>
      ${rangeField('Presupuesto por persona (€)', s.budget_min, s.budget)}
      <label class="field"><span>Descripción (lugar, normas…)</span><textarea name="description" placeholder="Comida en casa de la abuela. Nada de calcetines 😄">${esc(s.description || '')}</textarea></label>
      <label class="field"><span>Tu nombre (lo verán los participantes, para saber a quién avisar)</span><input name="owner_name" value="${esc(s.owner_name ?? localStorage.myName ?? '')}" placeholder="Ej: Ana"></label>`,
    onSave: async fd => {
      const name = fd.get('name').trim();
      if (!name) throw new Error('Escribe un nombre.');
      const br = rangeIn(fd.get('bmin'), fd.get('bmax'));
      const body = { name, date: fd.get('date') || null, budget: br?.max || null, ...(br?.min || s.budget_min ? { budget_min: br?.min || null } : {}), description: fd.get('description').trim(), owner_name: fd.get('owner_name').trim() };
      if (body.owner_name) localStorage.myName = localStorage.myName || body.owner_name;
      // Sin el amigo.sql de la versión 53 no existe la columna owner_name: se guarda sin ella
      // Sin amigo-rango.sql (versión 105) no existe budget_min: se guarda sin el mínimo y se avisa
      const send = async (path, opts) => { for (let i = 0; i < 3; i++) { try { return await db.api(path, { ...opts, body: JSON.stringify(body) }); } catch (e) {
        if (/owner_name/.test(e.message) && 'owner_name' in body) { delete body.owner_name; continue; }
        if (/budget_min/.test(e.message) && 'budget_min' in body) { delete body.budget_min; toast('El mínimo del presupuesto no se ha guardado: falta ejecutar amigo-rango.sql en Supabase.', 6000); continue; }
        throw e; } } };
      if (s.id) await send(`ss?id=eq.${s.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' } });
      else {
        const [row] = await send('ss', { method: 'POST', headers: { Prefer: 'return=representation' } });
        await refreshAmigo(true); go('amigo', row.id); return;
      }
      await refreshAmigo(true); render();
    },
  });
}

// Foto pequeña para el sorteo (la ven todos los participantes)
async function ssPhoto(src) {
  if (!src) return null;
  try { return await withTimeout(fetch(src).then(r => r.blob()).then(b => toDataURL(b, 160, 0.75)), 5000); } catch { return null; }
}
// Casilla «Añadir también a mis Personas» al añadir participantes nuevos (versión 95). Sin marcar la primera vez;
// luego recuerda lo último elegido (localStorage.amigoAlsoPeople). Solo crea a los que no estén ya en Personas.
const alsoPeopleBox = () => `<label class="check" style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)"><input type="checkbox" name="alsoPeople" ${localStorage.amigoAlsoPeople === '1' ? 'checked' : ''}> 👪 Añadir también a mis Personas <span class="muted small">(los que no estén ya)</span></label>`;
async function alsoPeople(fd, cards) {
  const on = fd.get('alsoPeople') === 'on';
  localStorage.amigoAlsoPeople = on ? '1' : '0';
  if (!on) return;
  const n = await addVCards(cards, true);
  if (n) toast(`También ${n === 1 ? 'está' : 'están'} ya en tus Personas (${n}).`, 3500);
}
async function addAmigoPeople(ssId, list) {
  const have = new Set(ssPeople(ssId).map(p => normText(p.name)));
  const rows = [], dup = [];
  for (const x of list) {
    const n = (x.name || '').trim();
    if (!n) continue;
    if (have.has(normText(n))) { dup.push(n); continue; }
    have.add(normText(n));
    rows.push({ ss_id: ssId, name: n, photo: await ssPhoto(x.photo) });
  }
  if (rows.length) {
    try { await db.api('ss_people', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(rows) }); }
    catch (e) { return toast('No se ha podido: ' + amigoErr(e), 5000); }
  }
  await refreshAmigo(true); render();
  toast(rows.length ? `${rows.length} añadido${rows.length === 1 ? '' : 's'}${dup.length ? ` (${dup.join(', ')} ya estaba${dup.length === 1 ? '' : 'n'})` : ''}` : dup.length ? 'Ya estaba en el sorteo' : 'No se ha añadido nadie', 3500);
}
const amigoErr = e => { const m = String(e?.message || e); const j = m.match(/"message":"([^"]+)"/); return j ? j[1] : m; };

function amigoFromPeople(ssId) {
  const have = new Set(ssPeople(ssId).map(p => normText(p.name)));
  const ps = people().filter(p => !have.has(normText(p.name)));
  if (!ps.length) return toast('No hay más personas en tu lista. Usa los contactos o escribe el nombre.', 4000);
  openSheet({
    title: 'Elegir de mis personas', saveLabel: 'Añadir',
    body: ps.map(p => `<label class="check" style="margin-bottom:8px;display:flex;align-items:center;gap:10px"><input type="checkbox" name="p" value="${p.id}"> ${avatar(p, 'sm')} ${esc(p.name)}</label>`).join(''),
    onSave: async fd => {
      const sel = fd.getAll('p').map(id => db.items.get(id)).filter(Boolean);
      if (!sel.length) throw new Error('Marca al menos una persona.');
      closeSheet();
      await addAmigoPeople(ssId, sel.map(p => ({ name: p.name, photo: p.photo })));
      return false;
    },
  });
}

async function amigoFromContacts(ssId) {
  try {
    if (NATIVE) {
      const cards = await phoneContacts();
      if (cards?.length) return contactChooser({ cards, have: new Set(ssPeople(ssId).map(p => normText(p.name))), title: '📇 ¿Quién participa?',
        intro: 'Marca a quienes participan en el sorteo.', extra: alsoPeopleBox(),
        onAdd: async (sel, fd) => {
          const list = []; for (const c of sel) list.push({ name: c.name, photo: await cardPhoto(c) });
          await addAmigoPeople(ssId, list);
          await alsoPeople(fd, sel.map((c, k) => ({ ...c, photo: list[k].photo })));
        } });
      if (cards) return toast('No hay contactos en el móvil.', 3500);
      expectReturn();
      const r = await nativeCall('Contacts', 'pickContact', { projection: { name: true, image: true, birthday: true } });
      const c = r?.contact || {}, nm = c.name || {};
      const name = (nm.display || [nm.given, nm.middle, nm.family].filter(Boolean).join(' ') || '').trim();
      if (!name) return toast('El contacto elegido no tiene nombre.', 3500);
      const img = await nativeContactImage(c);
      return addAmigoPeople(ssId, [{ name, photo: img || null }]);
    }
    const cs = await pickContacts(true);
    if (!cs?.length) return toast('No ha llegado ningún contacto.', 3500);
    const list = [];
    for (const c of cs) list.push({ name: (c.name || []).map(x => (x || '').trim()).find(Boolean), photo: await contactPhoto(c) });
    await addAmigoPeople(ssId, list);
  } catch (e) {
    toast(/permission/i.test(e?.message || '') ? 'Hace falta dar permiso para ver los contactos.' : 'Problema con los contactos: ' + (e?.message || e), 5000);
  }
}

function amigoNameForm(ssId) {
  openSheet({
    title: 'Añadir participante', saveLabel: 'Añadir',
    body: `<label class="field"><span>Nombre (como lo reconocerá en la lista)</span><input name="name" required></label>${alsoPeopleBox()}`,
    onOpen: f => setTimeout(() => f.name.focus(), 100),
    onSave: async fd => {
      const n = fd.get('name').trim();
      if (!n) throw new Error('Escribe el nombre.');
      const p = people().find(x => normText(x.name) === normText(n));
      closeSheet();
      await addAmigoPeople(ssId, [{ name: n, photo: p?.photo }]);
      await alsoPeople(fd, [{ name: n }]);
      return false;
    },
  });
}

function amigoExclForm(pid) {
  const me = Object.values(ssInfo.people).flat().find(p => p.id === pid);
  if (!me) return;
  const s = ssOf(me.ss_id), ps = ssPeople(s.id).filter(p => p.id !== pid), ex = ssExcl(s.id);
  const has = (g, r) => ex.some(x => x.giver === g && x.receiver === r);
  openSheet({
    title: `🚫 ${me.name}`,
    body: `<p class="muted small" style="margin-top:0">${esc(me.name)} <b>no puede</b> regalar a:</p>
      ${ps.map(p => `<label class="check" style="margin-bottom:8px;display:flex;align-items:center;gap:10px"><input type="checkbox" name="r" value="${p.id}" ${has(pid, p.id) ? 'checked' : ''}> ${avatar(p, 'sm')} ${esc(p.name)}</label>`).join('')}
      <label class="check" style="margin-top:12px"><input type="checkbox" name="both" checked> Y al revés (útil para parejas)</label>`,
    onSave: async fd => {
      const want = new Set(fd.getAll('r')), both = fd.get('both');
      const add = [], del = [];
      for (const p of ps) {
        const on = want.has(p.id);
        const pairs = both ? [[pid, p.id], [p.id, pid]] : [[pid, p.id]];
        for (const [g, r] of pairs) {
          if (on && !has(g, r)) add.push({ ss_id: s.id, giver: g, receiver: r });
          if (!on && has(g, r)) del.push([g, r]);
        }
      }
      try {
        if (add.length) await db.api('ss_excl', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(add) });
        for (const [g, r] of del) await db.api(`ss_excl?giver=eq.${g}&receiver=eq.${r}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      } catch (e) { throw new Error('No se ha podido: ' + amigoErr(e)); }
      await refreshAmigo(true); render();
      if ((add.length || del.length) && s.drawn_at) toast('Como has cambiado las limitaciones, hay que repetir el sorteo', 4000);
    },
  });
}

function amigoPrevForm(s) {
  const others = ssInfo.list.filter(x => x.id !== s.id);
  openSheet({
    title: '🔁 No repetir parejas',
    body: `<p class="muted small" style="margin-top:0">Nadie regalará a la misma persona que en el sorteo que elijas (se comparan los nombres). No verás cuáles eran.</p>
      <label class="check" style="margin-bottom:8px"><input type="radio" name="prev" value="" ${!s.avoid_prev ? 'checked' : ''}> Ninguno</label>
      ${others.map(x => `<label class="check" style="margin-bottom:8px"><input type="radio" name="prev" value="${x.id}" ${s.avoid_prev === x.id ? 'checked' : ''}> ${esc(x.name)}${x.date ? ` <span class="muted small">(${fmtDate(x.date)})</span>` : ''}${x.drawn_at ? '' : ' <span class="muted small">(sin sortear)</span>'}</label>`).join('')}`,
    onSave: async fd => {
      await db.api(`ss?id=eq.${s.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ avoid_prev: fd.get('prev') || null }) });
      await refreshAmigo(true); render();
      if (s.drawn_at) toast('Pulsa «Repetir el sorteo» para aplicarlo', 3500);
    },
  });
}

function amigoShare(s) {
  const again = s.round > 1 ? '⚠️ SE HA REPETIDO EL SORTEO: lo que os salió antes ya NO vale. Volved a entrar y elegid vuestro nombre.\n\n' : '';
  const msg = again + `🎅 ${/amigo/i.test(s.name) ? s.name : 'Amigo invisible: ' + s.name}${s.date ? `\n📅 ${fmtDate(s.date)}` : ''}${s.budget ? `\n💶 Presupuesto: ${s.budget_min ? 'entre ' + bTxt(s.budget_min, s.budget) : eur(s.budget)}` : ''}\n\nEntra aquí, elige tu nombre y descubre a quién le regalas 🤫\n${amigoUrl(s)}`;
  openSheet({
    title: '📤 Enviar el enlace', cancelLabel: 'Cerrar',
    body: `<div class="card small" style="white-space:pre-wrap;word-break:break-word">${esc(msg)}</div>
      <div class="btn-row"><button type="button" class="btn" id="waAmigo">📤 Enviar por WhatsApp</button><button type="button" class="btn secondary" id="cpAmigo">Copiar</button></div>
      <p class="muted small">Mándalo al grupo de WhatsApp. No hace falta tener la app: se abre en el navegador. Quien tenga la app y entre con su cuenta recibirá el evento con la persona que le toque.</p>`,
    onOpen: f => {
      f.querySelector('#waAmigo').onclick = () => { if (!NATIVE && navigator.share) navigator.share({ text: msg }).catch(() => {}); else window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank'); };
      f.querySelector('#cpAmigo').onclick = async () => { try { await navigator.clipboard.writeText(msg); toast('Copiado. Pégalo en WhatsApp.'); } catch { toast(amigoUrl(s), 6000); } };
    },
  });
}

// ¿Por qué se libera un nombre? Si lo cogió otra persona por error, hay que pedir a todos que lo comprueben.
function askReleaseReason(name) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<p style="margin-top:0"><b>¿Por qué liberas el nombre de ${esc(name)}?</b></p>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button type="button" class="btn secondary" data-r="movil">📱 ${esc(name)} ha cambiado de móvil o borró los datos</button>
        <button type="button" class="btn secondary" data-r="error">⚠️ Lo cogió otra persona por error</button>
        <button type="button" class="btn secondary" data-r="">Cancelar</button></div>
      <p class="muted small" style="margin-bottom:0">Al volver a entrar, a quien elija «${esc(name)}» le saldrá la misma persona de siempre.</p>`;
    document.body.append(d);
    let out = null;
    d.addEventListener('click', e => { const b = e.target.closest('[data-r]'); if (b) { out = b.dataset.r || null; d.close(); } });
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
  });
}
// Mensaje para el grupo: alguien eligió un nombre que no era el suyo y no sabemos quién → que todos lo comprueben
function amigoAlertAll(s, done = '') {
  const msg = `⚠️ ${/amigo/i.test(s?.name || '') ? s.name : 'Amigo invisible ' + (s?.name || '')}: alguien eligió por error un nombre que no era el suyo.\n\nPor favor, abrid otra vez el enlace y comprobad que el nombre que os saluda («Hola, …») es el vuestro. Si no lo es, pulsad «Avisar a quien organiza». Si sale que tu nombre se ha liberado, elige el tuyo de verdad: lo que viste antes no vale.\n\n${s ? amigoUrl(s) : ''}`;
  openSheet({
    title: '📣 Avisar a todos', cancelLabel: 'Cerrar',
    body: `${done ? `<p style="margin-top:0">${esc(done)}</p>` : ''}
      <p class="muted small">Como no sabemos quién lo cogió por error, conviene que todos lo comprueben. Manda este mensaje al grupo:</p>
      <div class="card small" style="white-space:pre-wrap;word-break:break-word">${esc(msg)}</div>
      <div class="btn-row"><button type="button" class="btn" id="waAll">📤 Enviar por WhatsApp</button><button type="button" class="btn secondary" id="cpAll">Copiar</button></div>
      <p class="muted small">En el enlace, a quien entró antes de esta corrección le saldrá también un aviso para que lo compruebe. Y si quien se equivocó elige luego su nombre, la app lo arreglará sola si se puede (y te avisará).</p>`,
    onOpen: f => {
      f.querySelector('#waAll').onclick = () => { if (!NATIVE && navigator.share) navigator.share({ text: msg }).catch(() => {}); else window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank'); };
      f.querySelector('#cpAll').onclick = async () => { try { await navigator.clipboard.writeText(msg); toast('Copiado. Pégalo en WhatsApp.'); } catch { toast('No se ha podido copiar', 3000); } };
    },
  });
}

async function amigoDraw(s) {
  const n = ssPeople(s.id).length;
  if (n < 3) return toast('Hacen falta al menos 3 participantes', 3500);
  if (!confirm(s.drawn_at ? '¿Repetir el sorteo? Nadie ha entrado todavía, así que no pasa nada.' : `¿Hacer el sorteo con ${n} participantes?\n\nEn cuanto alguien entre con el enlace, ya no se podrán cambiar los participantes ni repetir el sorteo.`)) return;
  try { await db.rpc('ss_draw', { p_ss: s.id }); }
  catch (e) { return toast(amigoErr(e), 6000); }
  await refreshAmigo(true); render();
  toast('🎲 ¡Sorteo hecho!');
  amigoShare(ssOf(s.id));
}

async function amigoCopy(s) {
  const y = d => d ? (+d.slice(0, 4) + 1) + d.slice(4) : null;
  const name = s.name.replace(/\b(20\d\d)\b/g, m => +m + 1);
  try {
    const [row] = await db.api('ss', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ name: name === s.name ? s.name + ' (nuevo)' : name, date: y(s.date), budget: s.budget, description: s.description, avoid_prev: s.drawn_at ? s.id : null }) });
    const ps = ssPeople(s.id);
    if (ps.length) {
      const made = await db.api('ss_people', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(ps.map(p => ({ ss_id: row.id, name: p.name, photo: p.photo }))) });
      const map = Object.fromEntries(ps.map(p => [p.id, made.find(m => m.name === p.name)?.id]));
      const ex = ssExcl(s.id).map(x => ({ ss_id: row.id, giver: map[x.giver], receiver: map[x.receiver] })).filter(x => x.giver && x.receiver);
      if (ex.length) await db.api('ss_excl', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(ex) });
    }
    await refreshAmigo(true); go('amigo', row.id);
    toast(s.drawn_at ? 'Preparado, con los mismos participantes y sin repetir las parejas de este' : 'Preparado con los mismos participantes', 4000);
  } catch (e) { toast('No se ha podido: ' + amigoErr(e), 5000); }
}

async function amigoAct(a, id) {
  const s = ssOf(id);
  const pp = Object.values(ssInfo.people).flat().find(p => p.id === id);
  switch (a) {
    case 'new-amigo': return amigoForm();
    case 'open-amigo': return go('amigo', id);
    case 'edit-amigo': return amigoForm(s);
    case 'share-amigo': return amigoShare(s);
    case 'mine-amigo': location.href = amigoUrl(s); return;
    case 'add-amigo-people': return amigoFromPeople(id);
    case 'add-amigo-contact': return amigoFromContacts(id);
    case 'add-amigo-name': return amigoNameForm(id);
    case 'excl-amigo': return amigoExclForm(id);
    case 'prev-amigo': return amigoPrevForm(s);
    case 'draw-amigo': return amigoDraw(s);
    case 'copy-amigo': return amigoCopy(s);
    case 'reset-amigo':
      if (!confirm(`¿Repetir «${s.name}» desde cero?

Lo que le salió a cada uno dejará de valer: todos tendrán que volver a entrar con el enlace y elegir su nombre. Después podrás añadir o quitar gente y sortear de nuevo.`)) return;
      if (!confirm('¿Seguro? Esto no se puede deshacer. Acuérdate de avisar a todos al enviar el enlace otra vez (el mensaje ya lo dice).')) return;
      try { await db.rpc('ss_reset', { p_ss: id }); }
      catch (e) { return toast(amigoErr(e), 5000); }
      await refreshAmigo(true); render();
      return toast('Sorteo anulado. Cambia a la gente si hace falta y vuelve a sortear.', 5000);
    case 'rm-amigo-person':
      if (!pp || !confirm(`¿Quitar a ${pp.name} del sorteo?${ssOf(pp.ss_id)?.drawn_at ? '\n\nHabrá que repetir el sorteo.' : ''}`)) return;
      try { await db.api(`ss_people?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
      catch (e) { return toast(amigoErr(e), 5000); }
      await refreshAmigo(true); return render();
    case 'note-fix-amigo': {
      // Alguien eligió por error el nombre de otro: intercambio si se puede; si no, repetir (si nadie más lo ha visto) o dejarlo
      const n = Object.values(ssInfo.notes || {}).flat().find(x => x.id === id);
      if (!n) return;
      let r;
      try { r = await db.rpc('ss_fix_mistake', { p_note: n.id, p_apply: false }); } catch (e) { return toast(amigoErr(e), 5000); }
      const R = r.real || '¿?', W = r.wrong || '¿?';
      const markDone = () => db.api(`ss_notes?id=eq.${n.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ done_at: new Date().toISOString() }) });
      if (r.possible) {
        if (!confirm(`Se puede arreglar con un intercambio:\n\n• ${R} se queda con lo que ya vio al elegir «${W}».\n• ${W} se queda con lo que le tocaba a ${R}, que no ha visto nadie.\n• A los demás no les cambia nada.\n\n¿Hacer el intercambio?`)) return;
        try { await db.rpc('ss_fix_mistake', { p_note: n.id, p_apply: true }); } catch (e) { return toast(amigoErr(e), 5000); }
        await refreshAmigo(true); render();
        return alert(`Hecho ✅\n\n${W} ya puede entrar con el enlace y elegir su nombre.\n${R} tiene que volver a abrir el enlace y elegir el suyo: le saldrá lo mismo que ya vio.`);
      }
      const why = {
        le_regalaba_a_el: `a ${W} le tocaba regalar justo a ${R}, así que ${R} acabaría regalándose a sí mismo.`,
        se_regalaria_a_si_mismo: `a ${R} le tocaba regalar justo a ${W}, así que ${W} acabaría regalándose a sí mismo.`,
        ya_vio_el_suyo: `${R} ya había visto también lo que le toca a él, y el intercambio se lo cambiaría.`,
        limitaciones: 'el intercambio no respeta las limitaciones que pusiste.',
        sin_sorteo: 'el sorteo no está hecho.',
      }[r.reason] || 'falta saber quién es quién en el aviso.';
      if (r.others_seen === 0) {
        if (!confirm(`No se puede intercambiar: ${why}\n\nComo nadie más ha visto todavía a quién le toca, lo mejor es REPETIR EL SORTEO desde cero. En el enlace se avisará de que se ha repetido.\n\n¿Repetirlo ahora?`)) return;
        try { await db.rpc('ss_reset', { p_ss: n.ss_id }); await markDone(); } catch (e) { return toast(amigoErr(e), 5000); }
        await refreshAmigo(true); render();
        return alert('Listo. Ahora pulsa «🎲 Hacer el sorteo» y vuelve a mandar el enlace a todos.');
      }
      if (!confirm(`No se puede intercambiar: ${why}\n\nYa ${r.others_seen === 1 ? 'hay 1 persona que lo ha visto' : `hay ${r.others_seen} personas que lo han visto`} (quizá ya han comprado el regalo), así que lo mejor es DEJARLO ASÍ: libero el nombre de ${W} para que pueda entrar (le saldrá lo mismo) y ${R} se guarda el secreto.\n\n¿Liberar el nombre de ${W}?`)) return;
      try { await db.rpc('ss_release', { p_person: n.about_person, p_reason: 'error' }); await markDone(); } catch (e) { return toast(amigoErr(e), 5000); }
      await refreshAmigo(true); render();
      return amigoAlertAll(ssOf(n.ss_id), `Listo: ${W} ya puede entrar. Recuérdale a ${R} que vuelva a abrir el enlace y elija su nombre.`);
    }
    case 'note-release-amigo': case 'note-done-amigo': {
      const n = Object.values(ssInfo.notes || {}).flat().find(x => x.id === id);
      if (!n) return;
      if (a === 'note-release-amigo') {
        const ab = ssPeople(n.ss_id).find(p => p.id === n.about_person);
        if (!ab) return;
        const reason = n.kind === 'cogido' ? 'error' : n.kind === 'movil' ? 'movil' : await askReleaseReason(ab.name);
        if (!reason) return;
        try { await db.rpc('ss_release', { p_person: ab.id, p_reason: reason }); } catch (e) { return toast(amigoErr(e), 5000); }
        if (reason === 'error') { await db.api(`ss_notes?id=eq.${n.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ done_at: new Date().toISOString() }) }).catch(() => { }); await refreshAmigo(true); render(); return amigoAlertAll(ssOf(n.ss_id), `Listo: «${ab.name}» se puede volver a elegir.`); }
        toast(`Listo: «${ab.name}» se puede volver a elegir`, 4000);
      }
      try { await db.api(`ss_notes?id=eq.${n.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ done_at: new Date().toISOString() }) }); }
      catch (e) { return toast(amigoErr(e), 5000); }
      await refreshAmigo(true); render(); return;
    }
    case 'release-amigo':
      if (!pp) return;
      { const reason = await askReleaseReason(pp.name);
        if (!reason) return;
        try { await db.rpc('ss_release', { p_person: id, p_reason: reason }); }
        catch (e) { return toast(amigoErr(e), 5000); }
        await refreshAmigo(true); render();
        if (reason === 'error') return amigoAlertAll(ssOf(pp.ss_id), `Listo: «${pp.name}» se puede volver a elegir.`);
        return toast(`Listo: ${pp.name} ya puede volver a entrar con el enlace`, 4000); }
    case 'del-amigo':
      { const seen = ssPeople(id).filter(p => p.claimed_at || p.seen_before).length;
        if (seen && !confirm(`⚠️ ${seen === 1 ? 'Una persona ya sabe' : seen + ' personas ya saben'} a quién le${seen === 1 ? '' : 's'} toca.\n\nSi borras el sorteo, ese resultado deja de valer y nadie podrá volver a verlo. A quien lo tenga en la app se le avisará y se le propondrá borrar el evento.\n\nSi lo que quieres es añadir o quitar a alguien, mejor usa «Repetir el sorteo desde cero».\n\n¿Borrarlo de todas formas?`)) return; }
      if (!confirm(`¿Borrar «${s.name}»?\n\nEl enlace dejará de funcionar y se perderá el sorteo. No se puede deshacer.`)) return;
      try { await db.api(`ss?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
      catch (e) { return toast(amigoErr(e), 5000); }
      await refreshAmigo(true); go('eventos'); return toast('Sorteo borrado');
  }
}

// ---------- 🔔 Avisos (buzón) ----------
// Elementos 'notice' (se sincronizan entre mis aparatos: lo leído en uno vale en todos):
// { kind:'notice', src:'list'|'gift'|'amigo-gone', listId, giftId, eventId, text, at, read, hl:{wishId: etiqueta}, hlDone }
// Id fijo (uuidFrom) para que el móvil y el PC no creen el mismo aviso dos veces.
// Los avisos de regalos compartidos llevan el grupo en `gid`, NO en `groupId`: todo lo que lleva groupId lo ve el grupo entero
// (compartir.sql), y cada una recibía también los avisos de las demás (versión 118). Los antiguos, con groupId, no se enseñan.
const notices = () => db.list('notice').filter(n => !n.groupId).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
async function addNotice(key, data) {
  const id = await uuidMine('notice:' + key);
  if (db.items.has(id) || db.items.has(await uuidFrom('notice:' + key))) return false;   // también el id antiguo, para no repetir avisos   // ya existe (aunque se haya borrado): no se repite
  await db.save({ id, kind: 'notice', at: new Date().toISOString(), read: false, ...data });
  return true;
}
// Lo último que se avisó de cada deseo en CUALQUIERA de mis aparatos (también avisos ya borrados): Map(id → {ev:'new'|'back'|'gone', at}).
// Así el móvil y el PC no repiten «ya no está» ni confunden uno nuevo con «vuelve a estar» (versión 118).
function lastWishNotices(lid) {
  const m = new Map(), porTexto = new Map();
  const pon = (map, k, ev, at) => { if (!map.has(k) || map.get(k).at < at) map.set(k, { ev, at }); };
  for (const n of db.items.values()) {
    if (n.kind !== 'notice' || n.src !== 'list' || n.listId !== lid) continue;
    if (n.evs) { for (const [id, ev] of Object.entries(n.evs)) pon(m, id, ev, n.at || ''); continue; }
    // avisos anteriores a la versión 118: solo se sabe por el texto
    const r = /^(Ha añadido )?«([\s\S]*)»( ya no está| vuelve a estar)?$/.exec(n.text || '');
    if (r && (r[1] || r[3])) pon(porTexto, r[2], r[1] ? 'new' : r[3] === ' ya no está' ? 'gone' : 'back', n.at || '');
  }
  return (id, title) => { const a = m.get(id), b = porTexto.get(title); return a && b ? (a.at >= b.at ? a : b) : a || b; };
}
const unreadCount = () => notices().filter(n => !n.read).length + Object.values(ssInfo.notes || {}).flat().length;
function renderBell() {
  const b = $('#bellN'); if (!b) return;
  const n = unreadCount();
  b.hidden = !n; b.textContent = n > 9 ? '9+' : n;
}

// Cambios en las listas de deseos que sigo: se compara con lo último que vio este aparato (localStorage.wishSnap)
const wishSig = w => ({ c: (w.created_at || '').slice(0, 10), t: myWishLabel(w), p: hasPrice(w) ? priceTxt(w) : '', s: +w.stars || 0, n: w.note || '', l: wishLinks(w).join(' '), sh: (w.shop || '') + (w.shopLoc ? ' @' + w.shopLoc.lat + ',' + w.shopLoc.lng + (w.shopLoc.q || '') : ''), i: w.image ? w.image.length + ':' + w.image.slice(-24) : '' });
async function detectListChanges() {
  const lists = listInfo.lists || {}, pulled = JSON.parse(localStorage.pulledLists || '[]');
  const snap = JSON.parse(localStorage.wishSnap || '{}'), next = {};
  let added = 0;
  for (const lid of Object.keys(lists)) {
    if (!pulled.includes(lid)) continue;
    const cur = {};
    // Lo que veo: sin lo que otra persona marcó como cogido (para mí «ya no está», sin dar pistas del motivo)
    for (const w of listWishes(lid)) if (!(markOf(w.id) && !markOf(w.id).mine)) cur[w.id] = wishSig(w);
    next[lid] = cur;
    const old = snap[lid];
    if (!old) continue;   // lista nueva en este aparato: punto de partida, sin avisos de lo que ya tenía
    const list = []; // [{id, text, hl, key, ev}]
    const lastOf = lastWishNotices(lid);
    for (const [id, s] of Object.entries(cur)) {
      const o = old[id];
      if (!o) {
        const last = lastOf(id, s.t);
        if (last && last.ev !== 'gone') continue;   // ya se avisó en otro aparato
        list.push(last ? { id, ev: 'back', key: `list:${id}:back:${last.at}`, text: `«${s.t}» vuelve a estar`, hl: '🆕 Nuevo' }
          : { id, ev: 'new', key: `list:${id}:new`, text: `Ha añadido «${s.t}»`, hl: '🆕 Nuevo' });
        continue;
      }
      const ch = [], tags = [];
      if (o.s !== s.s) { ch.push(`corazones de ${o.s} a ${s.s} ♥`); tags.push(`♥ ${o.s}→${s.s}`); }
      if (o.p !== s.p) { ch.push(`precio ${o.p || 'sin precio'} → ${s.p || 'sin precio'}`); tags.push('💶 precio'); }
      if (o.t !== s.t) { ch.push(`el nombre (antes «${o.t}»)`); tags.push('✏️ nombre'); }
      if (o.n !== s.n) { ch.push('las notas'); tags.push('💬 notas'); }
      if (o.l !== s.l) { ch.push('el enlace'); tags.push('🔗 enlace'); }
      if ((o.sh || '') !== (s.sh || '')) { ch.push('la tienda'); tags.push('🏬 tienda'); }
      if (o.i !== s.i) { ch.push('la foto'); tags.push('📷 foto'); }
      if (ch.length) list.push({ id, key: `list:${id}:${db.items.get(id)?.updated_at || todayISO()}`, text: `Ha cambiado «${s.t}»: ${ch.join(', ')}`, hl: tags.join(' · ') });
    }
    for (const [id, o] of Object.entries(old)) if (!cur[id]) {
      const last = lastOf(id, o.t);
      if (last?.ev === 'gone') continue;   // ya se avisó en otro aparato
      if (deseoDado(lid, id, o.t, o.c)) continue;   // ya se lo regalé
      list.push({ id, ev: 'gone', key: `list:${id}:gone:${last?.at || ''}`, text: `«${o.t}» ya no está`, hl: null });
    }
    if (!list.length) continue;
    if (list.length > 6) {   // muchos cambios a la vez (p. ej. ha pasado un chat entero): un solo aviso
      const nNew = list.filter(x => x.hl === '🆕 Nuevo').length, nGone = list.filter(x => !x.hl).length, nCh = list.length - nNew - nGone;
      const text = [nNew && `ha añadido ${nNew}`, nCh && `ha cambiado ${nCh}`, nGone && `${nGone} ya no está${nGone === 1 ? '' : 'n'}`].filter(Boolean).join(', ');
      const hl = Object.fromEntries(list.filter(x => x.hl).map(x => [x.id, x.hl]));
      if (await addNotice(`list:${lid}:batch:${list.map(x => x.key).sort().join(',')}`, { src: 'list', listId: lid, text: text.charAt(0).toUpperCase() + text.slice(1) + ' cosas', hl, evs: Object.fromEntries(list.filter(x => x.ev).map(x => [x.id, x.ev])) })) added++;
    } else {
      for (const x of list) if (await addNotice(x.key, { src: 'list', listId: lid, text: x.text, hl: x.hl ? { [x.id]: x.hl } : {}, ...(x.ev ? { evs: { [x.id]: x.ev } } : {}) })) added++;
    }
  }
  localStorage.wishSnap = JSON.stringify(next);
  // Los avisos leídos se borran solos a la semana
  const old = Date.now() - 7 * 864e5;
  for (const n of notices()) if (n.read && Date.parse(n.at) < old) await db.remove(n.id);
  if (added) { toast(`🔔 Hay ${added === 1 ? 'un aviso nuevo' : added + ' avisos nuevos'} en tus listas compartidas`, 4000); renderBell(); }
}

// Cambios en los regalos compartidos hechos por otra persona del grupo (versión 88). Igual que con las listas:
// se compara con lo último que vio este aparato (localStorage.groupSnap, por grupo; grupo nuevo = punto de partida).
// Quién lo cambió sale de `by` (lo pone db.save); lo que cambio yo (en cualquier aparato) no avisa.
const giftSig = g => ({ t: g.title || '', st: g.status || 'idea', p: hasPrice(g) ? priceTxt(g) : '', py: g.payer || '', by: g.by || '',
  sp: JSON.stringify([g.split || null, g.splitEur || null, g.fuera || null]), mi: g.groupId && num(g.price) > 0 ? Math.round(num(g.price) * splitOf(g, db.userId()) * 100) : 0 });
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
async function detectGroupChanges() {
  const snap = JSON.parse(localStorage.groupSnap || '{}'), next = {}, me = db.userId();
  let added = 0;
  for (const gid of Object.keys(groupInfo)) {
    const cur = {};
    for (const g of db.list('gift')) if (g.groupId === gid) cur[g.id] = giftSig(g);
    next[gid] = cur;
    const old = snap[gid];
    // ✔ Versión 133: alguien que estaba pendiente al pasar un regalo a Mi Cuentario ya ha aceptado (o «me ha dicho que sí») → pasar su parte
    for (const g of db.list('gift')) if (g.groupId === gid && g.cfBy === me && g.cfPend?.length) {
      const ya = g.cfPend.filter(u => { const m = members(gid).find(x => x.user_id === u); return m && !sinAceptar(m) && m.agreedBy !== me; });   // si lo marqué yo, ya se me ofreció en ese momento
      if (ya.length && await addNotice(`cfacc:${g.id}:${ya.sort().join(',')}`, { src: 'group', gid, giftId: g.id, cfAcc: true,
        text: `✔ ${ya.map(u => memberName(gid, u)).map(cap).join(', ')} ya ha aceptado «${g.title}»: toca para pasar su parte a Mi Cuentario` })) added++;
    }
    // 🙅 Alguien a quien invité dice que no se apunta (versión 130): que decida yo qué hacer con su parte
    for (const x of groupInfo[gid].guests || []) if (x.declined_at && (x.invited_by === me || x.agreed_by === me)) {
      // versión 136: si su parte ya estaba en Mi Cuentario (la pasé yo), recordarlo
      const enCFs = db.list('gift').filter(g => g.groupId === gid && !g.deleted && g.enCF && g.cfBy === me && !(g.cfPend || []).includes('guest:' + x.id) && splitOf(g, 'guest:' + x.id) > 0);
      if (await addNotice(`group:${gid}:decl:${x.id}`, { src: 'group', gid, text: `🙅 ${x.name} no se apunta a los regalos de ${groupInfo[gid].person_name || '¿?'}${x.agreed_at ? ' (aunque se marcó que había dicho que sí)' : ''}. Decide qué hacer con su parte: quítala del grupo (✕) y el resto se reparte entre los demás, o cámbiala en cada regalo.${enCFs.length ? ` Su parte de ${enCFs.map(g => '«' + g.title + '»').join(', ')} ya estaba en Mi Cuentario: bórrala allí en su ficha (🗑) y, si cambia el reparto, pulsa «🔄 Actualizarlo en Mi Cuentario».` : ''}` })) added++;
    }
    if (!old) continue;
    const info = groupInfo[gid], where = ` (regalos de ${info.person_name || '¿?'}${info.event_name ? ' · ' + info.event_name : ''})`;
    const who = by => cap(by ? memberName(gid, by) : 'alguien');
    const list = [];
    for (const [id, s] of Object.entries(cur)) {
      const o = old[id], it = db.items.get(id);
      if (!s.by || s.by === me) continue;
      const W = who(s.by);
      if (!o) { list.push({ id, key: `group:${id}:new`, text: `🤝 ${W} ha añadido «${s.t}»${where}` }); continue; }
      const ch = [];
      if (o.st !== s.st) {
        const st = statusOf(s.st);
        ch.push(`${st[2]} ${W} ha pasado «${s.t}» a ${st[1]}${s.st !== 'idea' && s.py ? ` (pagó ${memberName(gid, s.py)}${s.p ? ', ' + s.p : ''})` : ''}`);
      } else {
        if (o.p !== s.p) ch.push(`💶 ${W} ha cambiado el precio de «${s.t}»: ${o.p || 'sin precio'} → ${s.p || 'sin precio'}`);
        if (o.py !== s.py && s.st !== 'idea' && s.py) ch.push(`💶 ${W} ha cambiado quién pagó «${s.t}»: ${memberName(gid, s.py)}`);
      }
      if (o.sp !== undefined && o.sp !== s.sp && o.p === s.p && o.mi !== s.mi) ch.push(`⚖️ ${W} ha cambiado tu parte de «${s.t}»: ${eur(o.mi / 100)} → ${eur(s.mi / 100)}`);
      if (o.t !== s.t) ch.push(`✏️ ${W} ha cambiado el nombre de «${o.t}» a «${s.t}»`);
      ch.forEach((text, i) => list.push({ id, key: `group:${id}:${it?.updated_at || todayISO()}:${i}`, text: text + where }));
    }
    for (const [id, o] of Object.entries(old)) if (!cur[id]) {
      const by = db.items.get(id)?.by;
      if (by === me) continue;
      list.push({ id, key: `group:${id}:gone`, text: `🗑️ ${who(by)} ha quitado «${o.t}»${where}` });
    }
    if (!list.length) continue;
    if (list.length > 6) {   // muchos cambios a la vez: un solo aviso
      if (await addNotice(`group:${gid}:batch:${list.map(x => x.key).sort().join(',')}`, { src: 'group', gid, text: `🤝 Hay ${list.length} cambios en los regalos compartidos${where}` })) added++;
    } else for (const x of list) if (await addNotice(x.key, { src: 'group', gid, giftId: x.id, text: x.text })) added++;
  }
  localStorage.groupSnap = JSON.stringify(next);
  if (added) { toast(`🔔 Hay ${added === 1 ? 'un aviso nuevo' : added + ' avisos nuevos'} en tus regalos compartidos`, 4000); renderBell(); }
}

// El buzón
function noticeSheet() {
  const ns = notices(), am = Object.values(ssInfo.notes || {}).flat();
  const groups = [];
  for (const n of ns) {
    const key = n.src === 'list' ? 'L' + n.listId : n.src;
    let g = groups.find(x => x.key === key);
    if (!g) groups.push(g = { key, title: n.src === 'list' ? `⭐ Lista de ${listInfo.lists?.[n.listId]?.owner_name || '¿?'}` : n.src === 'gift' ? '🎁 Tus regalos' : n.src === 'group' ? '🤝 Regalos compartidos' : n.src === 'bday' ? '🎂 Cumpleaños' : n.src === 'entrega' ? '📅 Entregas y recogidas' : n.src === 'confirmar' ? '🕰 Después de los eventos' : n.src === 'apk' ? '📲 La app' : '🎅 Amigo invisible', items: [] });
    g.items.push(n);
  }
  const when = t => new Date(t).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const amHtml = ssInfo.list.filter(s => ssNotes(s.id).length).map(s => `<div class="card clickable" data-act="notice-amigo" data-id="${s.id}" style="border-left:4px solid var(--red)">
      <b>📨 Amigo invisible «${esc(s.name)}»</b><div class="small">${ssNotes(s.id).length === 1 ? 'Tienes un aviso de un participante' : `Tienes ${ssNotes(s.id).length} avisos de los participantes`}</div></div>`).join('');
  openSheet({
    title: '🔔 Avisos', cancelLabel: 'Cerrar',
    body: `${amHtml}
      ${groups.map(g => `<h3 style="margin:14px 4px 6px">${esc(g.title)}</h3>${g.items.map(n => `<div class="card clickable small" data-act="notice-open" data-id="${n.id}" style="padding:10px 12px;${n.read ? 'opacity:.55' : 'border-left:4px solid var(--gold)'}">
        <div>${n.read ? '' : '<b>● </b>'}${esc(n.text)}</div><div class="muted" style="font-size:.78rem;margin-top:2px">${when(n.at)}</div></div>`).join('')}`).join('')}
      ${!ns.length && !am.length ? '<div class="empty"><b>🔔</b>No tienes avisos.<br><span class="small">Aquí te avisaremos de los cambios en las listas de deseos que sigues y en los regalos que compartes.</span></div>' : ''}
      ${ns.some(n => !n.read) ? '<div class="btn-row"><button type="button" class="btn secondary" id="readAll">✔ Marcar todo como leído</button></div>' : ''}
      <p class="muted small">Los avisos leídos se borran solos a la semana.</p>`,
    onOpen: f => {
      f.querySelector('#readAll')?.addEventListener('click', async () => { for (const n of notices().filter(n => !n.read)) await db.save({ ...n, read: true }); renderBell(); noticeSheet(); });
    },
  });
}
async function openNotice(id) {
  const n = db.items.get(id); if (!n) return;
  if (!n.read) await db.save({ ...n, read: true });
  closeSheet(); renderBell();
  if (n.src === 'list') {
    if (!listInfo.lists?.[n.listId]) return toast('Ya no sigues esa lista', 3000);
    return go('lista', n.listId);
  }
  if (n.src === 'confirmar') { const e = eventOf(n.eventId); return e ? confirmarEvento(e) : toast('Ese evento ya no está', 3000); }
  if (n.src === 'entrega') { const g = db.items.get(n.giftId); return g && !g.deleted ? giftForm(viewGift(g)) : toast('Ese regalo ya no está', 3000); }
  if (n.src === 'gift') { const g = db.items.get(n.giftId); return g && !g.deleted ? giftForm(viewGift(g)) : toast('Ese regalo ya no está', 3000); }
  if (n.src === 'bday') { const p = person(n.personId); if (!p) return toast('Esa persona ya no está', 3000); const nx = nextBday(p), ev = nx && bdayEvent(p, nx.iso); return ev ? go('evento', ev.id) : bdayEventForm(p); }
  if (n.src === 'group' && n.cfAcc) { const g = n.giftId && db.items.get(n.giftId); if (g && !g.deleted) return sendGiftToCF(viewGift(g)); }
  if (n.src === 'group') { const g = n.giftId && db.items.get(n.giftId); return g && !g.deleted ? giftForm(viewGift(g)) : showGroup(n.gid); }
  if (n.src === 'apk') return go('ajustes');
  if (n.src === 'amigo-gone') { const e = db.items.get(n.eventId); return e && !e.deleted ? go('evento', e.id) : toast('Ese evento ya se borró', 3000); }
}
// Al entrar en una lista: se resaltan (solo esta vez) los deseos de los avisos sin ver, y esos avisos quedan leídos
function takeListHighlights(lid) {
  const ns = notices().filter(n => n.src === 'list' && n.listId === lid && !n.hlDone);
  const map = Object.assign({}, ...ns.map(n => n.hl || {}));
  ui.hl = { lid, map };
  if (ns.length) setTimeout(async () => { for (const n of ns) await db.save({ ...db.items.get(n.id), read: true, hlDone: true }); renderBell(); }, 50);
}
function paintListHighlights() {
  if (!ui.hl) return;
  for (const [id, tag] of Object.entries(ui.hl.map)) {
    const el = document.querySelector(`#view .card[data-id="${id}"]`);
    if (!el) continue;
    el.classList.add('hl');
    el.querySelector('.grow')?.insertAdjacentHTML('afterbegin', `<span class="hl-tag">${esc(tag)}</span>`);
  }
}

// ---------- Paso de los datos antiguos (🎄 Nochebuena / 👑 Reyes) a eventos ----------
// Los eventos creados aquí tienen un identificador fijo por cuenta, para que el móvil y el PC
// no creen cada uno los suyos si hacen el paso a la vez.
// Id fijo propio de esta cuenta (versión 104). Los enlaces privados (wlink, glink) y los avisos se calculaban solo con la lista o el grupo,
// así que dos cuentas que siguen la misma lista generaban el mismo id: el servidor rechazaba el de la segunda (pasó con la hija de Anuska).
const uuidMine = text => uuidFrom(accountKey() + ':' + text);
async function uuidFrom(text) {
  const h = await sha256(text);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function accountKey() {
  try {
    const t = db.getSession()?.access_token;
    if (t) return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub;
  } catch { }
  return localStorage.devId ||= db.uid();
}
// Une los eventos repetidos (mismo nombre y fecha): pasa sus personas, presupuestos, regalos y dinero
// a uno de ellos y borra los demás. Todos los dispositivos eligen el mismo para quedarse.
let deduping = false;
async function dedupeEvents() {
  if (deduping) return;
  deduping = true;
  try {
    const byKey = {};
    for (const e of db.list('event')) (byKey[normName(e.name) + '|' + (e.date || '')] ||= []).push(e);
    const linked = () => [...db.list('gift'), ...db.list('money'), ...db.list('glink')];
    let n = 0;
    for (const evs of Object.values(byKey)) {
      if (evs.length < 2) continue;
      const weight = e => linked().filter(x => x.eventId === e.id).length + (e.people || []).length + Object.keys(e.budgets || {}).length;
      evs.sort((a, b) => weight(b) - weight(a) || a.id.localeCompare(b.id));
      const [keep, ...rest] = evs;
      const merged = { ...keep, people: [...(keep.people || [])], budgets: { ...(keep.budgets || {}) } };
      for (const d of rest) {
        for (const pid of d.people || []) if (!merged.people.includes(pid)) merged.people.push(pid);
        for (const [pid, b] of Object.entries(d.budgets || {})) if (!num(merged.budgets[pid]) && num(b)) merged.budgets[pid] = b;
        for (const x of linked()) if (x.eventId === d.id) await db.save({ ...x, eventId: keep.id });
        await db.remove(d.id); n++;
      }
      await db.save(merged);
    }
    if (n) { diag(`Eventos repetidos unidos: ${n}`); toast(`He unido ${n} evento${n === 1 ? '' : 's'} repetido${n === 1 ? '' : 's'}`, 3500); }
  } catch (e) { diag('Unir eventos: ' + (e?.message || e)); }
  finally { deduping = false; }
}

let migrating = false;
async function migrateToEvents() {
  if (migrating) return;
  // Con cuenta, solo tras sincronizar bien (para no crear lo que ya existe en la nube)
  if (db.getSession() && db.syncState.status !== 'ok') return;
  await dedupeEvents();
  const oldGifts = gifts().filter(g => g.eventId === undefined);
  const oldMoney = moneys().filter(m => m.eventId === undefined);
  const oldPeople = people().filter(p => !p.evMigrated);
  const anyEvent = [...db.items.values()].some(i => i.kind === 'event');
  if (!oldGifts.length && !oldMoney.length && !oldPeople.length && anyEvent) return;
  // Dispositivo vacío y sin cuenta: no se crean Nochebuena/Reyes (al entrar con la cuenta llegarían repetidos)
  if (!anyEvent && !db.getSession() && !oldGifts.length && !oldMoney.length && !oldPeople.length) return;
  migrating = true;
  try {
    const now = new Date();
    const y = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
    const key = accountKey();
    const defs = {
      nochebuena: { name: `Nochebuena ${y}`, date: `${y}-12-24`, icon: '🎄' },
      reyes: { name: `Reyes ${y + 1}`, date: `${y + 1}-01-06`, icon: '👑' },
    };
    const evs = {};   // ocasión -> evento (en memoria, se guarda al final)
    const getEv = async o => {
      if (!defs[o]) return null;
      if (evs[o] !== undefined) return evs[o];
      const id = await uuidFrom(key + ':' + o + ':' + y);
      const cur = db.items.get(id);
      if (cur?.deleted) return (evs[o] = null);   // lo borraste: no se vuelve a crear
      return (evs[o] = cur ? { ...cur, people: [...(cur.people || [])], budgets: { ...(cur.budgets || {}) } }
        : { id, kind: 'event', ...defs[o], people: [], budgets: {} });
    };
    if (!anyEvent) { await getEv('nochebuena'); await getEv('reyes'); }
    // Personas: entran en los eventos donde tienen regalos (si no tienen, en los dos); su presupuesto va a uno
    for (const p of oldPeople) {
      const gs = gifts().filter(g => isFor(g, p.id));
      const occs = [...new Set(gs.map(g => g.occasion).filter(o => defs[o]))];
      const targets = occs.length ? occs : ['nochebuena', 'reyes'];
      for (const o of targets) { const e = await getEv(o); if (e && !e.people.includes(p.id)) e.people.push(p.id); }
      const spentIn = o => sum(gs.filter(g => g.occasion === o).map(g => num(g.price)));
      const main = occs.length === 1 ? occs[0] : (spentIn('nochebuena') > spentIn('reyes') ? 'nochebuena' : 'reyes');
      const mainEv = await getEv(main);
      if (mainEv && num(p.budget) && mainEv.budgets[p.id] === undefined) mainEv.budgets[p.id] = num(p.budget);
      for (const m of oldMoney.filter(m => m.personId === p.id)) m.eventId = mainEv?.id || '';
      await db.save({ ...p, evMigrated: true });
    }
    for (const e of Object.values(evs)) if (e) await db.save(e);
    for (const g of oldGifts) { const e = await getEv(g.occasion); await db.save({ ...g, eventId: e?.id || '' }); }
    for (const m of oldMoney) {
      if (m.eventId === undefined) m.eventId = defaultEvent(m.personId)?.id || '';
      await db.save({ ...m });
    }
    if (oldGifts.length || oldPeople.length) diag(`Eventos: pasados ${oldGifts.length} regalos y ${oldPeople.length} personas`);
  } catch (e) { diag('Eventos: ' + (e?.message || e)); }
  finally { migrating = false; }
}

function viewRegalos() {
  // Lo marcado que ya no existe se quita solo
  ui.fPerson = ui.fPerson.filter(person);
  ui.fEvent = ui.fEvent.filter(v => ['all', 'none', 'past'].includes(v) || eventOf(v));
  const all = gifts().filter(evFilter);
  const cnt = k => all.filter(g => (g.status || 'idea') === k).length;
  const hasPast = events().some(isPast);
  const evOn = v => v === 'next' ? !ui.fEvent.length : ui.fEvent.includes(v);
  const chip = (v, label) => `<button class="chip ${evOn(v) ? 'on' : ''}" aria-pressed="${evOn(v)}" data-act="f-event" data-v="${v}">${label}</button>`;
  return `
  <input class="search" id="search" type="search" placeholder="Buscar regalo…" value="${esc(ui.search)}">
  <div class="chips">
    <button class="chip ${!ui.fStatus.length ? 'on' : ''}" data-act="f-status" data-v="">Todos (${all.length})</button>
    ${STATUS.map(s => `<button class="chip ${ui.fStatus.includes(s[0]) ? 'on' : ''}" aria-pressed="${ui.fStatus.includes(s[0])}" data-act="f-status" data-v="${s[0]}">${s[2]} ${s[1]} (${cnt(s[0])})</button>`).join('')}
    ${sortChip()}
  </div>
  ${guardFiltro(all)}
  <div class="chips">
    ${ui.fEvent.includes('all') ? chip('all', 'Todos los eventos') : ''}${chip('next', 'Próximos eventos')}
    ${activeEvents().concat(ui.fEvent.map(eventOf).filter(e => e && isPast(e))).map(e => chip(e.id, esc(evName(e)))).join('')}
    ${chip('none', '❔ Sin evento')}
    ${hasPast ? chip('past', '🕰 Anteriores') : ''}
  </div>
  <div class="chips">
    <button class="chip ${!ui.fPerson.length ? 'on' : ''}" data-act="f-person" data-v="">Todas las personas</button>
    ${people().map(p => `<button class="chip ${ui.fPerson.includes(p.id) ? 'on' : ''}" aria-pressed="${ui.fPerson.includes(p.id)}" data-act="f-person" data-v="${p.id}">${esc(p.name)}</button>`).join('')}
  </div>
  <div id="giftList"></div>`;
}

function evFilter(g) {
  const e = eventOf(g.eventId);
  if (!ui.fEvent.length) return !e || isSoon(e);   // nada marcado = «Próximos eventos»
  return ui.fEvent.some(v => v === 'all' || (v === 'none' ? !e : v === 'past' ? !!e && isPast(e) : g.eventId === v));
}

// Cuántos hay en total con varios estados marcados
const marcados = n => `<p class="small" style="margin:0 4px 10px">🎁 <b>${n} regalo${n === 1 ? '' : 's'}</b> con lo que has marcado</p>`;
// Repintar sin que las filas de botones vuelvan al principio
function renderFiltros() {
  const x = [...document.querySelectorAll('#view .chips')].map(c => c.scrollLeft);
  render();
  document.querySelectorAll('#view .chips').forEach((c, i) => { c.scrollLeft = x[i] || 0; });
}
function renderGiftList() {
  const box = $('#giftList'); if (!box) return;
  const q = ui.search.trim().toLowerCase();
  const list = gifts().filter(g =>
    conEstado(g, ui.fStatus) &&
    evFilter(g) && placeOk(g) &&
    (!ui.fPerson.length || ui.fPerson.some(p => isFor(g, p))) &&
    (!q || (g.title + ' ' + (g.notes || '') + ' ' + (g.giver || '') + ' ' + (person(g.personId)?.name || '')).toLowerCase().includes(q))
  ).sort((a, b) => (sortByStatus() ? statusIdx(a) - statusIdx(b) : 0) || (person(a.personId)?.name || '~').localeCompare(person(b.personId)?.name || '~', 'es') || a.title.localeCompare(b.title, 'es'));
  // 📦 Viendo los pedidos: primero los que no tienen seguimiento (puede que aún no se hayan enviado), y los de evento más cercano arriba
  if (ui.fStatus.join() === 'pedido' && list.length) {
    const fecha = g => eventOf(g.eventId)?.date || '9999', porFecha = (a, b) => fecha(a).localeCompare(fecha(b));
    const sin = list.filter(g => !g.track && !g.entrega?.d).sort(porFecha), con = list.filter(g => g.track).sort(porFecha);
    const acord = list.filter(g => !g.track && g.entrega?.d).sort((a, b) => a.entrega.d.localeCompare(b.entrega.d));
    box.innerHTML = (sin.length ? `<h2 class="ped-h">⏳ Sin seguimiento (${sin.length})</h2><p class="muted small ped-p">¿Aún no se han enviado, o falta pegar el enlace? Si no se han enviado, mira que lleguen a tiempo. Si te lo traen o lo recoges un día acordado, pulsa «＋ 📅 Entrega acordada».</p>${sin.map(g => giftRow(g)).join('')}` : '')
      + (acord.length ? `<h2 class="ped-h">📅 Con fecha de entrega o recogida (${acord.length})</h2>${acord.map(g => giftRow(g)).join('')}` : '')
      + (con.length ? `<h2 class="ped-h">🚚 Enviados, con seguimiento (${con.length})</h2>${con.map(g => giftRow(g)).join('')}` : '');
    return;
  }
  box.innerHTML = list.length ? ([ui.fStatus, ui.fPlace, ui.fEvent, ui.fPerson].some(l => l.length > 1) ? marcados(list.length) : '') + list.map(g => giftRow(g)).join('')
    : `<div class="empty"><b>🎁</b>${gifts().length ? 'Ningún regalo con estos filtros.' : 'Aún no hay regalos. Pulsa + para añadir el primero.'}</div>`;
}

function viewCuentas() {
  if (ui.cEvent && !eventOf(ui.cEvent)) ui.cEvent = '';
  const evId = ui.cEvent || null;
  const all = gifts().filter(g => inScope(g, evId));
  const ps = people();
  const totalBudget = evId ? eventStats(eventOf(evId)).budget : sum(soonEvents().map(e => eventStats(e).budget));
  const boughtAll = sum(all.filter(g => isMine(g) && bought(g)).map(myCost));
  const ms = moneys().filter(m => person(m.personId) && inScope(m, evId));
  const famTotal = sum(ms.map(moneyAmount));
  const famPending = sum(ms.filter(m => !isReceived(m)).map(m => num(m.expected)));
  const famUsedTotal = sum(ps.map(p => personStats(p.id, evId).famUsed));
  const mine = boughtAll - famUsedTotal;
  const mineIdeas = sum(all.filter(g => isMine(g) && isIdea(g)).map(myCost));
  const enc = all.filter(g => !isMine(g));
  const encBought = enc.filter(bought);
  // Solo deben lo que ya has comprado; las ideas aún no
  const pending = sum(encBought.filter(g => !g.reimbursed).map(g => num(g.price)));
  const groups = {};
  enc.forEach(g => { const k = giverName(g); (groups[k] ||= []).push(g); });
  const names = Object.keys(groups).sort((a, b) => a.localeCompare(b, 'es'));

  const pendingStatus = STATUS.filter(s => s[0] !== 'entregado')
    .map(s => [s, all.filter(g => (g.status || 'idea') === s[0])]).filter(([, l]) => l.length);

  const cchip = (v, label) => `<button class="chip ${ui.cEvent === v ? 'on' : ''}" data-act="c-event" data-v="${v}">${label}</button>`;
  return `
  <div class="chips">${cchip('', 'Próximos eventos')}${activeEvents().map(e => cchip(e.id, esc(evName(e)))).join('')}${ui.cEvent && isPast(eventOf(ui.cEvent)) ? cchip(ui.cEvent, esc(evName(eventOf(ui.cEvent)))) : ''}</div>
  <div class="stats">
    <div class="stat"><span class="muted">${famTotal ? 'Tu parte' : 'Tu gasto'}</span><b style="color:${totalBudget && mine > totalBudget ? 'var(--red)' : 'inherit'}">${eur(mine)}</b><span class="muted small">${totalBudget ? `de ${eur(totalBudget)}` : ''}${famUsedTotal ? `<br>🛍 ${eur(boughtAll)} − 💶 ${eur(famUsedTotal)} familia` : ''}${mineIdeas ? `<br>💡 + ${eur(mineIdeas)} en ideas` : ''}</span></div>
    <div class="stat"><span class="muted">Te deben</span><b style="color:${pending ? 'var(--red)' : 'inherit'}">${eur(pending)}</b><span class="muted small">de ${eur(sum(encBought.map(g => num(g.price))))} en encargos comprados</span></div>
  </div>

  ${pendingStatus.length ? `<h2>📋 Cómo vas</h2><div class="card">
    ${pendingStatus.map(([s, l]) => `<div class="money-line clickable" data-act="goto-status" data-v="${s[0]}"><span>${s[2]} ${s[1]}</span><b>${l.length}</b></div>`).join('')}
  </div>` : ''}

  <h2>💶 Dinero de la familia</h2>
  ${moneySection(ps, famPending, evId)}

  <h2>🧑‍🎄 Encargos (regalos que compras de parte de otros)</h2>
  ${names.length ? names.map(n => {
    const l = groups[n];
    const lb = l.filter(bought), li = l.filter(isIdea);
    const tot = sum(lb.map(g => num(g.price)));
    const paid = sum(lb.filter(g => g.reimbursed).map(g => num(g.price)));
    return `<div class="card">
      <div class="row"><div class="grow"><div class="title">${esc(n)}</div>
        <div class="muted small">Comprado ${eur(tot)} · pagado ${eur(paid)}${li.length ? ` · 💡 ${eur(sum(li.map(g => num(g.price))))} en ideas` : ''}</div></div>
        <b style="color:${tot - paid ? 'var(--red)' : 'var(--green-2)'}">${tot - paid ? 'debe ' + eur(tot - paid) : 'al día ✔'}</b></div>
      <div style="margin-top:8px">
      ${lb.map(g => `<label class="money-line" style="align-items:center;gap:8px">
        <input type="checkbox" data-act="reimburse" data-id="${g.id}" ${g.reimbursed ? 'checked' : ''} style="width:20px;height:20px">
        <span class="grow">${esc(g.title)} <span class="muted small">· para ${esc(person(g.personId)?.name || '¿?')}</span></span>
        <span>${eur(num(g.price))}</span></label>`).join('')}
      ${li.map(g => `<div class="money-line muted" style="gap:8px">
        <span class="grow">💡 ${esc(g.title)} <span class="small">· para ${esc(person(g.personId)?.name || '¿?')} · idea, aún sin comprar</span></span>
        <span>${eur(num(g.price))}</span></div>`).join('')}
      </div>
      ${tot - paid ? `<div class="muted small" style="margin-top:6px">Marca la casilla cuando te paguen cada regalo.</div>` : ''}
    </div>`;
  }).join('') : `<div class="card muted">Cuando un regalo lo «regale» otra persona (por ejemplo, los abuelos), escríbelo en el campo <b>Lo regala</b> del regalo y aparecerá aquí con lo que te debe.</div>`}
  ${groupsSummary()}
  ${yearSummary()}`;
}
// Lo gastado por tipo de evento (versión 105, antes por año): 🎄 Navidad (Nochebuena y Reyes de la misma temporada juntos:
// la de diciembre de 2026 y enero de 2027 es «Navidad 2026-27»), 🎂 cumpleaños y 🎉 otros (amigos invisibles y demás). Tu parte de lo comprado.
const evKind = e => !e ? 'otros' : (e.bdayOf || isBdayEv(e)) ? 'cumple' : (e.icon === '🎄' || e.icon === '👑' || /navidad|nochebuena|reyes|nochevieja|christmas/i.test(e.name || '')) && !e.amigoSs ? 'navidad' : 'otros';
function yearSummary() {
  const by = {};
  for (const g of gifts().filter(g => isMine(g) && bought(g))) {
    const e = eventOf(g.eventId), d = e?.date || (g.created_at || '').slice(0, 10); if (!d) continue;
    const k = evKind(e), y = +d.slice(0, 4), m = +d.slice(5, 7);
    const key = k === 'navidad' ? `🎄 Navidad ${m >= 7 ? y : y - 1}-${String((m >= 7 ? y + 1 : y) % 100).padStart(2, '0')}` : k === 'cumple' ? `🎂 Cumpleaños ${y}` : `🎉 Otros ${y}`;
    const ord = (k === 'navidad' ? (m >= 7 ? y : y - 1) + 0.9 : y) + (k === 'cumple' ? 0.5 : k === 'otros' ? 0.1 : 0);
    (by[key] ||= { total: 0, n: 0, ord }); by[key].total += myCost(g); by[key].n++;
  }
  const ks = Object.keys(by).sort((a, b) => by[b].ord - by[a].ord);
  if (!ks.length) return '';
  return `<h2>📆 Lo gastado</h2>
  <div class="card">${ks.map(k => `<div class="money-line"><span class="grow"><b>${k}</b> <span class="muted small">· ${by[k].n} regalo${by[k].n === 1 ? '' : 's'}</span></span><b>${eur(by[k].total)}</b></div>`).join('')}
    <div class="muted small" style="margin-top:6px">Tu parte de los regalos comprados. Navidad junta Nochebuena y Reyes de la misma temporada; «Otros», el amigo invisible y los demás eventos.</div></div>`;
}
// Saldos de los regalos a medias, sumando todos los grupos
function groupsSummary() {
  const gs = Object.keys(groupInfo).filter(gid => members(gid).length > 1 && gifts().some(g => g.groupId === gid && bought(g)));
  if (!gs.length) return '';
  const rows = gs.map(gid => [gid, groupBalance(gid)]), tot = sum(rows.map(r => r[1]));
  const txt = v => Math.abs(v) < 0.01 ? 'al día ✔' : v > 0 ? `<b style="color:var(--green-2)">te deben ${eur(v)}</b>` : `<b style="color:var(--red)">debes ${eur(-v)}</b>`;
  return `<h2>🤝 Regalos a medias</h2>
  <div class="card">${rows.map(([gid, v]) => `<div class="money-line clickable" data-act="open-group" data-id="${gid}"><span class="grow">${esc(groupInfo[gid].person_name || '¿?')} <span class="muted small">· ${esc(groupInfo[gid].event_name || '')}</span></span><span class="small">${txt(v)}</span></div>`).join('')}
    ${rows.length > 1 ? `<div class="money-line" style="border-top:1px solid var(--line);margin-top:4px;padding-top:6px"><b class="grow">En total</b><span>${txt(tot)}</span></div>` : ''}</div>`;
}

function moneySection(ps, famPending, evId = null) {
  const withMoney = ps.map(p => [p, personStats(p.id, evId)]).filter(([, st]) => st.ms.length);
  const intro = `<p class="muted small" style="margin:0 0 8px">Lo que te dan los familiares para que compres los regalos de alguien. Pon una <b>previsión</b> (lo de otros años) y, cuando te lo den, rellena lo que te han dado de verdad. Se descuenta de tu gasto.</p>`;
  // Se añade con el botón «＋ Dinero» de abajo (versión 102)
  const add = `<p class="muted small" style="margin:4px 0 0">Pulsa <b>＋ Dinero</b> para añadirlo.</p>`;
  if (!withMoney.length) return `<div class="card">${intro}${add}</div>`;
  return `${famPending ? `<div class="muted small" style="margin:0 4px 8px">Pendiente de que te den: <b>${eur(famPending)}</b> (previsto)</div>` : ''}
  ${withMoney.map(([p, st]) => `<div class="card">
      <div class="row">${avatar(p)}<div class="grow"><div class="title">${esc(p.name)}</div>
        <div class="muted small">🛍 ${eur(st.bought)} − 💶 ${eur(st.famUsed)} = tu parte <b style="color:${bTinta(st.spent, st.budget)}">${eur(st.spent)}</b>${st.budget ? ` de ${eur(st.budget)}` : ''}${st.famLeft ? `<br>${famLeftNote(st)}` : ''}</div></div></div>
      <div style="margin-top:8px">
      ${st.ms.map(m => `<div class="money-line clickable" data-act="edit-money" data-id="${m.id}" style="gap:8px">
        <span class="grow">${esc(m.from || '¿?')}${evId ? '' : ` <span class="muted small">· ${esc(evName(eventOf(m.eventId)))}</span>`}</span>
        ${isReceived(m)
          ? `<span>✔ ${eur(num(m.received))}${m.expected !== null && m.expected !== '' && num(m.received) !== num(m.expected) ? ` <span class="muted small">(previsto ${eur(num(m.expected))})</span>` : ''}</span>`
          : `<span class="muted">previsto ${eur(num(m.expected))}</span>`}
      </div>`).join('')}
      </div>
      <div class="btn-row"><button class="btn secondary small" data-act="new-money" data-id="${p.id}">＋ Otro familiar</button></div>
    </div>`).join('')}
  <div class="muted small" style="margin:0 4px 8px">Toca un familiar para apuntar lo que te ha dado.</div>
  ${add}`;
}

// Formulario: dinero que da un familiar para los regalos de una persona
function moneyForm(m = {}, personId = null, eventId = '') {
  const pid = m.personId || personId;
  const ev0 = m.id ? (m.eventId || '') : (eventId || defaultEvent(pid)?.id || '');
  const evOpts = [...activeEvents(), ...(eventOf(ev0) && isPast(eventOf(ev0)) ? [eventOf(ev0)] : [])];
  const names = [...new Set([...moneys().map(x => (x.from || '').trim()), ...gifts().filter(g => !isMine(g)).map(giverName)].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  openSheet({
    title: m.id ? 'Dinero de la familia' : 'Nuevo dinero de la familia',
    body: `
      <label class="field"><span>Para los regalos de</span><select name="personId" required>
        ${pid ? '' : '<option value="">Elige…</option>'}${people().map(p => `<option value="${p.id}" ${p.id === pid ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label class="field"><span>Evento</span><select name="eventId">
        ${evOpts.map(e => `<option value="${e.id}" ${e.id === ev0 ? 'selected' : ''}>${esc(evName(e))}</option>`).join('')}<option value="" ${ev0 ? '' : 'selected'}>❔ Sin evento</option></select></label>
      <label class="field"><span>¿Quién lo da?</span><input name="from" value="${esc(m.from)}" list="moneyNames" placeholder="Ej: Abuelos" required>
        <datalist id="moneyNames">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist></label>
      <div class="two">
        <label class="field"><span>Previsto (€)</span><input name="expected" inputmode="decimal" value="${esc(m.expected)}" placeholder="Lo de otros años"></label>
        <label class="field"><span>Te ha dado (€)</span><input name="received" inputmode="decimal" value="${esc(m.received)}" placeholder="Aún nada"></label>
      </div>
      <p class="muted small">Mientras no rellenes «Te ha dado», se cuenta lo previsto. Si te dan menos, tu parte sube; si te dan más, baja.</p>
      ${m.id ? `<button type="button" class="btn danger" id="delMoney" style="width:100%;margin-top:10px">Borrar</button>` : ''}`,
    onOpen: form => {
      // Al cambiar de persona, proponer su próximo evento
      form.personId.addEventListener('change', () => { const d = defaultEvent(form.personId.value); if (d) form.eventId.value = d.id; });
      form.querySelector('#delMoney')?.addEventListener('click', async () => {
        if (!confirm('¿Borrar este dinero?')) return;
        await db.remove(m.id); closeSheet(); toast('Borrado');
      });
    },
    onSave: async fd => {
      const personId = fd.get('personId');
      const from = fd.get('from').trim();
      if (!personId) throw new Error('Elige para quién es.');
      if (!from) throw new Error('Escribe quién lo da.');
      const val = k => fd.get(k).trim() === '' ? null : num(fd.get(k));
      const expected = val('expected'), received = val('received');
      if (expected === null && received === null) throw new Error('Pon lo previsto o lo que te ha dado.');
      await db.save({ ...m, kind: 'money', personId, eventId: fd.get('eventId') || '', from, expected, received });
      toast('Guardado');
    },
  });
}

function viewAjustes() {
  const s = db.getSession();
  const c = db.syncConfig();
  const st = db.syncState;
  const last = st.last ? new Date(st.last).toLocaleString('es-ES') : 'nunca';
  return `
  <div class="card brand-card"><img src="icons/logo-texto.jpg" alt="Mi Regalario"><div class="muted small">Versión ${WEB_V} · <a class="link" href="privacidad.html" target="_blank" rel="noopener">Privacidad</a></div></div>
  <h2>☁️ Sincronización entre móvil y PC</h2>
  <div class="card">
    ${!db.isConfigured() ? `<p class="muted">Todavía no está conectada a la nube: los datos solo se guardan en este dispositivo. Sigue la <b>GUIA.md</b> (paso 1) y pega aquí los dos datos.</p>` : ''}
    ${s ? `
      <p>Conectada como <b>${esc(s.email)}</b>.</p>
      <p class="muted small">Última sincronización: ${last}${st.status === 'error' ? `<br><span style="color:var(--red)">${esc(st.message)}</span>` : ''}</p>
      <div class="btn-row"><button class="btn" data-act="sync-now">Sincronizar ahora</button><button class="btn danger" data-act="logout">Salir</button></div>
      <div class="btn-row"><button class="btn secondary small" data-act="redownload">⬇️ Volver a bajar todo de la nube</button><button class="btn secondary small" data-act="set-pw">🔑 Cambiar contraseña</button></div>
      <p class="muted small">Si algo no cuadra (o alguien entró aquí con otra cuenta), esto deja en el dispositivo solo lo que hay en la nube de tu cuenta.</p>
    ` : `
      <form id="loginForm" onsubmit="return false">
        <details ${db.isConfigured() ? '' : 'open'} style="margin-bottom:10px"><summary class="muted small">Datos del servidor</summary>
          <label class="field"><span>Dirección (Project URL)</span><input name="url" value="${esc(c.url)}" placeholder="https://xxxx.supabase.co" autocomplete="off"></label>
          <label class="field"><span>Clave pública (publishable / anon key)</span><input name="key" value="${esc(c.key)}" autocomplete="off"></label>
        </details>
        <label class="field"><span>Correo</span><input name="email" type="email" autocomplete="username" value="${esc(db.dataOwnerEmail())}"></label>
        ${pwField('Contraseña (para cuentas nuevas, mínimo 8 caracteres)', 'password', 'current-password')}
        <div id="pw2Row" hidden>${pwField('Repite la contraseña (para crear la cuenta)', 'password2', 'new-password')}</div>
        <div class="btn-row"><button class="btn" data-act="login">Entrar</button><button class="btn secondary" data-act="signup">Crear cuenta</button></div>
        <div style="text-align:center"><button type="button" class="link" data-act="forgot-pw">¿Has olvidado la contraseña?</button></div>
        <div class="muted small" style="text-align:center;margin:10px 0 6px">— o, sin contraseña —</div>
        <div class="btn-row"><button class="btn secondary" data-act="login-google"><b style="color:#4285f4">G</b> Entrar con Google</button></div>
        <p class="muted small">Usa la misma cuenta en el móvil y en el PC para ver los mismos datos. Si ya tenías cuenta con tu correo de Gmail, «Entrar con Google» te lleva a esa misma cuenta.</p>
      </form>`}
  </div>

  <h2>🤝 Compartir con otras personas</h2>
  <div class="card">
    <p class="small" style="margin-top:0">Para un regalo entre varios: entra en el evento y, junto a la persona, pulsa <b>🤝 Compartir</b>. Te dará un código para mandarlo por WhatsApp. Solo se comparten los regalos de esa persona en ese evento.</p>
    ${Object.values(groupInfo).length ? `<div class="chips" style="flex-wrap:wrap">${Object.values(groupInfo).map(gr => `<button class="chip giver" data-act="open-group" data-id="${gr.id}">🤝 ${esc(gr.person_name)} · ${esc(gr.event_name)}</button>`).join('')}</div>` : ''}
    <div class="btn-row"><button class="btn secondary" data-act="join-group">Me han mandado un código</button></div>
  </div>

  <h2>🔒 Bloqueo</h2>
  <div class="card">
    ${NATIVE
      ? `<p class="small">${lockEnabled() ? '✅ Al abrir la app (o volver a ella tras más de 1 minuto) se pide la <b>huella</b> o el PIN del móvil.' : 'Pide la <b>huella</b> (o el PIN del móvil) al abrir la app, para que nadie vea las sorpresas.'}</p>
         <div class="btn-row"><button class="btn ${lockEnabled() ? 'danger' : ''}" data-act="toggle-lock">${lockEnabled() ? 'Quitar bloqueo' : 'Activar bloqueo con huella'}</button></div>`
      : `<p class="small">${lockEnabled() ? '✅ Este ordenador pide un <b>PIN</b> al abrir la app (o volver a ella tras más de 1 minuto).' : 'Pide un <b>PIN</b> de 4 cifras al abrir la app en este ordenador.'}</p>
         <div class="btn-row">${lockEnabled() ? `<button class="btn secondary" data-act="change-pin">Cambiar PIN</button><button class="btn danger" data-act="toggle-lock">Quitar PIN</button>` : `<button class="btn" data-act="toggle-lock">Poner PIN</button>`}</div>
         ${lockEnabled() && hasHello ? `<label class="check" style="margin:12px 0 0"><input type="checkbox" data-act="toggle-hello" ${localStorage.helloId ? 'checked' : ''}> <span>👆 Usar también la <b>huella</b> de este ordenador (Windows Hello)</span></label>` : ''}`}
    <p class="muted small">Se configura en cada dispositivo por separado.</p>
  </div>

  ${pushCard()}
  ${alexaAjustes()}
  <h2>🎂 Cumpleaños</h2>
  <div class="card">
    <label class="field" style="margin:0"><span>Avisarme de los cumpleaños (se ponen en la ficha de cada persona)</span>
      <select id="bdayLead">${[[7, '1 semana antes'], [14, '2 semanas antes'], [21, '3 semanas antes'], [30, '1 mes antes'], [60, '2 meses antes'], [0, 'No avisarme']].map(([v, t]) => `<option value="${v}" ${bdayLead() === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <p class="muted small" style="margin-bottom:0">El aviso sale en la campanita 🔔 al abrir la app, si esa persona aún no tiene un evento en esa fecha. Se configura en cada aparato.</p>
  </div>

  <h2>📘 Guía y app</h2>
  <div class="card">
    <p class="small" style="margin-top:0">La guía en una hoja (lo básico en 5 pasos), la guía completa con capturas y la última versión de la app para Android. Puedes mandárselas a quien quieras.</p>
    <div class="btn-row"><button class="btn secondary" data-act="open-guide-short">📄 Guía en una hoja</button><button class="btn secondary" data-act="open-guide">📘 Guía completa</button></div>
    <div class="btn-row"><button class="btn secondary" data-act="get-apk">📲 Descargar la app (Android)</button></div>
    <div class="btn-row"><button class="btn secondary" data-act="invite-app">📤 Invitar a alguien a usar la app</button><button class="btn secondary" data-act="news">🎁 Novedades</button></div>
    <div class="btn-row"><button class="btn secondary" data-act="intro">👋 Primeros pasos</button><button class="btn secondary" data-act="tips-reset">💬 Volver a ver las ayudas</button></div>
    ${NATIVE ? `<div style="border-top:1px solid var(--line);margin-top:12px;padding-top:12px">
      <div class="small">📲 Versión instalada: <b>${esc(apkState.installed?.versionName || 'anterior a la 1.9')}</b>${apkState.latest ? ` · la última es la <b>${esc(apkState.latest.versionName)}</b>` : ''}</div>
      ${apkNewer() && apkChanges().length ? `<div class="small" style="margin-top:8px"><b>Qué trae:</b><ul style="margin:4px 0 0;padding-left:20px">${apkChanges().flatMap(c => c.items).map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
      <div class="btn-row"><button class="btn" data-act="apk-update" ${apkNewer() ? '' : 'disabled'}>⬆️ ${apkNewer() ? 'Actualizar' : apkState.checked ? 'Tienes la última versión' : 'Comprobando…'}</button></div></div>` : ''}
  </div>

  <h2>🌐 Entrar desde el ordenador o el iPhone</h2>
  <div class="card">
    <p class="small" style="margin-top:0">Abre esta dirección en el navegador y entra con tu correo: verás lo mismo que aquí.</p>
    <div style="font-size:1.1rem;font-weight:700;word-break:break-all">${esc(location.host)}</div>
    <div class="btn-row"><button class="btn secondary small" data-act="copy-web">📋 Copiar la dirección</button></div>
  </div>

  <h2>💾 Copia de seguridad</h2>
  <div class="card">
    ${NATIVE ? `<p class="muted small">Las copias de seguridad se hacen desde el ordenador (abre la app en el navegador del PC → Ajustes).</p>` : `
    <p class="muted small">Guarda un archivo con todos tus datos (incluidas las fotos) o recupera uno guardado.</p>
    <div class="btn-row"><button class="btn secondary" data-act="export">Guardar copia</button><button class="btn secondary" data-act="import">Recuperar copia</button></div>
    <input type="file" id="importFile" accept=".json,application/json" hidden>`}
  </div>

  ${NATIVE ? `<h2>📤 Compartir con la app</h2>
  <div class="card small">Desde WhatsApp, Contactos o una tienda, pulsa <b>Compartir → Mi Regalario</b> para enviar fotos de cartas, enlaces o contactos.</div>` : `
  <h2>📱 Instalar en el móvil</h2>
  <div class="card small">
    En Chrome, abre el menú <b>⋮</b> y elige <b>Añadir a pantalla de inicio</b> → <b>Instalar</b>. Así aparecerá como una app más, y desde WhatsApp podrás <b>Compartir → Mi Regalario</b> para enviarle fotos de cartas o enlaces de tiendas.
  </div>`}
  <label class="check" style="margin:18px 4px 6px"><input type="checkbox" data-act="toggle-log" ${localStorage.showLog ? 'checked' : ''}> <span class="small">🔧 Mostrar el registro (para buscar fallos)</span></label>
  ${localStorage.showLog ? `<div class="card small" style="white-space:pre-wrap;word-break:break-word;font-family:monospace">${esc(JSON.parse(localStorage.diag || '[]').join('\n')) || 'Vacío'}</div>` : ''}
  <p class="muted small" style="text-align:center;margin-top:20px">Mi Regalario · versión 109</p>`;
}

// ---------- Hoja (formularios) ----------
const sheet = $('#sheet');
function openSheet({ title, body, saveLabel = 'Guardar', onSave, onOpen, cancelLabel = 'Cancelar' }) {
  $('#sheetBody').innerHTML = `<div class="sheet-head"><button type="button" data-close>${cancelLabel}</button><h3>${esc(title)}</h3>${onSave ? `<button type="button" data-save>${saveLabel}</button>` : ''}</div>
    <form class="sheet-content" id="sheetForm" onsubmit="return false">${body}</form>`;
  $('#sheetBody').querySelectorAll('input[list]').forEach(smartSuggest);
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
  $('#sheetBody [data-close]').onclick = closeSheet;
  if (onSave) $('#sheetBody [data-save]').onclick = async () => {
    try { if (await onSave(new FormData($('#sheetForm'))) !== false) closeSheet(); }
    catch (e) { toast(e.message, 3500); }
  };
  onOpen?.($('#sheetForm'));
}
function closeSheet() { if (sheet.open) sheet.close(); }
// Sugerencias al escribir (tiendas, quién lo regala…): botoncitos debajo de la casilla. La lista propia del
// navegador (datalist) en Android se pone encima del teclado y no se puede cerrar.
function smartSuggest(inp) {
  const dl = document.getElementById(inp.getAttribute('list'));
  const opts = dl ? [...dl.options].map(o => o.value).filter(Boolean) : [];
  inp.removeAttribute('list'); dl?.remove();
  inp.setAttribute('autocomplete', 'off');
  if (!opts.length) return;
  const box = document.createElement('div');
  box.className = 'sugg'; box.hidden = true;
  inp.after(box);
  const show = () => {
    const q = normText(inp.value);
    const m = opts.filter(o => normText(o) !== q && (!q || normText(o).includes(q))).slice(0, 6);
    box.innerHTML = m.map(o => `<button type="button" class="chip">${esc(o)}</button>`).join('');
    box.hidden = !m.length;
  };
  inp.addEventListener('input', show);
  inp.addEventListener('focus', show);
  inp.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 200));
  box.addEventListener('pointerdown', e => e.preventDefault());   // que no se cierre el teclado al tocar
  box.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    e.preventDefault();
    inp.value = b.textContent;
    box.hidden = true;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

// ---------- Dibujos genéricos (para regalos sin foto: dinero, experiencias…) ----------
// [dibujo, nombre, color de fondo, palabras que lo sugieren]
const ICONS = [
  ['💶', 'Dinero', '#2f6b52', /dinero|paga|sobre|efectivo|bizum|euros?\b|billete/],
  ['💳', 'Tarjeta regalo', '#3d5a80', /tarjeta regalo|cheque|vale\b|gift ?card/],
  ['🎁', 'Sorpresa', '#b3261e', /sorpresa/],
  ['🧸', 'Juguete', '#c77d2e', /juguete|muñec|peluche|lego|playmobil/],
  ['🎮', 'Videojuego', '#5b3fa0', /videojuego|consola|ps5|playstation|nintendo|switch|xbox|mando/],
  ['🧩', 'Juego de mesa', '#3f7f8c', /juego de mesa|puzzle|rompecabezas|cartas/],
  ['📚', 'Libro', '#8a5a44', /libro|novela|comic|manga|cuento/],
  ['👕', 'Ropa', '#4a6fa5', /ropa|camiseta|jersey|pantalon|falda|vestido|abrigo|blusa|sudadera|chaqueta|pijama|top\b/],
  ['👟', 'Calzado', '#d06b4a', /zapatill|zapato|bota|deportiva|sandalia/],
  ['👜', 'Bolso', '#9c4f7a', /bolso|mochila|cartera|rinonera/],
  ['💍', 'Joyas', '#b08a2e', /joya|anillo|collar|pendiente|pulsera|reloj/],
  ['💄', 'Belleza', '#c2457a', /maquillaje|crema|perfume|colonia|belleza|cosmetic|unas/],
  ['🎧', 'Música', '#2e4057', /auricular|cascos|musica|altavoz|guitarra|vinilo/],
  ['📱', 'Móvil / tablet', '#37474f', /movil|telefono|tablet|ipad|iphone|funda/],
  ['💻', 'Ordenador', '#455a64', /ordenador|portatil|monitor|teclado|raton|pc\b/],
  ['📷', 'Cámara', '#5d4037', /camara|foto/],
  ['⚽', 'Deporte', '#2e7d32', /balon|futbol|deporte|gimnasio|raqueta|patin|bici/],
  ['🎟️', 'Entradas', '#ad1457', /entrada|concierto|teatro|cine|musical|partido|experiencia|escape room/],
  ['✈️', 'Viaje', '#0277bd', /viaje|escapada|hotel|vuelo|vacaciones/],
  ['🍽️', 'Cena', '#6d4c41', /cena|comida|restaurante|menu/],
  ['🧖', 'Spa / relax', '#00897b', /spa|masaje|relax|balneario/],
  ['🎨', 'Manualidades', '#e65100', /manualidad|pintura|dibujo|acuarela|rotulador/],
  ['✏️', 'Papelería', '#f9a825', /libreta|agenda|papeleria|estuche|boligrafo/],
  ['🍫', 'Dulces', '#5d4037', /chocolate|dulce|golosina|bombon|turron/],
  ['🍷', 'Vino / gourmet', '#7b1e3a', /vino|cava|gourmet|jamon|queso|cesta/],
  ['🍳', 'Cocina', '#ef6c00', /cocina|sarten|robot|cafetera|freidora/],
  ['🏠', 'Hogar', '#6a7f5a', /hogar|casa|lampara|manta|cojin|decoracion/],
  ['🌷', 'Plantas', '#558b2f', /planta|flor|jardin/],
  ['🐱', 'Mascotas', '#8d6e63', /gato|perro|mascota|comedero|arenero|transportin/],
  ['🕶️', 'Gafas', '#263238', /gafas/],
  ['🧢', 'Accesorios', '#546e7a', /gorra|gorro|bufanda|guantes|cinturon/],
  ['🎓', 'Curso', '#3949ab', /curso|clase|academia|suscripcion/],
];
const suggestIcons = text => { const t = normText(text); return t ? ICONS.filter(i => i[3].test(t)) : []; };

// Convierte un dibujo en una "foto" (cuadrado de color con el dibujo grande)
function iconToPhoto(emoji, color) {
  const c = document.createElement('canvas'); c.width = c.height = 400;
  const x = c.getContext('2d');
  x.fillStyle = color; x.fillRect(0, 0, 400, 400);
  x.font = '230px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(emoji, 200, 215);
  return c.toDataURL('image/jpeg', 0.85);
}

// Ventana para elegir un dibujo. Devuelve la "foto" elegida (o null si se cancela)
function pickIcon(text = '') {
  return new Promise(resolve => {
    const sug = suggestIcons(text);
    const rest = ICONS.filter(i => !sug.includes(i));
    const d = document.createElement('dialog');
    d.className = 'icon-dialog';
    const cell = i => `<button type="button" class="icon-cell" data-i="${ICONS.indexOf(i)}" style="background:${i[2]}"><span>${i[0]}</span><small>${i[1]}</small></button>`;
    d.innerHTML = `<div class="sheet-head"><button type="button" data-x>Cancelar</button><h3>Elegir dibujo</h3></div>
      <div class="sheet-content" style="padding-bottom:24px">
        ${sug.length ? `<div class="muted small" style="margin-bottom:6px">Sugeridos para «${esc(text.slice(0, 40))}»</div><div class="icon-grid">${sug.map(cell).join('')}</div><div class="muted small" style="margin:12px 0 6px">Todos</div>` : ''}
        <div class="icon-grid">${rest.map(cell).join('')}</div>
      </div>`;
    document.body.appendChild(d);
    const done = v => { d.close(); d.remove(); resolve(v); };
    d.querySelector('[data-x]').onclick = () => done(null);
    d.addEventListener('cancel', e => { e.preventDefault(); done(null); });
    d.querySelectorAll('.icon-cell').forEach(b => b.onclick = () => { const i = ICONS[+b.dataset.i]; done(iconToPhoto(i[0], i[2])); });
    d.showModal();
  });
}

function photoField(current, round, emoji) {
  return `<div class="photo-pick ${round ? 'round' : ''}">
    <div class="ph-prev" style="cursor:pointer" title="Cambiar la foto">${current ? `<img src="${current}" alt="">` : `<div class="ph">${emoji}</div>`}</div>
    <div class="grow">
      <div class="btn-row" style="margin:0"><button type="button" class="btn small secondary ph-menu">📷 ${current ? 'Cambiar foto' : 'Añadir foto'}</button>
      <button type="button" class="btn small danger ph-clear" ${current ? '' : 'hidden'}>Quitar</button></div>
      <div class="ph-opts" hidden>
        ${TOUCH ? '<button type="button" class="btn small secondary ph-cam">📷 Hacer una foto</button>' : ''}
        <button type="button" class="btn small secondary ph-pick">🖼 ${TOUCH ? 'De la galería' : 'Elegir un archivo'}</button>
        <button type="button" class="btn small secondary ph-paste">📋 Pegar una imagen copiada</button>
        ${round ? '' : '<button type="button" class="btn small secondary ph-google">🔍 Buscar foto en Google</button>'}
      </div>
      <input type="file" accept="image/*" class="ph-input" hidden>
      ${TOUCH ? '<input type="file" accept="image/*" capture="environment" class="ph-cam-input" hidden>' : ''}
    </div></div>`;
}
// ✂️ Recortar una foto (versión 104): se arrastra para moverla y se acerca con dos dedos, la rueda o la barrita.
// round = círculo (personas) o cuadrado (regalos y deseos). Devuelve la foto recortada (cuadrada) o null si se cancela.
function cropPhoto(src, round, out = 600) {
  return new Promise(res => {
    const img = new Image();
    img.onload = () => {
      const V = Math.min(300, innerWidth - 80);   // tamaño del recuadro en pantalla
      const base = V / Math.min(img.width, img.height);   // escala para que la foto cubra el recuadro
      let z = 1, x = 0, y = 0;   // zoom y desplazamiento (en píxeles de pantalla, desde el centro)
      const d = document.createElement('dialog');
      d.className = 'mini-dialog crop';
      d.innerHTML = `<p style="margin-top:0"><b>✂️ Elige qué se ve</b><br><span class="muted small">Arrastra para mover y acerca con dos dedos o con la barra.</span></p>
        <div class="crop-box" style="width:${V}px;height:${V}px"><img src="${src}" alt="" draggable="false"><div class="crop-mask ${round ? 'round' : ''}"></div></div>
        <input type="range" min="1" max="4" step="0.01" value="1" class="crop-zoom" aria-label="Acercar">
        <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button><button type="button" class="btn" data-ok>✔ Usar</button></div>`;
      document.body.append(d);
      const box = d.querySelector('.crop-box'), im = box.querySelector('img'), zr = d.querySelector('.crop-zoom');
      const W = () => img.width * base * z, H = () => img.height * base * z;
      const clamp = () => { const mx = (W() - V) / 2, my = (H() - V) / 2; x = Math.max(-mx, Math.min(mx, x)); y = Math.max(-my, Math.min(my, y)); };
      const paint = () => { clamp(); im.style.width = W() + 'px'; im.style.height = H() + 'px'; im.style.left = (V - W()) / 2 + x + 'px'; im.style.top = (V - H()) / 2 + y + 'px'; zr.value = z; };
      const setZ = nz => { z = Math.max(1, Math.min(4, nz)); paint(); };
      const pts = new Map(); let pinch = 0, z0 = 1;
      box.addEventListener('pointerdown', e => { box.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); z0 = z; } });
      box.addEventListener('pointermove', e => {
        const p0 = pts.get(e.pointerId); if (!p0) return;
        const p1 = { x: e.clientX, y: e.clientY }; pts.set(e.pointerId, p1);
        if (pts.size === 2) { const [a, b] = [...pts.values()]; setZ(z0 * Math.hypot(a.x - b.x, a.y - b.y) / (pinch || 1)); }
        else { x += p1.x - p0.x; y += p1.y - p0.y; paint(); }
      });
      const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = 0; };
      box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
      box.addEventListener('wheel', e => { e.preventDefault(); setZ(z * (e.deltaY < 0 ? 1.1 : 0.9)); }, { passive: false });
      zr.oninput = () => setZ(+zr.value);
      let result = null;
      d.querySelector('[data-x]').onclick = () => d.close();
      d.querySelector('[data-ok]').onclick = () => {
        const c = document.createElement('canvas'); c.width = c.height = out;
        const k = 1 / (base * z);   // píxeles de la foto por píxel de pantalla
        const sx = (W() - V) / 2 - x, sy = (H() - V) / 2 - y;
        c.getContext('2d').drawImage(img, sx * k, sy * k, V * k, V * k, 0, 0, out, out);
        result = c.toDataURL('image/jpeg', 0.85); d.close();
      };
      d.addEventListener('close', () => { d.remove(); res(result); });
      paint(); d.showModal();
    };
    img.onerror = () => res(null);
    img.src = src;
  });
}
function bindPhoto(form, state, max, emoji) {
  const prev = form.querySelector('.ph-prev'), input = form.querySelector('.ph-input'), clear = form.querySelector('.ph-clear');
  const opts = form.querySelector('.ph-opts'), menu = form.querySelector('.ph-menu');
  const show = () => { prev.innerHTML = state.photo ? `<img src="${state.photo}" alt="">` : `<div class="ph">${emoji}</div>`; clear.hidden = !state.photo; menu.textContent = '📷 ' + (state.photo ? 'Cambiar foto' : 'Añadir foto'); const cb = form.querySelector('.ph-crop'); if (cb) cb.hidden = !state.photo; };
  // Recortar al elegir una foto (versión 104): círculo para personas, cuadrado para regalos y deseos
  const round = emoji === '🙂';
  const pick = async src => { const c = await cropPhoto(src, round, Math.min(max, 800)); state.photo = c || src; show(); };
  opts.insertAdjacentHTML('beforeend', '<button type="button" class="btn small secondary ph-crop" hidden>✂️ Recortar la foto</button>');
  opts.querySelector('.ph-crop').onclick = async () => { if (!state.photo) return; const c = await cropPhoto(state.photo, round, Math.min(max, 800)); if (c) { state.photo = c; show(); } };
  // Un solo botón (o tocar la foto) despliega las opciones; al elegir una, se recogen
  menu.onclick = prev.onclick = () => { opts.hidden = !opts.hidden; };
  opts.addEventListener('click', e => { if (e.target.closest('button')) setTimeout(() => opts.hidden = true); });
  form.querySelector('.ph-pick').onclick = () => { expectReturn(); input.click(); };
  input.onchange = async () => { const f = input.files[0]; if (!f) return; await pick(await toDataURL(f, 1600)); input.value = ''; };
  // 📷 Cámara: abre directamente la cámara del móvil
  const cam = form.querySelector('.ph-cam-input');
  if (cam) {
    form.querySelector('.ph-cam').onclick = () => { expectReturn(); cam.click(); };
    cam.onchange = async () => { const f = cam.files[0]; if (!f) return; await pick(await toDataURL(f, 1600)); cam.value = ''; };
  }
  clear.onclick = () => { state.photo = null; show(); };
  // 📋 Pegar: la imagen copiada (por ejemplo, de Google Imágenes: mantener pulsada → Copiar imagen)
  const useBlob = async b => { form.querySelector('.ph-pastebox')?.remove(); await pick(await toDataURL(b, 1600)); };
  const useUrl = async u => {
    if (/^data:image\//.test(u)) return useBlob(await (await fetch(u)).blob());
    if (!CAN_READ) return toast('Esa imagen no se puede coger desde aquí. Guárdala y usa «Añadir foto».', 4500);
    toast('Cogiendo la imagen…', 2000);
    const ph = await imageFromUrl(u).catch(() => null);
    if (!ph) return toast('No he podido coger esa imagen. Guárdala y usa «Añadir foto».', 4500);
    form.querySelector('.ph-pastebox')?.remove(); await pick(ph);
  };
  // Si el móvil no deja leer el portapapeles directamente: un recuadro donde pegar a mano
  const pasteBox = () => {
    if (form.querySelector('.ph-pastebox')) return;
    form.querySelector('.photo-pick').insertAdjacentHTML('afterend', `<div class="ph-pastebox card small" contenteditable="true" style="min-height:44px;margin:-4px 0 12px;border:2px dashed var(--line, #ccc)">Mantén pulsado aquí y elige <b>Pegar</b></div>`);
    const box = form.querySelector('.ph-pastebox');
    box.addEventListener('paste', async e => {
      e.preventDefault();
      const dt = e.clipboardData;
      const f = [...(dt?.files || [])].find(x => x.type.startsWith('image/'));
      if (f) return useBlob(f);
      const src = (new DOMParser().parseFromString(dt?.getData('text/html') || '', 'text/html').querySelector('img') || {}).src;
      const txt = (dt?.getData('text/plain') || '').trim();
      if (src) return useUrl(src);
      if (/^https?:\/\/\S+$/i.test(txt) || /^data:image\//.test(txt)) return useUrl(txt);
      toast('Lo copiado no es una imagen.', 3500);
    });
    box.focus();
  };
  form.querySelector('.ph-paste').onclick = async () => {
    // App Android (.apk 2.4): lo copiado lo lee Android (el navegador de dentro no deja)
    if (NATIVE) try {
      const c = await nativeCall('ShareIn', 'readClipboard');
      if (c?.image) return useBlob(await (await fetch(`data:${c.mime || 'image/png'};base64,${c.image}`)).blob());
      const src = c?.html && (new DOMParser().parseFromString(c.html, 'text/html').querySelector('img') || {}).src;
      if (src) return useUrl(src);
      const u = (c?.text || '').trim();
      if (/^https?:\/\/\S+$/i.test(u) || /^data:image\//.test(u)) return useUrl(u);
      if (c) return toast('No hay ninguna imagen copiada. Copia una (mantén pulsada la imagen → Copiar imagen) y vuelve a pulsar.', 5000);
    } catch { }
    try {
      if (!navigator.clipboard?.read) throw new Error('sin lectura');
      for (const it of await navigator.clipboard.read()) {
        const t = it.types.find(x => x.startsWith('image/'));
        if (t) return useBlob(await it.getType(t));
        if (it.types.includes('text/html')) { const src = (new DOMParser().parseFromString(await (await it.getType('text/html')).text(), 'text/html').querySelector('img') || {}).src; if (src) return useUrl(src); }
        if (it.types.includes('text/plain')) { const u = (await (await it.getType('text/plain')).text()).trim(); if (/^https?:\/\/\S+$/i.test(u)) return useUrl(u); }
      }
      toast('No hay ninguna imagen copiada. Copia una (mantén pulsada la imagen → Copiar imagen) y vuelve a pulsar.', 5000);
    } catch (e) { pasteBox(); }
  };
  // 🔍 Google: abre Google Imágenes con el nombre ya escrito (allí se copia o guarda la que guste)
  form.querySelector('.ph-google')?.addEventListener('click', () => {
    const q = (form.title?.value || '').trim();
    if (!q) return toast('Escribe primero qué es (el nombre) para buscarlo.', 3500);
    window.open('https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(q), '_blank');
    toast('Mantén pulsada la foto que te guste → «Copiar imagen» y vuelve aquí a «📋 Pegar».', 6000);
  });
  return show;
}

async function pickContacts(multiple) {
  // Se llama al selector inmediatamente (sin pasos previos) para no perder el "permiso del toque"
  const t0 = Date.now();
  const onVis = () => diag('  (pantalla ' + document.visibilityState + ' a los ' + (Date.now() - t0) + ' ms)');
  document.addEventListener('visibilitychange', onVis);
  try {
    let r;
    try { r = await navigator.contacts.select(['name', 'icon'], { multiple }); }
    catch (e) {
      if (e?.name !== 'TypeError') throw e;
      r = await navigator.contacts.select(['name'], { multiple });
    }
    diag(`  (respuesta a los ${Date.now() - t0} ms)`);
    return r;
  } finally {
    document.removeEventListener('visibilitychange', onVis);
  }
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('tiempo')), ms))]);
const blobToDataURL = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });
// La foto del contacto nunca debe impedir que se guarde la persona
async function contactPhoto(c) {
  let b = c.icon?.[0];
  if (!b) return null;
  if (!b.type) b = new Blob([b], { type: 'image/jpeg' });
  try { return await withTimeout(toDataURL(b, 300, 0.8), 4000); } catch { }
  try { return await withTimeout(blobToDataURL(b), 3000); } catch { }
  return null;
}

function personForm(p = {}) {
  const st = { photo: p.photo || null };
  openSheet({
    title: p.id ? 'Editar persona' : 'Nueva persona',
    body: `
      ${photoField(st.photo, true, '🙂')}
      ${canContacts() ? `<button type="button" class="btn small secondary" id="fromContact" style="margin:-4px 0 12px">📇 Coger de mis contactos (nombre, foto y cumpleaños)</button>` : ''}
      <label class="field"><span>Nombre</span><input name="name" value="${esc(p.name)}" required></label>
      <div class="field"><span>🎂 Cumpleaños (el año, si lo sabes, para saber cuántos cumple)</span><div style="display:flex;gap:6px">
        <select name="bd" style="flex:0 0 72px"><option value="">Día</option>${Array.from({ length: 31 }, (_, i) => `<option ${p.bday?.d === i + 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select>
        <select name="bm" style="flex:1"><option value="">Mes</option>${MESES.map((m, i) => `<option value="${i + 1}" ${p.bday?.m === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select>
        <input name="by" inputmode="numeric" maxlength="4" placeholder="Año" value="${p.bday?.y || ''}" style="flex:0 0 76px"></div></div>
      ${activeEvents().length ? `<div class="field"><span>Le regalo en (el presupuesto se pone en cada evento)</span>
        ${activeEvents().map(e => `<label class="check" style="margin-bottom:6px"><input type="checkbox" name="ev" value="${e.id}" ${inEvent(e, p.id) || (!p.id && ui.view === 'evento' && ui.personId === e.id) ? 'checked' : ''}> ${esc(evName(e))}</label>`).join('')}</div>` : ''}
      <label class="field"><span>Notas (tallas, gustos…)</span><textarea name="notes">${esc(p.notes)}</textarea></label>
      ${p.id && people().length > 1 ? `<button type="button" class="btn secondary" id="mergePerson" style="width:100%;margin-top:10px">🔗 Es la misma que otra persona de mi lista</button>` : ''}
      ${p.id ? `<button type="button" class="btn danger" id="delPerson" style="width:100%;margin-top:10px">Borrar persona</button>` : ''}`,
    onOpen: form => {
      const show = bindPhoto(form, st, 400, '🙂');
      form.querySelector('#fromContact')?.addEventListener('click', async () => {
        try {
          const c = await pickOneContact();
          if (!c) return toast('No ha llegado ningún contacto.', 3500);
          form.name.value = c.name;
          if (c.photo) { st.photo = c.photo; show(); }
          if (c.bday) { form.bd.value = c.bday.d; form.bm.value = c.bday.m; form.by.value = c.bday.y || ''; }
          toast('Ahora pulsa «Guardar»');
        } catch (e) { toast('Problema con los contactos: ' + (e?.message || e), 5000); }
      });
      form.querySelector('#mergePerson')?.addEventListener('click', () => mergePersonForm(p));
      form.querySelector('#delPerson')?.addEventListener('click', async () => {
        const n = gifts().filter(g => g.personId === p.id).length;
        if (!confirm(`¿Borrar a ${p.name}?${n ? ` Sus ${n} regalos quedarán «sin persona».` : ''}`)) return;
        await db.remove(p.id); closeSheet(); go('personas'); toast('Persona borrada');
      });
    },
    onSave: async fd => {
      const name = fd.get('name').trim();
      if (!name) throw new Error('Escribe el nombre.');
      const bd = +fd.get('bd'), bm = +fd.get('bm'), by = +fd.get('by');
      if (!!bd !== !!bm) throw new Error('Para el cumpleaños, pon el día y el mes (o deja los dos vacíos).');
      if (by && (by < 1900 || by > new Date().getFullYear())) throw new Error('El año del cumpleaños no es válido.');
      const bday = bd && bm ? { d: bd, m: bm, ...(by ? { y: by } : {}) } : null;
      const saved = await db.save({ ...p, kind: 'person', name, evMigrated: true, notes: fd.get('notes').trim(), photo: st.photo, bday });
      const want = fd.getAll('ev');
      for (const e of activeEvents()) {
        const has = inEvent(e, saved.id), on = want.includes(e.id);
        if (on && !has) await db.save({ ...e, people: [...(e.people || []), saved.id] });
        if (!on && has) {
          const gs = gifts().filter(g => g.personId === saved.id && g.eventId === e.id);
          if (gs.length && !confirm(`${name} tiene ${gs.length} regalo${gs.length === 1 ? '' : 's'} en ${e.name}. Si la quitas de ese evento, pasarán a «Sin evento».\n\n¿Quitarla?`)) continue;
          for (const g of gs) await db.save({ ...g, eventId: '' });
          const budgets = { ...(e.budgets || {}) }; delete budgets[saved.id];
          await db.save({ ...e, people: e.people.filter(x => x !== saved.id), budgets });
        }
      }
      toast('Guardado');
      if (!p.id) go('persona', saved.id);
    },
  });
}

// Unir dos personas repetidas: todo lo de una pasa a la otra (regalos, dinero, deseos, cartas, eventos,
// presupuestos, grupos y listas compartidos) y la repetida se borra. Se elige con qué nombre y foto quedarse.
function mergePersonForm(p) {
  const others = people().filter(x => x.id !== p.id);
  const opt = x => `<option value="${x.id}" ${normName(x.name) === normName(p.name) ? 'selected' : ''}>${esc(x.name)}</option>`;
  const av = x => x?.photo ? `<img src="${x.photo}" alt="" style="width:36px;height:36px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:6px">` : '🙂 ';
  openSheet({
    title: 'Unir personas', saveLabel: 'Unir',
    body: `
      <p style="margin-top:0"><b>${esc(p.name)}</b> es la misma persona que…</p>
      <label class="field"><span>Otra persona de tu lista</span><select name="other">${others.map(opt).join('')}</select></label>
      <div class="field"><span>¿Con qué nombre y foto se queda?</span><div id="keepOpts"></div></div>
      <p class="muted small">Todo lo de las dos (regalos, dinero, deseos, cartas, notas, eventos, presupuestos, regalos compartidos y listas de deseos) quedará junto en una sola persona, y la otra desaparecerá.</p>`,
    onOpen: form => {
      const draw = () => {
        const o = person(form.other.value), cur = form.dataset.picked && form.querySelector('input[name=keep]:checked')?.value;
        const keepDef = cur || (o?.photo && !p.photo ? 'other' : 'this');
        form.querySelector('#keepOpts').innerHTML = [['this', p], ['other', o]].map(([k, x]) =>
          `<label class="check" style="margin-bottom:6px"><input type="radio" name="keep" value="${k}" ${k === keepDef ? 'checked' : ''}> ${av(x)}${esc(x?.name || '')}</label>`).join('');
      };
      form.other.addEventListener('change', draw); draw();
      form.querySelector('#keepOpts').addEventListener('change', () => { form.dataset.picked = '1'; });
    },
    onSave: async fd => {
      const o = person(fd.get('other')); if (!o) throw new Error('Elige la otra persona.');
      const [keep, drop] = fd.get('keep') === 'other' ? [o, p] : [p, o];
      if (!confirm(`¿Unir «${drop.name}» con «${keep.name}»?\n\nSe quedará «${keep.name}» con todo lo de las dos. No se puede deshacer.`)) return false;
      await mergePeople(keep.id, drop.id);
      closeSheet(); go('persona', keep.id); toast(`Unidas en «${keep.name}» 🔗`, 3500);
      return false;
    },
  });
}

async function mergePeople(keepId, dropId) {
  const keep = person(keepId), drop = person(dropId);
  for (const it of [...db.items.values()]) {
    if (it.deleted || it.id === dropId) continue;
    if (it.kind === 'event') {
      const has = (it.people || []).includes(dropId), b = it.budgets || {};
      if (!has && !(dropId in b) && it.amigoPerson !== dropId) continue;
      const ppl = [...new Set((it.people || []).map(x => x === dropId ? keepId : x))];
      const budgets = { ...b }; if (!num(budgets[keepId]) && num(b[dropId])) budgets[keepId] = b[dropId]; delete budgets[dropId];
      await db.save({ ...it, people: ppl, budgets, ...(it.amigoPerson === dropId ? { amigoPerson: keepId } : {}) });
    } else if (it.personId === dropId || it.alsoFor?.includes(dropId)) {
      const pid = it.personId === dropId ? keepId : it.personId;
      await db.save({ ...it, personId: pid, ...(it.alsoFor ? { alsoFor: [...new Set(it.alsoFor.map(x => x === dropId ? keepId : x))].filter(x => x !== pid) } : {}) });
    }
  }
  const notes = [...new Set([keep.notes, drop.notes].map(x => (x || '').trim()).filter(Boolean))];
  await db.save({ ...db.items.get(keepId), photo: keep.photo || drop.photo || null, notes: notes.join('\n') });
  await db.remove(dropId);
}

async function importContacts() {
  try {
    diag('Contactos: abriendo selector');
    const cs = await pickContacts(true);
    diag(`Contactos: recibidos ${cs?.length ?? 'nada'} · ${JSON.stringify((cs || []).map(c => ({ n: c.name, fotos: c.icon?.length || 0 })))}`);
    const existing = new Set(people().map(p => p.name.toLowerCase()));
    if (!cs?.length) { toast('No ha llegado ningún contacto a la app.', 4000); return; }
    let n = 0, dup = 0;
    for (const c of cs) {
      const name = (c.name || []).map(x => (x || '').trim()).find(Boolean);
      if (!name) continue;
      if (existing.has(name.toLowerCase())) { dup++; continue; }
      // Primero se guarda la persona; la foto se añade después si se puede
      const p = await db.save({ kind: 'person', name, budget: null, evMigrated: true, notes: '', photo: null });
      diag('Contactos: guardada ' + name);
      existing.add(name.toLowerCase()); n++;
      const photo = await contactPhoto(c);
      diag('Contactos: foto ' + (photo ? 'ok' : 'no'));
      if (photo) await db.save({ ...db.items.get(p.id), photo });
    }
    if (n) toast(`${n} persona${n === 1 ? '' : 's'} añadida${n === 1 ? '' : 's'}. Ponles presupuesto entrando en cada una.`, 3500);
    else toast(dup ? 'Esa persona ya estaba en la lista.' : 'El contacto elegido no tiene nombre.', 3500);
  } catch (e) {
    diag('Contactos: ERROR ' + (e?.name || '') + ' ' + (e?.message || e));
    toast('Problema con los contactos: ' + (e?.message || e), 5000);
  }
}

// Registro de pasos para encontrar fallos (se ve en Ajustes)
function diag(msg) {
  const l = JSON.parse(localStorage.diag || '[]');
  l.push(new Date().toLocaleTimeString('es-ES') + ' ' + msg);
  localStorage.diag = JSON.stringify(l.slice(-30));
}

function linkRow(v = '') {
  return `<div class="link-row"><input name="link" type="url" inputmode="url" value="${esc(v)}" placeholder="https://…"><button type="button" class="rm-link" aria-label="Quitar">✕</button></div>`;
}

// ---------- Foto, nombre y precio a partir del enlace de una tienda ----------
// La app Android puede leer otras webs; en el navegador las tiendas lo bloquean y se pasa por el lector de tiendas.
const nativeGet = (url, responseType = 'text') => nativeCall('CapacitorHttp', 'request', {
  url, method: 'GET', responseType, connectTimeout: 8000, readTimeout: 10000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9',
  },
});
async function readerGet(url, responseType = 'text') {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  try {
    // (función de Supabase: lleva la clave pública; el lector antiguo de Cloudflare no la necesitaba)
    const sb = READER.includes('.supabase.co') ? { headers: { apikey: CONFIG.key } } : {};
    const r = await fetch(READER + '?url=' + encodeURIComponent(url), { signal: ctl.signal, ...sb });
    if (!r.ok) throw new Error('lector de tiendas: ' + r.status);
    const final = r.headers.get('X-Final-Url') || url;
    if (responseType === 'blob') { const b = await r.blob(); return { data: await blobToDataURL(b), url: final, headers: { 'Content-Type': b.type } }; }
    return { data: await r.text(), url: final, headers: {} };
  } finally { clearTimeout(t); }
}
const httpGet = (url, responseType) => NATIVE ? nativeGet(url, responseType) : readerGet(url, responseType);

async function linkPreview(url) {
  if (!CAN_READ || !/^https?:\/\//i.test(url)) return null;
  const r = await httpGet(url);
  const html = typeof r.data === 'string' ? r.data : '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = (...names) => {
    for (const n of names) {
      const el = doc.querySelector(`meta[property="${n}"], meta[name="${n}"], meta[itemprop="${n}"]`);
      if (el?.content?.trim()) return el.content.trim();
    }
    return '';
  };
  // Fotos genéricas que algunas tiendas ponen cuando no enseñan el producto (logos, avisos antirobots)
  const generic = u => !u || /HTB18eCBQXXfXXXX760XFXXXa|\/logo|logo[._-]|placeholder|default[-_]?image/i.test(u);
  let image = [
    meta('og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src', 'image'),
    doc.querySelector('link[rel="image_src"]')?.getAttribute('href'),
    // Amazon (versión móvil y de ordenador)
    doc.querySelector('#main-image')?.getAttribute('data-a-hires'),
    doc.querySelector('#landingImage')?.getAttribute('data-old-hires'),
    doc.querySelector('#landingImage')?.getAttribute('src'),
    doc.querySelector('[data-a-hires]')?.getAttribute('data-a-hires'),
  ].find(u => !generic(u)) || '';
  let title = meta('og:title', 'twitter:title') || doc.title || '';
  let price = meta('product:price:amount', 'og:price:amount', 'price')
    || (html.match(/"priceAmount"\s*:\s*([0-9]+(?:\.[0-9]+)?)/) || [])[1] || ''; // Amazon
  // Datos estructurados (JSON-LD) que muchas tiendas incluyen
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const list = [].concat(JSON.parse(s.textContent));
      for (const o of list.flatMap(x => x['@graph'] || [x])) {
        if (!/product/i.test([].concat(o['@type'] || '').join())) continue;
        if (!title && o.name) title = o.name;
        if (!image && o.image) { const im = [].concat(o.image)[0]?.url || [].concat(o.image)[0]; if (!generic(im)) image = im; }
        const of = [].concat(o.offers || [])[0];
        if (!price && of) price = of.price || of.lowPrice || '';
      }
    } catch { }
  }
  const base = r.url || url;
  if (image) try { image = new URL(image, base).href; } catch { image = ''; }
  // Android bloquea las descargas "http://" (sin la s): se pide la versión segura
  image = image.replace(/^http:\/\//i, 'https://');
  // Quitar el nombre de la tienda del final ("… | ZARA España", "… : Amazon.es: Mascotas")
  const brand = normText(new URL(base).hostname.replace(/^(www|es|m)\./, '').split('.')[0]);
  title = title.replace(/\s*:\s*Amazon\.[a-z.]+(:.*)?$/i, '').trim();
  const lastSeg = title.match(/\s*[|·–—-]\s*([^|·–—-]{2,40})$/);
  if (lastSeg && brand && normText(lastSeg[1]).replace(/\s/g, '').includes(brand.replace(/\s/g, ''))) title = title.slice(0, lastSeg.index);
  title = title.trim().slice(0, 90);
  // Si el "nombre" es solo el de la tienda (p. ej. "Zara"), no sirve
  if (normText(title).length < 4 || normText(title).replace(/\s/g, '') === brand.replace(/\s/g, '')) title = '';
  diag(`Enlace leído: título «${title || '—'}», foto ${image ? 'sí' : 'no'}, precio ${price || '—'}`);
  return { title, image, price: price ? num(price) : null };
}

async function imageFromUrl(url) {
  const r = await httpGet(url.replace(/^http:\/\//i, 'https://'), 'blob');
  if (!r.data) return null;
  const type = (r.headers?.['Content-Type'] || r.headers?.['content-type'] || 'image/jpeg').split(';')[0];
  const dataUrl = String(r.data).startsWith('data:') ? r.data : `data:${type};base64,${r.data}`;
  return withTimeout(fetch(dataUrl).then(x => x.blob()).then(b => toDataURL(b, 800)), 5000);
}

// Rellena lo que falte del formulario de regalo (foto, nombre, precio) a partir de un enlace
async function fillFromLink(form, st, show, url, force = false) {
  if (!CAN_READ || !url) return;
  const hadPhoto = st.photo;
  if (force) st.photo = null; // al reintentar, se busca foto nueva (si falla, se recupera la anterior)
  const info = form.querySelector('#linkInfo');
  info.hidden = false; info.textContent = '🔍 Buscando la foto en la tienda…';
  try {
    const p = await withTimeout(linkPreview(url), 15000);
    if (!form.isConnected) return;
    let got = [];
    if (p?.image && !st.photo) {
      const ph = await imageFromUrl(p.image).catch(() => null);
      if (ph && !st.photo && form.isConnected) { st.photo = ph; show(); got.push('foto'); }
    }
    if (p?.title && !form.title.value.trim()) { form.title.value = p.title; got.push('nombre'); }
    if (p?.price && !form.price.value.trim()) { form.price.value = String(p.price).replace('.', ','); got.push('precio'); }
    if (!st.photo && hadPhoto) { st.photo = hadPhoto; show(); }
    info.textContent = got.length ? `✔ He cogido ${got.length > 1 ? got.slice(0, -1).join(', ') + ' y ' + got.at(-1) : got[0]} de la tienda. Revísalo.` : 'Esta tienda no deja coger la foto. Ponla a mano o prueba otra vez más tarde.';
  } catch (e) {
    diag('Enlace: ERROR ' + (e?.message || e));
    if (!st.photo && hadPhoto) { st.photo = hadPhoto; show(); }
    if (form.isConnected) info.textContent = 'No he podido leer la tienda. Pon la foto a mano o prueba otra vez más tarde.';
  }
}

// 💶 Comparar precios: un botón que abre una ventanita para elegir dónde buscar por el nombre
// (no se pueden abrir varias páginas a la vez: el navegador lo bloquea). 📷 Buscar por la foto, aparte.
const compareRow = (q, img = true) => {
  const dq = q != null ? ` data-q="${esc(q)}"` : '';
  return `<div class="btn-row" style="margin:4px 0 0"><button type="button" class="btn small secondary" data-act="compare"${dq}>💶 Comparar precios</button>${img ? '<button type="button" class="btn small secondary" data-act="photo-search">📷 Buscar por la foto</button>' : ''}</div>`;
};
const COMPARE = [
  ['El mismo artículo, al mejor precio', [
    ['Google Compras', 'muchas tiendas', q => 'https://www.google.com/search?udm=28&q=' + encodeURIComponent(q)],
    ['idealo', 'comparador de precios', q => 'https://www.idealo.es/resultados.html?q=' + encodeURIComponent(q)],
  ]],
  ['Parecidos más baratos', [
    ['AliExpress', '', q => 'https://es.aliexpress.com/w/wholesale-' + encodeURIComponent(q.replace(/\s+/g, '-')) + '.html'],
    ['Temu', '', q => 'https://www.temu.com/es/search_result.html?search_key=' + encodeURIComponent(q)],
    ['Shein', '', q => 'https://es.shein.com/pdsearch/' + encodeURIComponent(q) + '/'],
    ['En todas a la vez', 'con Google', q => 'https://www.google.com/search?q=' + encodeURIComponent(q + ' (site:aliexpress.com OR site:temu.com OR site:shein.com)')],
  ]],
];
function comparePrices(el) {
  const q = (el.dataset.q ?? el.closest('form')?.title?.value ?? '').trim();
  if (!q) return toast('Escribe primero qué es (el nombre) para buscarlo.', 3500);
  const all = COMPARE.flatMap(([, opts]) => opts);
  let k = 0;
  const d = document.createElement('dialog');
  d.className = 'mini-dialog';
  d.innerHTML = `<p style="margin-top:0"><b>¿Dónde busco «${esc(q)}»?</b></p>
    ${COMPARE.map(([title, opts]) => `<div class="muted small" style="margin:10px 0 6px">${title}</div>
      <div style="display:flex;flex-direction:column;gap:6px">${opts.map(([n, sub]) => `<button type="button" class="btn secondary" data-i="${k++}">${esc(n)}${sub ? ` <span class="muted small" style="font-weight:normal">· ${sub}</span>` : ''}</button>`).join('')}</div>`).join('')}
    <div class="btn-row" style="margin-top:12px"><button type="button" class="btn secondary" data-x>Cerrar</button></div>`;
  document.body.append(d);
  d.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.i != null) { window.open(all[+b.dataset.i][2](q), '_blank'); toast('Cuando veas el que te guste, copia su enlace y pégalo en el regalo.', 6000); }
    d.close();
  };
  d.addEventListener('close', () => d.remove());
  d.showModal();
}

// 🏬 Ubicación de la tienda. Se guarda (shopLoc {lat,lng}) de tres formas: «📌 Estoy aquí» (ubicación del móvil),
// «📋 Pegar de Google Maps» (enlace compartido desde Maps) o «🔎 Buscar la tienda» (por nombre, con OpenStreetMap,
// gratis). «📍 Mapa» abre Google Maps en el punto guardado o, si no hay, buscando el nombre.
// shopLoc.q = nombre y dirección del sitio de Google Maps (si se pegó un enlace): con él Maps abre justo esa tienda
const mapUrl = x => 'https://www.google.com/maps/search/?api=1&query=' + (x.shopLoc?.q ? encodeURIComponent(x.shopLoc.q) : x.shopLoc?.lat != null ? x.shopLoc.lat + ',' + x.shopLoc.lng : encodeURIComponent(x.shop || ''));
const hasShop = x => !!((x.shop || '').trim() || x.shopLoc);
const shopTxt = x => (x.shop || '').trim() ? '🏬 ' + esc(x.shop) : '📍 Dónde lo vi';
const mapTag = '<span class="map-tag">📍 Mapa</span>';
const mapBtn = x => `<button type="button" class="map-btn" data-act="map" data-id="${x.id}" title="Ver en Google Maps">📍 Mapa</button>`;
function openMap(x) { if (x && hasShop(x)) openExternal(mapUrl(x)); }
function shopField(x) {
  return `<div class="field" style="margin-bottom:12px"><span>🏬 Tienda donde lo has visto (opcional)</span><input name="shop" list="shopsList" value="${esc(x.shop || '')}" placeholder="Ej: El Corte Inglés de Goya"><datalist id="shopsList">${knownShops().map(s => `<option value="${esc(s)}">`).join('')}</datalist>
    <div class="shop-loc btn-row" style="margin:6px 0 0"></div></div>`;
}
const okLoc = (lat, lng) => isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
const roundLoc = (lat, lng) => ({ lat: +(+lat).toFixed(5), lng: +(+lng).toFixed(5) });
// Punto y nombre a partir de una dirección (o página) de Google Maps. El sitio exacto va en !3d…!4d; si no, @lat,lng o q=lat,lng.
function locFromMaps(s) {
  s = String(s || '');
  try { s = decodeURIComponent(s); } catch { }
  let m = s.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || s.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
    || s.match(/[?&](?:q|query|ll|center|destination)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/) || s.match(/center=(-?\d+\.\d+)%2C(-?\d+\.\d+)/i);
  if (!m || !okLoc(+m[1], +m[2])) return null;
  const n = s.match(/\/maps\/place\/([^/@?]+)/);
  return { ...roundLoc(m[1], m[2]), name: n ? n[1].replace(/\+/g, ' ').trim() : '' };
}
// «Nombre, dirección» del sitio en una dirección de Google Maps (/maps/place/HalfPrice,+Av.+…/)
function placeOf(u) {
  let s = String(u || ''); try { s = decodeURIComponent(s); } catch { }
  const m = s.match(/\/maps\/place\/([^/@?]+)/);
  return m ? m[1].replace(/\+/g, ' ').trim() : '';
}
// Coordenadas de una dirección (OpenStreetMap, gratis). Primero sin el nombre de la tienda, que suele confundirle.
async function geocode(place) {
  const parts = place.split(/,\s*/), tries = parts.length > 2 ? [parts.slice(1).join(', '), place] : [place];
  for (const q of tries) {
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=es&q=' + encodeURIComponent(q));
      const x = r.ok && (await r.json())[0];
      if (x) return roundLoc(x.lat, x.lon);
    } catch { }
  }
  return null;
}
async function locFromMapsLink(text) {
  const url = (String(text).match(/https?:\/\/\S+/) || [])[0];
  if (!url) return null;
  const first = String(text).split(/\n/)[0].trim();
  let target = url, body = '';
  if (!locFromMaps(url) && !placeOf(url)) {
    // Enlace corto (maps.app.goo.gl…): hay que seguirlo para ver adónde lleva
    if (!CAN_READ) throw new Error('Desde aquí no puedo abrir enlaces cortos. En Google Maps, abre el sitio y copia la dirección completa de la barra del navegador.');
    let r;
    try { r = await httpGet(url); }
    catch { throw new Error('No he podido abrir ese enlace corto (Google a veces no deja desde el navegador). Ábrelo, y cuando salga la tienda en Google Maps copia la dirección larga de la barra de arriba y pégala aquí.'); }
    target = r.url || '';
    const cont = (target.match(/[?&]continue=([^&]+)/) || [])[1];   // aviso de cookies de Google: el destino va en continue=
    if (cont) try { target = decodeURIComponent(cont); } catch { }
    body = r.data || '';
  }
  // Normalmente el enlace del sitio NO trae las coordenadas, solo «Nombre, dirección»: se guarda eso (Maps lo
  // abre exacto) y las coordenadas se buscan a partir de la dirección
  const place = placeOf(target);
  let loc = locFromMaps(target);
  if (!loc && place) loc = (await geocode(place)) || { lat: null, lng: null };
  if (!loc) { const m = body.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/); if (m) loc = roundLoc(m[1], m[2]); }
  if (!loc) return null;
  const shopName = place ? place.split(/,\s*/)[0] : (first && !/^https?:/.test(first) ? first : '');
  return { lat: loc.lat, lng: loc.lng, ...(place ? { q: place } : {}), name: shopName };
}
// Lo copiado, como texto. En la app Android lo lee la parte Android (.apk 2.4); si no, el navegador (pide permiso).
async function readClipText() {
  if (NATIVE) try { const r = await nativeCall('ShareIn', 'readClipboard'); if (r?.text != null) return r.text; } catch { }
  return navigator.clipboard.readText();
}
// Ventana para pegar el enlace de Google Maps
function pasteMapsDialog(shopName) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<form>
      <p style="margin-top:0"><b>📋 Pegar de Google Maps</b></p>
      <ol class="small" style="padding-left:18px;margin:0 0 10px">
        <li>Abre Google Maps y busca la tienda.</li>
        <li>Pulsa <b>Compartir</b> → <b>Copiar enlace</b>.</li>
        <li>Vuelve aquí y pégalo abajo.</li></ol>
      <div class="btn-row" style="margin:0 0 8px"><button type="button" class="btn small secondary" data-m="open">Abrir Google Maps</button><button type="button" class="btn small secondary" data-m="paste">📋 Pegar</button></div>
      <textarea name="t" rows="3" placeholder="Mantén pulsado aquí y elige Pegar" style="width:100%"></textarea>
      <p class="small" id="mErr" style="color:var(--red);min-height:1em;margin:6px 0"></p>
      <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button><button class="btn">Guardar</button></div></form>`;
    document.body.append(d);
    let out = null;
    const f = d.querySelector('form'), err = d.querySelector('#mErr');
    d.querySelector('[data-x]').onclick = () => d.close();
    d.querySelector('[data-m=open]').onclick = () => { expectReturn(); openExternal('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(shopName || '')); };
    d.querySelector('[data-m=paste]').onclick = async () => {
      try { f.t.value = await readClipText(); if (!f.t.value.trim()) throw new Error('vacío'); f.requestSubmit(); }
      catch { err.textContent = 'No me deja leer lo copiado: mantén pulsado el recuadro y elige Pegar.'; f.t.focus(); }
    };
    f.onsubmit = async e => {
      e.preventDefault();
      if (!f.t.value.trim()) { err.textContent = 'Pega primero el enlace.'; return; }
      err.textContent = 'Leyendo el enlace…';
      try {
        out = await locFromMapsLink(f.t.value);
        if (!out) { err.textContent = 'Ese enlace no lleva la ubicación. Copia el enlace desde «Compartir» en Google Maps.'; return; }
        d.close();
      } catch (e2) { err.textContent = e2.message || 'No he podido leer el enlace.'; }
    };
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
  });
}
// Ventana para buscar la tienda por su nombre (OpenStreetMap, gratis; solo en España)
function searchShopDialog(shopName) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<form>
      <p style="margin-top:0"><b>🔎 Buscar la tienda</b><br><span class="muted small">Pon el nombre y la ciudad o la calle, por ejemplo «El Corte Inglés Goya Madrid».</span></p>
      <div class="pr-row"><input name="q" value="${esc(shopName || '')}" placeholder="Nombre y ciudad" style="flex:1"><button class="btn small">Buscar</button></div>
      <div id="sRes" style="display:flex;flex-direction:column;gap:6px;margin-top:10px"></div>
      <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button></div></form>`;
    document.body.append(d);
    let out = null, found = [];
    const f = d.querySelector('form'), box = d.querySelector('#sRes');
    d.querySelector('[data-x]').onclick = () => d.close();
    f.onsubmit = async e => {
      e.preventDefault();
      const q = f.q.value.trim(); if (!q) return;
      box.innerHTML = '<span class="muted small">Buscando…</span>';
      try {
        const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&countrycodes=es&accept-language=es&q=' + encodeURIComponent(q));
        found = r.ok ? await r.json() : [];
      } catch { found = null; }
      if (!found) { box.innerHTML = '<span class="small">No he podido buscar (¿hay internet?). Prueba otra vez.</span>'; return; }
      if (!found.length) { box.innerHTML = '<span class="small">No lo encuentro. Prueba con menos palabras o añade la ciudad. Si no sale, usa «📋 Pegar de Google Maps».</span>'; return; }
      box.innerHTML = found.map((x, i) => {
        const parts = String(x.display_name).split(', ');
        return `<button type="button" class="btn secondary" data-i="${i}" style="text-align:left;font-weight:normal"><b>${esc(x.name || parts[0])}</b><br><span class="muted small">${esc(parts.slice(x.name ? 1 : 1, 5).join(', '))}</span></button>`;
      }).join('');
    };
    box.onclick = e => {
      const b = e.target.closest('[data-i]'); if (!b) return;
      const x = found[+b.dataset.i];
      out = { ...roundLoc(x.lat, x.lon), name: x.name || String(x.display_name).split(', ')[0] };
      d.close();
    };
    d.addEventListener('close', () => { d.remove(); res(out); });
    d.showModal();
    if (shopName) f.requestSubmit();
  });
}
function bindShopLoc(form, st) {
  const box = form.querySelector('.shop-loc');
  const paint = () => {
    box.innerHTML = st.loc
      ? `<div class="small" style="width:100%">✅ Ubicación de la tienda guardada</div><button type="button" class="btn small secondary" data-l="map">📍 Ver en el mapa</button><button type="button" class="btn small secondary" data-l="change">Cambiar</button><button type="button" class="btn small danger" data-l="del">Quitar</button>`
      : `<div class="muted small" style="width:100%">Guarda dónde está la tienda (opcional):</div><button type="button" class="btn small secondary" data-l="here">📌 Estoy aquí</button><button type="button" class="btn small secondary" data-l="paste">📋 Pegar de Google Maps</button><button type="button" class="btn small secondary" data-l="search">🔎 Buscar la tienda</button>`;
  };
  const use = (loc, how) => {
    if (!loc) return;
    st.loc = { lat: loc.lat, lng: loc.lng, ...(loc.q ? { q: loc.q } : {}) };
    if (loc.name && !form.shop.value.trim()) form.shop.value = loc.name;
    paint(); toast('✅ Ubicación de la tienda guardada' + (how ? ' ' + how : ''));
  };
  box.onclick = async e => {
    const b = e.target.closest('[data-l]'); if (!b) return;
    const l = b.dataset.l;
    if (l === 'del') { st.loc = null; paint(); }
    else if (l === 'change') { st.loc = null; paint(); }
    else if (l === 'map') openMap({ shop: form.shop.value, shopLoc: st.loc });
    else if (l === 'paste') use(await pasteMapsDialog(form.shop.value.trim()));
    else if (l === 'search') use(await searchShopDialog(form.shop.value.trim()));
    else {
      if (!navigator.geolocation) return toast('Este aparato no deja saber la ubicación.', 4000);
      toast('Buscando dónde estás…', 8000);
      navigator.geolocation.getCurrentPosition(p => use(roundLoc(p.coords.latitude, p.coords.longitude)),
        err => toast(err.code === 1 ? 'Sin permiso para saber la ubicación. Actívalo en los ajustes del móvil (Ubicación).' : 'No he podido saber dónde estás. Prueba otra vez (mejor con la ubicación del móvil activada).', 6000),
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 });
    }
  };
  paint();
}

// Precio con teclado de números: el rango se pone en una segunda casilla («+ Poner un rango»), sin escribir el guion
function priceField(x, label) {
  const r = isRange(x), n = v => v == null ? '' : String(v).replace('.', ',');
  // Con rango: «Desde [ ] hasta [ ]» en la misma línea (y ocupa todo el ancho)
  return `<div class="field price-f${r ? ' range' : ''}" style="margin-bottom:12px"><span>${label}</span>
    <div class="pr-row"><b class="pr-lbl small">Desde</b><input name="price" inputmode="decimal" value="${esc(r ? n(x.priceMin) : n(x.price))}" placeholder="Ej: 25"><b class="pr-lbl small">hasta</b><input name="price2" inputmode="decimal" value="${esc(r ? n(x.priceMax) : '')}"></div>
    <button type="button" class="link small pr-toggle" style="background:none;border:0;padding:4px 0;cursor:pointer">${r ? '✕ Quitar el rango' : '+ Poner un rango'}</button></div>`;
}
function bindPrice(form) {
  const f = form.querySelector('.price-f'); if (!f) return;
  const t = f.querySelector('.pr-toggle');
  t.onclick = () => {
    const on = f.classList.toggle('range');
    t.textContent = on ? '✕ Quitar el rango' : '+ Poner un rango';
    form.price.placeholder = on ? '' : 'Ej: 25';
    if (!on) form.price2.value = ''; else (form.price.value ? form.price2 : form.price).focus();
  };
  if (f.classList.contains('range')) form.price.placeholder = '';
}
// Lo escrito en las dos casillas, como texto para parsePrice («20-30» o «25»)
const priceInput = fd => { const a = (fd.get('price') || '').trim(), b = (fd.get('price2') || '').trim(); return a && b ? a + '-' + b : (a || b); };

// 📷 Buscar por la foto (Google Lens): en el móvil se comparte la foto y se elige Google Lens; en el PC se copia y se pega en Google
async function searchByPhoto(el) {
  const root = el.closest('form') || el.closest('#sheet') || document;
  const src = root.querySelector('.ph-prev img, .wish-img')?.src;
  if (!src) return toast('Pon primero una foto (o haz una con la cámara) para buscar por ella.', 4000);
  try {
    const blob = await (await fetch(src)).blob();
    if (NATIVE) {
      const data = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
      expectReturn();
      const r = await nativeCall('ShareIn', 'shareImage', { data, mime: blob.type || 'image/jpeg' });
      toast(r?.lens ? 'Abriendo Google Lens…' : 'Elige «Google · Buscar imagen» (Google Lens).', 6000);
      return;
    }
    const file = new File([blob], 'foto.' + ((blob.type || '').split('/')[1] || 'jpg'), { type: blob.type || 'image/jpeg' });
    if (TOUCH && navigator.canShare?.({ files: [file] })) {
      expectReturn();
      toast('Elige «Google · Buscar imagen» (Google Lens).', 6000);
      await navigator.share({ files: [file] });
      return;
    }
    // PC: copiar la foto (como PNG, el único tipo que admite el portapapeles) y abrir Google Lens para pegarla
    const png = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => { const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight; c.getContext('2d').drawImage(im, 0, 0); c.toBlob(res, 'image/png'); };
      im.onerror = rej; im.src = src;
    });
    let copied = true;
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); } catch { copied = false; }
    if (!copied) { // si el navegador no deja copiar imágenes: se descarga y se sube a mano
      const a = document.createElement('a'); a.href = URL.createObjectURL(png); a.download = 'foto-regalo.png'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    // Ventanita con los pasos (un aviso pequeño se pasa por alto); Google se abre al pulsar el botón
    const d = document.createElement('dialog');
    d.className = 'mini-dialog';
    d.innerHTML = `<p style="margin-top:0"><b>📷 Buscar por la foto</b><br><span class="small">${copied ? 'Ya he copiado la foto.' : 'He descargado la foto (<b>foto-regalo.png</b>, en Descargas).'} Ahora:</span></p>
      <ol class="small" style="padding-left:20px;margin:0 0 10px;line-height:1.5">
        <li>Pulsa <b>Abrir Google</b>.</li>
        <li>En Google, pulsa el <b>icono de la cámara</b> que hay dentro del buscador, a la derecha («Buscar por imagen»).</li>
        <li>${copied ? 'Pulsa <b>Ctrl + V</b> (pegar).' : 'Pulsa <b>sube un archivo</b> y elige foto-regalo.png.'}</li></ol>
      <p class="muted small" style="margin:0 0 4px">Google te enseñará tiendas con ese artículo o con otros parecidos.</p>
      <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button><button type="button" class="btn" data-go>Abrir Google</button></div>`;
    document.body.append(d);
    d.querySelector('[data-x]').onclick = () => d.close();
    d.querySelector('[data-go]').onclick = () => { window.open('https://www.google.com/', '_blank'); d.close(); };
    d.addEventListener('close', () => d.remove());
    d.showModal();
  } catch (e) {
    if (e?.name === 'AbortError') return;
    if (NATIVE && /not implemented|unimplemented/i.test(e?.message || e?.code || '')) return toast('Para buscar por la foto, actualiza la app (Ajustes → ⬆️ Actualizar).', 6000);
    toast('No he podido pasar la foto: ' + (e?.message || e), 5000);
  }
}

// Tiendas ya escritas en regalos y deseos (se proponen al escribir)
const knownShops = () => {
  const by = new Map();
  for (const s of [...gifts(), ...db.list('mywish')].map(x => (x.shop || '').trim()).filter(Boolean)) {
    const k = normText(s), old = by.get(k);
    // de las formas de escribirla, la más «cuidada» (con mayúsculas y tildes)
    const score = v => (v.match(/[A-ZÁÉÍÓÚÑ]/g) || []).length + (v.match(/[áéíóúñÁÉÍÓÚÑ]/g) || []).length;
    if (!old || score(s) > score(old)) by.set(k, s);
  }
  return [...by.values()].sort((a, b) => a.localeCompare(b, 'es'));
};

// ---------- Regalos repetidos ----------
const normText = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const normLink = u => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, '') + x.pathname).replace(/\/$/, '').toLowerCase(); } catch { return (u || '').trim().toLowerCase(); } };
function similarTitles(a, b) {
  a = normText(a); b = normText(b);
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 5 && (a.includes(b) || b.includes(a))) return true;
  const wa = new Set(a.split(' ').filter(w => w.length > 2)), wb = new Set(b.split(' ').filter(w => w.length > 2));
  if (!wa.size || !wb.size) return false;
  const common = [...wa].filter(w => wb.has(w)).length;
  return common / Math.min(wa.size, wb.size) >= 0.75 && common >= 2;
}
function findDuplicate({ id, personId, title, links = [] }) {
  const myLinks = new Set(links.map(normLink));
  return gifts().find(o => o.id !== id && o.personId === personId &&
    (similarTitles(o.title, title) || (o.links || []).some(l => myLinks.has(normLink(l)))));
}

// Reparto del formulario (versión 129): a partes iguales, en % o en € (fijos para algunos; el resto, a partes iguales).
// Devuelve { split, splitEur } para guardar en el regalo; lanza un error si no cuadra.
function splitIn(fd, gid, price) {
  const all = members(gid), none = { split: null, splitEur: null, fuera: null };
  if (all.length < 2) return none;
  // ☑ Participa (versión 130): quien no tiene la marca no paga nada de este regalo
  const fuera = fd.get('spBuilt') ? all.filter(m => fd.get('in_' + m.user_id) !== 'on').map(m => m.user_id) : [];
  const ms = all.filter(m => !fuera.includes(m.user_id)), fz = fuera.length ? fuera : null;
  if (!ms.length) throw new Error('En el reparto tiene que participar al menos una persona.');
  const ceros = v => ({ ...Object.fromEntries(fuera.map(u => [u, 0])), ...v });   // para las versiones viejas (solo leen split)
  const iguales = () => fz ? { split: ceros(Object.fromEntries(ms.map(m => [m.user_id, Math.round(10000 / ms.length) / 100]))), splitEur: null, fuera: fz } : none;
  const mode = fd.get('spMode') || 'eq', val = u => String(fd.get('sp_' + u) ?? '').trim().replace(',', '.');
  if (mode === 'pc') {
    const v = Object.fromEntries(ms.map(m => [m.user_id, num(val(m.user_id))]));
    const tot = sum(Object.values(v)), eq = 100 / ms.length;
    if (Object.values(v).every(x => Math.abs(x - eq) < 0.6)) return iguales();
    if (Object.values(v).some(x => x < 0)) throw new Error('El reparto no puede tener partes negativas.');
    if (Math.abs(tot - 100) > 0.6) throw new Error(`El reparto suma ${tot.toLocaleString('es-ES')} %: tiene que sumar 100 %.`);
    return { split: ceros(v), splitEur: null, fuera: fz };
  }
  if (mode !== 'eur') return iguales();
  const fijos = ms.filter(m => val(m.user_id) !== '');
  if (!fijos.length) return iguales();
  if (fijos.some(m => !/^\d+(\.\d{1,2})?$/.test(val(m.user_id)))) throw new Error('Escribe las cantidades en euros con números (por ejemplo 50 o 7,50).');
  const splitEur = Object.fromEntries(fijos.map(m => [m.user_id, num(val(m.user_id))]));
  const total = Math.round(num(price) * 100), fijo = Math.round(sum(Object.values(splitEur)) * 100);
  if (!(total > 0)) throw new Error('Para repartir en euros, pon primero el precio del regalo.');
  if (fijo > total) throw new Error(`Las cantidades fijas suman ${eur(fijo / 100)} y el regalo cuesta ${eur(total / 100)}.`);
  if (fijos.length === ms.length && fijo !== total) throw new Error(`Las cantidades suman ${eur(fijo / 100)} y el regalo cuesta ${eur(total / 100)}: tienen que sumar lo mismo (o deja a alguien en blanco para que pague el resto).`);
  const c = repartoCent(price, all, { splitEur, fuera: fz });
  return { split: Object.fromEntries(all.map(m => [m.user_id, Math.round(c[m.user_id] * 10000 / total) / 100])), splitEur, fuera: fz };
}
function giftForm(g = {}, defaults = {}, opts = {}) {
  g = { status: 'idea', giver: 'Yo', links: [], ...defaults, ...g };
  if (!g.id && !g.eventId) g.eventId = defaultEvent(g.personId)?.id || '';
  const st = { photo: g.photo || null, loc: g.shopLoc || null };
  const nueva = {}; // ＋ Persona nueva desde el propio regalo (versión 126)
  const givers = [...new Set(['Yo', ...gifts().map(giverName)])];
  openSheet({
    title: g.id ? 'Editar regalo' : 'Nuevo regalo',
    body: `
      ${g.fromWish?.gone && !dadoYa(g) ? `<p class="card small" style="margin:0 0 12px">⚠️ Ya no está en la lista de deseos de ${esc(listInfo.lists?.[g.fromWish.listId]?.owner_name || 'esa persona')}: puede que ya no lo quiera o que alguien se haya adelantado. ${bought(g) ? 'Si ya lo has comprado, mira si puedes devolverlo o cambiarlo.' : 'Mejor no lo compres.'}</p>` : ''}
      ${photoField(st.photo, false, '🎁')}
      <label class="field"><span>¿Qué es?</span><input name="title" value="${esc(g.title)}" placeholder="Ej: Lego Ciudad" required></label>
      <div id="fromWishRow" class="small" style="margin:-4px 0 12px"></div>
      <div class="two">
        <label class="field"><span>Para</span><select name="personId"><option value="">— Sin decidir —</option>
          ${people().map(p => `<option value="${p.id}" ${p.id === g.personId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}${g.groupId ? '' : '<option value="__new">＋ Persona nueva…</option>'}</select></label>
        ${priceField(g, 'Precio (€)')}
      </div>
      <div id="newPRow" class="card" style="margin:-4px 0 12px;padding:10px" hidden>
        <label class="field" style="margin:0"><span>Nombre de la persona nueva</span><input name="newPName" autocomplete="off" placeholder="Ej: Tía Rosa"></label>
        ${canContacts() ? `<button type="button" class="btn small secondary" id="newPContact" style="margin-top:8px">📇 Coger de mis contactos</button>` : ''}
        <div class="muted small" style="margin-top:6px">Se añadirá a tus personas al guardar el regalo. Luego puedes completar su ficha (cumpleaños, notas…).</div>
      </div>
      ${g.groupId ? '' : `<details class="field also-for" ${(g.alsoFor || []).length ? 'open' : ''}><summary class="small" style="cursor:pointer;color:var(--green)">👫 Es para más personas (un regalo para varios)</summary>
        <div class="muted small" style="margin:6px 0">El precio se reparte a partes iguales en el presupuesto de cada una.</div>
        ${people().map(p => `<label class="check" style="margin-bottom:4px"><input type="checkbox" name="alsoFor" value="${p.id}" ${(g.alsoFor || []).includes(p.id) || p.id === g.personId ? 'checked' : ''}> ${esc(p.name)}</label>`).join('')}</details>`}
      <div class="field"><span>Estado</span><div class="seg">
        ${STATUS.map(s => `<label><input type="radio" name="status" value="${s[0]}" ${g.status === s[0] ? 'checked' : ''}><span>${s[2]}<br>${s[1]}</span></label>`).join('')}
      </div></div>
      <div class="field" id="trackRow" ${g.status === 'pedido' ? '' : 'hidden'}><label class="field" style="margin:0"><span>🚚 Enlace de seguimiento (opcional)</span>
        <input name="track" value="${esc(g.track || '')}" placeholder="Pega aquí el enlace del envío" inputmode="url" autocomplete="off"></label>
        ${g.track ? `<button type="button" class="link small" id="trackGo" style="margin-top:4px">🚚 Ver seguimiento ↗</button>` : ''}
        ${g.trackOld?.length ? `<div class="muted small">Hay ${g.trackOld.length === 1 ? 'otro enlace anterior guardado' : g.trackOld.length + ' enlaces anteriores guardados'}: los ves con el ✏️ junto a «Ver seguimiento» en la lista. Si cambias este enlace, el de ahora pasa a «anteriores».</div>` : ''}</div>
      ${guardField(g)}
      <label class="field"><span>¿Para qué evento?</span><select name="eventId" id="evSel"></select></label>
      ${g.groupId ? `<p class="muted small" style="margin:-6px 0 12px">🤝 Regalo compartido: la persona y el evento no se pueden cambiar.</p>` : ''}
      <label class="check" id="shareRow" hidden><input type="checkbox" name="shared" ${g.id ? '' : 'checked'}> <span id="shareTxt">🤝 Compartirlo con el grupo</span></label>
      <label class="field" id="payerRow" hidden><span>Lo pagó</span><select name="payer"></select></label>
      <details class="field" id="splitRow" hidden ${g.split || g.splitEur ? 'open' : ''}><summary class="small" style="cursor:pointer;color:var(--green)">⚖️ Reparto: <span id="splitTxt">${g.splitEur ? 'en euros' : g.split ? 'personalizado' : 'a partes iguales'}</span></summary>
        <div class="seg" style="margin:6px 0">${[['eq', '⚖️', 'Iguales'], ['pc', '%', 'En %'], ['eur', '€', 'En euros']].map(([v, i, t]) => `<label><input type="radio" name="spMode" value="${v}" ${(g.splitEur ? 'eur' : g.split ? 'pc' : 'eq') === v ? 'checked' : ''}><span>${i}<br>${t}</span></label>`).join('')}</div>
        <div class="muted small" id="spHelp" style="margin:6px 0"></div><div id="splitBox"></div><p class="small" id="spSum" style="margin:6px 0 0"></p>
        <div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap"><input id="spNew" placeholder="＋ Añadir a alguien (nombre)" maxlength="40" style="flex:1;min-width:130px;padding:8px 10px;border-radius:10px;border:1px solid var(--line);background:#fff"><button type="button" class="btn small" id="spInv">📤 Invitar</button><button type="button" class="btn small secondary" id="spGuest">＋ Sin app</button></div>
        <p class="muted small" id="spNewTxt" style="margin:4px 0 0"></p></details>
      <div id="giverRow"><label class="check"><input type="checkbox" name="esEnc" ${isMine(g) ? '' : 'checked'}> 🧑‍🎄 Es un encargo: lo compro de parte de otra persona</label>
        <label class="field" id="encName" ${isMine(g) ? 'hidden' : ''}><span>¿De parte de quién? (no cuenta en tus gastos: te lo tiene que pagar)</span>
        <input name="giver" list="giversList" value="${isMine(g) ? '' : esc(g.giver)}" placeholder="Su nombre"><datalist id="giversList">${givers.filter(x => x !== 'Yo').map(x => `<option value="${esc(x)}">`).join('')}</datalist></label></div>
      <label class="check" id="reimbRow"><input type="checkbox" name="reimbursed" ${g.reimbursed ? 'checked' : ''}> Ya me ha pagado este regalo</label>
${shopField(g)}
      <div class="field"><span class="muted small">Dónde comprarlo (enlaces)</span>
        <div id="links" style="margin-top:4px">${(g.links.length ? g.links : ['']).map(linkRow).join('')}</div>
        ${g.links.filter(Boolean).map(l => `<a class="link small" href="${esc(l)}" target="_blank" rel="noopener">↗ Abrir ${esc(l.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40))}</a>`).join('')}
        <button type="button" class="btn small secondary" id="addLink" style="margin-top:4px">+ Otro enlace</button>
        ${compareRow()}
      </div>
      <label class="field" style="margin-top:12px"><span>Notas (talla, color, nº de pedido…)</span><textarea name="notes">${esc(g.notes)}</textarea></label>
      ${g.id && bought(g) && g.groupId ? cfGiftButton(g) : ''}${g.id && bought(g) && !g.groupId ? `<button type="button" class="btn secondary" id="toCuentas" style="width:100%;margin-top:10px">${isMine(g) ? '🛒 Apuntarlo como gasto (Mi Cuentario)' : `💸 Apuntar en Mi Cuentario que me lo debe ${esc(giverName(g))}`}</button>` : ''}
      ${g.id ? `<button type="button" class="btn danger" id="delGift" style="width:100%;margin-top:10px">Borrar regalo</button>` : ''}`,
    onOpen: form => {
      form.querySelector('#toCuentas')?.addEventListener('click', () => shareGiftToCuentas(g));
      form.querySelector('#toCF')?.addEventListener('click', () => {
        // con el precio cambiado y sin guardar se mandaría el de antes
        if (form.elements.price && form.elements.price.value !== form.elements.price.defaultValue) return toast('Has cambiado el precio: pulsa antes Guardar y luego vuelve a entrar aquí', 5000);
        closeSheet(); sendGiftToCF(g); });
      const show = bindPhoto(form, st, 800, '🎁');
      bindPrice(form); bindShopLoc(form, st);
      // «Es para más personas» (versión 106): la elegida en «Para» sale marcada; al cambiar «Para» se marca la nueva;
      // desmarcarla en la lista es como dejar «Para» sin decidir (al guardar, la primera marcada pasa a ser la principal)
      const af = form.querySelector('details.also-for');
      if (af) {
        let main = form.personId.value;
        form.personId.addEventListener('change', () => {
          const old = main && af.querySelector(`[name=alsoFor][value="${main}"]`); if (old) old.checked = false;
          main = form.personId.value; const nb = main && af.querySelector(`[name=alsoFor][value="${main}"]`); if (nb) nb.checked = true;
        });
        af.addEventListener('change', e => {
          if (e.target.name === 'alsoFor' && !e.target.checked && e.target.value === form.personId.value) { main = ''; form.personId.value = ''; form.personId.dispatchEvent(new Event('change')); }
        });
      }
      // ¿De qué deseo de su lista sale? (versión 85): se muestra si la persona tiene lista compartida
      const fwRow = form.querySelector('#fromWishRow'), pSel = form.querySelector('[name="personId"]');
      const npRow = form.querySelector('#newPRow');
      pSel?.addEventListener('change', () => { const on = pSel.value === '__new'; npRow.hidden = !on; if (on) form.newPName.focus(); });
      form.querySelector('#newPContact')?.addEventListener('click', async () => {
        try {
          const c = await pickOneContact();
          if (!c) return toast('No ha llegado ningún contacto.', 3500);
          form.newPName.value = c.name; nueva.photo = c.photo || null; nueva.bday = c.bday || null;
        } catch (e) { toast('Problema con los contactos: ' + (e?.message || e), 5000); }
      });
      const showFw = () => {
        const pid = pSel?.value || g.personId, fw = g.fromWish, w = fw && db.items.get(fw.wishId);
        if (g.groupId || !pid || !listsOfPerson(pid).length) { fwRow.innerHTML = ''; return; }
        fwRow.innerHTML = w && !w.deleted
          ? `⭐ De su lista de deseos: <b>${esc(myWishLabel(w))}</b>${+w.stars ? ` <span class="hearts">${'♥︎'.repeat(+w.stars)}</span>` : ''} <button type="button" class="btn small secondary" id="fwPick">Cambiar</button> <button type="button" class="btn small secondary" id="fwOff">Quitar</button>`
          : `<button type="button" class="btn small secondary" id="fwPick">⭐ Es de su lista de deseos</button>`;
        fwRow.querySelector('#fwPick').onclick = async () => { const w2 = await pickWishFor(pid); if (w2) { g.fromWish = { listId: w2.listId, wishId: w2.id }; showFw(); } };
        fwRow.querySelector('#fwOff')?.addEventListener('click', () => { delete g.fromWish; showFw(); });
      };
      pSel?.addEventListener('change', showFw); showFw();
      // Lista de eventos: primero los de esa persona, luego los demás
      const sel = form.querySelector('#evSel');
      const opt = e => `<option value="${e.id}">${esc(evName(e))}${e.date ? ' · ' + fmtDate(e.date) : ''}</option>`;
      const fillEv = cur => {
        const pid = form.personId.value, act = activeEvents();
        const mine = act.filter(e => inEvent(e, pid)), other = act.filter(e => !inEvent(e, pid));
        const curEv = eventOf(cur), past = curEv && isPast(curEv) ? [curEv] : [];
        sel.innerHTML = [...mine, ...past].map(opt).join('')
          + (other.length ? `<optgroup label="${mine.length ? 'Otros eventos' : 'Eventos'}">${other.map(opt).join('')}</optgroup>` : '')
          + '<option value="">❔ Sin evento</option>';
        sel.value = curEv ? cur : '';
      };
      fillEv(g.eventId);
      form.personId.addEventListener('change', () => {
        const pid = form.personId.value, cur = eventOf(sel.value);
        fillEv(cur && inEvent(cur, pid) ? cur.id : (defaultEvent(pid)?.id || sel.value));
      });
      // Compartido: casilla para compartir (si esa persona y evento tienen grupo) y quién lo pagó
      const shareRow = form.querySelector('#shareRow'), payerRow = form.querySelector('#payerRow');
      const giverRow = form.querySelector('#giverRow'), reimbRow0 = form.querySelector('#reimbRow');
      const encOn = () => form.esEnc.checked && !isMine({ giver: form.giver.value });
      const curGroup = () => g.groupId || (form.shared.checked ? glinkFor(form.personId.value, sel.value)?.groupId : null);
      const updShare = () => {
        const l = !g.groupId && glinkFor(form.personId.value, sel.value);
        shareRow.hidden = !l;
        if (l) form.querySelector('#shareTxt').textContent = `🤝 Compartirlo con el grupo (${members(l.groupId).filter(m => m.user_id !== db.userId()).map(m => m.name).join(', ') || 'nadie más todavía'})`;
        const gid = curGroup();
        // Quién lo pagó: solo cuando ya está comprado (en una idea aún no ha pagado nadie; versión 87)
        const idea = (form.querySelector('[name="status"]:checked')?.value || 'idea') === 'idea';
        payerRow.hidden = !gid || idea; giverRow.hidden = !!gid;
        const spRow = form.querySelector('#splitRow'); spRow.hidden = !gid;
        if (gid && !spRow.dataset.gid) { spRow.dataset.gid = gid; spRows(gid, true); spRow.dataset.mode = form.querySelector('[name="spMode"]:checked').value; }
        if (gid) {
          reimbRow0.hidden = true;
          const cur = form.payer.value || (boteOf(g) ? 'bote:' + g.bote : '') || g.payer || db.userId();
          form.payer.innerHTML = (members(gid).map(m => `<option value="${m.user_id}">${esc(m.user_id === db.userId() ? m.name + ' (yo)' : m.name + guestTag(m))}</option>`).join('') || `<option value="${db.userId()}">Yo</option>`)
            + botesDe(gid).filter(b => !b.repartido || b.id === g.bote).map(b => `<option value="bote:${b.id}">💰 Del bote «${esc(b.name)}» (lo guarda ${esc(memberName(b.groupId, b.holder))})</option>`).join('');
          form.payer.value = cur;
          spLive();   // después de poner quién pagó (lo necesita la línea de pagos)
        } else reimbRow0.hidden = !encOn();
      };
      // ⚖️ Filas del reparto: ☑ participa · nombre · % o € · lo que paga. Al rehacerlas (alguien nuevo), se conserva lo escrito.
      function spRows(gid, first) {
        const ms2 = members(gid), eq = Math.round(10000 / Math.max(1, ms2.length - (g.fuera || []).length)) / 100;
        const conCta = ms2.filter(m => !m.guest && m.user_id !== db.userId()), mismoN = m => conCta.find(x => normName(x.name) === normName(m.name));
        const prevV = {}, prevIn = {};
        if (!first) form.querySelectorAll('#splitBox [data-u]').forEach(i => { if (i.name?.startsWith('sp_')) prevV[i.dataset.u] = i.value; if (i.name?.startsWith('in_')) prevIn[i.dataset.u] = i.checked; });
        const ini = u => !first ? (prevV[u] ?? '') : g.splitEur ? (g.splitEur[u] != null ? String(g.splitEur[u]).replace('.', ',') : '') : String(g.split?.[u] ?? eq).replace('.', ',');
        const on = u => !first ? (prevIn[u] ?? true) : !(g.fuera || []).includes(u);
        form.querySelector('#splitBox').innerHTML = '<input type="hidden" name="spBuilt" value="1">' + ms2.map(m => `<div class="row" style="gap:8px;margin-bottom:4px;align-items:center"><input type="checkbox" name="in_${esc(m.user_id)}" data-u="${esc(m.user_id)}" ${on(m.user_id) ? 'checked' : ''} title="Participa en este regalo" style="width:20px;height:20px;flex:none"><span class="grow sp-name" data-u="${esc(m.user_id)}">${esc(m.user_id === db.userId() ? m.name + ' (yo)' : m.name + guestTag(m))}${okChip(m, 'sp-ok')}${m.pending ? ` <button type="button" class="chip sp-inv" data-g="${esc(m.guestId)}" title="Enviarle la invitación" style="padding:0 7px;font-size:.8rem">📤 Invitación</button>` : ''}${m.guest && conCta.length ? ` <button type="button" class="chip sp-merge" data-g="${esc(m.guestId)}" title="Ya está en el grupo con su cuenta" style="padding:0 7px;font-size:.8rem">🔗 ${mismoN(m) ? 'Es ' + esc(mismoN(m).name) : 'Ya está en el grupo'}</button>` : ''}<span class="sp-pay small" data-u="${esc(m.user_id)}" style="display:block"></span></span><span class="sp-in"><input name="sp_${esc(m.user_id)}" data-u="${esc(m.user_id)}" inputmode="decimal" value="${esc(ini(m.user_id))}" style="width:70px"> <span class="sp-unit"></span></span><b class="sp-amt small" data-u="${esc(m.user_id)}" style="min-width:64px;text-align:right"></b></div>`).join('');
        const info = groupInfo[gid] || {};
        form.querySelector('#spNewTxt').textContent = `Quien añadas entra en el grupo de ${info.person_name || '¿?'}${info.event_name ? ' · ' + info.event_name : ''}: en los demás regalos del grupo también pagará su parte, salvo que le quites la marca ☑ en cada uno.`;
      }
      // ＋ Añadir a alguien desde el propio regalo (versión 130): 📤 invitado pendiente o ＋ sin app
      const spAdd = async inv => {
        const gid = curGroup(), name = form.querySelector('#spNew').value.trim();
        if (!gid) return;
        if (!name) return toast('Escribe su nombre');
        if (members(gid).some(m => normName(m.name) === normName(name)) && !confirm(`Ya hay alguien llamado ${name} en el grupo. ¿Añadir otra persona con ese nombre?`)) return;
        const body = { group_id: gid, name, ...(inv ? { invite: newInviteToken() } : {}) };
        try { await db.api('group_guests', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(body) }); }
        catch (e) { return toast('No se ha podido añadir: ' + e.message, 6000); }
        await refreshGroups();
        form.querySelector('#spNew').value = '';
        if (form.querySelector('[name="spMode"]:checked').value === 'pc') form.querySelector('[name="spMode"][value="eq"]').click();   // los % ya no cuadran: se vuelve a iguales
        spRows(gid); updShare(); spLive();
        toast(inv ? `${name} está en el reparto (pendiente de aceptar). Al guardar te pregunto si le mandas la invitación.` : `${name} añadida al reparto`, 5000);
      };
      // Lo mismo que en 🤝 Compartido, también desde el regalo (versiones 134-135): ✔ Me ha dicho que sí, 📤 Invitación, 🔗 Es la misma persona, 💸 pagos
      form.querySelector('#splitBox').addEventListener('click', async e => {
        const b = e.target.closest('.sp-ok,.sp-inv,.sp-merge,.sp-paybtn'); if (!b) return; e.preventDefault();
        const gid = curGroup(), ms2 = members(gid);
        if (b.classList.contains('sp-ok')) { if (await dijoQueSi(gid, ms2.find(m => m.guestId === b.dataset.ok))) { spRows(gid); spLive(); } return; }
        if (b.classList.contains('sp-inv')) { const m = ms2.find(x => x.guestId === b.dataset.g); if (m) sendInvite(gid, m); return; }
        if (b.classList.contains('sp-merge')) {
          const m = ms2.find(x => x.guestId === b.dataset.g); if (!m) return;
          const cands = ms2.filter(x => !x.guest && x.user_id !== db.userId()).sort((a, c) => (normName(c.name) === normName(m.name)) - (normName(a.name) === normName(m.name)));
          const x = cands.find(c => confirm(`¿«${m.name}${guestTag(m)}» es ${c.name}, que ya ha entrado con su cuenta?\n\nSu parte en cada regalo, lo que pagó y sus pagos pasarán a ${c.name}, y «${m.name}${guestTag(m)}» desaparecerá.${g.id ? '\n\n(Si has cambiado algo en este regalo sin guardar, se perderá.)' : ''}`));
          if (!x || !await unirInvitado(gid, m, x)) return;
          if (g.id) return giftForm(viewGift(db.items.get(g.id)), {}, opts);
          spRows(gid); spLive(); return;
        }
        // 💸 Pago de su parte de este regalo (se apunta en «Pagos entre vosotros», unido al regalo con giftId)
        const u = b.dataset.u, payer = form.payer.value, falta = num(b.dataset.falta);
        const tit = `«${g.title || form.title?.value || 'este regalo'}»`;
        const r = prompt(payer === db.userId() ? `¿Cuánto te ha pagado ${memberName(gid, u)} por ${tit}? (€)` : u === db.userId() ? `¿Cuánto le has pagado a ${memberName(gid, payer)} por ${tit}? (€)`
          : `¿Cuánto le ha pagado ${memberName(gid, u)} a ${memberName(gid, payer)} por ${tit}? (€)`, String(falta).replace('.', ','));
        if (r == null) return;
        const amount = Math.round(num(String(r).replace(',', '.')) * 100) / 100;
        if (!(amount > 0)) return toast('Pon la cantidad');
        await db.save({ kind: 'gpay', groupId: gid, from: u, to: payer, amount, date: todayISO(), note: '', giftId: g.id });
        render(); spLive(); toast('Pago apuntado (sale también en 🤝 Compartido)');
        // Su parte ya estaba en Mi Cuentario (la pasé yo, sin estar pendiente) → ofrecer marcarlo allí también (versión 137)
        if (g.enCF && g.cfBy === db.userId() && payer === db.userId() && !(g.cfPend || []).includes(u)
          && confirm(`Su parte de «${g.title}» también está en Mi Cuentario.\n\n¿Lo marcas allí como pagado? (pondrás cómo te pagó y a qué cuenta entra)`)) {
          const n = memberName(gid, u), id = String(g.origen || '').startsWith('cfg:') ? g.origen : 'mr:' + g.id;
          const url = 'https://micuentario.web.app/?mrpag=' + cfEnc({ id, c: g.title || 'Regalo', debe: n, p: amount, sp: 1 });
          openOtherApp(`✔ ${n} ya me ha pagado ${eur(amount)} de «${g.title}»\n💸 Marcarlo en Mi Cuentario: ${url}`, url);
        }
      });
      form.payer?.addEventListener('change', () => spLive());
      form.querySelector('#spInv').onclick = () => spAdd(true);
      form.querySelector('#spGuest').onclick = () => spAdd(false);
      form.querySelector('#spNew').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); spAdd(true); } });
      // ⚖️ Reparto en vivo (versión 129): lo que pone cada uno, en euros, con el precio que haya escrito
      function spLive() {
        const spRow = form.querySelector('#splitRow'), gid = curGroup(); if (!gid || !spRow.dataset.gid) return;
        const ms2 = members(gid), mode = form.querySelector('[name="spMode"]:checked').value;
        const ins = [...form.querySelectorAll('#splitBox input[name^="sp_"]')];
        const fuera = [...form.querySelectorAll('#splitBox input[name^="in_"]')].filter(c => !c.checked).map(c => c.dataset.u);
        const dentro = ins.filter(i => !fuera.includes(i.dataset.u));
        const reparto0 = () => dentro.forEach(i => { i.value = String(Math.round(10000 / Math.max(1, dentro.length)) / 100).replace('.', ','); });
        if (spRow.dataset.mode !== mode) {   // al cambiar de tipo, se parte de lo que se ve ahora
          const prev = spRow.dataset.mode; spRow.dataset.mode = mode;
          if (mode === 'pc' && prev !== 'pc') reparto0();
          if (mode === 'eur') ins.forEach(i => { i.value = ''; });
        }
        if (spRow.dataset.fuera !== fuera.join()) {   // alguien marca o desmarca «participa»: en % se reparte de nuevo a partes iguales
          if (spRow.dataset.fuera !== undefined && mode === 'pc') reparto0();
          spRow.dataset.fuera = fuera.join();
        }
        ins.forEach(i => { const no = fuera.includes(i.dataset.u); i.disabled = no; if (no && mode !== 'eq') i.value = ''; });
        form.querySelectorAll('.sp-name').forEach(x => { x.style.opacity = fuera.includes(x.dataset.u) ? .5 : ''; });
        let price = 0; try { price = num(parsePrice(priceInput(new FormData(form))).price); } catch {}
        const v = u => String(form.querySelector(`[name="sp_${CSS.escape(u)}"]`)?.value || '').trim().replace(',', '.');
        const ms3 = ms2.filter(m => !fuera.includes(m.user_id));
        const def = { fuera, ...(mode === 'pc' ? { split: Object.fromEntries(ms3.map(m => [m.user_id, num(v(m.user_id))])) }
          : mode === 'eur' ? { splitEur: Object.fromEntries(ms3.filter(m => v(m.user_id) !== '').map(m => [m.user_id, num(v(m.user_id))])) } : {}) };
        form.querySelectorAll('.sp-in').forEach(x => { x.hidden = mode === 'eq'; });
        form.querySelectorAll('.sp-unit').forEach(x => { x.textContent = mode === 'pc' ? '%' : '€'; });
        ins.forEach(i => { i.placeholder = mode === 'eur' ? 'resto' : ''; });
        form.querySelector('#spHelp').textContent = mode === 'eq' ? 'Quienes tienen ☑ ponen lo mismo. Quita la ☑ a quien no participa en este regalo.' : mode === 'pc' ? 'Qué parte pone cada uno, en %. Tiene que sumar 100 %.'
          : 'Escribe cuánto pone quien paga una cantidad fija. Deja en blanco a los demás: se reparten el resto a partes iguales.';
        const c = price > 0 ? repartoCent(price, ms2, def) : null;
        form.querySelectorAll('.sp-amt').forEach(x => { x.textContent = c ? eur((c[x.dataset.u] || 0) / 100) : ''; });
        // 💸 Lo que ya ha pagado cada uno de este regalo (solo en un regalo guardado y comprado)
        const payer = form.payer?.value, st = form.querySelector('[name="status"]:checked')?.value || 'idea';
        form.querySelectorAll('.sp-pay').forEach(x => {
          const u = x.dataset.u, parte = c ? (c[u] || 0) / 100 : 0;
          if (!g.id || st === 'idea' || !payer || payer.startsWith('bote:') || u === payer || !(parte > 0)) { x.innerHTML = ''; return; }
          const pagado = pagadoDe(g, u, payer, c);
          const falta = Math.round((parte - pagado) * 100) / 100;
          x.innerHTML = falta <= 0.005 ? '<span style="color:var(--green)">✔ Ya ha pagado su parte</span>'
            : `${pagado > 0 ? `<span class="muted">Ha pagado ${eur(pagado)} · </span>` : ''}<button type="button" class="chip sp-paybtn" data-u="${esc(u)}" data-falta="${falta}" style="padding:0 7px;font-size:.8rem">💸 ${payer === db.userId() ? 'Ya me lo ha pagado' : u === db.userId() ? 'Ya le he pagado' : 'Ya ha pagado'}</button>`;
        });
        const sumEl = form.querySelector('#spSum'), total = Math.round(price * 100);
        let msg = '', bad = false;
        if (mode === 'pc') { const t = sum(Object.values(def.split)); if (Math.abs(t - 100) > 0.6) { msg = `Ahora suma ${t.toLocaleString('es-ES')} %: tiene que sumar 100 %.`; bad = true; } }
        if (mode === 'eur') {
          const f = Math.round(sum(Object.values(def.splitEur)) * 100), libres = ms3.length - Object.keys(def.splitEur).length;
          if (!(total > 0)) { msg = 'Pon el precio del regalo para repartir en euros.'; bad = true; }
          else if (f > total) { msg = `Las cantidades fijas suman ${eur(f / 100)} y el regalo cuesta ${eur(total / 100)}.`; bad = true; }
          else if (!libres && f !== total) { msg = `Suman ${eur(f / 100)} y el regalo cuesta ${eur(total / 100)}.`; bad = true; }
          else if (libres && f) msg = `Quedan ${eur((total - f) / 100)} para ${libres === 1 ? '1 persona' : libres + ' personas'}.`;
        }
        if (!ms3.length) { msg = 'Marca ☑ al menos a una persona que participe.'; bad = true; }
        if (!msg && c) msg = `Total: ${eur(total / 100)}${fuera.length ? ` · sin ☑ no pagan nada de este regalo` : ''}`;
        sumEl.textContent = msg; sumEl.style.color = bad ? 'var(--red, #c0392b)' : '';
        form.querySelector('#splitTxt').textContent = mode === 'eur' ? 'en euros' : mode === 'pc' ? 'en %' : 'a partes iguales';
      }
      form.querySelectorAll('[name="spMode"]').forEach(r => r.addEventListener('change', spLive));
      form.querySelector('#splitBox').addEventListener('input', spLive);
      ['price', 'price2'].forEach(n => form[n]?.addEventListener('input', spLive));
      if (g.groupId) { form.personId.disabled = true; sel.disabled = true; }
      form.personId.addEventListener('change', updShare); sel.addEventListener('change', updShare); form.shared.addEventListener('change', updShare);
      form.querySelectorAll('[name="status"]').forEach(r => r.addEventListener('change', updShare));
      const trk = () => { form.querySelector('#trackRow').hidden = (form.querySelector('[name="status"]:checked')?.value) !== 'pedido'; };
      form.querySelectorAll('[name="status"]').forEach(r => r.addEventListener('change', trk));
      guardBind(form);
      form.querySelector('#trackGo')?.addEventListener('click', () => openExternal(g.track));
      setTimeout(updShare);
      form.querySelector('.photo-pick').insertAdjacentHTML('afterend', '<p class="muted small" id="linkInfo" hidden style="margin:-4px 0 12px"></p>');
      // Dibujo genérico (dinero, experiencias…), con sugerencias según el nombre del regalo
      form.querySelector('.ph-opts').insertAdjacentHTML('beforeend', '<button type="button" class="btn small secondary" id="pickIcon">🎨 Poner un dibujo</button>');
      form.querySelector('#pickIcon').onclick = async () => {
        const ph = await pickIcon(form.title.value);
        if (ph) { st.photo = ph; show(); }
      };
      // Botón para volver a buscar la foto del enlace
      if (CAN_READ) {
        form.querySelector('.ph-opts').insertAdjacentHTML('beforeend', '<button type="button" class="btn small secondary" id="refetch">🔄 Coger la foto del enlace</button>');
        form.querySelector('#refetch').onclick = () => {
          const u = [...form.querySelectorAll('[name=link]')].map(i => i.value.trim()).find(Boolean);
          if (!u) return toast('Primero pon un enlace de la tienda');
          fillFromLink(form, st, show, u, true);
        };
      }
      // Al escribir o pegar un enlace, intentar coger la foto (si aún no hay)
      form.querySelector('#links').addEventListener('change', e => {
        const v = e.target.value?.trim();
        if (e.target.name === 'link' && v && !st.photo) fillFromLink(form, st, show, v);
      });
      const firstLink = (g.links || []).find(Boolean);
      if (!g.id && firstLink && !st.photo) fillFromLink(form, st, show, firstLink);
      const giver = form.giver, row = form.querySelector('#reimbRow'), encName = form.querySelector('#encName');
      const upd = () => { encName.hidden = !form.esEnc.checked; row.hidden = !encOn(); if (form.esEnc.checked && !giver.value.trim() && document.activeElement === form.esEnc) giver.focus(); };
      giver.addEventListener('input', upd); form.esEnc.addEventListener('change', upd); upd();
      const links = form.querySelector('#links');
      form.querySelector('#addLink').onclick = () => { links.insertAdjacentHTML('beforeend', linkRow()); links.lastElementChild.querySelector('input').focus(); };
      links.addEventListener('click', e => {
        if (e.target.closest('.rm-link')) { const r = e.target.closest('.link-row'); if (links.children.length > 1) r.remove(); else r.querySelector('input').value = ''; }
      });
      form.querySelector('#delGift')?.addEventListener('click', async () => {
        if (!confirm(`¿Borrar «${g.title}»?`)) return;
        await db.remove(g.id); closeSheet(); toast('Regalo borrado');
      });
    },
    onSave: async fd => {
      const title = fd.get('title').trim();
      if (!title) throw new Error('Escribe qué regalo es.');
      let newName = '';
      if (fd.get('personId') === '__new') {
        newName = String(fd.get('newPName') || '').trim();
        if (!newName) throw new Error('Escribe el nombre de la persona nueva.');
        const ya = people().find(p => p.name.trim().toLowerCase() === newName.toLowerCase());
        if (ya && confirm(`Ya tienes a «${ya.name}» en tus personas. ¿Es la misma?\n\nAceptar = usar esa · Cancelar = añadir otra nueva`)) { fd.set('personId', ya.id); newName = ''; }
      }
      const shareLink = !g.groupId && fd.get('shared') === 'on' && glinkFor(fd.get('personId') || '', fd.get('eventId') || '');
      const groupId = g.groupId || shareLink?.groupId || null;
      if (!groupId && fd.get('esEnc') === 'on' && isMine({ giver: fd.get('giver') })) throw new Error('Escribe de parte de quién es el encargo (o quita la marca 🧑‍🎄).');
      const giverVal = groupId || fd.get('esEnc') !== 'on' ? 'Yo' : fd.get('giver').trim();
      // Si «Para» se deja sin decidir pero se marcan personas en «Es para más personas», la primera pasa a ser la principal (versión 106)
      let personId = g.groupId ? g.personId : (fd.get('personId') || fd.getAll('alsoFor').find(Boolean) || '');
      const eventId = g.groupId ? g.eventId : (fd.get('eventId') || '');
      const linksVal = fd.getAll('link').map(s => s.trim()).filter(Boolean);
      // ¿Ya tiene esa persona un regalo igual o muy parecido?
      const dup = personId && findDuplicate({ id: g.id, personId, title, links: linksVal });
      if (!dup && personId && personId !== '__new' && (!g.id || normText(g.title) !== normText(title))) { const ya = yaRegalado(personId, title, g.id); if (ya && !confirm(`⚠️ ${ya.quien === 'tú' ? 'Ya se lo regalaste' : 'Ya se lo regaló ' + ya.quien}: «${ya.t}»${ya.cuando ? ' (' + ya.cuando + ')' : ''}.\n\n¿Guardarlo igualmente?`)) return false; }
      if (dup && !confirm(`${person(personId)?.name || 'Esta persona'} ya tiene «${dup.title}»${eventOf(dup.eventId) ? ` (${eventOf(dup.eventId).name})` : ''}.\n\n¿Guardar igualmente?`)) return false;
      const status = fd.get('status') || 'idea';
      let pr = parsePrice(priceInput(fd));
      // 🚚 El enlace solo se cambia si está en «Pedido» (si no, se guarda el que tenía, por si vuelve a «Pedido»)
      let trk = {};
      if (status === 'pedido') {
        const v = String(fd.get('track') || '').trim(), u = v ? trackOk(v) : '';
        if (u === null) throw new Error('El enlace de seguimiento no parece un enlace: pega la dirección completa (https://…).');
        // Enlace nuevo → pasa a ser el más reciente (el de antes queda en «anteriores»); vacío → se quita y pasa a serlo el anterior
        trk = u ? trackPoner(g, u) : g.track ? trackQuitar(g, 0) : {};
      }
      // Un rango solo vale para ideas: al comprarlo, se pide el precio exacto (si no se ha escrito)
      if (status !== 'idea' && (isRange(pr) || (pr.price === null && isIdea(g)))) {
        const p = await askBoughtPrice({ title, ...pr });
        if (!p) return false;
        pr = p;
      }
      if (personId === '__new') {
        const np = await db.save({ kind: 'person', name: newName, evMigrated: true, notes: '', photo: nueva.photo || null, bday: nueva.bday || null });
        personId = np.id; toast(`${newName} añadida a tus personas`);
      }
      const saved = await db.save({
        ...g, kind: 'gift', title,
        personId,
        alsoFor: groupId ? [] : fd.getAll('alsoFor').filter(x => x && x !== personId),
        ...pr,
        status,
        eventId,
        ...(groupId ? { groupId, ...payerYBote(status, fd.get('payer'), g, groupId), ...splitIn(fd, groupId, pr.price), _map: ['personId', 'eventId'] } : {}),
        giver: giverVal,
        reimbursed: !isMine({ giver: giverVal }) && fd.get('reimbursed') === 'on',
        links: fd.getAll('link').map(s => s.trim()).filter(Boolean),
        shop: (fd.get('shop') || '').trim(),
        shopLoc: st.loc || null,
        ...trk,
        notes: fd.get('notes').trim(),
        photo: st.photo,
        // En el móvil el formulario ya ha buscado la foto; si en el PC no ha salido, el móvil lo intentará luego
        ...(st.photo ? { previewTried: true } : tried(false)),
      });
      // Si la persona aún no estaba en ese evento, se añade
      const ev = eventOf(eventId);
      for (const pid of forPids(saved)) { const e2 = eventOf(eventId); if (e2 && pid && !inEvent(e2, pid)) await db.save({ ...e2, people: [...(e2.people || []), pid] }); }
      if (puedeGuardar(saved.status)) await setGuardado(saved.id, guardIn(fd));
      await opts.onSaved?.(saved);
      setTimeout(() => offerUnmark(db.items.get(saved.id)), 300);
      if (!CAN_READ && !saved.photo && saved.links.length) toast('Guardado. La foto se completará sola al abrir la app en el móvil.', 4000);
      else toast('Guardado');
      if (saved.reimbursed && !g.reimbursed && !isMine(saved)) setTimeout(() => ofrecerCobroCF(saved), 400);   // 🧑‍🎄 encargo recién pagado
      const porMandar = saved.groupId ? invPorMandar(saved.groupId) : [];   // 📤 invitados pendientes (versión 130)
      if (porMandar.length) setTimeout(() => { if (confirm(`¿Mandas ya la invitación a ${porMandar.map(m => m.name).join(', ')} con lo que le toca?`)) showGroup(saved.groupId); }, 600);
    },
  });
}

const URL_RE = /https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
const shortLink = u => u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 45) + (u.length > 55 ? '…' : '');

function letterView(l) {
  const p = person(l.personId);
  const urls = [...new Set((l.text || '').match(URL_RE) || [])];
  const linked = esc(l.text || '').replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]]/g, u => `<a class="link" style="display:inline" href="${u}" target="_blank" rel="noopener">${u}</a>`);
  openSheet({
    title: (l.chat ? 'Conversación' : 'Carta') + (p ? ' de ' + p.name : ''),
    cancelLabel: 'Cerrar',
    body: `
      ${l.image ? `<img class="big-img" src="${l.image}" alt="carta">` : ''}
      ${urls.length ? `<h2>🔗 Enlaces (${urls.length})</h2>
        ${urls.map((u, i) => `<div class="card row" style="padding:8px 10px;margin-bottom:6px">
          <a class="link grow small" href="${esc(u)}" target="_blank" rel="noopener" style="margin:0">${esc(shortLink(u))}</a>
          <button type="button" class="btn small" data-url="${i}">+ Regalo</button></div>`).join('')}` : ''}
      ${l.text ? `<div class="card small" style="white-space:pre-wrap;word-break:break-word;margin-top:10px;max-height:60vh;overflow:auto">${linked}</div>` : ''}
      <div class="btn-row"><button type="button" class="btn" id="letterGift">+ Añadir un regalo de esta carta</button></div>
      <div class="btn-row"><button type="button" class="btn danger" id="letterDel">Borrar ${l.chat ? 'conversación' : 'carta'}</button></div>`,
    onOpen: form => {
      form.querySelectorAll('[data-url]').forEach(b => b.onclick = () =>
        giftForm({}, { personId: l.personId, links: [urls[+b.dataset.url]] }));
      form.querySelector('#letterGift').onclick = () => giftForm({}, { personId: l.personId });
      form.querySelector('#letterDel').onclick = async () => {
        if (!confirm(l.chat ? '¿Borrar esta conversación?' : '¿Borrar esta carta?')) return;
        await db.remove(l.id); closeSheet();
      };
    },
  });
}

// Chat exportado de WhatsApp guardado como archivo (.zip o .txt): en iPhone no se puede compartir con la app web
function openChatFile(preset) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.zip,.txt,text/plain,application/zip,application/x-zip-compressed';
  inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    let all = [f];
    if (/zip/i.test(f.type || '') || /\.zip$/i.test(f.name || '')) {
      try { all = await unzip(f); } catch (e) { diag('ZIP: ERROR ' + (e?.message || e)); return toast('No he podido abrir ese archivo.', 4000); }
    }
    for (const t of all.filter(x => /^text\/plain/i.test(x.type || '') || /\.txt$/i.test(x.name || ''))) {
      const text = await t.text().catch(() => '');
      if (isWhatsAppChat(text)) return chatSheet(text, all.filter(x => x.type?.startsWith('image/')), t.name || f.name || '', { preset });
    }
    toast('Ese archivo no parece un chat exportado de WhatsApp.', 4500);
  };
  expectReturn(); inp.click();
}

function addLetterFiles(personId) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*,.txt,.zip,text/plain,application/zip'; inp.multiple = true;
  inp.onchange = async () => {
    const fs = [...inp.files];
    // Conversaciones exportadas (.txt / .zip): las procesa el mismo sistema que lo compartido
    if (fs.some(f => !f.type.startsWith('image/'))) return processShared({ title: '', text: '', url: '', files: fs });
    for (const f of fs) await db.save({ kind: 'letter', personId, image: await toDataURL(f, 1400, 0.7), text: '' });
    if (fs.length) toast('Carta guardada');
  };
  expectReturn(); inp.click();
}

// ---------- Recibir cosas compartidas desde WhatsApp u otras apps ----------
// ---------- Tarjetas de contacto (.vcf) ----------
function qpDecode(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-F]{2}$/i.test(s.substr(i + 1, 2))) { bytes.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else bytes.push(...new TextEncoder().encode(s[i]));
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}
function parseVCards(text) {
  // Une las líneas partidas (las que empiezan por espacio) y las de "quoted-printable" que acaban en "="
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (const l of raw) {
    const prev = lines[lines.length - 1];
    if (prev !== undefined && /^[ \t]/.test(l)) lines[lines.length - 1] = prev + l.slice(1);
    else if (prev !== undefined && /QUOTED-PRINTABLE/i.test(prev.split(':')[0]) && prev.endsWith('=')) lines[lines.length - 1] = prev.slice(0, -1) + l;
    else lines.push(l);
  }
  const cards = []; let cur = null;
  const val = (key, v) => {
    if (/QUOTED-PRINTABLE/i.test(key)) v = qpDecode(v);
    return v.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
  };
  for (const l of lines) {
    const i = l.indexOf(':'); if (i < 0) continue;
    const key = l.slice(0, i).toUpperCase(), v = l.slice(i + 1);
    const prop = key.split(';')[0].replace(/^ITEM\d+\./, '');
    if (prop === 'BEGIN' && /VCARD/i.test(v)) cur = { name: '', n: '', photo: null, bday: null, tel: '' };
    else if (prop === 'TEL' && cur && !cur.tel) cur.tel = v.replace(/[^0-9]/g, '');
    else if (prop === 'END') { if (cur) cards.push(cur); cur = null; }
    else if (!cur) continue;
    else if (prop === 'FN') cur.name = val(key, v);
    else if (prop === 'N') { const p = val(key, v).split(';'); cur.n = [p[3], p[1], p[2], p[0]].filter(Boolean).join(' ').trim(); }
    else if (prop === 'BDAY') { const m = v.trim().match(/^(\d{4}|--)-?(\d{2})-?(\d{2})/); if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) cur.bday = { d: +m[3], m: +m[2], ...(m[1] !== '--' && +m[1] > 1900 ? { y: +m[1] } : {}) }; }
    else if (prop === 'PHOTO' && /^https:\/\//i.test(v.trim())) cur.photo = v.trim();
    else if (prop === 'PHOTO' && v) {
      if (/^data:/i.test(v)) cur.photo = v;
      else if (/ENCODING=(B|BASE64)|BASE64/i.test(key)) {
        const t = ((key.match(/TYPE=([A-Z]+)/) || [])[1] || 'JPEG').toLowerCase();
        cur.photo = `data:image/${t === 'jpg' ? 'jpeg' : t};base64,${v.replace(/\s/g, '')}`;
      }
    }
  }
  return cards.map(c => ({ name: c.name || c.n, photo: c.photo, bday: c.bday, tel: c.tel })).filter(c => c.name);
}
// App Android: lista de todos los contactos para marcar varios (versión 95); si no hay permiso, el selector de uno en uno
async function nativeContactsList() {
  const cards = await phoneContacts();
  if (!cards) return nativePickContact();
  if (!cards.length) return toast('No hay contactos en el móvil.', 3500);
  contactChooser({ cards, have: new Set(people().map(p => normText(p.name))), intro: 'Marca a las personas a las que les haces regalos.', onAdd: sel => addVCards(sel) });
}
// App Android: selector de contactos del propio móvil (uno)
async function nativePickContact() {
  try {
    diag('Contactos (Android): abriendo selector');
    expectReturn();
    const r = await nativeCall('Contacts', 'pickContact', { projection: { name: true, image: true, birthday: true } });
    const c = r?.contact || {};
    const nm = c.name || {};
    const name = (nm.display || [nm.given, nm.middle, nm.family].filter(Boolean).join(' ') || '').trim();
    diag(`Contactos (Android): recibido «${name}» ${c.image?.base64String ? 'con foto' : 'sin foto'}`);
    if (!name) return toast('El contacto elegido no tiene nombre.', 3500);
    if (people().some(p => p.name.toLowerCase() === name.toLowerCase())) return toast('Esa persona ya estaba en la lista.', 3500);
    const img = await nativeContactImage(c);
    const p = await db.save({ kind: 'person', name, budget: null, evMigrated: true, notes: '', photo: null, bday: contactBday(c) });
    if (img) {
      let photo = null;
      try { photo = await withTimeout(fetch(img).then(x => x.blob()).then(b => toDataURL(b, 300, 0.8)), 4000); } catch { }
      if (photo) await db.save({ ...db.items.get(p.id), photo });
    }
    toast(`${name} añadida. Ponle presupuesto con «Editar persona».`, 3500);
    go('persona', p.id);
  } catch (e) {
    diag('Contactos (Android): ERROR ' + (e?.message || e));
    toast(/permission/i.test(e?.message || '') ? 'Hace falta dar permiso para ver los contactos.' : 'Problema con los contactos: ' + (e?.message || e), 5000);
  }
}

// En el navegador no se pueden abrir los contactos: se explica cómo sacar el archivo .vcf (versión 94)
function vcfHelp() {
  const d = document.createElement('dialog');
  d.className = 'mini-dialog';
  d.innerHTML = `<p style="margin-top:0"><b>📇 Añadir desde tus contactos</b></p>
    <p class="small">El navegador no puede abrir tus contactos, pero sí un archivo de contactos (<b>.vcf</b>):</p>
    ${TOUCH ? `<ol class="small" style="padding-left:20px;margin:0 0 8px"><li>En la app <b>Contactos</b> del móvil, abre el contacto → <b>Compartir</b> → como archivo (.vcf) → guárdalo.</li><li>Vuelve aquí y pulsa <b>Elegir archivo</b>.</li></ol>`
      : `<ol class="small" style="padding-left:20px;margin:0 0 8px"><li>Abre <b>contacts.google.com</b> (con tu cuenta de Google).</li><li>Arriba, <b>Exportar</b> → <b>vCard (para iOS Contactos)</b> → <b>Exportar</b>. Se descarga un archivo .vcf.</li><li>Vuelve aquí, pulsa <b>Elegir archivo</b> y elige ese archivo.</li></ol>`}
    <p class="muted small">Después podrás marcar solo a quienes quieras añadir (también coge su foto y su cumpleaños, si los tiene). En la app de Android esto es directo.</p>
    <div class="btn-row">${TOUCH ? '' : '<button type="button" class="btn secondary" data-g>Abrir Google Contactos</button>'}<button type="button" class="btn" data-f>📂 Elegir archivo</button></div>
    <div class="btn-row"><button type="button" class="btn secondary" data-x>Cancelar</button></div>`;
  document.body.append(d);
  d.querySelector('[data-g]')?.addEventListener('click', () => window.open('https://contacts.google.com/', '_blank', 'noopener'));
  d.querySelector('[data-f]').onclick = () => { d.close(); pickVcfFile(); };
  d.querySelector('[data-x]').onclick = () => d.close();
  d.addEventListener('close', () => d.remove());
  d.showModal();
}
// Abre el selector de archivos pidiendo tarjetas de contacto (.vcf)
function pickVcfFile() {
  diag('Contactos: abriendo selector de archivos');
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.vcf,text/vcard,text/x-vcard';
  inp.multiple = true;
  inp.onchange = async () => {
    let t = '';
    for (const f of inp.files) {
      diag(`Archivo elegido: ${f.name} [${f.type || 'sin tipo'}] ${f.size} bytes`);
      t += '\n' + await f.text();
    }
    if (t) importVCards(t);
  };
  expectReturn(); inp.click();
}

async function importVCards(text) {
  const cards = parseVCards(text);
  diag(`Tarjetas de contacto: ${cards.length} · ${cards.map(c => c.name + (c.photo ? ' (con foto)' : '')).join(', ').slice(0, 500)}`);
  if (!cards.length) return toast('No he podido leer ningún contacto en ese archivo.', 4000);
  if (cards.length === 1) return addVCards(cards);
  contactChooser({ cards, have: new Set(people().map(p => normText(p.name))), intro: `Hay ${cards.length} contactos en el archivo. Marca solo a las personas a las que les haces regalos.`,
    onAdd: sel => addVCards(sel) });
}
// Lista de contactos con casillas (versión 94; desde la 95 también para los del móvil y el amigo invisible).
// cards: [{ name, photo?, bday?, contactId? }]; have: nombres (normText) que ya están → salen en gris; extra: HTML al final del formulario.
function contactChooser({ cards, have, intro, title = '📇 ¿A quién añades?', extra = '', onAdd }) {
  cards = [...cards].sort((a, b) => a.name.localeCompare(b.name, 'es'));
  // Nombres repetidos: las últimas cifras del teléfono para distinguirlos
  const rep = {}; cards.forEach(c => { const k = normText(c.name); rep[k] = (rep[k] || 0) + 1; });
  cards.forEach(c => { if (!c.hint && rep[normText(c.name)] > 1 && c.tel) c.hint = '··· ' + c.tel.slice(-4); });
  const nuevos = cards.filter(c => !have.has(normText(c.name)));
  openSheet({
    title, saveLabel: 'Añadir',
    body: `<p class="muted small" style="margin-top:0">${intro}</p>
      ${cards.length > 8 ? '<input id="vcQ" type="search" placeholder="🔍 Buscar…" autocomplete="off" style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:12px;font-size:1rem;margin-bottom:8px">' : ''}
      <div class="btn-row" style="margin:0 0 8px"><button type="button" class="btn small secondary" id="vcAll">Marcar todos</button><button type="button" class="btn small secondary" id="vcNone">Ninguno</button></div>
      <div id="vcList">${cards.map((c, i) => {
        const ya = have.has(normText(c.name));
        return `<label class="check" data-n="${esc(normText(c.name))}" style="margin-bottom:6px;${ya ? 'opacity:.5' : ''}"><input type="checkbox" name="vc" value="${i}" ${ya ? 'disabled' : ''}>
          ${c.photo ? `<img src="${esc(c.photo)}" alt="" class="cc-av">` : `<span class="cc-av cc-ini" data-i="${i}" style="background:${color(c.name)}">${esc(c.name.split(/\s+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase())}</span>`} ${esc(c.name)}${c.hint ? ` <span class="muted small">${esc(c.hint)}</span>` : ''}${c.bday ? ` <span class="muted small">🎂 ${c.bday.d} ${MESES[c.bday.m - 1].slice(0, 3)}</span>` : ''}${ya ? ' <span class="muted small">(ya está)</span>' : ''}</label>`;
      }).join('')}</div>
      ${!nuevos.length ? '<p class="muted small">Todos ya estaban.</p>' : ''}${extra}`,
    onOpen: f => {
      const vis = () => [...f.querySelectorAll('#vcList label')].filter(l => !l.hidden).map(l => l.querySelector('input')).filter(x => !x.disabled);
      f.querySelector('#vcAll').onclick = () => vis().forEach(x => { x.checked = true; });
      f.querySelector('#vcNone').onclick = () => f.querySelectorAll('[name=vc]').forEach(x => { x.checked = false; });
      f.querySelector('#vcQ')?.addEventListener('input', e => { const q = normText(e.target.value); f.querySelectorAll('#vcList label').forEach(l => { l.hidden = !!q && !l.dataset.n.includes(q); }); });
      // Fotos del móvil poco a poco, solo las que se ven (versión 109); se guardan para no pedirlas otra vez al añadir
      if (NATIVE && 'IntersectionObserver' in window) {
        const io = new IntersectionObserver(es => es.forEach(async en => {
          if (!en.isIntersecting) return; const el = en.target; io.unobserve(el);
          const c = cards[+el.dataset.i]; if (!c?.contactId) return;
          const ph = await cardPhoto(c).catch(() => null); if (!ph) return;
          c.photo = ph; const im = document.createElement('img'); im.className = 'cc-av'; im.alt = ''; im.src = ph; el.replaceWith(im);
        }), { root: f.closest('dialog') || null, rootMargin: '200px' });
        f.querySelectorAll('.cc-ini[data-i]').forEach(el => io.observe(el));
      }
    },
    onSave: async fd => {
      const sel = fd.getAll('vc').map(i => cards[+i]);
      if (!sel.length) throw new Error('Marca al menos a una persona.');
      closeSheet(); await onAdd(sel, fd); return false;
    },
  });
}
// Contactos del móvil (app Android), todos de una vez para elegir varios (versión 95). Pide permiso la primera vez.
async function phoneContacts() {
  try {
    const st = await nativeCall('Contacts', 'requestPermissions', {});
    if (st?.contacts && st.contacts !== 'granted' && st.contacts !== 'limited') { toast('Hace falta dar permiso para ver los contactos (Ajustes del móvil → Aplicaciones → Mi Regalario → Permisos).', 6000); return null; }
    const r = await nativeCall('Contacts', 'getContacts', { projection: { name: true, birthday: true, phones: true } });
    // Desde la versión 109 no se juntan los que se llaman igual (cada uno puede tener otra foto): si se repite el nombre,
    // se enseñan las últimas cifras del teléfono para distinguirlos
    const cs = (r?.contacts || []).map(c => {
      const nm = c.name || {}, tel = (c.phones || []).map(p => (p.number || '').replace(/\D/g, '')).find(Boolean) || '';
      return { name: (nm.display || [nm.given, nm.middle, nm.family].filter(Boolean).join(' ') || '').trim(), bday: contactBday(c), contactId: c.contactId, tel };
    }).filter(c => c.name);
    const n = {}; cs.forEach(c => { const k = normText(c.name); n[k] = (n[k] || 0) + 1; });
    cs.forEach(c => { if (n[normText(c.name)] > 1 && c.tel) c.hint = '··· ' + c.tel.slice(-4); });
    return cs;
  } catch (e) {
    diag('Contactos (lista): ' + (e?.message || e));
    toast(/permission/i.test(e?.message || '') ? 'Hace falta dar permiso para ver los contactos.' : 'No se han podido leer los contactos: ' + (e?.message || e), 5000);
    return null;
  }
}
// Foto de un contacto elegido de la lista del móvil
async function cardPhoto(c) {
  if (c.photo || !c.contactId || !NATIVE) return c.photo || null;
  try {
    const r = await nativeCall('Contacts', 'getContact', { contactId: String(c.contactId), projection: { image: true } });
    const b = r?.contact?.image?.base64String; if (!b) return null;
    return b.startsWith('data:') ? b : 'data:image/png;base64,' + b;
  } catch { return null; }
}
async function addVCards(cards, quiet = false) {
  const existing = new Set(people().map(p => p.name.toLowerCase()));
  let n = 0, last = null;
  for (const c of cards) {
    if (existing.has(c.name.toLowerCase())) continue;
    last = await db.save({ kind: 'person', name: c.name, budget: null, evMigrated: true, notes: '', photo: null, bday: c.bday || null });
    existing.add(c.name.toLowerCase()); n++;
    const src = await cardPhoto(c);
    if (src) {
      let photo = null;
      try { photo = await withTimeout(fetch(src).then(r => r.blob()).then(b => toDataURL(b, 300, 0.8)), 4000); } catch { }
      if (!photo && src.startsWith('data:') && src.length < 200000) photo = src;
      if (photo) await db.save({ ...db.items.get(last.id), photo });
    }
  }
  if (quiet) return n;
  if (!n) toast(cards.length === 1 ? 'Ese contacto ya estaba en la lista.' : 'Esos contactos ya estaban en la lista.', 3500);
  else {
    toast(`${n} persona${n === 1 ? '' : 's'} añadida${n === 1 ? '' : 's'}.`, 3000);
    if (n === 1) go('persona', last.id); else go('personas');
  }
}

async function handleShared() {
  if (!new URLSearchParams(location.search).has('compartido')) return;
  history.replaceState({ view: 'personas' }, '', location.pathname);
  const entries = await db.idb.all('shared');
  await db.idb.clear('shared');
  if (!entries.length) return;
  return processShared(entries[entries.length - 1]);
}

// Lo que llega compartido desde la app Android (los archivos vienen en base64)
function handleNativeShare(d) {
  if (locked) { afterUnlock.push(() => handleNativeShare(d)); return; }
  const files =(d.files || []).filter(f => f.base64 || f.tooBig).map(f => {
    if (f.tooBig) return { name: f.name || 'archivo', type: f.type || '', tooBig: true };
    const bin = atob(f.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], f.name || 'archivo', { type: f.type || '' });
  });
  closeSheet();
  processShared({ title: d.title || '', text: d.text || '', url: d.url || '', files });
}

// ---------- Conversaciones de WhatsApp exportadas ----------
// Fecha y hora (exportado) u hora y fecha (copiado en Android); al copiar, la fecha puede venir sin año («[18/7, 20:55]»)
const CHAT_LINE = /^‎?\[?(?:\d{1,2}\/\d{1,2}(?:\/\d{2,4})?,? \d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?\s?m\.?)?|\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?\s?m\.?)?,? \d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\]?\s?(?:-\s)?/i;
const isWhatsAppChat = t => (t.split(/\r?\n/).filter(l => CHAT_LINE.test(l)).length >= 2);

const CHAT_JUNK = /^\s*(<(Multimedia|imagen|vídeo|video|audio|sticker)[^>]*omitid[oa]>|<Media omitted>)\s*$|cifrados de extremo a extremo|end-to-end encrypted|\((archivo adjunto|file attached)\)|Se eliminó este mensaje|eliminó este mensaje|This message was deleted|^[^:\n]{1,40} (creó el grupo|añadió a [^:\n]*|salió del grupo)\s*$/i;
// Frases automáticas que añaden las tiendas al compartir (no aportan nada como nombre)
const SHARE_BOILER = /He encontrado esto en AliExpress:?\s*¡?Ayúdame a escoger!?|He descubierto los artículos más increíbles en SHEIN\.com,?\s*¡?ve y echa un vistazo!?|Comprar en Amazon|¿Tiene preguntas sobre el producto\?\s*Pregunta aquí:?|<[^>]{0,20}omitid[oa]>/gi;

// Separa el chat en mensajes con su fecha (AAAA-MM-DD). Las líneas sin fecha continúan el mensaje anterior.
function parseChat(t) {
  const msgs = [];
  const lines = t.replace(/[‎‏]/g, '').split(/\r?\n/);
  // ¿Fechas día/mes o mes/día (estilo americano)? Se decide mirando todo el chat
  const DATE_RE = /^\[?(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?\s?m\.?)?,? )?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i;
  let monthFirst = false;
  for (const l of lines) { const m = l.match(DATE_RE); if (m && +m[2] > 12) { monthFirst = true; break; } if (m && +m[1] > 12) break; }
  for (const raw of lines) {
    const m = raw.match(DATE_RE);
    if (m && CHAT_LINE.test(raw)) {
      let [d, mo, y] = [+m[1], +m[2], +m[3]];
      if (y < 100) y += 2000;
      if (monthFirst) [d, mo] = [mo, d];
      // Sin año: el actual, o el anterior si esa fecha aún no ha llegado
      if (!m[3]) { const now = new Date(); y = now.getFullYear(); if (mo * 100 + d > (now.getMonth() + 1) * 100 + now.getDate()) y--; }
      msgs.push({ date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`, text: raw.replace(CHAT_LINE, '') });
    } else if (msgs.length && raw.trim()) msgs[msgs.length - 1].text += '\n' + raw;
  }
  return msgs.filter(x => x.text.trim() && !CHAT_JUNK.test(x.text));
}
const fmtDate = iso => iso ? new Date(iso + 'T12:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

// Lee un .zip usando las herramientas del propio navegador
async function unzip(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip no válido');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = [];
  const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', txt: 'text/plain', vcf: 'text/x-vcard' };
  for (let n = 0; n < count; n++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (!types[ext] || name.endsWith('/')) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = buf.subarray(start, start + csize);
    let bytes;
    if (method === 0) bytes = data;
    else if (method === 8) bytes = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else continue;
    out.push(new File([bytes], name.split('/').pop(), { type: types[ext] }));
  }
  diag(`ZIP: ${out.length} archivos útiles`);
  return out;
}

// Mensajes copiados en WhatsApp (mantener pulsado → elegir varios → Copiar) y pegados aquí
function pasteChat(preset) {
  openSheet({
    title: 'Pegar mensajes',
    body: `
      <div class="card small">En WhatsApp, <b>mantén pulsado</b> un mensaje, toca los demás que quieras y pulsa <b>Copiar</b> (arriba, dos hojitas). Luego pégalos aquí.</div>
      <div class="btn-row"><button type="button" class="btn secondary small" id="doPaste">📋 Pegar</button></div>
      <label class="field"><span>Mensajes</span><textarea name="txt" rows="8" placeholder="Mantén pulsado aquí y elige «Pegar»"></textarea></label>
      <div class="btn-row"><button type="button" class="btn" id="goPaste">Seguir</button></div>`,
    onOpen: form => {
      form.querySelector('#doPaste').onclick = async () => {
        try { form.txt.value = await navigator.clipboard.readText(); if (!form.txt.value) toast('No hay nada copiado'); }
        catch { toast('Mantén pulsado el recuadro y elige «Pegar»', 3500); form.txt.focus(); }
      };
      form.querySelector('#goPaste').onclick = () => {
        let t = form.txt.value.trim();
        if (!t) return toast('Pega antes los mensajes');
        // Un solo mensaje se copia sin fecha ni nombre: se trata como un mensaje de hoy
        if (!isWhatsAppChat(t)) {
          if (!/https?:\/\//i.test(t)) return toast('No veo ningún enlace en lo pegado', 3500);
          const d = new Date();
          t = `[${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}, 00:00] ` + t + `\n[${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}, 00:00] .`;
        }
        chatSheet(t, [], '', { preset, pasted: true });
      };
    },
  });
}

async function chatSheet(raw, imageFiles, nameHint, opts = {}) {
  const all = parseChat(raw).filter(x => x.text.trim() !== '.');
  const first = all[0]?.date || '', last = all[all.length - 1]?.date || '';
  // Por defecto: desde 1 de octubre del año de los últimos mensajes (temporada de regalos); lo pegado, entero
  let from = last ? `${last.slice(0, 4)}-10-01` : '';
  if (from && from > last) from = `${+last.slice(0, 4) - 1}-10-01`;
  if (from < first || opts.pasted) from = first;
  // Quién envía cada mensaje («Nombre: texto»)
  const senderOf = x => (x.text.match(/^([^:\n/]{1,40}):\s/) || [])[1]?.trim() || '';
  const senders = [...all.reduce((m, x) => { const n = senderOf(x); if (n) m.set(n, (m.get(n) || 0) + 1); return m; }, new Map())]
    .sort((a, b) => b[1] - a[1]).map(x => x[0]);
  // Fecha de las fotos según su nombre (IMG-20261125-WA0001.jpg)
  const imgDate = f => { const m = (f.name || '').match(/(20\d{2})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : ''; };

  const hint = normText((nameHint || '').replace(/\.(txt|zip)$/i, '').replace(/^.*\scon\s/i, '').replace(/^.*\swith\s/i, ''));
  const guess = opts.preset ? (opts.preset === '__me' ? null : db.items.get(opts.preset))
    : hint &&people().find(p => { const n = normText(p.name); return n && (hint.includes(n) || n.includes(hint) || hint.split(' ')[0] === n.split(' ')[0]); });
  // ¿Qué remitente corresponde a una persona? (mismo nombre de pila)
  const senderFor = p => p && senders.find(n => normText(n).split(' ')[0] === normText(p.name).split(' ')[0]) || '';

  // Calcula lo que se va a guardar según la fecha y las opciones elegidas
  const build = (fromDate, onlyLinks, who) => {
    let ms = all.filter(x => !fromDate || x.date >= fromDate);
    if (who) ms = ms.filter(x => senderOf(x) === who);
    if (onlyLinks) ms = ms.filter(x => /https?:\/\//i.test(x.text));
    let text = '', curDay = '';
    for (const x of ms) {
      if (x.date !== curDay) { curDay = x.date; text += `\n— ${fmtDate(x.date)} —\n`; }
      text += x.text + '\n';
    }
    text = text.trim();
    let cut = false;
    if (text.length > 60000) { text = text.slice(-60000); text = text.slice(text.indexOf('\n') + 1); cut = true; }
    const imgs = imageFiles.filter(f => !fromDate || !imgDate(f) || imgDate(f) >= fromDate).slice(0, 40);
    // Cada enlace, con la frase que lo acompañaba (sin el nombre de quien lo envía) y su fecha
    const links = [], seen = new Set();
    for (const x of ms) {
      // El texto del mensaje sin quién lo envía, sin enlaces y sin frases automáticas de las tiendas
      const clean = x.text.replace(/^[^:\n]{1,40}:\s*/, '').replace(URL_RE, ' ').replace(SHARE_BOILER, ' ').replace(/\s+/g, ' ').trim().replace(/^[\s.,;:!¡?¿…-]+$/, '');
      for (const mm of x.text.matchAll(URL_RE)) {
        const u = mm[0];
        // Amazon añade un segundo enlace "¿Tiene preguntas…? Pregunta aquí": es el mismo producto
        if (/pregunta aqu[ií]:?\s*$/i.test(x.text.slice(Math.max(0, mm.index - 40), mm.index))) continue;
        if (seen.has(normLink(u))) continue; seen.add(normLink(u));
        // Si el mensaje trae el nombre del producto, se usa como nombre del deseo
        const title = clean.length >= 12 ? clean.slice(0, 90) : '';
        links.push({ url: u, date: x.date, title, note: title && clean.length <= 90 ? '' : clean.slice(0, 300) });
      }
    }
    return { text, n: ms.length, urls: links.map(l => l.url), links, imgs, cut };
  };
  diag(`Conversación: ${all.length} mensajes (${first} a ${last}), ${imageFiles.length} fotos, persona: ${guess?.name || '—'}`);

  openSheet({
    title: 'Conversación de WhatsApp',
    body: `
      <div class="card">
        <div class="title">💬 ${esc(nameHint.replace(/\.(txt|zip)$/i, '') || 'Conversación')}</div>
        <div class="muted small">${all.length} mensajes en total${first ? `, del ${fmtDate(first)} al ${fmtDate(last)}` : ''}</div>
      </div>
      <label class="field"><span>Leer los mensajes desde</span><input type="date" name="from" value="${from}" min="${first}" max="${last}"></label>
      <label class="field" ${senders.length > 1 ? '' : 'hidden'}><span>¿De quién son los mensajes?</span><select name="who"><option value="">De todos</option>
        ${senders.map(n => `<option value="${esc(n)}" ${n === senderFor(guess) ? 'selected' : ''}>Solo de ${esc(n)}</option>`).join('')}</select></label>
      <label class="check"><input type="checkbox" name="onlyLinks"> Guardar solo los mensajes que tienen enlaces</label>
      <div class="card" id="chatSummary"></div>
      <div class="card small" id="chatPreview" style="white-space:pre-wrap;word-break:break-word;max-height:30vh;overflow:auto"></div>
      <label class="field"><span>¿De quién es?</span><select name="personId"><option value="">— Elegir —</option>
        <option value="__me" ${opts.preset === '__me' ? 'selected' : ''}>⭐ Mía (a «Mis deseos»)</option>
        ${people().map(p => `<option value="${p.id}" ${guess?.id === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label class="check" id="imgRow"><input type="checkbox" name="withImages" checked> <span></span></label>
      <div class="btn-row"><button type="button" class="btn" id="saveChat">🕵️ Añadir a sus pistas</button></div>
      <p class="muted small" id="chatHelp">No se crea ningún regalo automáticamente: cada enlace y cada foto va a las <b>pistas</b> de la persona, donde decides cuáles son regalo y cuáles descartas. La conversación completa también se guarda en sus cartas.</p>`,
    onOpen: form => {
      let cur;
      const refresh = () => {
        cur = build(form.from.value, form.onlyLinks.checked, form.who.value);
        form.querySelector('#chatSummary').innerHTML = `<b>${cur.links.length} enlace${cur.links.length === 1 ? '' : 's'} y ${cur.imgs.length} foto${cur.imgs.length === 1 ? '' : 's'}</b><div class="muted small">irán a sus pistas · ${cur.n} mensajes${cur.cut ? ' (es muy larga: solo la parte más reciente)' : ''}</div>`;
        form.querySelector('#chatPreview').textContent = cur.text.slice(-1500) || 'No hay mensajes desde esa fecha.';
        form.querySelector('#imgRow').hidden = !cur.imgs.length;
        form.querySelector('#imgRow span').textContent = `Añadir también ${cur.imgs.length === 1 ? 'la foto' : `las ${cur.imgs.length} fotos`} a sus pistas`;
      };
      form.from.addEventListener('change', refresh);
      form.onlyLinks.addEventListener('change', refresh);
      form.who.addEventListener('change', refresh);
      refresh();
      // «Mía»: va a Mis deseos (sin guardar la conversación como carta)
      const updWho = () => {
        const me = form.personId.value === '__me';
        form.querySelector('#saveChat').textContent = me ? '⭐ Añadir a mis deseos' : '🕵️ Añadir a sus pistas';
        form.querySelector('#chatHelp').innerHTML = me ? 'Cada enlace y cada foto irá a <b>Mis deseos</b> (pestaña ⭐ Listas). Desde ahí puedes quitar lo que no quieras.' : 'No se crea ningún regalo automáticamente: cada enlace y cada foto va a las <b>pistas</b> de la persona, donde decides cuáles son regalo y cuáles descartas. La conversación completa también se guarda en sus cartas.';
      };
      form.personId.addEventListener('change', () => {
        updWho();
        const n = senderFor(db.items.get(form.personId.value));
        if (n && senders.length > 1) { form.who.value = n; refresh(); }
      });
      updWho();
      form.querySelector('#saveChat').onclick = async () => {
        const personId = form.personId.value;
        if (!personId) return toast('Elige la persona');
        if (!cur.n) return toast('No hay mensajes desde esa fecha');
        const { text, imgs, links } = cur;
        const btn = form.querySelector('#saveChat'); btn.disabled = true; btn.textContent = 'Guardando…';
        if (personId !== '__me') await db.save({ kind: 'letter', personId, chat: true, image: null, text });
        const items = links.map(l => ({ url: l.url, title: l.title, note: l.note, date: l.date }));
        if (form.withImages?.checked) for (const f of imgs) {
          try { items.push({ image: await toDataURL(f, 1000, 0.72), date: imgDate(f) }); } catch { }
        }
        if (personId === '__me') {
          const n = await addMyWishes(items);
          closeSheet(); go('lista', 'me');
          return toastLista(`${n} deseo${n === 1 ? '' : 's'} añadido${n === 1 ? '' : 's'} a tu lista${CAN_READ && links.length ? '. Buscando las fotos de las tiendas…' : ''}`, 4000);
        }
        const n = await addWishes(personId, items);
        closeSheet(); go('persona', personId);
        toast(`${n} deseo${n === 1 ? '' : 's'} añadido${n === 1 ? '' : 's'} a la lista${CAN_READ && links.length ? '. Buscando las fotos de las tiendas…' : ''}`, 4000);
      };
    },
  });
}

async function processShared(sh) {
  const rg = [sh.title, sh.text, sh.url].filter(Boolean).join(' ').match(/[?&]regalo=([\w-]+)/);   // un gasto de Mi Cuentario
  const cfm = [sh.title, sh.text, sh.url].filter(Boolean).join(' ').match(/[?&]cf=([\w-]+)/);   // gasto o pago de un grupo de Mi Cuentario
  const cpg = [sh.title, sh.text, sh.url].filter(Boolean).join(' ').match(/[?&]cfpag=([\w-]+)/);   // ✔ encargo pagado (Mi Cuentario)
  if (cpg) { try { return recibirPagoCF(cfDec(cpg[1])); } catch { toast('No he entendido lo que me han mandado'); return; } }
  if (cfm) { try { return recibirCF(cfDec(cfm[1])); } catch { toast('No he entendido lo que me han mandado'); return; } }
  if (rg) { try { return regaloDesdeCuentas(cfDec(rg[1])); } catch { toast('No he entendido lo que me han mandado'); return; } }
  const am = [sh.title, sh.text, sh.url].filter(Boolean).join(' ').match(/amigo\.html\?c=([A-Za-z0-9]{6,12})/);
  if (am) { location.href = amigoUrl({ code: am[1].toUpperCase() }); return; }
  diag(`Compartido recibido: ${(sh.files || []).map(f => (f.name || '?') + ' [' + (f.type || 'sin tipo') + ']').join(', ') || 'sin archivos'}`);

  // ¿Son tarjetas de contacto (.vcf)? → se añaden como personas
  const isVcf = f => /vcard|directory/i.test(f.type || '') || /\.vcf$/i.test(f.name || '');
  let vcfText = '';
  for (const f of (sh.files || []).filter(f => f && isVcf(f))) vcfText += '\n' + await f.text();
  for (const f of (sh.files || []).filter(f => f && !f.type && !isVcf(f))) {
    const t = await f.text().catch(() => ''); if (/BEGIN:VCARD/i.test(t)) vcfText += '\n' + t;
  }
  if (/BEGIN:VCARD/i.test(sh.text || '')) vcfText += '\n' + sh.text;
  if (vcfText) return importVCards(vcfText);

  // Archivos demasiado grandes (la app Android no los pasa)
  const big = (sh.files || []).filter(f => f.tooBig);
  if (big.length) toast(`«${big[0].name}» es demasiado grande. Si es un chat, expórtalo «Sin archivos».`, 6000);

  // Desempaquetar .zip (WhatsApp exporta así los chats con fotos)
  let all = [];
  for (const f of (sh.files || []).filter(f => f && !f.tooBig)) {
    if (/zip/i.test(f.type || '') || /\.zip$/i.test(f.name || '')) {
      try { all.push(...await unzip(f)); } catch (e) { diag('ZIP: ERROR ' + (e?.message || e)); }
    } else all.push(f);
  }
  sh = { ...sh, files: all };

  // ¿Es un pedido en PDF? (Shein: el correo de confirmación guardado como PDF)
  const pdfPed = all.find(esPdf);
  if (pdfPed) return importarPedido(pdfPed);

  // ¿Es una conversación de WhatsApp exportada?
  const txts = all.filter(f => /^text\/plain/i.test(f.type || '') || /\.txt$/i.test(f.name || ''));
  for (const f of txts) {
    const t = await f.text().catch(() => '');
    if (isWhatsAppChat(t)) return chatSheet(t, all.filter(x => x.type?.startsWith('image/')), f.name || sh.title || '');
    sh.text = [sh.text, t].filter(Boolean).join('\n');
  }
  if (isWhatsAppChat(sh.text || '')) return chatSheet(sh.text, [], sh.title || '');

  const files = (sh.files || []).filter(f => f && f.type?.startsWith('image/'));
  const images = [];
  for (const f of files) images.push(await toDataURL(f, 1400, 0.7));
  const fullText = [sh.title, sh.text, sh.url].filter(Boolean).join('\n').trim();
  const url = sh.url || (fullText.match(/https?:\/\/\S+/) || [])[0] || '';
  const cleanText = fullText.replace(/https?:\/\/\S+/g, '').trim();
  // 🚚 ¿Es un enlace de seguimiento? (versión 148) → «¿De qué pedido es?»
  const otraCosa = () => processShared({ ...sh, noTrack: true });
  if (url && !images.length && !sh.noTrack && esSeguimiento(url, fullText) && pedidosParaTrack().length) return trackRecibido(url, otraCosa);

  openSheet({
    title: 'Recibido',
    body: `
      ${images.map(i => `<img class="big-img" src="${i}" style="margin-bottom:8px" alt="">`).join('')}
      ${fullText ? `<div class="card small" style="white-space:pre-wrap;word-break:break-word">${esc(fullText)}</div>` : ''}
      <label class="field"><span>¿De quién es o para quién?</span><select name="personId"><option value="">— Elegir —</option>
        ${people().map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
      <div class="btn-row"><button type="button" class="btn" id="asWish">🕵️ Añadir a sus pistas</button></div>
      <div class="btn-row"><button type="button" class="btn secondary" id="asGift">🎁 Crear un regalo con esto</button></div>
      ${url && gifts().length ? `<div class="btn-row"><button type="button" class="btn secondary" id="asLink">🔗 Es de un regalo que ya tengo</button></div>` : ''}
      <div class="btn-row"><button type="button" class="btn secondary" id="asMine">⭐ A mis deseos (lo quiero yo)</button></div>
      <div class="btn-row"><button type="button" class="btn secondary" id="asLetter">✉️ Guardar como carta</button></div>
      ${url && pedidosParaTrack().length ? `<div class="btn-row"><button type="button" class="btn secondary" id="asTrack">🚚 Es el seguimiento de un pedido</button></div>` : ''}`,
    onOpen: form => {
      form.querySelector('#asWish').onclick = async () => {
        const personId = form.personId.value;
        if (!personId) return toast('Elige la persona');
        const note = cleanText.slice(0, 300);
        const items = images.length ? images.map((image, i) => ({ image, url: i === 0 ? url : '', note }))
          : [{ url, note: url ? note : fullText.slice(0, 300) }];
        const n = await addWishes(personId, items);
        closeSheet(); go('persona', personId);
        toast(n ? 'Añadido a sus pistas' : 'Ese enlace ya estaba en sus pistas', 3000);
      };
      form.querySelector('#asMine').onclick = async () => {
        if (images.length > 1) {
          for (const [i, image] of images.entries()) await db.save({ kind: 'mywish', listId: myListId(), title: '', url: i === 0 ? url : '', image, price: null, note: cleanText.slice(0, 300), previewTried: true });
          closeSheet(); go('lista', 'me'); toastLista(`${images.length} deseos añadidos a tu lista`); return;
        }
        go('lista', 'me');
        myWishForm({ title: (sh.title || (url ? '' : cleanText.split('\n')[0]) || '').slice(0, 90), url, image: images[0] || null, note: url ? cleanText.slice(0, 300) : '' });
      };
      form.querySelector('#asLink')?.addEventListener('click', () => enlaceARegalo(url, form.personId.value, images[0], otraCosa));
      form.querySelector('#asTrack')?.addEventListener('click', () => trackRecibido(url, otraCosa));
      form.querySelector('#asLetter').onclick = async () => {
        const personId = form.personId.value;
        if (!personId) return toast('Elige la persona');
        if (images.length) for (const image of images) await db.save({ kind: 'letter', personId, image, text: fullText });
        else await db.save({ kind: 'letter', personId, image: null, text: fullText });
        closeSheet(); go('persona', personId); toast('Carta guardada');
      };
      form.querySelector('#asGift').onclick = () => {
        const personId = form.personId.value;
        giftForm({}, {
          personId, title: (sh.title || cleanText.split('\n')[0] || '').slice(0, 90),
          links: url ? [url] : [], photo: images[0] || null, notes: cleanText.length > 90 ? cleanText : '',
        });
      };
    },
  });
}

// ---------- Bloqueo: huella en el móvil, PIN en el ordenador ----------
// Se pide al abrir la app y al volver tras más de 1 minuto fuera (salvo al volver de elegir una foto, contacto…)
const LOCK_AFTER_MS = 60000;
const lockEnabled = () => localStorage.lockOn === '1';
let locked = false, hiddenAt = 0, skipLockUntil = 0;
const afterUnlock = [];
function expectReturn() { skipLockUntil = Date.now() + 10 * 60000; }
const whenUnlocked = fn => locked ? afterUnlock.push(fn) : fn();

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const pinHash = pin => sha256((localStorage.pinSalt || '') + ':' + pin);

// Huella del ordenador (Windows Hello u otro lector integrado), solo en la web
let hasHello = false;
if (!NATIVE && window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable) {
  PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(v => {
    hasHello = !!v;
    if (hasHello && ui.view === 'ajustes') render();
  }).catch(() => {});
}
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const randomBytes = n => crypto.getRandomValues(new Uint8Array(n));
async function helloRegister() {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: randomBytes(32),
    rp: { name: 'Mi Regalario' },
    user: { id: randomBytes(16), name: 'regalos', displayName: 'Regalos' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    timeout: 60000,
  } });
  localStorage.helloId = b64(cred.rawId);
}
async function helloCheck() {
  await navigator.credentials.get({ publicKey: {
    challenge: randomBytes(32),
    allowCredentials: [{ type: 'public-key', id: unb64(localStorage.helloId), transports: ['internal'] }],
    userVerification: 'required',
    timeout: 60000,
  } });
  return true;
}
async function toggleHello(box) {
  if (localStorage.helloId) { localStorage.removeItem('helloId'); toast('Huella desactivada en este ordenador'); return render(); }
  try { await helloRegister(); toast('Huella activada 👆'); }
  catch (e) { toast('No se ha activado la huella' + (e?.name === 'NotAllowedError' ? ' (cancelado)' : ': ' + (e?.message || e)), 5000); }
  render();
}
let helloBusy = false;
async function tryHello() {
  if (helloBusy || !localStorage.helloId) return;
  helloBusy = true;
  const msg = document.querySelector('#lockDlg .pin-msg');
  try { if (await helloCheck()) unlock(); }
  catch (e) { if (msg && locked) msg.textContent = 'Pon el dedo en el lector (pulsa 👆) o escribe tu PIN'; }
  finally { helloBusy = false; }
}

// Teclado numérico para el PIN (4 cifras). onDone(pin) devuelve true si es correcto.
function keypad(box, onDone) {
  let pin = '';
  box.innerHTML = `<div class="pin-dots">${'<i></i>'.repeat(4)}</div><div class="pin-msg muted small"></div>
    <div class="pin-pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, '⌫'].map(k => k === '' ? '<span></span>' : `<button type="button" data-k="${k}">${k}</button>`).join('')}</div>`;
  const dots = box.querySelectorAll('.pin-dots i');
  const paint = () => dots.forEach((d, i) => d.classList.toggle('on', i < pin.length));
  let busy = false;
  const press = async k => {
    if (busy) return;
    if (k === '⌫') pin = pin.slice(0, -1); else if (pin.length < 4) pin += k;
    paint();
    if (pin.length === 4) {
      busy = true;
      const ok = await onDone(pin);
      if (!ok) { box.querySelector('.pin-dots').classList.add('wrong'); setTimeout(() => { box.querySelector('.pin-dots')?.classList.remove('wrong'); pin = ''; paint(); busy = false; }, 450); }
      else busy = false;
    }
  };
  box.querySelectorAll('[data-k]').forEach(b => b.onclick = () => { b.blur(); press(b.dataset.k); });
  // También con el teclado del ordenador: cifras (también las del teclado numérico) y la tecla de borrar
  const dlg = box.closest('dialog');
  if (dlg) dlg.onkeydown = e => {
    if (/^[0-9]$/.test(e.key)) { e.preventDefault(); press(e.key); }
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); press('⌫'); }
  };
  return msg => { box.querySelector('.pin-msg').textContent = msg; };
}

// Pregunta un PIN (para ponerlo o cambiarlo). Devuelve el PIN o null.
function askPin(title) {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.className = 'pin-dialog';
    d.innerHTML = `<div class="sheet-head"><button type="button" data-x>Cancelar</button><h3>${esc(title)}</h3></div><div class="lock-box"></div>`;
    document.body.appendChild(d);
    const done = v => { d.close(); d.remove(); resolve(v); };
    d.querySelector('[data-x]').onclick = () => done(null);
    d.addEventListener('cancel', e => { e.preventDefault(); done(null); });
    keypad(d.querySelector('.lock-box'), async pin => { done(pin); return true; });
    d.showModal();
  });
}

function lock() {
  if (!lockEnabled() || locked) return;
  locked = true;
  let d = document.getElementById('lockDlg');
  if (!d) {
    d = document.createElement('dialog');
    d.id = 'lockDlg'; d.className = 'lock-dialog';
    document.body.appendChild(d);
    d.addEventListener('cancel', e => e.preventDefault()); // no se puede cerrar con "Esc"
  }
  d.innerHTML = `<div class="lock-box">
    <img src="icons/icon-192.png" alt="" class="lock-logo">
    <h2>Regalos</h2>
    <p class="muted">Bloqueado para que nadie vea las sorpresas 🤫</p>
    ${NATIVE ? `<button type="button" class="btn" id="unlockBtn" style="margin-top:20px">🔓 Desbloquear</button><p class="muted small" id="lockMsg"></p>`
      : `${localStorage.helloId ? '<button type="button" class="btn" id="helloBtn" style="margin-top:18px">👆 Usar la huella</button>' : ''}<div id="lockPad"></div><button type="button" class="link small" id="forgotPin" style="background:none;border:0;margin-top:14px">¿Has olvidado el PIN?</button>`}
  </div>`;
  if (!d.open) d.showModal();
  if (NATIVE) {
    d.querySelector('#unlockBtn').onclick = tryBiometric;
    tryBiometric();
  } else {
    let tries = 0;
    const say = keypad(d.querySelector('#lockPad'), async pin => {
      if (await pinHash(pin) === localStorage.pinHash) { unlock(); return true; }
      tries++; say(tries >= 3 ? 'PIN incorrecto. Si no lo recuerdas, pulsa «¿Has olvidado el PIN?»' : 'PIN incorrecto');
      return false;
    });
    say('Escribe tu PIN');
    d.querySelector('#forgotPin').onclick = forgotPin;
    const hb = d.querySelector('#helloBtn');
    if (hb) { hb.onclick = tryHello; say('Usa la huella o escribe tu PIN'); setTimeout(tryHello, 300); }
  }
}

let authBusy = false;
async function tryBiometric() {
  if (authBusy) return;
  authBusy = true;
  const msg = document.getElementById('lockMsg');
  try {
    const r = await nativeCall('AppLock', 'authenticate');
    if (r?.ok) unlock();
    else if (msg) msg.textContent = r?.error ? `${r.error}. Pulsa «Desbloquear» para intentarlo otra vez.` : '';
  } catch (e) {
    if (msg) msg.textContent = 'No se ha podido usar la huella: ' + (e?.message || e);
  } finally { authBusy = false; }
}

function unlock() {
  locked = false;
  document.getElementById('lockDlg')?.close();
  document.body.classList.remove('privacy');
  while (afterUnlock.length) afterUnlock.shift()();
}

async function forgotPin() {
  if (!confirm('Para quitar el PIN hay que cerrar la sesión en este ordenador: se borrarán los datos guardados aquí (en la nube siguen a salvo) y tendrás que volver a entrar con tu correo y contraseña.\n\n¿Continuar?')) return;
  await db.logout();
  ['lockOn', 'pinHash', 'pinSalt', 'helloId', 'lastSync', 'diag'].forEach(k => localStorage.removeItem(k));
  (await db.openDB()).close();
  indexedDB.deleteDatabase('regalos');
  setTimeout(() => location.reload(), 300);
}

// Ajustes del bloqueo
async function toggleLock() {
  if (NATIVE) {
    if (lockEnabled()) { localStorage.lockOn = '0'; toast('Bloqueo desactivado'); render(); return; }
    const av = await nativeCall('AppLock', 'isAvailable').catch(() => null);
    if (!av?.available) return toast('Primero configura una huella o un bloqueo de pantalla en los ajustes del móvil.', 5000);
    const r = await nativeCall('AppLock', 'authenticate').catch(() => null);
    if (!r?.ok) return toast('No se ha activado el bloqueo.');
    localStorage.lockOn = '1'; toast('Bloqueo activado 🔒'); render();
  } else {
    if (lockEnabled()) {
      const cur = await askPin('Escribe tu PIN actual');
      if (cur === null) return;
      if (await pinHash(cur) !== localStorage.pinHash) return toast('PIN incorrecto');
      localStorage.lockOn = '0'; localStorage.removeItem('pinHash'); localStorage.removeItem('helloId'); toast('PIN quitado'); render(); return;
    }
    await setNewPin();
  }
}
async function setNewPin() {
  const a = await askPin('Elige un PIN de 4 cifras');
  if (a === null) return;
  const b = await askPin('Repite el PIN');
  if (b === null) return;
  if (a !== b) return toast('Los PIN no coinciden. Prueba otra vez.');
  localStorage.pinSalt = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.pinHash = await pinHash(a);
  localStorage.lockOn = '1';
  toast('PIN activado 🔒'); render();
}

document.addEventListener('visibilitychange', () => {
  if (!lockEnabled()) return;
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now();
    // Tapar el contenido (para que no se vea en la lista de apps abiertas), salvo si vamos a elegir una foto…
    if (Date.now() > skipLockUntil) document.body.classList.add('privacy');
  } else {
    const skip = Date.now() < skipLockUntil;
    skipLockUntil = 0;
    if (!skip && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS) lock();
    else if (!locked) document.body.classList.remove('privacy');
  }
});

// Botón "atrás" de Android (lo llama la parte nativa): true si se ha gestionado aquí
window.appBack = () => {
  if (locked) return false;
  const top = document.querySelector('dialog.icon-dialog[open], dialog.pin-dialog[open]');
  if (top) { top.querySelector('[data-x]')?.click(); return true; }
  if (sheet.open) { closeSheet(); return true; }
  if (ui.view === 'persona' || ui.view === 'evento' || ui.view === 'lista' || ui.view === 'amigo') { history.back(); return true; }
  if (ui.view !== 'personas') { go('personas'); return true; }
  return false;
};

// ---------- Eventos ----------
document.addEventListener('click', async e => {
  const nav = e.target.closest('[data-nav]');
  if (nav) { go(nav.dataset.nav); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const id = el.dataset.id;
  const a = el.dataset.act;
  if (a === 'reimburse') return; // lo maneja 'change'
  e.preventDefault();
  // El aviso del amigo invisible (en la campanita) también acaba en -amigo, pero no es un botón del sorteo (arreglado en la versión 88)
  if (a === 'notice-amigo') { closeSheet(); go('amigo', id); return; }
  if (a.endsWith('-amigo') || a.startsWith('add-amigo') || a === 'rm-amigo-person') { await amigoAct(a, id); return; }
  switch (a) {
    case 'open-person': go('persona', id); break;
    case 'new-person': personForm(); break;
    case 'edit-person': personForm(db.items.get(id)); break;
    case 'import-contacts': NATIVE ? nativeContactsList() : vcfHelp(); break;
    case 'edit-gift': giftForm(viewGift(db.items.get(id))); break;
    case 'track': trackForm(db.items.get(id)); break;
    case 'poner-precio': {
      const g = db.items.get(id); if (!g) break;
      const pr = await askBoughtPrice(g);
      if (pr && pr.price !== null) { await db.save({ ...db.items.get(id), ...pr }); toast('Precio guardado'); }
      break;
    }
    case 'track-go': { const t = db.items.get(id)?.track; if (t) openExternal(t); break; }
    case 'cycle': {
      const g = db.items.get(id);
      const i = STATUS.findIndex(s => s[0] === (g.status || 'idea'));
      let next = STATUS[(i + 1) % STATUS.length];
      if (next[0] === 'pedido') { const v = await askIdeaNext(g); if (!v) break; next = statusOf(v); }
      let pr = {};
      if (isIdea(g) && next[0] !== 'idea') {
        pr = await askBoughtPrice(g);
        if (!pr) break;
      }
      // Compartido que deja de ser idea sin saber quién lo pagó: se pone quien lo marca (se puede cambiar en el regalo)
      const payer = g.groupId && next[0] !== 'idea' && !g.payer ? { payer: db.userId() } : {};
      await db.save({ ...db.items.get(id), ...pr, ...payer, status: next[0] });
      toast(`${g.title}: ${next[2]} ${next[1]}${payer.payer && nMembers(g.groupId) > 1 ? '. Lo has pagado tú; si no, cámbialo en el regalo' : ''}`, payer.payer ? 4500 : undefined);
      offerUnmark(db.items.get(id));
      break;
    }
    case 'f-status': ui.fStatus = marcar(ui.fStatus, el.dataset.v); renderFiltros(); break;
    case 'p-status': ui.pStatus = { pid: ui.personId, v: marcar(ui.pStatus?.pid === ui.personId ? ui.pStatus.v : [], el.dataset.v) }; renderFiltros(); break;
    case 'gift-sort': if (sortByStatus()) localStorage.removeItem('giftSort'); else localStorage.giftSort = 'status'; render(); break;
    case 'f-event': { const v = el.dataset.v; ui.fEvent = v === 'next' ? [] : v === 'all' ? marcar(ui.fEvent, v) : marcar(ui.fEvent.filter(x => x !== 'all'), v); renderFiltros(); break; }
    case 'c-event': ui.cEvent = el.dataset.v; render(); break;
    case 'f-person': ui.fPerson = marcar(ui.fPerson, el.dataset.v); renderFiltros(); break;
    case 'f-place': ui.fPlace = marcar(ui.fPlace, el.dataset.v); if (ui.fPlace.length) ui.fStatus = ui.fStatus.filter(k => puedeGuardar(k)); renderFiltros(); break;
    case 'guardar': guardarVentana(db.items.get(id)); break;
    case 'entrega': entregaForm(db.items.get(id)); break;
    case 'faltan': faltanVentana(); break;
    case 'h-f': ui[el.dataset.k] = marcar(ui[el.dataset.k], el.dataset.v); renderFiltros(); break;
    case 'h-manual': histManualForm(); break;
    case 'h-edit': histVer(db.items.get(id)); break;
    case 'h-pdf': histPdfVentana(); break;
    case 'h-import': histImportarBoton(); break;
    case 'h-persona': histLimpiar(); ui.hPerson = [id]; go('historial'); break;
    case 'h-clear': histLimpiar(); render(); break;
    case 'confirmar': { const e = eventOf(el.dataset.id); if (e) confirmarEvento(e); } break;
    case 'falta-add': closeSheet(); giftForm({}, { personId: el.dataset.person || '', eventId: el.dataset.event }); break;
    case 'pedidos': ui.fStatus = ['pedido']; ui.fEvent = ['all']; ui.fPerson = []; ui.fPlace = []; ui.search = ''; go('regalos'); break;
    case 'goto-status': ui.fStatus = [el.dataset.v]; ui.fEvent = ui.cEvent ? [ui.cEvent] : []; ui.fPerson = []; ui.fPlace = []; go('regalos'); break;
    case 'add-letter': addLetterFiles(ui.personId); break;
    case 'open-wish': wishView(db.items.get(id)); break;
    case 'wish-gift': wishToGift(id); break;
    case 'wish-discard': await setWish(id, 'discarded'); toast('Descartado'); break;
    case 'wish-restore': await setWish(id, 'pending'); toast('Recuperado'); break;
    case 'wish-retry-all': el.disabled = true; await retryMissingWishPhotos(id); break;
    case 'wish-delete':
      if (confirm('¿Borrar esta idea para siempre? No se podrá recuperar.')) { await db.remove(id); toast('Idea borrada'); }
      break;
    case 'wish-empty': {
      const disc = wishesOf(id).filter(w => w.status === 'discarded');
      if (disc.length && confirm(`¿Borrar para siempre las ${disc.length} ideas descartadas? No se podrán recuperar.`)) {
        for (const w of disc) await db.remove(w.id);
        ui.showDiscarded = false; toast(`${disc.length} ideas borradas`); render();
      }
      break;
    }
    case 'toggle-discarded': ui.showDiscarded = !ui.showDiscarded; render(); break;
    case 'open-letter': letterView(db.items.get(id)); break;
    case 'sync-now': await db.syncNow(); toast(db.syncState.status === 'error' ? db.syncState.message : 'Sincronizado'); break;
    case 'redownload': {
      if (!confirm('¿Volver a bajar todo de la nube?\n\nSe borra lo que hay en este dispositivo y se vuelve a descargar lo de tu cuenta. Antes se suben los cambios pendientes.')) break;
      el.disabled = true; toast('Descargando…', 2000);
      try { await db.redownload(); await migrateToEvents(); await refreshGroups(); await refreshLists(); await syncAmigoEvents(); toast(db.syncState.status === 'error' ? db.syncState.message : 'Listo: datos descargados de nuevo ✔', 3500); }
      catch (err) { toast(err.message, 5000); }
      el.disabled = false; render(); break;
    }
    case 'logout': if (confirm('¿Salir? Los datos seguirán en este dispositivo.')) { await db.logout(); render(); } break;
    case 'login': case 'signup': {
      const f = $('#loginForm');
      localStorage.sbUrl = f.url.value.trim(); localStorage.sbKey = f.key.value.trim();
      if (!db.isConfigured()) return toast('Faltan la dirección y la clave del servidor');
      { const prev = db.dataOwnerEmail(), email = f.email.value.trim(), n = db.pendingCount();
        if (prev && email && prev.toLowerCase() !== email.toLowerCase() && !confirm(`Este dispositivo tiene los datos de ${prev}.\n\nSi entras con ${email}, se quitarán de aquí (siguen guardados en la nube de ${prev}) y se bajarán los de ${email}.${n ? `\n\n⚠️ Hay ${n} cambio${n === 1 ? '' : 's'} de ${prev} sin subir que se perderán.` : ''}\n\n¿Seguir?`)) return; }
      el.disabled = true;
      try {
        if (a === 'signup' && f.password.value.length < 8) throw new Error('Para una cuenta nueva, la contraseña debe tener al menos 8 caracteres (mejor si no es la misma que usas en otras webs).');
        // Crear cuenta (versión 108): se pide la contraseña dos veces para no escribirla mal
        if (a === 'signup' && $('#pw2Row').hidden) { $('#pw2Row').hidden = false; f.password2.focus(); el.disabled = false; toast('Repite la contraseña y vuelve a pulsar «Crear cuenta»', 4000); break; }
        if (a === 'signup' && f.password.value !== f.password2.value) throw new Error('Las dos contraseñas no coinciden. Pulsa 👁 para verlas.');
        await (a === 'login' ? db.login : db.signup)(f.email.value.trim(), f.password.value);
        await migrateToEvents();
        await refreshGroups();
        await refreshLists();
        await syncAmigoEvents();
        toast(db.syncState.status === 'error' ? db.syncState.message : '¡Conectada! Datos sincronizados', 3000);
        render();
        if (localStorage.pendingInv) setTimeout(() => inviteSheet(localStorage.pendingInv), 800);   // 📤 invitación a medias
      } catch (err) { toast(err.message, 4000); }
      el.disabled = false;
      break;
    }
    case 'export': {
      const blob = new Blob([db.exportJSON()], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `regalos-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      break;
    }
    case 'import': expectReturn(); $('#importFile').click(); break;
    case 'toggle-lock': toggleLock(); break;
    case 'change-pin': setNewPin(); break;
    case 'toggle-hello': toggleHello(); break;
    case 'new-money': moneyForm({}, id || (ui.view === 'persona' ? ui.personId : null), ui.view === 'cuentas' ? ui.cEvent : ''); break;
    case 'open-event': go('evento', id); break;
    case 'share-person': startShare(el.dataset.person, el.dataset.event); break;
    case 'open-group': showGroup(id); break;
    case 'join-group': joinGroupForm(); break;
    case 'new-event': eventForm(); break;
    case 'edit-event': eventForm(db.items.get(id)); break;
    case 'repeat-event': repeatEvent(db.items.get(id)); break;
    case 'edit-budget': budgetForm(el.dataset.event, el.dataset.person); break;
    case 'new-gift': giftForm({}, { personId: el.dataset.person || '', eventId: el.dataset.event || '' }); break;
    case 'edit-money': moneyForm(db.items.get(id)); break;
    case 'open-list': go('lista', id); break;
    case 'paste-chat': pasteChat(id); break;
    case 'chat-file': openChatFile(id); break;
    case 'compare': comparePrices(el); break;
    case 'map': openMap(db.items.get(id)); break;
    case 'photo-search': searchByPhoto(el); break;
    case 'welcome': welcomeSheet(); break;
    case 'volver-entrar': go('ajustes'); setTimeout(() => $('#loginForm')?.scrollIntoView({ block: 'center' }), 200); break;
    case 'intro': introSheet(); break;
    case 'ev-tab': localStorage.evTab = el.dataset.v; render(); break;
    case 'ev-fold': {
      const ev = eventOf(el.dataset.ev); if (!ev) break;
      const n = (ev.people || []).length, now = !evFolded(ev, id, n);
      (evFold[ev.id] ||= {})[id] = now;
      const blk = el.closest('.ev-block'); blk.querySelector('.ev-gifts').hidden = now; blk.querySelector('.ev-chev').textContent = now ? '▸' : '▾';
      break;
    }
    case 'ev-fold-all': { const ev = eventOf(id); if (!ev) break; evFold[id] = Object.fromEntries((ev.people || []).map(pid => [pid, el.dataset.v === '1'])); render(); break; }
    case 'people-sort': localStorage.peopleSort = el.dataset.v; render(); break;
    case 'bday-event': bdayEventForm(person(id)); break;
    case 'tip-close': localStorage.tipsDone = JSON.stringify([...new Set([...tipsDone(), id])]); render(); break;
    case 'tips-reset': localStorage.removeItem('tipsDone'); toast('Las ayudas volverán a salir en cada apartado', 3000); break;
    case 'set-pw': newPasswordForm(false); break;
    case 'forgot-pw': {
      const f = $('#loginForm'), email = f?.email.value.trim();
      if (!email) { toast('Escribe arriba tu correo y vuelve a pulsar.', 4000); f?.email.focus(); break; }
      if (!confirm(`¿Mandar a ${email} un correo para poner una contraseña nueva?`)) break;
      try { await db.recover(email, location.origin + '/?auth=recovery'); alert(`Hecho. Mira tu correo (${email}), también en «Spam», y pulsa el enlace: te llevará a poner la contraseña nueva.`); }
      catch (e) { toast(e.message, 6000); }
      break;
    }
    case 'login-google': {
      if (!db.isConfigured()) { toast('Faltan los datos del servidor', 3000); break; }
      if (NATIVE) {
        // Google no deja entrar dentro de la app: se hace en Chrome y vuelve con regalos://auth (.apk 2.0)
        const info = await nativeCall('ShareIn', 'appInfo').catch(() => null);
        if ((info?.versionCode || 0) < 11) { alert('Para entrar con Google desde la app, primero actualízala: Ajustes → «Guía y app» → Actualizar (o descarga la última).'); break; }
        openExternal(db.oauthUrl('google', 'regalos://auth'));
      } else location.href = db.oauthUrl('google', location.origin + '/?auth=1');
      break;
    }
    case 'apk-update': if (apkNewer()) await apkUpdate(); break;
    case 'news': newsSheet(true); break;
    case 'copy-web': try { await navigator.clipboard.writeText(location.origin + '/'); toast('Dirección copiada'); } catch { toast(location.origin, 5000); } break;
    case 'toggle-log': if (localStorage.showLog) localStorage.removeItem('showLog'); else localStorage.showLog = '1'; render(); break;
    case 'notice-open': await openNotice(id); break;
    case 'notice-amigo': closeSheet(); go('amigo', id); break;
    case 'open-guide': openExternal(GUIDE); break;
    case 'open-guide-short': openExternal(GUIDE_SHORT); break;
    case 'get-apk': openExternal(APK_URL); break;
    case 'invite-app': inviteApp(); break;
    case 'star': { const w = db.items.get(id), n = +el.dataset.n; await db.save({ ...w, stars: (+w.stars || 0) === n ? 0 : n }); break; }
    case 'gone-amigo-del': { const e = db.items.get(id); if (e && confirm(`¿Borrar «${e.name}»?`)) { await removeEvent(e); go('eventos'); toast('Evento borrado'); } break; }
    case 'open-person-wishes': go('persona', id); setTimeout(() => $('#wishes')?.scrollIntoView({ behavior: 'smooth' }), 80); break;
    case 'edit-mywish': { const w = db.items.get(id); isGot(w) ? gotForm(w) : myWishForm(w); break; }
    case 'wish-got': gotForm(db.items.get(id)); break;
    case 'view-mywish': otherWishView(db.items.get(id)); break;
    case 'share-list': shareMyList(); break;
    case 'pdf-list': await enviarListaPdf(id); break;
    case 'follow-list': followListForm(); break;
    case 'link-list': linkListForm(id); break;
    case 'wish-idea': wishToIdea(id); break;
    case 'wish-mark': askMark(db.items.get(id)); break;
    case 'wish-pause': await pauseWish(db.items.get(id), true); break;
    case 'wish-unpause': await pauseWish(db.items.get(id), false); break;
    case 'wish-unmark': if (await markWish(db.items.get(id), false)) toast('Vuelve a estar en la lista para todos'); break;
    case 'reset-list':
      if (!listInfo.mine) { toast('Todavía no has compartido tu lista: nadie ha podido quitar nada.', 3500); break; }
      if (!confirm('¿Actualizar tu lista para todos?\n\nQuienes la ven volverán a verla entera, tal y como la tienes ahora, aunque alguien hubiera quitado algo porque ya estaba cogido. Ojo: así podrían comprarte algo repetido.')) break;
      try { await db.rpc('reset_wishlist', {}); toast('Listo: todos ven tu lista tal y como la tienes', 3000); }
      catch (err) { toast('No se ha podido: ' + err.message, 4000); }
      break;
    case 'unfollow-list': {
      const l = listInfo.lists?.[id];
      if (!confirm(`¿Dejar de ver la lista de ${l?.owner_name || 'esta persona'}? Las ideas que ya pasaste a tus regalos se quedan.`)) break;
      try { await db.api(`wishlist_followers?list_id=eq.${id}&user_id=eq.${db.userId()}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
      catch (err) { toast('No se ha podido: ' + err.message, 4000); break; }
      const wl = wlinkOf(id); if (wl) await db.remove(wl.id);
      await refreshLists(); go('listas'); toast('Ya no ves esa lista');
      break;
    }
  }
});

document.addEventListener('change', async e => {
  if (e.target.dataset?.act === 'reimburse') {
    const g = db.items.get(e.target.dataset.id);
    await db.save({ ...g, reimbursed: e.target.checked });
    if (e.target.checked && !isMine(g)) ofrecerCobroCF(g);   // 🧑‍🎄 encargo recién pagado
  }
  if (e.target.id === 'importFile' && e.target.files[0]) {
    try { const n = await db.importJSON(await e.target.files[0].text()); toast(`${n} elementos recuperados`); }
    catch (err) { toast(err.message, 4000); }
  }
});

document.addEventListener('input', e => {
  if (e.target.id === 'search') { ui.search = e.target.value; renderGiftList(); }
});

$('#back').onclick = () => history.length > 1 ? history.back() : go('personas');
$('#syncDot').onclick = () => go('ajustes');
$('#bell').onclick = () => noticeSheet();
$('#fab').onclick = () => {
  if (ui.view === 'personas') personForm();
  else if (ui.view === 'persona') giftForm({}, { personId: ui.personId });
  // En «🎅 Amigo invisible», el + organiza un sorteo nuevo (versión 100)
  else if (ui.view === 'eventos' && localStorage.evTab === 'amigo') { if (!db.getSession()) toast('Para organizar un amigo invisible hay que entrar con tu cuenta (⚙️ Ajustes).', 4000); else amigoForm(); }
  else if (ui.view === 'eventos') eventForm();
  else if (ui.view === 'evento') giftForm({}, { eventId: ui.personId });
  else if (ui.view === 'listas' || ui.view === 'lista') myWishForm();
  else if (ui.view === 'cuentas') moneyForm({}, null, ui.cEvent || '');
  else giftForm({}, { personId: ui.fPerson.length === 1 ? ui.fPerson[0] : '', eventId: ui.fEvent.length === 1 && eventOf(ui.fEvent[0]) ? ui.fEvent[0] : '' });
};

// Volver a pintar cuando cambian los datos (sin estropear lo que se está escribiendo)
let rt;
db.onChange(() => {
  clearTimeout(rt);
  rt = setTimeout(() => {
    if (document.activeElement?.id === 'search') { renderGiftList(); renderSyncDot(); }
    else if (ui.view === 'ajustes' && document.activeElement?.closest?.('#loginForm')) renderSyncDot();
    else render();
  }, 30);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { db.scheduleSync(200); setTimeout(() => enrichWishes(), 3000); }
});
window.addEventListener('online', () => db.scheduleSync(200));
// Buscar persona: filtra la lista mientras se escribe, sin volver a dibujar (para no perder el teclado)
document.addEventListener('input', e => {
  if (e.target.id !== 'pSearch') return;
  ui.pSearch = e.target.value; const q = normText(e.target.value);
  let n = 0;
  document.querySelectorAll('[data-act="open-person"][data-name]').forEach(c => { const on = !q || c.dataset.name.includes(q); c.hidden = !on; if (on) n++; });
  const none = document.getElementById('pNone'); if (none) none.hidden = !!n;
});
// Botón ＋: al bajar por la lista se encoge a un círculo; al subir o volver arriba recupera el texto (versión 103)
let lastY = 0;
addEventListener('scroll', () => {
  const y = scrollY, f = document.getElementById('fab'); if (!f) return;
  if (y < 60 || y < lastY - 4) f.classList.remove('mini'); else if (y > lastY + 4) f.classList.add('mini');
  lastY = y;
}, { passive: true });
// ---------- 🔔 Notificaciones en el móvil (en preparación: .apk 2.9 + notificaciones.sql) ----------
// Solo en la app Android con el complemento PushNotifications. Al activarlas en Ajustes (localStorage.pushOn) se pide permiso,
// el móvil recibe su «dirección de avisos» (token de Firebase) y se guarda en Supabase (push_register). Al desactivarlas, se borra.
const PUSH = () => NATIVE && CAP.Plugins?.PushNotifications;
const pushOn = () => localStorage.pushOn === '1';
let pushReady = false;
async function pushSetup() {
  const P = PUSH(); if (!P || !db.getSession() || !pushOn()) return;
  if (!pushReady) {
    pushReady = true;
    P.addListener('registration', async t => {
      localStorage.pushToken = t.value;
      try { await db.rpc('push_register', { p_token: t.value, p_platform: 'android' }); diag('Notificaciones: móvil registrado'); }
      catch (e) { diag('Notificaciones: no se ha podido registrar (' + (e?.message || e) + ')'); }
    });
    P.addListener('registrationError', e => diag('Notificaciones: error al registrar ' + JSON.stringify(e)));
    // Al tocar una notificación: abrir donde toque (los avisos llevan data.view y data.id)
    P.addListener('pushNotificationActionPerformed', a => { const d = a?.notification?.data || {}; if (d.view === 'entrega') { const g = db.items.get(d.id); if (g && !g.deleted) giftForm(viewGift(g)); else { ui.fStatus = ['pedido']; ui.fEvent = ['all']; ui.fPerson = []; ui.fPlace = []; go('regalos'); } } else if (d.view) go(d.view, d.id || null); else noticeSheet(); });
  }
  let st = await P.checkPermissions();
  if (st.receive === 'prompt' || st.receive === 'prompt-with-rationale') st = await P.requestPermissions();
  if (st.receive !== 'granted') { localStorage.pushOn = '0'; toast('Sin permiso para notificaciones. Puedes darlo en los ajustes del móvil → Aplicaciones → Mi Regalario → Notificaciones.', 6000); if (ui.view === 'ajustes') render(); return; }
  await P.register();
}
async function pushOff() {
  const t = localStorage.pushToken;
  if (t) { try { await db.api('push_tokens?token=eq.' + encodeURIComponent(t), { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); } catch { } }
  try { await PUSH()?.unregister?.(); } catch { }
  localStorage.removeItem('pushToken');
}
const pushCard = () => `<h2>🔔 Notificaciones</h2>
  <div class="card">${!NATIVE ? '<p class="muted small" style="margin:0">Por ahora, las notificaciones con la app cerrada solo están en la app de Android. Aquí te avisa la campanita al abrirla.</p>'
    : !PUSH() ? '<p class="small" style="margin:0">Para recibir notificaciones aunque la app esté cerrada, actualiza la app (⬆️ Actualizar, más abajo).</p>'
    : !db.getSession() ? '<p class="muted small" style="margin:0">Para recibir notificaciones hay que entrar con tu cuenta.</p>'
    : `<label class="check" style="margin:0"><input type="checkbox" id="pushToggle" ${pushOn() ? 'checked' : ''}> <span>Avisarme en el móvil aunque la app esté cerrada</span></label>
      <p class="muted small" style="margin:6px 0 0">Cambios en las listas que sigues, en los regalos compartidos, en el amigo invisible, cumpleaños cercanos y las entregas o recogidas acordadas (el mismo día). Se configura en cada móvil.</p>`}</div>`;

// Plazo del aviso de cumpleaños (Ajustes)
document.addEventListener('change', e => {
  if (e.target.id === 'pushToggle') { localStorage.pushOn = e.target.checked ? '1' : '0'; if (e.target.checked) pushSetup(); else pushOff().then(() => toast('Notificaciones desactivadas en este móvil', 3000)); return; }
  if (e.target.id !== 'bdayLead') return;
  localStorage.bdayLead = e.target.value;
  toast(+e.target.value ? 'Hecho: te avisaré con ese tiempo' : 'No te avisaré de los cumpleaños', 3000);
  checkBirthdays();
});
setInterval(() => { if (document.visibilityState === 'visible') db.syncNow().then(migrateToEvents).then(refreshGroups).then(refreshLists).then(syncAmigoEvents).then(() => refreshAmigo()).then(() => enrichWishes()).then(checkBirthdays).then(checkEntregas).then(() => mirarAlexa()); }, 60000);

// ---------- App Android sin internet ----------
// Con internet, se guarda una copia de la web (y del «puente» con el móvil que la app añade a la página) en el almacén
// 'regalos-offline'. Sin internet, la app Android abre su pantalla de error (android-app/www/index.html, el «arrancador»),
// que está en la misma dirección y arranca esta copia. Desde el arrancador (/index.html) no se vuelve a guardar.
async function saveOfflineCopy() {
  if (!NATIVE || !navigator.onLine || !('caches' in window) || /index\.html$/.test(location.pathname)) return;
  try {
    const bridge = [...document.scripts].find(s => !s.src && /androidBridge|Capacitor/.test(s.textContent))?.textContent || '';
    const files = ['/', '/app.js', '/db.js', '/config.js', '/styles.css', '/icons/icon-192.png'];
    const got = await Promise.all(files.map(f => fetch(f, { cache: 'no-store' }).then(r => r.ok ? r : null).catch(() => null)));
    if (got.some(r => !r)) return diag('Copia sin conexión: no se ha podido descargar todo');
    const c = await caches.open('regalos-offline');
    await Promise.all(files.map((f, i) => c.put(f, got[i])));
    await c.put('/__bridge.js', new Response(bridge, { headers: { 'Content-Type': 'text/javascript' } }));
    diag(`Copia sin conexión guardada${bridge ? ' (con puente)' : ''}`);
  } catch (e) { diag('Copia sin conexión: ' + (e?.message || e)); }
}

// ---------- Arranque ----------
(async () => {
  if ('serviceWorker' in navigator) {
    // En la app Android no sirve (la app pide la página por su cuenta): allí se usa saveOfflineCopy + el arrancador del .apk
    if (NATIVE) navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => { });
    else navigator.serviceWorker.register('sw.js').catch(() => { });
  }
  diag('App abierta' + (NATIVE ? ' (Android)' : '') + (location.search ? ' ' + location.search : ''));
  lock(); // si el bloqueo está activado, se pide nada más abrir
  await db.loadAll();
  await handleAuthReturn();
  history.replaceState({ view: 'personas' }, '');
  render();
  db.syncNow().then(migrateToEvents).then(refreshGroups).then(refreshLists).then(syncAmigoEvents).then(() => enrichWishes()).then(checkBirthdays).then(() => pushSetup().catch(() => {})).then(() => mirarAlexa());
  setTimeout(saveOfflineCopy, 8000);
  // Primera vez: primeros pasos y, si no hay cuenta, la bienvenida para crearla
  if (!localStorage.introSeen && !localStorage.welcomed && !db.items.size && !location.search) whenUnlocked(() => setTimeout(() => { if (!sheet.open) introSheet(() => { if (!db.getSession() && !localStorage.welcomed) welcomeSheet(); }); }, 600));
  else if (!db.getSession() && !localStorage.welcomed && !db.items.size && !location.search) whenUnlocked(() => setTimeout(() => { if (!sheet.open && !db.getSession()) welcomeSheet(); }, 600));
  setTimeout(checkApkUpdate, 4000);
  if (localStorage.welcomed || db.items.size || db.getSession()) checkNews(); else localStorage.newsSeen = WEB_V;
  whenUnlocked(() => setTimeout(bdayParty, 1800));
  whenUnlocked(() => setTimeout(() => { checkEntregas(); checkConfirmar(); entregaGrande(); }, 2600));
  handleCodeLink(); handleRegaloLink(); handleCfLink();
  if (NATIVE) {
    try { await CAP.Plugins.ShareIn.addListener('shareReceived', handleNativeShare); }
    catch (e) { diag('ShareIn: ' + (e?.message || e)); }
  } else whenUnlocked(handleShared);
})();

// ---------- 🛒 Con Mi Cuentario (versión 111): se pasan los regalos y los gastos compartiendo un texto ----------
// Las dos apps son independientes. Mantener pulsado un regalo comprado o pedido → menú «Compartir» del móvil → Mi Cuentario
// (le llega https://micuentario.web.app/?gasto=<datos>). Al revés, Mi Cuentario manda https://miregalario.web.app/?regalo=<datos>.
const cfEnc = o => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const cfDec = s => JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/')))));
const cfLimpio = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

async function shareText(t) {
  const P = NATIVE && CAP.Plugins?.Compartir;
  if (P) { try { await P.texto({ text: t }); } catch { toast('No se ha podido compartir'); } return; }
  if (navigator.share) { navigator.share({ text: t }).catch(() => { }); return; }
  try { await navigator.clipboard.writeText(t); toast('Copiado: pégalo donde quieras', 3000); }
  catch { window.open('https://wa.me/?text=' + encodeURIComponent(t), '_blank'); }
}
function shareGiftToCuentas(g) {
  const p = Math.round(myCost(g) * 100) / 100, para = forNames(g);
  const d = { id: 'mr:' + g.id, c: g.title || 'Regalo', p, f: todayISO(), para };
  // 🧑‍🎄 Encargo (16 dic 2026): lo compré de parte de otra persona → en Mi Cuentario, «me lo tiene que pagar» (debe = su nombre)
  if (!g.groupId && !isMine(g)) { d.debe = giverName(g);
    return shareText(`🎁 ${d.c}${para ? ' para ' + para : ''}${p ? ' · ' + eur(p) : ''} · de parte de ${d.debe}
💸 Apuntar en Mi Cuentario que me lo debe ${d.debe}: https://micuentario.web.app/?gasto=${cfEnc(d)}`); }
  shareText(`🎁 ${d.c}${para ? ' para ' + para : ''}${p ? ' · ' + eur(p) : ''}
🛒 Apuntarlo como gasto en Mi Cuentario: https://micuentario.web.app/?gasto=${cfEnc(d)}`);
}

// Llega un gasto de Mi Cuentario → «Nuevo regalo» relleno (ya comprado: «En casa»); se elige para quién y se guarda
function regaloDesdeCuentas(d) {
  const pid = d.para ? (people().find(p => cfLimpio(p.name) === cfLimpio(d.para))?.id || '') : '';
  const rec = JSON.parse(localStorage.cfRecibidos || '{}'), ya = d.id && rec[d.id];
  if (d.id) { rec[d.id] = todayISO(); localStorage.cfRecibidos = JSON.stringify(rec); }
  giftForm({}, { personId: pid, title: String(d.c || '').slice(0, 90), price: d.p > 0 ? d.p : null, status: 'casa',
    notes: `Apuntado en Mi Cuentario${d.f ? ' el ' + fmtDate(d.f) : ''}${d.p > 0 ? ' (' + eur(d.p) + ')' : ''}.` });
  sheet.querySelector('form')?.insertAdjacentHTML('afterbegin', `<p class="card small" style="margin:0 0 12px">🛒 De Mi Cuentario: <b>${esc(d.c || '')}</b>${d.p > 0 ? ' · ' + eur(d.p) : ''}<br>
    ${ya ? `⚠️ <b>Esto ya te llegó</b> el ${fmtDate(ya)}: mira si ya lo guardaste para que no salga repetido.<br>` : ''}${pid ? '' : '<b>Elige para quién es</b> y, si quieres, el evento. '}Revisa y pulsa Guardar.</p>`);
}
function handleRegaloLink() {
  const r = new URLSearchParams(location.search).get('regalo'); if (!r) return;
  history.replaceState(history.state, '', location.pathname);
  whenUnlocked(() => setTimeout(() => { try { regaloDesdeCuentas(cfDec(r)); } catch { toast('No he entendido el enlace'); } }, 500));
}

// Mantener pulsado (medio segundo) un regalo comprado o pedido → compartir. El toque normal sigue abriéndolo.
{
  let tm = null, x0 = 0, y0 = 0, hecho = false;
  const parar = () => { clearTimeout(tm); tm = null; };
  document.addEventListener('pointerdown', e => {
    const el = e.target.closest?.('[data-share]'); if (!el) return;
    x0 = e.clientX; y0 = e.clientY; hecho = false; parar();
    tm = setTimeout(() => { const g = db.items.get(el.dataset.share); if (!g) return; hecho = true; navigator.vibrate?.(30); shareGiftToCuentas(viewGift(g)); }, 550);
  });
  document.addEventListener('pointermove', e => { if (tm && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) parar(); });
  ['pointerup', 'pointercancel', 'scroll'].forEach(n => document.addEventListener(n, parar, true));
  document.addEventListener('click', e => { if (hecho) { hecho = false; e.stopPropagation(); e.preventDefault(); } }, true);
  document.addEventListener('contextmenu', e => { if (e.target.closest?.('[data-share]')) e.preventDefault(); });
}

// ---------- 🗣 Alexa (copiado de Mi Cuentario; alexa.sql + alexa-supabase.ts + alexa/modelo.json) ----------
// Se enlaza en ⚙️ Ajustes con un código de 4 cifras. Lo que se dice a Alexa («apunta un pañuelo para mi hermana») llega a
// alexa_frases y sale en Personas: «🗣 Desde Alexa… Revisar» → «Nuevo regalo» relleno (alexaEntender). Al guardarlo se quita.
// Para las preguntas («¿qué me falta por comprar?») la app sube un resumen (alexa_resumen) SIN decir qué regalo es.
let frasesAlexa = [];
const nombreVoz = s => String(s || '').replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim();   // sin emojis (Alexa los leería)
async function mirarAlexa() {
  if (!db.getSession()) return;
  let l; try { l = await db.rpc('alexa_mias', {}) || []; } catch { return; }   // aún sin alexa.sql: no hace nada
  const antes = frasesAlexa.map(x => x.id).join();
  frasesAlexa = l;
  try { await subirResumenAlexa(); } catch (e) { console.warn('alexa resumen', e); }
  if (l.map(x => x.id).join() !== antes && ui.view === 'personas' && !sheet.open) render();
}
function resumenAlexa() {
  const gs = gifts(), hoy = new Date(todayISO() + 'T12:00');
  const ev = activeEvents().filter(e => (e.people || []).some(person)).slice(0, 8).map(e => {
    const s = eventStats(e), pids = (e.people || []).filter(person);
    const falta = pids.filter(pid => !gs.some(g => g.eventId === e.id && isFor(g, pid) && bought(g)))
      .map(pid => ({ n: nombreVoz(person(pid).name), ...(gs.some(g => g.eventId === e.id && isFor(g, pid) && isIdea(g)) ? { i: 1 } : {}) }));
    return { n: nombreVoz(e.name), f: e.date || '', d: e.date ? Math.round((new Date(e.date + 'T12:00') - hoy) / 864e5) : null,
      sp: Math.round(s.spent * 100) / 100, b: s.budget || 0, bm: s.budgetMin || 0, falta };
  });
  const cu = people().map(p => ({ p, b: nextBday(p) })).filter(x => x.b).sort((a, b) => a.b.days - b.b.days)
    .map(({ p, b }) => ({ n: nombreVoz(p.name), d: b.days, f: b.iso, ...(b.age ? { e: b.age } : {}) }));
  return { ev, cu };
}
async function subirResumenAlexa() {
  const r = JSON.stringify(resumenAlexa()), k = 'mr-alexa-res', u = db.userId(), ant = JSON.parse(localStorage.getItem(k) || '{}');
  if (ant.u === u && ant.d === todayISO() && (ant.r === r || (ant.no && Date.now() - ant.no < 600000))) return;
  const ok = await db.rpc('alexa_guardar_resumen', { datos: JSON.parse(r) });
  localStorage.setItem(k, JSON.stringify(ok ? { u, r, d: todayISO() } : { u, no: Date.now(), d: todayISO() }));
}
async function alexaHecha(id) {
  frasesAlexa = frasesAlexa.filter(x => String(x.id) !== String(id));
  try { await db.rpc('alexa_hecha', { id: Number(id) }); } catch (e) { console.warn('alexa', e); }
  if (!sheet.open) render();
}
const alexaCard = () => !frasesAlexa.length ? '' : `<div class="card" style="border:2px solid var(--gold);background:#fffbea"><b>🗣 Desde Alexa</b>
  <div class="muted small" style="margin-bottom:6px">Revisa lo que le dijiste y guárdalo (o bórralo si no vale).</div>
  ${frasesAlexa.map(x => `<div class="row" style="gap:8px;align-items:center;margin-top:6px"><div style="flex:1;min-width:0">«${esc(x.texto)}»<div class="muted small">${fmtDate(String(x.fecha).slice(0, 10))}</div></div>
    <button type="button" class="btn small" data-alexa-rev="${x.id}">Revisar</button><button type="button" class="btn secondary small" data-alexa-del="${x.id}" title="Borrar">✕</button></div>`).join('')}</div>`;

// Entender la frase: «unos auriculares de 40 euros para Katy para Navidad» → { title, personId, price, eventId }
const ALEXA_NUMS = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14,
  quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, veintiuno: 21, veintiun: 21, veintidos: 22, veintitres: 23, veinticuatro: 24,
  veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80,
  noventa: 90, cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800,
  novecientos: 900, mil: 1000 };
const plano = s => String(s || '').toLowerCase().replace(/[áàä]/g, 'a').replace(/[éèë]/g, 'e').replace(/[íìï]/g, 'i').replace(/[óòö]/g, 'o').replace(/[úùü]/g, 'u');   // misma longitud
const palabrasNum = w => { let n = 0; for (const x of w.split(/\s+/)) { if (x === 'y') continue; if (x === 'mil') n = (n || 1) * 1000; else n += ALEXA_NUMS[x] || 0; } return n; };
function alexaEntender(texto) {
  let t = String(texto || '').trim().replace(/^(?:que|apunta(?:me)?|anota|una idea(?: de)?|idea(?: de)?|quiero regalar|regalar)\s+/i, '');
  const out = { personId: '', eventId: '', price: null };
  const quitar = (i, len) => { t = (t.slice(0, i) + ' ' + t.slice(i + len)).replace(/\s+/g, ' ').trim(); };
  // Precio: «de 40 euros», «que cuesta cuarenta euros», «40€», «12 con 50 euros»
  const W = Object.keys(ALEXA_NUMS).sort((a, b) => b.length - a.length).join('|');
  const NUMRE = `(\\d+(?:[.,]\\d{1,2})?|(?:(?:${W})(?:\\s+(?:y\\s+)?(?:${W}))*))`;
  const re = new RegExp(`(?:\\s|^)(?:(?:de|por|que cuesta|cuesta|que vale|vale|sobre|unos|a)\\s+)?${NUMRE}(?:\\s+con\\s+(\\d{1,2}|${W}))?\\s*(?:euros?|€|pavos)(?:\\s+con\\s+(\\d{1,2}|${W}))?(?=\\s|$|[.,])`, 'i');
  const m = plano(t).match(re);
  if (m) {
    const v = x => /\d/.test(x) ? num(x) : palabrasNum(x);
    const c = m[2] || m[3];
    out.price = Math.round((v(m[1]) + (c ? v(c) / 100 : 0)) * 100) / 100 || null;
    quitar(m.index, m[0].length);
  }
  // Para quién: el nombre de una persona (gana el más largo); se quita «para Katy»
  const ps = people().map(p => ({ p, n: plano(nombreVoz(p.name)) })).filter(x => x.n);
  let best = null;
  for (const x of ps) {
    const cands = [x.n, ...(x.n.split(' ').length > 1 && x.n.split(' ')[0].length > 2 && ps.filter(y => y.n.split(' ')[0] === x.n.split(' ')[0]).length === 1 ? [x.n.split(' ')[0]] : [])];
    for (const c of cands) {
      const r = new RegExp(`(?:^|\\s)((?:para|a|de)\\s+(?:mi\\s+|la\\s+|el\\s+)?)?${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$|[.,])`).exec(plano(t));
      if (r && (!best || c.length > best.len)) best = { id: x.p.id, i: r.index, len: r[0].length, c: c.length };
    }
  }
  if (best) { out.personId = best.id; quitar(best.i, best.len); }
  // Evento: su nombre («para Navidad», «para los Reyes») o «para su cumpleaños» (el de esa persona)
  const evs = activeEvents().map(e => ({ e, n: plano(nombreVoz(e.name)) })).filter(x => x.n).sort((a, b) => b.n.length - a.n.length);
  for (const x of evs) {
    const r = new RegExp(`(?:^|\\s)(?:(?:para|en|por)\\s+(?:el\\s+|la\\s+|los\\s+|las\\s+)?)?${x.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$|[.,])`).exec(plano(t));
    if (r) { out.eventId = x.e.id; quitar(r.index, r[0].length); break; }
  }
  if (!out.eventId) {
    const r = /(?:^|\s)(?:para|por|en)\s+(?:su|el)\s+(?:cumplea[nñ]os|cumple)(?=\s|$|[.,])/.exec(plano(t));
    if (r) {
      const e = activeEvents().find(e => e.date && (out.personId ? inEvent(e, out.personId) : true) && (e.bdayOf ? (!out.personId || e.bdayOf === out.personId) : /cumple/i.test(e.name || '') || e.icon === '🎂'));
      if (e) { out.eventId = e.id; quitar(r.index, r[0].length); }
    }
  }
  let title = t.replace(/(?:^|\s)(?:para|de|por|y|a)\s*$/i, '').replace(/^(?:un|una|unos|unas)\s+/i, '').trim();
  out.title = (title.charAt(0).toUpperCase() + title.slice(1)).slice(0, 90);
  return out;
}
function alexaRevisar(id) {
  const x = frasesAlexa.find(y => String(y.id) === String(id)); if (!x) return;
  const r = alexaEntender(x.texto), dia = String(x.fecha).slice(0, 10);
  giftForm({}, { personId: r.personId, title: r.title, price: r.price, ...(r.eventId ? { eventId: r.eventId } : {}), status: 'idea',
    notes: `Dicho a Alexa el ${fmtDate(dia)}: «${x.texto}»` }, { onSaved: () => alexaHecha(x.id) });
  sheet.querySelector('form')?.insertAdjacentHTML('afterbegin', `<p class="card small" style="margin:0 0 12px">🗣 Le dijiste a Alexa: <b>«${esc(x.texto)}»</b><br>
    ${r.personId ? '' : '<b>Elige para quién es</b> y, si quieres, el evento. '}Revisa y pulsa Guardar.</p>`);
}

// ⚙️ Ajustes → 🗣 Alexa
const alexaAjustes = () => `<h2>🗣 Alexa</h2>
  <div class="card">${!db.getSession() ? '<p class="muted small" style="margin:0">Para usar Alexa hay que entrar con tu cuenta.</p>'
    : `<p class="small" style="margin:0 0 8px">Apunta ideas de regalo hablando con Alexa y pregúntale qué te falta por comprar.</p>
      <div class="btn-row" style="margin:0"><button type="button" class="btn" data-alexa-link>🗣 Alexa</button></div>
      <p class="muted small" style="margin:8px 0 0">🧪 En pruebas: solo funciona con las cuentas de Amazon que Anuska ha invitado. <button type="button" class="link" data-acceso="alexa">✉️ Pedir acceso</button></p>`}</div>`;
const FRASES_ALEXA = `<p class="small">✍️ Para apuntar, en dos pasos: <b>«Alexa, abre Mi Regalario»</b> y, cuando te conteste, <b>«Apunta un pañuelo para mi hermana»</b> (o «apunta unos auriculares de 40 euros para Katy para Navidad»). Te sale en <b>Personas</b> para revisarlo antes de guardarlo.</p>
  <p class="small">❓ Para preguntar: <b>«Alexa, abre Mi Regalario»</b> y luego <b>«¿Qué me falta por comprar?»</b>, «¿Cuánto llevo gastado en Navidad?», «¿Cuál es el próximo cumpleaños?» o «¿Cuándo es el cumpleaños de Katy?». Nunca dice qué regalo es (lo oye quien esté cerca).</p>`;
async function alexaVentana(nuevo = false) {
  openSheet({ title: '🗣 Alexa', body: '<p class="muted" style="text-align:center">Un momento…</p>', cancelLabel: 'Cerrar' });
  let n = 0; try { n = await db.rpc('alexa_estado', {}); } catch (e) { $('#sheetForm').innerHTML = `<p>⚠️ Alexa todavía no está preparada en el servidor (${esc(e.message)}).</p>`; return; }
  if (!nombreVoz(localStorage.myName)) { const m = prompt('¿Cómo te llamas? (Alexa te llamará así)', ''); if (nombreVoz(m)) localStorage.myName = m.trim(); }
  const nombre = nombreVoz(localStorage.myName) || 'Yo';
  if (n && !nuevo) {
    $('#sheetForm').innerHTML = `<p class="card small" style="margin:0 0 12px">✔ Ya tienes Alexa enlazada${n > 1 ? ` (en ${n} sitios)` : ''}.</p>${FRASES_ALEXA}
      <p class="small">👨‍👩‍👧 Si usáis la misma Alexa varias personas, di <b>«soy ${esc(nombre)} y…»</b> (o Alexa te lo preguntará).</p>
      <div class="btn-row"><button type="button" class="btn secondary" data-alexa-new>🔄 Volver a enlazar</button><button type="button" class="btn danger" data-alexa-off>Dejar de usar Alexa</button></div>`;
    return;
  }
  let cod; try { cod = await db.rpc('alexa_codigo', { nombre }); } catch (e) { $('#sheetForm').innerHTML = `<p>⚠️ No he podido sacar el código: ${esc(e.message)}</p>`; return; }
  localStorage.removeItem('mr-alexa-res');   // en cuanto se enlace, la próxima sincronización sube el resumen
  $('#sheetForm').innerHTML = `${n ? '<p class="card small" style="margin:0 0 12px">✔ Ya tienes Alexa enlazada. Usa este código solo para enlazar otra (otra casa u otro Amazon) o si ha dejado de funcionar.</p>' : ''}
    <p style="text-align:center;margin:0">Tu código (vale 10 minutos):</p>
    <div style="font-size:2.2rem;font-weight:700;letter-spacing:10px;text-align:center;margin:6px 0 12px">${esc(String(cod))}</div>
    <ol class="small" style="padding-left:20px"><li>Di: <b>«Alexa, abre Mi Regalario»</b>.</li><li>Cuando te conteste, di: <b>«Mi código es ${esc(String(cod))}»</b>.</li><li>¡Listo!</li></ol>
    ${FRASES_ALEXA}
    <p class="small">👨‍👩‍👧 ¿Usáis la misma Alexa varias personas? Cada una enlaza su cuenta con su código. Al hablar, di <b>«soy ${esc(nombre)} y…»</b> (o Alexa te lo preguntará). Si Alexa reconoce tu voz, la próxima vez lo sabrá sola.</p>
    <p class="muted small">Si Alexa dice que no conoce Mi Regalario, acepta antes la invitación de Amazon que te llegó por correo.</p>
    ${n ? '<div class="btn-row"><button type="button" class="btn danger" data-alexa-off>Dejar de usar Alexa</button></div>' : ''}`;
}
document.addEventListener('click', async e => {
  const t = e.target.closest?.('[data-alexa-rev],[data-alexa-del],[data-alexa-link],[data-alexa-new],[data-alexa-off]'); if (!t) return;
  e.preventDefault();
  if (t.dataset.alexaRev) alexaRevisar(t.dataset.alexaRev);
  else if (t.dataset.alexaDel) { if (confirm('¿Borrar esto que dijiste a Alexa sin apuntarlo?')) alexaHecha(t.dataset.alexaDel); }
  else if (t.hasAttribute('data-alexa-link')) alexaVentana();
  else if (t.hasAttribute('data-alexa-new')) alexaVentana(true);
  else if (t.hasAttribute('data-alexa-off')) {
    if (!confirm('¿Dejar de usar Alexa? Tendrás que enlazarla otra vez con un código si quieres volver a usarla.')) return;
    try { await db.rpc('alexa_desenlazar', {}); localStorage.removeItem('mr-alexa-res'); closeSheet(); toast('Alexa desenlazada'); } catch (err) { toast(err.message, 3500); }
  }
});

// ---------- 💸 Pagos en los regalos a medias + 🎁 puente con Mi Cuentario (versión 113) ----------
// Pagos: { kind:'gpay', groupId, from, to, amount, date, note, origen?, enCF? } (from/to = user_id o 'guest:…'); se ven en todo el grupo y cuentan en los saldos.
// Puente: las dos apps llevan sus cuentas completas; esto solo evita escribir lo mismo dos veces. Nada se guarda sin revisarlo.
//   · Regalo compartido comprado o pago → «Repartirlo también en Mi Cuentario» → https://micuentario.web.app/?mr=<datos>
//   · Mi Cuentario manda https://miregalario.web.app/?cf=<datos> (gasto de un grupo con categoría Regalos, o un pago)
// Datos: { v:1, id:'mr:…'|'mrp:…'|'cfg:…', t:'gasto'|'pago', g, gn, c, p, f, pag:{n, yo?}, partes:[{n, yo?, pc}], de:{n, yo?}, a:{n, yo?} }
// origen = id de Mi Cuentario (vino de allí o se unió con «Sí, es este»); enCF = fecha en que se pasó allí.
const payName = (gid, u) => u === db.userId() ? 'Yo' : (members(gid).find(m => m.user_id === u)?.name || 'otra persona');
// Quién pagó un regalo compartido: una persona, o «💰 Del bote» (entonces payer = quien lo guarda)
function payerYBote(status, sel, g, gid) {
  if (status === 'idea') return { payer: null, bote: null };
  const b = String(sel || '').startsWith('bote:') ? db.items.get(sel.slice(5)) : null;
  if (b && !b.deleted) return { payer: holderEn(b, gid) || g.payer || db.userId(), bote: b.id };
  return { payer: sel || g.payer || db.userId(), bote: null };
}
function boteSection(gid) {
  const bs = botesDe(gid);
  if (!bs.length) return `<h2>💰 Bote</h2><div class="card"><p class="muted small" style="margin-top:0">¿Habéis dado dinero por adelantado a alguien para que compre los regalos? Apúntalo como bote: los regalos que pague con él no crean deudas entre vosotros y verás lo que queda.</p>
      <div class="btn-row"><button type="button" class="btn secondary small" data-bote-new>＋ Crear un bote</button></div></div>`;
  return `<h2>💰 Bote</h2>` + bs.map(b => {
    const c = boteCuentas(b), otros = [b.groupId, ...(b.otros || [])].filter(x => x !== gid && groupInfo[x]).map(x => groupInfo[x].person_name + (groupInfo[x].event_name ? ' · ' + groupInfo[x].event_name : ''));
    return `<div class="card bote">
      <div class="row" style="align-items:center;gap:6px"><b class="grow">💰 ${esc(b.name)}</b><button type="button" class="chip" data-bote-edit="${b.id}">✏️ Cambiar</button></div>
      <div class="muted small">Lo guarda ${esc(memberName(b.groupId, b.holder))}${otros.length ? ` · también para: ${esc(otros.join(', '))}` : ''}</div>
      <div class="money-line"><span>Puesto entre todos</span><b>${eur(c.puesto)}</b></div>
      <div class="money-line"><span>Gastado (${c.gs.length} ${c.gs.length === 1 ? 'regalo' : 'regalos'})</span><b>${eur(c.gastado)}</b></div>
      <div class="money-line"><span>${c.queda < 0 ? 'Falta (se ha gastado más de lo puesto)' : b.repartido ? 'Sobró (ya repartido)' : 'Queda'}</span><b style="color:${c.queda >= 0 ? 'var(--green-2)' : 'var(--red)'}">${eur(Math.abs(c.queda))}</b></div>
      ${c.per.length ? `<details class="bote-per"><summary class="small">Lo de cada uno</summary>${c.per.map(x => { const q = Math.round((x.puso - x.parte) * 100) / 100;
        return `<div class="money-line small"><span>${esc(x.name)}</span><span>puso ${eur(x.puso)} · su parte ${eur(x.parte)} · ${q >= 0 ? `<b style="color:var(--green-2)">le quedan ${eur(q)}</b>` : `<b style="color:var(--red)">le falta poner ${eur(-q)}</b>`}</span></div>`; }).join('')}</details>` : ''}
      ${b.repartido ? `<p class="small" style="margin:6px 0 0">✔ Lo que sobraba se repartió el ${fmtDate(b.repartido)}.</p>`
        : c.queda > 0.01 && c.gs.length ? `<div class="btn-row"><button type="button" class="btn secondary small" data-bote-rep="${b.id}">✔ Ya se ha repartido lo que sobraba</button></div>` : ''}
    </div>`; }).join('') + `<div class="btn-row"><button type="button" class="link small" data-bote-new>＋ Otro bote</button></div>`;
}
function bindBotes(f, gid) {
  f.querySelectorAll('[data-bote-new]').forEach(x => x.onclick = () => boteForm(gid));
  f.querySelectorAll('[data-bote-edit]').forEach(x => x.onclick = () => boteForm(gid, db.items.get(x.dataset.boteEdit)));
  f.querySelectorAll('[data-bote-rep]').forEach(x => x.onclick = async () => {
    const b = db.items.get(x.dataset.boteRep), c = boteCuentas(b);
    if (!confirm(`¿Ya os ha repartido ${memberName(b.groupId, b.holder)} lo que sobraba (${eur(c.queda)})?\n\nEl bote quedará cerrado: ya no saldrá para pagar regalos nuevos.`)) return;
    await db.save({ ...b, repartido: todayISO() }); toast('✔ Bote cerrado'); showGroup(gid);
  });
}
// Crear o cambiar un bote: nombre, quién lo guarda, para qué otros grupos, lo que pone cada uno y qué regalos se pagaron con él
function boteForm(gid, b = null) {
  const bg = b ? b.groupId : gid, ms = members(bg), me = db.userId();
  const otrosG = Object.keys(groupInfo).filter(x => x !== bg);
  const ap = u => num((b?.aportes || []).find(a => a.u === u)?.amount) || '';
  const holder0 = b?.holder || (ms.find(m => m.user_id !== me) || ms[0])?.user_id;
  // Regalos que se pueden pagar con el bote: comprados, de este grupo o de los otros marcados, que pagó quien lo guarda
  const candidatos = h => { const n = normName(memberName(bg, h));
    return gifts().filter(g => g.groupId && (g.groupId === bg || otrosG.includes(g.groupId)) && bought(g) && !g.deleted && (g.bote === b?.id && b
      || (!boteOf(g) && (g.payer === h || normName(memberName(g.groupId, g.payer)) === n)))); };
  const gLabel = x => groupInfo[x] ? groupInfo[x].person_name + (groupInfo[x].event_name ? ' · ' + groupInfo[x].event_name : '') : '¿?';
  const lista = h => candidatos(h).map(g => `<label class="check" data-gg="${g.groupId}"><input type="checkbox" name="bg" value="${g.id}" ${g.bote && g.bote === b?.id ? 'checked' : ''}> ${esc(g.title)} · ${eur(num(g.price))} <span class="muted small">(${esc(gLabel(g.groupId))})</span></label>`).join('')
    || '<p class="muted small" style="margin:0">No hay regalos comprados que haya pagado esa persona.</p>';
  openSheet({
    title: b ? '💰 Cambiar el bote' : '💰 Bote nuevo',
    body: `<p class="muted small" style="margin-top:0">Dinero que dais por adelantado a alguien para que compre los regalos. Los regalos que pague con él no crean deudas entre vosotros.</p>
      <label class="field"><span>Nombre</span><input name="name" value="${esc(b?.name || 'Dinero para los regalos')}" maxlength="60"></label>
      <label class="field"><span>¿Quién guarda el dinero?</span><select name="holder">${ms.map(m => `<option value="${esc(m.user_id)}" ${m.user_id === holder0 ? 'selected' : ''}>${esc(m.user_id === me ? m.name + ' (yo)' : m.name + guestTag(m))}</option>`).join('')}</select></label>
      ${otrosG.length ? `<div class="field"><span>¿Sirve también para los regalos de otro grupo? (por ejemplo, los de Mamá)</span>
        ${otrosG.map(x => `<label class="check"><input type="checkbox" name="otros" value="${x}" ${(b?.otros || []).includes(x) ? 'checked' : ''}> ${esc(gLabel(x))}</label>`).join('')}</div>` : ''}
      <div class="field"><span>¿Cuánto ha puesto cada uno? (€)</span>
        ${ms.map(m => `<div class="row" style="gap:8px;align-items:center;margin:4px 0"><span class="grow small">${esc(m.user_id === me ? m.name + ' (yo)' : m.name)}</span><input name="ap_${esc(m.user_id)}" inputmode="decimal" value="${ap(m.user_id) ? String(ap(m.user_id)).replace('.', ',') : ''}" placeholder="0,00" style="width:110px"></div>`).join('')}</div>
      <div class="field"><span>🎁 ¿Qué regalos se han pagado con el bote?</span><div id="boteGifts">${lista(holder0)}</div></div>
      ${b ? '<div class="btn-row"><button type="button" class="btn danger small" id="boteDel">🗑 Borrar el bote</button></div>' : ''}`,
    onOpen: form => {
      const filtra = () => { const sel = [bg, ...[...form.querySelectorAll('[name="otros"]:checked')].map(x => x.value)];
        form.querySelectorAll('#boteGifts [data-gg]').forEach(l => { l.hidden = !sel.includes(l.dataset.gg); }); };
      form.holder.addEventListener('change', () => { form.querySelector('#boteGifts').innerHTML = lista(form.holder.value); filtra(); });
      form.querySelectorAll('[name="otros"]').forEach(x => x.addEventListener('change', filtra));
      filtra();
      form.querySelector('#boteDel')?.addEventListener('click', async () => {
        const c = boteCuentas(b);
        if (!confirm(`¿Borrar el bote «${b.name}»?${c.gs.length ? `\n\nSus ${c.gs.length} regalos pasarán a estar pagados por ${memberName(b.groupId, b.holder)}, y volverán las deudas con ella.` : ''}`)) return;
        for (const g of c.gs) { const x = db.items.get(g.id); if (x) await db.save({ ...x, bote: null }); }
        await db.remove(b.id); toast('Bote borrado'); showGroup(gid);
      });
    },
    onSave: async fd => {
      const name = String(fd.get('name') || '').trim(); if (!name) throw new Error('Ponle un nombre al bote.');
      const holder = fd.get('holder'), otros = fd.getAll('otros');
      const aportes = ms.map(m => ({ u: m.user_id, amount: Math.round(num(String(fd.get('ap_' + m.user_id) || '').replace(',', '.')) * 100) / 100 })).filter(a => a.amount > 0);
      const nb = await db.save({ ...(b || {}), kind: 'bote', groupId: bg, name, holder, otros, aportes, repartido: b?.repartido || null });
      const sel = new Set(fd.getAll('bg')), grupos = [bg, ...otros];
      for (const g of db.list('gift').filter(g => g.groupId && grupos.includes(g.groupId))) {
        const quiere = sel.has(g.id), tiene = g.bote === nb.id;
        if (quiere && !tiene) await db.save({ ...g, bote: nb.id, payer: holderEn(nb, g.groupId) || g.payer });
        else if (!quiere && tiene) await db.save({ ...g, bote: null });
      }
      toast(b ? 'Bote guardado 💰' : 'Bote creado 💰'); showGroup(gid); return false;
    },
  });
}
function paysSection(gid) {
  const pays = db.list('gpay').filter(p => p.groupId === gid).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const cfMark = p => p.origen ? '<span class="chip" title="Está también en Mi Cuentario">✔ Mi Cuentario</span>'
    : `<button type="button" class="chip" data-paycf="${p.id}" title="Apuntarlo también en Mi Cuentario">📤${p.enCF ? '✔' : ''}</button>`;
  return `<h2>💸 Pagos entre vosotros</h2><div class="card">
    ${pays.some(pagoDeBote) ? '<p class="muted small" style="margin:0 0 6px">💰 Los pagos de regalos que luego se pasaron al bote ya no cuentan: esos regalos se pagaron con el bote. Puedes dejarlos o borrarlos.</p>' : ''}
    ${pays.map(p => `<div class="money-line${pagoDeBote(p) ? ' pago-bote' : ''}" style="gap:8px"><span class="grow clickable" data-pay="${p.id}">${pagoDeBote(p) ? '<span class="chip" title="Ese regalo se pagó con el bote: este pago no cuenta">💰 no cuenta</span> ' : ''}${esc(payName(gid, p.from))} → ${esc(payName(gid, p.to))} <span class="muted small">· ${fmtDate(p.date)}${p.giftId && db.items.get(p.giftId) && !db.items.get(p.giftId).deleted ? ' · 🎁 ' + esc(db.items.get(p.giftId).title) : ''}${p.note ? ' · ' + esc(p.note) : ''}</span></span><b>${eur(num(p.amount))}</b>${cfMark(p)}</div>`).join('')
      || '<p class="muted small" style="margin:0 0 6px">Cuando alguien pague su parte (un Bizum, en mano…), apúntalo aquí y las cuentas se ponen al día.</p>'}
    <div class="btn-row"><button type="button" class="btn small secondary" id="newPay">＋ Apuntar un pago</button></div></div>`;
}
function bindPays(f, gid) {
  f.querySelector('#newPay')?.addEventListener('click', () => payForm(gid));
  f.querySelectorAll('[data-pay]').forEach(b => b.onclick = () => payForm(gid, db.items.get(b.dataset.pay)));
  f.querySelectorAll('[data-paycf]').forEach(b => b.onclick = () => sendPayToCF(db.items.get(b.dataset.paycf)));
}
function payForm(gid, p = null, pre = {}) {
  const ms = members(gid), me = db.userId(), bal = Object.fromEntries(ms.map(m => [m.user_id, groupBalance(gid, m.user_id)]));
  // Por defecto: quien más debe paga a quien más le deben
  const deb = ms.filter(m => bal[m.user_id] < -0.01).sort((a, b) => bal[a.user_id] - bal[b.user_id]), acr = ms.filter(m => bal[m.user_id] > 0.01).sort((a, b) => bal[b.user_id] - bal[a.user_id]);
  const from0 = deb.find(m => m.user_id === me)?.user_id || deb[0]?.user_id || me, to0 = acr.find(m => m.user_id !== from0)?.user_id || ms.find(m => m.user_id !== from0)?.user_id || '';
  const v = { from: from0, to: to0, amount: deb.length && acr.length ? Math.min(-bal[from0] || 0, bal[to0] || 0) : '', date: todayISO(), note: '', ...(p || {}), ...pre };
  const opt = sel => ms.map(m => `<option value="${esc(m.user_id)}" ${m.user_id === sel ? 'selected' : ''}>${esc(m.user_id === me ? m.name + ' (yo)' : m.name + guestTag(m))}</option>`).join('');
  openSheet({
    title: p ? 'Cambiar pago' : '💸 Apuntar un pago',
    body: `${pre.banner || ''}<p class="muted small" style="margin-top:0">Para apuntar que alguien ha pagado (todo o parte) lo que le tocaba en estos regalos a medias.</p>
      <div class="two"><label class="field"><span>¿Quién pagó?</span><select name="from">${opt(v.from)}</select></label>
      <label class="field"><span>¿A quién?</span><select name="to">${opt(v.to)}</select></label></div>
      <div class="two"><label class="field"><span>¿Cuánto? (€)</span><input name="amount" inputmode="decimal" value="${v.amount ? String(Math.round(num(v.amount) * 100) / 100).replace('.', ',') : ''}" placeholder="0,00"></label>
      <label class="field"><span>Fecha</span><input type="date" name="date" value="${esc(v.date || todayISO())}"></label></div>
      ${p ? (p.giftId && db.items.get(p.giftId) ? `<p class="muted small">🎁 De «${esc(db.items.get(p.giftId).title)}»</p>` : '') : '<div id="payGifts"></div>'}
      <label class="field"><span>Nota (opcional)</span><input name="note" value="${esc(v.note || '')}" placeholder="Bizum, en mano…"></label>
      ${p ? `<button type="button" class="btn danger" id="delPay" style="width:100%;margin-top:10px">Borrar pago</button>` : ''}`,
    onOpen: f => {
      f.querySelector('#delPay')?.addEventListener('click', async () => {
        if (!confirm('¿Borrar este pago? Se borra para todo el grupo.')) return;
        await db.remove(p.id); closeSheet(); toast('Pago borrado'); setTimeout(() => showGroup(gid), 250);
      });
      // 🎁 ¿De qué regalos es? (versión 139): lo que «from» aún debe a «to», regalo a regalo
      const box = f.querySelector('#payGifts'); if (!box) return;
      let manual = !!pre.amount;
      const pinta = () => {
        const l = payDebeGifts(gid, f.from.value, f.to.value);
        box.innerHTML = l.length ? `<div class="field"><span>🎁 ¿De qué regalos es?</span>${l.map(x => `<label class="check" style="display:flex;gap:8px;align-items:center">
          <input type="checkbox" name="pg_${esc(x.g.id)}" data-falta="${x.falta}" ${l.length === 1 ? 'checked' : ''} style="width:20px;height:20px;flex:none">
          <span class="grow">${esc(x.g.title || 'Regalo')}${eventOf(x.g.eventId) ? ` <span class="muted small">(${esc(eventOf(x.g.eventId).name)})</span>` : ''}<br><span class="muted small">le toca ${eur(x.parte)}${x.falta < x.parte - 0.005 ? ` · falta ${eur(x.falta)}` : ''}</span></span></label>`).join('')}
          <p class="muted small" style="margin:4px 0 0">Marca lo que paga: la cantidad se pone sola. Si no marcas ninguno, cuenta para el grupo en general.</p></div>` : '';
        suma();
      };
      const suma = () => { if (manual) return; const t = [...box.querySelectorAll('[name^="pg_"]:checked')].reduce((a, c) => a + num(c.dataset.falta), 0);
        if (t > 0) f.amount.value = String(Math.round(t * 100) / 100).replace('.', ','); };
      f.from.addEventListener('change', pinta); f.to.addEventListener('change', pinta);
      box.addEventListener('change', () => { manual = false; suma(); });
      f.amount.addEventListener('input', () => { manual = true; });
      pinta();
    },
    onSave: async fd => {
      const amount = Math.round(num(fd.get('amount')) * 100) / 100;
      if (!(amount > 0)) throw new Error('Pon la cantidad.');
      if (fd.get('from') === fd.get('to')) throw new Error('Quien paga y quien recibe tienen que ser distintos.');
      const base = { kind: 'gpay', groupId: gid, from: fd.get('from'), to: fd.get('to'), date: fd.get('date') || todayISO(), note: (fd.get('note') || '').trim(), ...(pre.origen ? { origen: pre.origen } : {}) };
      if (p) await db.save({ ...db.items.get(p.id), ...base, amount });
      else {
        // un pago por regalo marcado (del más antiguo al más nuevo); si sobra, el resto va al grupo en general
        const marc = payDebeGifts(gid, base.from, base.to).filter(x => fd.get('pg_' + x.g.id));
        let resto = amount; const hechos = [];
        for (const x of marc) { const a = Math.round(Math.min(resto, x.falta) * 100) / 100; if (!(a > 0)) break; await db.save({ ...base, amount: a, giftId: x.g.id }); hechos.push({ g: x.g, a }); resto = Math.round((resto - a) * 100) / 100; }
        if (resto > 0.005) await db.save({ ...base, amount: resto });
        // Si alguno ya estaba en Mi Cuentario (lo pasé yo y el dinero es para mí), ofrecer marcarlo allí también
        if (base.to === db.userId()) for (const h of hechos) {
          const g = h.g; if (!(g.enCF && g.cfBy === db.userId() && !(g.cfPend || []).includes(base.from))) continue;
          const n = memberName(gid, base.from);
          if (!confirm(`La parte de ${n} de «${g.title}» también está en Mi Cuentario.\n\n¿Lo marcas allí como pagado (${eur(h.a)})?`)) continue;
          const id = String(g.origen || '').startsWith('cfg:') ? g.origen : 'mr:' + g.id;
          const url = 'https://micuentario.web.app/?mrpag=' + cfEnc({ id, c: g.title || 'Regalo', debe: n, p: h.a, sp: 1 });
          openOtherApp(`✔ ${n} ya me ha pagado ${eur(h.a)} de «${g.title}»\n💸 Marcarlo en Mi Cuentario: ${url}`, url);
        }
      }
      toast(p ? 'Pago cambiado' : 'Pago apuntado'); setTimeout(() => { render(); showGroup(gid); }, 250);
    },
  });
}

// Regalos del grupo comprados por «to» en los que «from» aún tiene algo que pagar (del más antiguo al más nuevo). Versión 139
function payDebeGifts(gid, from, to) {
  if (!from || !to || from === to) return [];
  return gifts().filter(g => g.groupId === gid && bought(g) && !delBote(g) && (g.payer || db.userId()) === to && splitOf(g, from) > 0)
    .sort((a, b) => (a.created || a.updated_at || '').localeCompare(b.created || b.updated_at || ''))
    .map(g => { const parte = Math.round(splitOf(g, from) * num(g.price) * 100) / 100; return { g, parte, falta: Math.round((parte - pagadoDe(g, from, to)) * 100) / 100 }; })
    .filter(x => x.falta > 0.005);
}
// ---- De Mi Regalario a Mi Cuentario ----
function cfGiftButton(g) {
  // Ya está allí (lo pasé yo o vino de allí): se puede volver a mandar y Mi Cuentario cambia el precio en vez de duplicarlo (versión 120)
  const alli = g.enCF || String(g.origen || '').startsWith('cfg:'), de = g.enCFp > 0 && Math.abs(g.enCFp - num(g.price)) >= 0.005 ? g.enCFp : 0;
  return `<button type="button" class="btn ${de ? '' : 'secondary'}" id="toCF" style="width:100%;margin-top:10px">${alli ? '🔄 Actualizarlo en Mi Cuentario' : '💸 Repartirlo también en Mi Cuentario'}</button>
    ${alli ? `<p class="muted small" style="margin:4px 0 0">${de ? `⚠️ Allí lo mandaste con ${eur(de)} y ahora vale ${eur(num(g.price))}. ` : ''}${g.enCF ? `Lo pasaste el ${fmtDate(g.enCF)}.` : '✔ Está también en Mi Cuentario.'} Si cambias el precio, guarda el regalo y púlsalo: allí se actualiza, no se repite.</p>` : ''}`;
}
const cfNm = (gid, u) => { const me = db.userId(); return { n: u === me ? (members(gid).find(m => m.user_id === me)?.name || localStorage.myName || 'Yo') : (members(gid).find(m => m.user_id === u)?.name || '?'), ...(u === me ? { yo: 1 } : {}) }; };
const cfGn = gid => [groupInfo[gid]?.person_name, groupInfo[gid]?.event_name].filter(Boolean).join(' · ');
function openOtherApp(text, url) { if (NATIVE) return shareText(text); window.open(url, '_blank'); }
// ✔ «Me ha dicho que sí» (versión 133; desde 🤝 Compartido o desde el reparto del regalo, versión 134). Devuelve true si se marcó.
async function dijoQueSi(gid, m) {
  if (!m) return false;
  if (m.agreed) {   // desmarcar (versión 136)
    const enCFs = db.list('gift').filter(g => g.groupId === gid && !g.deleted && g.enCF && g.cfBy === db.userId() && !(g.cfPend || []).includes(m.user_id) && splitOf(g, m.user_id) > 0);
    if (!confirm(`¿Desmarcar que ${m.name} te ha dicho que sí?\n\nVolverá a estar «pendiente de aceptar».${enCFs.length ? `\n\nOjo: su parte de ${enCFs.map(g => '«' + g.title + '»').join(', ')} ya está en Mi Cuentario. Si no va a pagarla, bórrala allí en su ficha (🗑).` : ''}`)) return false;
    try { await db.api('group_guests?id=eq.' + encodeURIComponent(m.guestId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ agreed_at: null, agreed_by: null }) }); }
    catch (e) { toast('No se ha podido desmarcar: ' + e.message, 6000); return false; }
    await refreshGroups(); render(); toast(`${m.name} vuelve a estar pendiente de aceptar`); return true;
  }
  if (!confirm(`¿${m.name} te ha dicho que sí (por teléfono, en persona…)?\n\nSu parte contará como aceptada y podrás pasarla a Mi Cuentario. Su invitación sigue valiendo: cuando la abra, todo pasa a su cuenta.`)) return false;
  try { await db.api('group_guests?id=eq.' + encodeURIComponent(m.guestId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ agreed_at: new Date().toISOString(), agreed_by: db.userId() }) }); }
  catch (e) { toast('No se ha podido marcar: ' + e.message, 6000); return false; }
  await refreshGroups(); render();
  const gs2 = cfConPendiente(gid, m.user_id);
  if (gs2.length && confirm(`${m.name} ya cuenta como aceptada.\n\n¿Pasas ahora a Mi Cuentario su parte de ${gs2.map(g => '«' + g.title + '»').join(', ')}?`)) { for (const g of gs2) await sendGiftToCF(viewGift(g)); }
  else toast(`✔ ${m.name} cuenta como aceptada`);
  return true;
}
// 💸 Cuánto ha pagado u a payer de SU parte de este regalo (versión 138): los pagos unidos al regalo (giftId) y, además,
// los pagos sueltos de 🤝 Compartido (sin regalo), que van cubriendo sus regalos con ese pagador del más antiguo al más nuevo.
function pagadoDe(g, u, payer, cAqui) {
  const ps = db.list('gpay').filter(p => p.groupId === g.groupId && p.from === u && p.to === payer);
  const unido = id => sum(ps.filter(p => p.giftId === id).map(p => num(p.amount)));
  let bolsa = sum(ps.filter(p => !p.giftId || !db.items.get(p.giftId) || db.items.get(p.giftId).deleted).map(p => num(p.amount)));
  const gs = gifts().filter(x => x.groupId === g.groupId && bought(x) && !delBote(x) && (x.payer || db.userId()) === payer && x.id !== g.id && splitOf(x, u) > 0)
    .sort((a, b) => (a.created || a.updated_at || '').localeCompare(b.created || b.updated_at || ''));
  const parteAqui = cAqui ? (cAqui[u] || 0) / 100 : splitOf(g, u) * num(g.price), clave = x => x.created || x.updated_at || '';
  for (const x of gs) if (clave(x) <= clave(g)) bolsa -= Math.min(Math.max(0, bolsa), Math.max(0, splitOf(x, u) * num(x.price) - unido(x.id)));   // los más antiguos se cubren antes
  const mio = unido(g.id);
  return Math.round((mio + Math.min(Math.max(0, bolsa), Math.max(0, parteAqui - mio))) * 100) / 100;
}
// Regalos ya pasados a Mi Cuentario (por mí) en los que esa persona estaba pendiente
const cfConPendiente = (gid, u) => db.list('gift').filter(g => g.groupId === gid && g.cfBy === db.userId() && (g.cfPend || []).includes(u));
async function sendGiftToCF(g) {
  const gid = g.groupId, p = Math.round(num(g.price) * 100) / 100, alli = !!(g.enCF || g.origen);
  if (!(p > 0)) return toast('Pon antes el precio del regalo');
  const d = { v: 1, id: String(g.origen || '').startsWith('cfg:') ? g.origen : 'mr:' + g.id, t: 'gasto', g: gid, gn: cfGn(gid), c: (g.title || 'Regalo') + (forNames(g) ? ' (para ' + forNames(g) + ')' : ''), p, f: todayISO(),
    pag: cfNm(gid, g.payer || db.userId()), partes: members(gid).map(m => ({ ...cfNm(gid, m.user_id), pc: Math.round(splitOf(g, m.user_id) * 10000) / 100, ...(sinAceptar(m) ? { pend: 1 } : {}) })) };
  // ⏳ Versión 133: quien aún no ha aceptado va marcado (pend) y Mi Cuentario no lo apunta; cuando acepte, aviso para pasar su parte
  const pend = members(gid).filter(m => sinAceptar(m) && splitOf(g, m.user_id) > 0).map(m => m.user_id);
  const raw = db.items.get(g.id); if (raw) await db.save({ ...raw, enCF: todayISO(), enCFp: p, cfBy: db.userId(), cfPend: pend.length ? pend : null });
  const url = 'https://micuentario.web.app/?mr=' + cfEnc(d);
  openOtherApp(`🎁 ${d.c} · ${eur(p)}\n💸 ${alli ? 'Actualizarlo' : 'Repartirlo'} en Mi Cuentario: ${url}`, url);
}
async function sendPayToCF(x) {
  if (!x) return;
  if (x.enCF && !confirm(`Ya lo pasaste a Mi Cuentario el ${fmtDate(x.enCF)}. ¿Mandarlo otra vez? Si ha cambiado la cantidad, allí se actualiza (no se repite).`)) return;
  const gid = x.groupId, d = { v: 1, id: 'mrp:' + x.id, t: 'pago', g: gid, gn: cfGn(gid), c: x.note || ('Regalos de ' + (groupInfo[gid]?.person_name || '')), p: num(x.amount), f: x.date || todayISO(),
    de: cfNm(gid, x.from), a: cfNm(gid, x.to) };
  await db.save({ ...db.items.get(x.id), enCF: todayISO() });
  closeSheet();
  // 🎁 Pago de un regalo que ya está en Mi Cuentario (versión 140): allí decide. Si lo apuntaste «sin grupo», marca pagada esa parte;
  // si lo apuntaste en un grupo, se apunta como pago del grupo (como antes, con «pago»).
  const g = x.giftId && db.items.get(x.giftId), me = db.userId();
  if (g && !g.deleted && (g.enCF || String(g.origen || '').startsWith('cfg:')) && (x.from === me || x.to === me)) {
    const id = String(g.origen || '').startsWith('cfg:') ? g.origen : 'mr:' + g.id;
    const u2 = 'https://micuentario.web.app/?mrpag=' + cfEnc({ id, c: g.title || 'Regalo', debe: cfNm(gid, x.from).n, a: cfNm(gid, x.to).n, p: num(x.amount), sp: 1, yo: x.from === me ? 'pago' : 'cobro', pago: d });
    return openOtherApp(`💸 ${d.de.n} → ${d.a.n} · ${eur(d.p)} de «${g.title}»\nMarcarlo en Mi Cuentario: ${u2}`, u2);
  }
  const url = 'https://micuentario.web.app/?mr=' + cfEnc(d);
  openOtherApp(`💸 ${d.de.n} → ${d.a.n} · ${eur(d.p)}\nApuntarlo en Mi Cuentario: ${url}`, url);
}

// ---- De Mi Cuentario a Mi Regalario ----
let cfPend = null;
function handleCfLink() {
  const pg = new URLSearchParams(location.search).get('cfpag');   // ✔ de Mi Cuentario: el encargo ya está pagado
  if (pg) { history.replaceState(history.state, '', location.pathname); whenUnlocked(() => setTimeout(() => { try { recibirPagoCF(cfDec(pg)); } catch { toast('No he entendido el enlace'); } }, 600)); return; }
  const r = new URLSearchParams(location.search).get('cf'); if (!r) return;
  history.replaceState(history.state, '', location.pathname);
  whenUnlocked(() => setTimeout(() => { try { recibirCF(cfDec(r)); } catch { toast('No he entendido el enlace'); } }, 600));
}
function recibirCF(d) {
  if (!d || !d.t || !(num(d.p) > 0)) return toast('No he entendido lo que me han mandado');
  const ya = [...db.list('gift'), ...db.list('gpay')].find(x => x.origen && x.origen === d.id);
  if (ya && !confirm(`Esto ya está apuntado en Mi Regalario${ya.title ? ': «' + ya.title + '»' : ''}. ¿Apuntarlo otra vez?`)) return;
  cfPend = { ...d, otraVez: !!ya };
  const gs = Object.keys(groupInfo).filter(gid => glinkOf(gid) && members(gid).length > 1);
  if (!gs.length) return toast('No tienes ningún regalo a medias con otras personas en Mi Regalario', 5000);
  if (gs.length === 1) return cfSeguir(gs[0]);
  openSheet({ title: '🛒 De Mi Cuentario', cancelLabel: 'Cancelar',
    body: `<p class="card small" style="margin:0 0 12px"><b>${esc(d.c)}</b> · ${eur(num(d.p))}${d.gn ? ` <span class="muted">(${esc(d.gn)})</span>` : ''}</p>
      <h2>¿De qué regalos a medias es?</h2>
      ${gs.map(gid => `<button type="button" class="btn secondary" data-cfg="${gid}" style="width:100%;margin-bottom:8px;text-align:left">🤝 ${esc(cfGn(gid))}</button>`).join('')}`,
    onOpen: f => f.querySelectorAll('[data-cfg]').forEach(b => b.onclick = () => { closeSheet(); setTimeout(() => cfSeguir(b.dataset.cfg), 200); }),
  });
}
const cfMem = () => { try { return JSON.parse(localStorage.cfGente || '{}'); } catch { return {}; } };
function cfGente(gid, d) {
  const ms = members(gid), me = db.userId(), mem = cfMem()[gid] || {}, out = {}, falta = [];
  for (const x of [d.pag, d.de, d.a, ...(d.partes || [])].filter(x => x?.n)) {
    if (x.n in out || falta.includes(x.n)) continue;
    if (x.yo) { out[x.n] = me; continue; }
    const k = cfLimpio(x.n);
    if (mem[k] && ms.some(m => m.user_id === mem[k])) { out[x.n] = mem[k]; continue; }
    let c = ms.filter(m => cfLimpio(m.name) === k);
    if (!c.length) c = ms.filter(m => { const w = cfLimpio(m.name); return w && (w.split(' ').includes(k) || k.split(' ').includes(w)); });
    if (c.length === 1 && c[0].user_id !== me) out[x.n] = c[0].user_id; else falta.push(x.n);
  }
  return { out, falta };
}
function cfSeguir(gid) {
  const d = cfPend; if (!d) return;
  const { out, falta } = cfGente(gid, d), ms = members(gid);
  if (falta.length) return openSheet({ title: '👭 ¿Quién es quién?', saveLabel: 'Seguir',
    body: `<p class="muted small" style="margin-top:0">En Mi Cuentario se llaman así. Dime quién es cada uno en los regalos de ${esc(cfGn(gid))} (lo recordaré).</p>
      ${falta.map((n, i) => `<label class="field"><span>${esc(n)}</span><select name="h${i}"><option value="">— No está en este grupo —</option>${ms.map(m => `<option value="${esc(m.user_id)}">${esc(m.user_id === db.userId() ? m.name + ' (yo)' : m.name)}</option>`).join('')}</select></label>`).join('')}
      <p class="muted small">Si alguien no está, añádela antes como «sin app» en el grupo (🤝 → Quiénes participan).</p>`,
    onSave: fd => {
      const all = cfMem(), mem = (all[gid] ||= {});
      falta.forEach((n, i) => { if (fd.get('h' + i)) mem[cfLimpio(n)] = fd.get('h' + i); });
      localStorage.cfGente = JSON.stringify(all); setTimeout(() => cfSeguir(gid), 250);
    } });
  // ¿Ya lo tenía apuntado? Misma cantidad y misma persona que pagó (y en los pagos, fechas cercanas)
  const p = num(d.p), dias = x => Math.abs(Date.parse(x || todayISO()) - Date.parse(d.f || todayISO())) / 86400000;
  const cands = d.otraVez ? [] : d.t === 'gasto'
    ? gifts().filter(g => g.groupId === gid && bought(g) && !g.origen && Math.abs(num(g.price) - p) < 0.01 && g.payer === out[d.pag?.n])
    : db.list('gpay').filter(x => x.groupId === gid && !x.origen && Math.abs(num(x.amount) - p) < 0.01 && x.from === out[d.de?.n] && x.to === out[d.a?.n] && dias(x.date) <= 30);
  if (cands.length) return openSheet({ title: '🤔 ¿Ya lo tenías apuntado?', cancelLabel: 'Cerrar',
    body: `<p class="muted small" style="margin-top:0">De Mi Cuentario: <b>${esc(d.c)}</b> · ${eur(p)}. En ${esc(cfGn(gid))} hay:</p>
      ${cands.map(x => `<div class="card row" style="gap:8px;align-items:center"><span class="grow">${x.kind === 'gpay' ? `💸 ${esc(payName(gid, x.from))} → ${esc(payName(gid, x.to))} · ${fmtDate(x.date)}` : `🎁 <b>${esc(x.title)}</b> · pagó ${esc(payName(gid, x.payer))}`} · ${eur(p)}</span>
        <button type="button" class="btn small" data-cfu="${x.id}">Sí, es este</button></div>`).join('')}
      <button type="button" class="btn secondary" id="cfOtro" style="width:100%">No, es otro: apuntarlo</button>`,
    onOpen: f => {
      f.querySelectorAll('[data-cfu]').forEach(b => b.onclick = async () => {
        await db.save({ ...db.items.get(b.dataset.cfu), origen: d.id }); cfPend = null; closeSheet(); toast('✔ Unidos: ya no se apuntará dos veces');
      });
      f.querySelector('#cfOtro').onclick = () => { closeSheet(); setTimeout(() => cfForm(gid, out), 200); };
    } });
  cfForm(gid, out);
}
function cfForm(gid, out) {
  const d = cfPend; cfPend = null; if (!d) return;
  const banner = `<p class="card small" style="margin:0 0 12px">🛒 De Mi Cuentario${d.gn ? ' (' + esc(d.gn) + ')' : ''}: <b>${esc(d.c)}</b> · ${eur(num(d.p))}<br>
    ${d.otraVez ? '⚠️ <b>Ya estaba apuntado</b>: si lo guardas, saldrá repetido. ' : ''}Revisa y pulsa Guardar.</p>`;
  if (d.t === 'pago') return payForm(gid, null, { from: out[d.de?.n] || '', to: out[d.a?.n] || '', amount: num(d.p), date: d.f && d.f <= todayISO() ? d.f : todayISO(), note: d.c, origen: d.id, banner });
  const l = glinkOf(gid), ms = members(gid);
  // Reparto: lo de cada uno en %, solo entre los de este grupo (si es a partes iguales entre todos, sin reparto)
  const pc = {}; for (const x of d.partes || []) if (out[x.n]) pc[out[x.n]] = (pc[out[x.n]] || 0) + num(x.pc);
  const tot = sum(Object.values(pc)), split = tot > 0 ? Object.fromEntries(ms.map(m => [m.user_id, Math.round((pc[m.user_id] || 0) * 10000 / tot) / 100])) : null;
  const iguales = split && Object.values(split).every(v => Math.abs(v - 100 / ms.length) < 0.6);
  giftForm({}, { groupId: gid, personId: l?.personId || '', eventId: l?.eventId || '', title: String(d.c || '').slice(0, 90), price: num(d.p), status: 'casa',
    payer: out[d.pag?.n] || db.userId(), ...(split && !iguales ? { split } : {}), origen: d.id,
    notes: `Apuntado en Mi Cuentario${d.gn ? ' (grupo ' + d.gn + ')' : ''}${d.f ? ' el ' + fmtDate(d.f) : ''}.` });
  sheet.querySelector('form')?.insertAdjacentHTML('afterbegin', banner);
}

// ---------- 📥 Importar un pedido en PDF (Shein; se comparte el PDF con la app desde el móvil) ----------
// Gmail → ⋮ → Imprimir → Guardar como PDF → Compartir → Mi Regalario. La app lee el PDF aquí mismo (pdf.js; no se envía a nadie)
// y va artículo a artículo: «🎁 Es un regalo» (giftForm relleno, estado «Pedido») o «🗑 No es regalo».
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/';
let pdfjsCarga = null;
function cargarPdfjs() {
  return pdfjsCarga ||= new Promise((ok, mal) => {
    if (window.pdfjsLib) return ok(window.pdfjsLib);
    const s = document.createElement('script'); s.src = PDFJS + 'pdf.min.js';
    s.onload = () => { pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js'; ok(pdfjsLib); };
    s.onerror = () => { pdfjsCarga = null; mal(new Error('No se ha podido cargar el lector de PDF (¿sin conexión?)')); };
    document.head.appendChild(s);
  });
}
const esPdf = f => /pdf/i.test(f?.type || '') || /\.pdf$/i.test(f?.name || '');

// Lee el PDF: líneas de texto (con página y posición) y las fotos (rectángulos donde se pinta cada imagen)
async function leerPdf(file) {
  const lib = await cargarPdfjs();
  const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const lineas = [], fotos = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const pg = await pdf.getPage(p);
    const tc = await pg.getTextContent();
    const filas = [];
    for (const it of tc.items) {
      if (!it.str?.trim()) continue;
      const x = it.transform[4], y = it.transform[5];
      let f = filas.find(r => Math.abs(r.y - y) < 2.5);
      if (!f) filas.push(f = { p, y, partes: [] });
      f.partes.push({ x, t: it.str, w: it.width || 0 });
    }
    for (const f of filas) {
      f.partes.sort((a, b) => a.x - b.x);
      // Si hay mucho hueco entre trozos, son columnas distintas: líneas separadas
      let cur = null;
      for (const pt of f.partes) {
        if (cur && pt.x - cur.fin < 40) { cur.t += (pt.x - cur.fin > 1 && !/\s$/.test(cur.t) ? ' ' : '') + pt.t; cur.fin = pt.x + pt.w; }
        else { if (cur) lineas.push(cur); cur = { p, y: f.y, x: pt.x, t: pt.t, fin: pt.x + pt.w }; }
      }
      if (cur) lineas.push(cur);
    }
    // Fotos: seguir la matriz de transformación hasta cada imagen pintada
    const ops = await pg.getOperatorList(), O = lib.OPS, U = lib.Util;
    let m = [1, 0, 0, 1, 0, 0]; const pila = [];
    ops.fnArray.forEach((fn, i) => {
      const a = ops.argsArray[i];
      if (fn === O.save) pila.push(m);
      else if (fn === O.restore) m = pila.pop() || m;
      else if (fn === O.transform) m = U.transform(m, a);
      else if (fn === O.paintFormXObjectBegin) { pila.push(m); if (a?.[0]) m = U.transform(m, a[0]); }
      else if (fn === O.paintFormXObjectEnd) m = pila.pop() || m;
      else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintJpegXObject) {
        const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]], ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
        const r = { p, x1: Math.min(...xs), x2: Math.max(...xs), y1: Math.min(...ys), y2: Math.max(...ys) };
        if (r.x2 - r.x1 >= 40 && r.y2 - r.y1 >= 40) fotos.push(r);
      }
    });
  }
  lineas.sort((a, b) => a.p - b.p || b.y - a.y || a.x - b.x);
  return { pdf, lineas, fotos };
}

// Saca los artículos (formato de Shein: título, «SKU:», «TALLA:», «CANTIDAD:», «Precio unitario:»)
function articulosPedido(lineas) {
  const PARA = /SKU|Vendido|TALLA|CANTIDAD|Precio|Total|Subtotal|env[ií]o|pedido|@|;|^\+?\d[\d\s]+$|Ver m[aá]s|Business Days/i;
  const num = s => { const v = parseFloat(String(s).replace(/[^\d.,]/g, '').replace(/\.(?=\d{3}\b)/g, '').replace(',', '.')); return isFinite(v) ? v : null; };
  const out = [];
  lineas.forEach((l, i) => {
    const sku = l.t.match(/^SKU\s*:\s*(\S+)/i); if (!sku) return;
    const tit = [];
    for (let j = i - 1, yAnt = l.y; j >= 0 && tit.length < 3; j--) {
      const k = lineas[j];
      if (k.p !== l.p || Math.abs(k.x - l.x) > 8) continue;
      if (k.y - yAnt > 30 || PARA.test(k.t)) break;
      tit.unshift(k); yAnt = k.y;
    }
    let talla = '', cant = 1, precio = null, enTalla = false, vioPrecio = false;
    for (let j = i + 1; j < lineas.length && j < i + 25; j++) {
      const t = lineas[j].t;
      if (/^SKU\s*:/i.test(t)) break;
      let mm;
      if ((mm = t.match(/^(?:TALLA|COLOR|TAMA[ÑN]O|SIZE)\s*:\s*(.*)/i))) { talla = mm[1]; enTalla = true; continue; }
      if ((mm = t.match(/^CANTIDAD\s*:\s*(\d+)?/i))) { enTalla = false; if (mm[1]) cant = +mm[1]; else if (/^\d+$/.test(lineas[j + 1]?.t || '')) cant = +lineas[j + 1].t; continue; }
      if (/Precio unitario/i.test(t)) { enTalla = false; vioPrecio = true; precio = num(t.split(/unitario/i)[1]); if (precio == null && /\d/.test(lineas[j + 1]?.t || '')) precio = num(lineas[j + 1].t); if (precio != null) break; continue; }
      if (vioPrecio && precio == null && /\d/.test(t)) { precio = num(t); break; }
      if (enTalla && Math.abs(lineas[j].x - l.x) < 8 && !PARA.test(t)) talla += (talla.endsWith(' ') ? '' : ' ') + t;
    }
    const titulo = tit.map(x => x.t.trim()).join(' ').replace(/[\s,;-]+$/, '');
    out.push({ sku: sku[1], titulo: titulo || 'Artículo del pedido', talla: talla.trim(), cant, precio, p: l.p, y: tit[0]?.y ?? l.y });
  });
  return out;
}

// Recorta la foto de cada artículo (la imagen que está a su altura en la misma página)
async function fotosPedido(pdf, arts, fotos) {
  const lienzos = {};
  for (const a of arts) {
    const f = fotos.find(r => r.p === a.p && a.y <= r.y2 + 20 && a.y >= r.y1 - 5 && r.x2 < 600);
    if (!f) continue;
    try {
      if (!lienzos[a.p]) {
        const pg = await pdf.getPage(a.p), vp = pg.getViewport({ scale: 3 });
        const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        lienzos[a.p] = { c, vp };
      }
      const { c, vp } = lienzos[a.p];
      const [x1, y1, x2, y2] = vp.convertToViewportRectangle([f.x1, f.y1, f.x2, f.y2]);
      const sx = Math.min(x1, x2), sy = Math.min(y1, y2), w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
      const o = document.createElement('canvas'); o.width = Math.round(w); o.height = Math.round(h);
      o.getContext('2d').drawImage(c, sx, sy, w, h, 0, 0, o.width, o.height);
      a.foto = o.toDataURL('image/jpeg', 0.85);
    } catch (e) { diag('Foto del pedido: ' + (e?.message || e)); }
  }
}

// ¿Ya está entre mis ideas, sus pistas o un deseo de una lista que sigo? (para unirlo en vez de crear otro regalo)
const PED_NO = new Set('con para del las los una uno unos unas por sin que muy mas the and for with mujer hombre nina nino talla color'.split(' '));
const pedPalabras = t => new Set(normText(t || '').split(' ').filter(w => w.length > 2 && !PED_NO.has(w)).map(w => w.replace(/(es|s)$/, '')));
function pedParecido(a, b) {
  const wa = pedPalabras(a), wb = pedPalabras(b); if (!wa.size || !wb.size) return 0;
  const c = [...wa].filter(w => wb.has(w)).length, m = Math.min(wa.size, wb.size);
  return c && (c >= 2 || m <= 2) ? c / m : 0;
}
function pedCandidatos(a) {
  const yaRegalo = new Set(gifts().map(g => g.fromWish?.wishId).filter(Boolean));
  const c = [
    ...gifts().filter(g => g.status === 'idea').map(g => ({ tipo: 'idea', x: g, t: g.title, foto: g.photo, donde: `💡 Idea para ${person(g.personId)?.name || 'sin decidir'}` })),
    ...db.list('wish').filter(w => wishSt(w) === 'pending').map(w => ({ tipo: 'pista', x: w, t: w.title || w.note || '', foto: w.image, donde: `🕵️ Pista de ${person(w.personId)?.name || '?'}` })),
    ...db.list('mywish').filter(w => w.listId !== myListId() && !yaRegalo.has(w.id)).map(w => ({ tipo: 'deseo', x: w, t: w.title || '', foto: w.image, donde: `⭐ Lista de ${listInfo.lists?.[w.listId]?.owner_name || person(wlinkOf(w.listId)?.personId)?.name || 'alguien'}` })),
  ];
  c.forEach(k => k.score = pedParecido(a.titulo + ' ' + a.talla, k.t));
  return c;
}
const pedFila = (k, i) => `<button type="button" class="card row clickable" data-cand="${i}" style="width:100%;text-align:left;gap:10px;margin-bottom:6px;border:0">
  ${k.foto ? `<img src="${k.foto}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:8px">` : '<span style="font-size:1.6rem">🎁</span>'}
  <span><b>${esc(myWishLabel({ title: k.t }))}</b><br><span class="muted small">${esc(k.donde)}</span></span></button>`;
// Elegido uno que ya existía → su formulario relleno con lo del pedido (estado «Pedido», precio pagado, foto si no tenía)
function pedUnir(k, a, extra, onSaved) {
  const nota = n => [n, extra.notes].filter(Boolean).join('\n');
  if (k.tipo === 'idea') {
    const g = db.items.get(k.x.id);
    return giftForm({ ...g, status: 'pedido', price: a.precio ?? g.price, priceMin: a.precio != null ? null : g.priceMin, priceMax: a.precio != null ? null : g.priceMax,
      shop: g.shop || extra.shop, photo: g.photo || extra.photo, notes: nota(g.notes) }, {}, { onSaved });
  }
  const w = k.x;
  if (k.tipo === 'pista') return giftForm({}, { personId: w.personId, title: w.title || extra.title, links: w.url ? [w.url] : [], photo: w.image || extra.photo,
    price: a.precio, status: 'pedido', shop: extra.shop, notes: nota(w.note) }, { onSaved: async g => { await setWish(w.id, 'gift', { giftId: g.id }); return onSaved(g); } });
  const l = wlinkOf(w.listId);
  giftForm({}, { personId: l?.personId || '', title: w.title || extra.title, links: wishLinks(w), photo: w.image || extra.photo, price: a.precio, status: 'pedido',
    shop: w.shop || extra.shop, shopLoc: w.shopLoc || null, notes: nota(w.note), fromWish: { listId: w.listId, wishId: w.id } }, { onSaved });
}

async function repartirPedido(arts, info = {}) {
  const { tienda = '', numPed = '', fecha = '' } = info;
  const vistos = JSON.parse(localStorage.pedidosVistos || '{}');
  const res = { regalos: 0, fuera: 0 };
  const sig = i => {
    if (i >= arts.length) return info.alTerminar ? info.alTerminar(res) : toast(`Pedido terminado: ${res.regalos} regalo${res.regalos === 1 ? '' : 's'} guardado${res.regalos === 1 ? '' : 's'}${res.fuera ? `, ${res.fuera} sin guardar` : ''}`, 4000);
    const a = arts[i], clave = a.clave || (numPed || tienda) + ':' + a.sku, ya = vistos[clave];
    const cands = pedCandidatos(a), top = cands.filter(k => k.score >= 0.5).sort((x, y) => y.score - x.score).slice(0, 3);
    const marcar = () => { vistos[clave] = todayISO(); localStorage.pedidosVistos = JSON.stringify(vistos); };
    openSheet({
      title: `${info.cabecera || '📦 ' + (tienda || 'Pedido')} · ${i + 1} de ${arts.length}`, cancelLabel: 'Terminar',
      body: `${a.foto ? `<img class="big-img" src="${a.foto}" alt="" style="max-height:260px;object-fit:contain;margin-bottom:8px">` : ''}
        <div class="card"><b>${esc(a.titulo)}</b>${a.talla ? `<div class="muted small">${esc(a.talla)}</div>` : ''}
          <div style="margin-top:4px">${a.precio != null ? eur(a.precio) : 'Sin precio'}${a.cant > 1 ? ` · ${a.cant} unidades` : ''}</div></div>
        ${ya ? `<p class="card small">⚠️ Este artículo ya lo repartiste el ${fmtDate(ya)}: mira si ya está guardado para que no salga repetido.</p>` : ''}
        ${top.length ? `<p style="margin:10px 2px 6px"><b>¿Es alguno de estos que ya tenías?</b> <span class="muted small">Tócalo y se une (no se crea otro).</span></p>${top.map(k => pedFila(k, cands.indexOf(k))).join('')}` : ''}
        ${cands.length ? `<div class="btn-row"><button type="button" class="btn secondary small" id="pdBuscar">🔎 Buscar entre mis ideas, pistas y listas</button></div>` : ''}
        <p class="muted small" style="margin-top:10px">${top.length ? 'Si no es ninguno:' : '¿Es un regalo? Si lo es, elige para quién y para qué evento en el siguiente paso.'}</p>
        <div class="btn-row"><button type="button" class="btn${top.length ? ' secondary' : ''}" id="pdSi">🎁 Es un regalo nuevo</button></div>
        <div class="btn-row"><button type="button" class="btn secondary" id="pdNo">🗑 No es regalo (siguiente)</button></div>${info.extraHtml || ''}`,
      onOpen: form => {
        const extra = { title: a.titulo.slice(0, 90), shop: tienda, photo: a.foto || null,
          notes: [a.talla && 'Talla/color: ' + a.talla, a.cant > 1 && `${a.cant} unidades (el precio es de cada una)`,
            `Pedido${tienda ? ' de ' + tienda : ''}${fecha ? ' del ' + fecha : ''}${numPed ? ' (nº ' + numPed + ')' : ''}`].filter(Boolean).join('\n') };
        const hecho = () => { marcar(); res.regalos++; setTimeout(() => sig(i + 1), 400); };
        const aviso = txt => sheet.querySelector('form')?.insertAdjacentHTML('afterbegin', `<p class="card small" style="margin:0 0 12px">📦 Artículo ${i + 1} de ${arts.length} del pedido. ${txt} Pulsa Guardar y pasaré al siguiente.</p>`);
        const fotoLista = async () => { if (/^https?:/.test(extra.photo || '')) { toast('Bajando la foto…', 1500); extra.photo = await imageFromUrl(extra.photo).catch(() => null); } };
        const unir = async k => { await fotoLista(); pedUnir(k, a, extra, hecho); aviso('Revisa lo que he puesto (estado «Pedido», precio, foto).'); };
        form.querySelectorAll('[data-cand]').forEach(b => b.onclick = () => unir(cands[+b.dataset.cand]));
        form.querySelector('#pdNo').onclick = () => { marcar(); res.fuera++; sig(i + 1); };
        info.onOpen?.(form, i);
        form.querySelector('#pdBuscar')?.addEventListener('click', () => openSheet({
          title: '🔎 ¿Cuál es?', cancelLabel: 'Volver',
          body: `<input type="search" id="pdQ" placeholder="Buscar…" style="width:100%;margin-bottom:8px"><div id="pdL"></div>`,
          onOpen: f2 => {
            const pinta = () => {
              const q = normText(f2.querySelector('#pdQ').value);
              const l = cands.map((k, n) => [k, n]).filter(([k]) => !q || normText(k.t + ' ' + k.donde).includes(q)).sort((x, y) => y[0].score - x[0].score);
              f2.querySelector('#pdL').innerHTML = l.map(([k, n]) => pedFila(k, n)).join('') || '<p class="muted small">Nada con ese nombre.</p>';
              f2.querySelectorAll('[data-cand]').forEach(b => b.onclick = () => unir(cands[+b.dataset.cand]));
            };
            f2.querySelector('#pdQ').oninput = pinta; pinta();
            sheet.querySelector('[data-close]').onclick = () => sig(i);
          },
        }));
        form.querySelector('#pdSi').onclick = async () => {
          await fotoLista();
          giftForm({}, { ...extra, price: a.precio, status: 'pedido' }, { onSaved: hecho });
          aviso('<b>Elige para quién es</b> y el evento.');
        };
      },
    });
  };
  sig(0);
}

async function importarPedido(file) {
  const hist = await datosHistPdf(file); if (hist) return importarHistorial(hist);
  toast('Leyendo el pedido…', 2500);
  let arts, tienda = 'Shein', numPed = '', fecha = '';
  try {
    const { pdf, lineas, fotos } = await leerPdf(file);
    const todo = lineas.map(l => l.t).join('\n');
    tienda = /SHEIN/i.test(todo) ? 'Shein' : /temu/i.test(todo) ? 'Temu' : /aliexpress/i.test(todo) ? 'AliExpress' : /amazon/i.test(todo) ? 'Amazon' : '';
    numPed = (todo.match(/N[úu]mero de Pedido:?\s*\n?\s*([A-Z0-9]{8,})/i) || [])[1] || '';
    fecha = (todo.match(/Fecha de Pago:?\s*\n?\s*([^\n]+)/i) || [])[1]?.trim() || '';
    arts = articulosPedido(lineas);
    if (arts.length) await fotosPedido(pdf, arts, fotos);
  } catch (e) { diag('Pedido PDF: ' + (e?.message || e)); return toast(e?.message?.includes('lector') ? e.message : 'No he podido leer ese PDF', 5000); }
  if (!arts.length) return toast('No he encontrado artículos en ese PDF. De momento sé leer los pedidos de Shein (el correo de «Confirmación de su pedido» guardado como PDF).', 7000);
  repartirPedido(arts, { tienda, numPed, fecha });
}


// ---------- 🧪 Pedir acceso a funciones en pruebas ----------
// (La búsqueda de pedidos en Gmail se quitó el 10 dic 2026: Google marcó la web como sospechosa.)
// 🧪 Funciones en pruebas (Alexa): solo para quien Anuska ha añadido. «✉️ Pedir acceso» prepara un correo para ella.
const CORREO_PROYECTOS = 'aegbg.proyectos@gmail.com';
function pedirAcceso(tipo) {
  const T = { que: 'usar Alexa con Mi Regalario', campo: 'El correo de tu cuenta de Amazon (la de tu Alexa)', nota: 'Te llegará una invitación de Amazon a ese correo: acéptala y ya podrás enlazarla.' };
  openSheet({
    title: '✉️ Pedir acceso', cancelLabel: 'Cerrar',
    body: `<p class="small">Esta función está en pruebas: solo funciona con las cuentas que Anuska añade a mano. Escribe tu correo y se abrirá tu app de correo con el mensaje preparado; solo tienes que pulsar <b>Enviar</b>.</p>
      <label class="field"><span>${T.campo}</span><input name="mail" type="email" autocomplete="email" placeholder="nombre@gmail.com"></label>
      <div class="btn-row"><button type="button" class="btn" id="paEnviar">✉️ Preparar el correo</button></div>
      <p class="muted small">${T.nota}</p>`,
    onOpen: form => form.querySelector('#paEnviar').onclick = () => {
      const m = form.mail.value.trim();
      if (!/^\S+@\S+\.\S+$/.test(m)) return toast('Escribe el correo', 3000);
      const quien = localStorage.myName || '';
      openExternal(`mailto:${CORREO_PROYECTOS}?subject=${encodeURIComponent('Mi Regalario: quiero ' + T.que)}&body=${encodeURIComponent(`Hola, Anuska:\n\nQuiero ${T.que}.\nMi correo es: ${m}\n${quien ? '\n' + quien + '\n' : ''}`)}`);
      closeSheet();
    },
  });
}
document.addEventListener('click', e => { const b = e.target.closest?.('[data-acceso]'); if (b) pedirAcceso(b.dataset.acceso); });

// ---------- 📄 Una lista de deseos en PDF (versión 119), para quien no usa la app ----------
// Lo hace el propio aparato con jsPDF (gratis, se carga solo al usarlo; la lista no se envía a nadie).
// Fuera: los pausados y, en la lista de otra persona, lo ya cogido o comprado. En la lista propia la app no sabe (ni dice) qué está cogido.
const JSPDF = 'https://cdn.jsdelivr.net/npm/jspdf@4.2.1/dist/jspdf.umd.min.js', JSPDF_SRI = 'sha384-qovJwSBbRDPP5cEjCp8S0UP66wrvnjaa60XMOGzTNanrThcrGfXfnZkvgY8N1KT3';
const APK_PDF = 23;   // .apk 3.2: ShareIn.shareFile admite el nombre del archivo (antes salía como .jpg)
let jspdfCarga = null;
function cargarJspdf() {
  return jspdfCarga ||= new Promise((ok, mal) => {
    if (window.jspdf) return ok(window.jspdf.jsPDF);
    const s = document.createElement('script'); s.src = JSPDF; s.integrity = JSPDF_SRI; s.crossOrigin = 'anonymous';
    s.onload = () => ok(window.jspdf.jsPDF);
    s.onerror = () => { jspdfCarga = null; s.remove(); mal(new Error('Para preparar el PDF hace falta conexión a internet')); };
    document.head.append(s);
  });
}
// Las letras del PDF no tienen emojis ni símbolos raros: se quitan (tildes, ñ y € sí valen)
const pdfTxt = t => String(t ?? '').normalize('NFC').replace(/[‐‑‒]/g, '-').replace(/[^\n\x20-\x7e\xa0-\xff€–—‘’“”•…]/gu, '').replace(/\xa0/g, ' ').replace(/[ \t]+/g, ' ').trim();
// Foto entera sobre fondo blanco, en JPEG (da igual el formato original)
async function pdfFoto(src, lado = 520) {
  let url = src;
  try {
    if (!/^data:/.test(src)) url = URL.createObjectURL(await (await fetch(src)).blob());
    const im = new Image(); await new Promise((ok, mal) => { im.onload = ok; im.onerror = mal; im.src = url; });
    const k = Math.min(1, lado / Math.max(im.naturalWidth, im.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height);
    return { data: c.toDataURL('image/jpeg', .8), w: c.width, h: c.height };
  } catch { return null; } finally { if (url !== src) URL.revokeObjectURL(url); }
}
const pdfDeseos = lid => (lid === 'me' ? myWishes() : visibleWishes(lid).filter(w => { const g = giftFromWish(w.id); return !(g && bought(g)); }))
  .sort((a, b) => (+b.stars || 0) - (+a.stars || 0) || byNew(a, b));
async function listaPdf(ws, quien, mia) {
  const JsPDF = await cargarJspdf(), d = new JsPDF({ unit: 'mm', format: 'a4', compress: true });
  const M = 12, GAP = 6, W = (210 - 2 * M - GAP) / 2, H = 58, PASO = 62, FILAS = 4, TOP = 36, FOTO = 44, PT = .3528;
  const fecha = new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
  const titulo = pdfTxt(quien ? `Lista de deseos de ${quien}` : 'Lista de deseos'), pags = Math.ceil(ws.length / (FILAS * 2));
  const letra = (pt, color, negrita) => { d.setFont('helvetica', negrita ? 'bold' : 'normal'); d.setFontSize(pt); d.setTextColor(color); };
  const lineas = (t, ancho, max) => {
    const l = d.splitTextToSize(t, ancho); if (l.length <= max) return l;
    const r = l.slice(0, max); let u = r[max - 1]; while (u && d.getTextWidth(u + '…') > ancho) u = u.slice(0, -1); r[max - 1] = u.trimEnd() + '…'; return r;
  };
  const corazon = (x, y, s, lleno) => {   // dibujado: las letras del PDF no tienen ♥
    d.setFillColor(lleno ? '#e0435a' : '#e6dfe0');
    d.moveTo(x, y); d.curveTo(x - .75 * s, y - .55 * s, x - .5 * s, y - 1.15 * s, x, y - .7 * s); d.curveTo(x + .5 * s, y - 1.15 * s, x + .75 * s, y - .55 * s, x, y); d.close(); d.fill();
  };
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i], k = i % (FILAS * 2);
    if (!k) {
      if (i) d.addPage();
      letra(20, '#7a1f2e', true); d.text(lineas(titulo, 186, 1), M, 19);
      letra(10, '#555555'); d.text(`A fecha de ${fecha} · ${ws.length} deseo${ws.length === 1 ? '' : 's'}`, M, 25.5);
      d.text(`Pregunta antes de comprar${mia ? ' a otros de la familia' : ''}: puede que alguien ya lo haya cogido después de ese día.`, M, 30.5);
      letra(8.5, '#888888'); d.text('Hecho con Mi Regalario', M, 290); d.text(`${i / (FILAS * 2) + 1} / ${pags}`, 198, 290, { align: 'right' });
    }
    const x = M + (k % 2) * (W + GAP), y = TOP + Math.floor(k / 2) * PASO, tx = x + FOTO + 7, tw = W - FOTO - 10, fin = y + H - 3;
    d.setDrawColor('#dccfcf'); d.setLineWidth(.3); d.roundedRect(x, y, W, H, 3, 3, 'S');
    const links = wishLinks(w).filter(u => /^https?:\/\//i.test(u)), f = w.image && await pdfFoto(w.image), alto = H - 6;
    if (f) {
      const e = Math.min(FOTO / f.w, alto / f.h), fw = f.w * e, fh = f.h * e, fx = x + 3 + (FOTO - fw) / 2, fy = y + 3 + (alto - fh) / 2;
      d.addImage(f.data, 'JPEG', fx, fy, fw, fh);
      if (links[0]) d.link(fx, fy, fw, fh, { url: links[0] });
    } else { d.setFillColor('#f6f0f0'); d.roundedRect(x + 3, y + 3, FOTO, alto, 2, 2, 'F'); letra(9, '#999999'); d.text('Sin foto', x + 3 + FOTO / 2, y + H / 2, { align: 'center' }); }
    let ty = y + 4;
    const pon = (t, pt, color, negrita, max) => {
      t = pdfTxt(t); if (!t) return; letra(pt, color, negrita);
      const al = pt * PT * 1.18, caben = Math.min(max, Math.floor((tope - ty) / al)); if (caben < 1) return;
      for (const l of lineas(t, tw, caben)) { ty += al; d.text(l, tx, ty - al * .22); }
      ty += 1.2;
    };
    const nl = Math.min(links.length, 3), tope = fin - (nl ? nl * 4.6 : 0);
    pon(w.title || (links[0] ? shortLink(links[0]) : 'Sin nombre'), 11, '#222222', true, 4);
    if (+w.stars) { for (let n = 0; n < 5; n++) corazon(tx + 1.7 + n * 4, ty + 3.4, 3.2, n < +w.stars); ty += 5.2; }
    if (hasPrice(w)) pon(priceTxt(w), 11, '#7a1f2e', true, 1);
    if ((w.shop || '').trim()) pon(w.shop, 9, '#444444', false, 2);
    if (w.note) pon(w.note, 8.5, '#666666', false, 5);
    letra(9, '#1a5fb4');
    links.slice(0, 3).forEach((u, n) => {
      const t = nl > 1 ? `Ver en la tienda (${n + 1})` : 'Ver en la tienda', ly = fin - (nl - 1 - n) * 4.6 - .6, an = d.getTextWidth(t);
      d.text(t, tx, ly); d.setDrawColor('#1a5fb4'); d.setLineWidth(.2); d.line(tx, ly + .7, tx + an, ly + .7); d.link(tx, ly - 3.6, an, 4.6, { url: u });
    });
  }
  d.setProperties({ title: titulo, creator: 'Mi Regalario' });
  return { blob: d.output('blob'), pags };
}
async function enviarListaPdf(lid) {
  const mia = lid === 'me', l = listInfo.lists?.[lid], ws = pdfDeseos(lid);
  const quien = ((mia ? listInfo.mine?.owner_name || localStorage.myName : l?.owner_name) || '').trim();
  if (!ws.length) return toast(mia ? 'Tu lista está vacía: añade antes algún deseo.' : 'No queda nada disponible en esta lista.', 3500);
  if (NATIVE) {
    const info = await nativeCall('ShareIn', 'appInfo').catch(() => null);
    if ((info?.versionCode || 0) < APK_PDF) return alert('Para enviar la lista en PDF, primero actualiza la app: Ajustes → «Guía y app» → Actualizar.');
  }
  toast('Preparando el PDF…', 15000);
  let r; try { r = await listaPdf(ws, quien, mia); } catch (e) { diag('PDF lista: ' + (e?.message || e)); return toast(/conexión/.test(e?.message || '') ? e.message : 'No se ha podido preparar el PDF', 4500); }
  toast('PDF listo', 800);
  const nombre = `Lista de deseos${quien ? ' de ' + quien : ''}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').slice(0, 80) + '.pdf';
  const file = new File([r.blob], nombre, { type: 'application/pdf' }), url = URL.createObjectURL(r.blob);
  const puede = NATIVE || !!navigator.canShare?.({ files: [file] });
  // Con botones (y no directo): el iPhone solo deja compartir justo al tocar
  openSheet({
    title: '📄 Lista en PDF', cancelLabel: 'Cerrar',
    body: `<div class="card"><b>${esc(nombre)}</b><div class="muted small">${ws.length} deseo${ws.length === 1 ? '' : 's'} · ${r.pags} página${r.pags === 1 ? '' : 's'}</div>
        <div class="btn-row">${puede ? '<button type="button" class="btn" id="pdfSend">📤 Enviar</button>' : ''}${NATIVE ? '' : `<a class="btn${puede ? ' secondary' : ''}" href="${url}" download="${esc(nombre)}">⬇️ Descargar</a><a class="btn secondary" href="${url}" target="_blank">🖨 Abrir o imprimir</a>`}</div></div>
      <p class="muted small">Es la lista tal y como está hoy: no se actualiza sola.${mia ? ' Los pausados no salen. Puede incluir cosas que alguien ya te haya cogido: la app no te lo dice para no estropear la sorpresa.' : ` No sale lo que ya está cogido o comprado. <b>Mejor no se la mandes a ${esc(quien || 'su dueña')}</b>: vería lo que falta.`}</p>`,
    onOpen: f => {
      const b = f.querySelector('#pdfSend'); if (!b) return;
      b.onclick = async () => {
        if (!NATIVE) return navigator.share({ files: [file] }).catch(() => { });
        try {
          const data = await new Promise(ok => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.readAsDataURL(r.blob); });
          expectReturn();
          await nativeCall('ShareIn', 'shareFile', { data, mime: 'application/pdf', name: nombre, text: '', title: 'Enviar la lista con…' });
        } catch (e) { toast('No se ha podido enviar: ' + (e?.message || ''), 4000); }
      };
    },
  });
}

// ---------- 🧑‍🎄 Encargo pagado: avisar a la otra app (16 dic 2026) ----------
// Mi Cuentario → https://miregalario.web.app/?cfpag=<{id:'mr:<regalo>', c, n, f}> : se marca «Ya me ha pagado» (reimbursed).
// Al revés: al marcar «Ya me ha pagado» aquí, se ofrece https://micuentario.web.app/?mrpag=<{id:'mr:<regalo>', c, debe, p}>
// (allí abre «✔ te lo ha pagado» para poner cómo y a qué cuenta). Lo que llega de allí no se vuelve a ofrecer.
async function recibirPagoCF(d) {
  if (d?.sp) {   // 🎁 parte de un regalo compartido, pagada en Mi Cuentario (versión 137) → pago en el grupo, unido al regalo
    const g = d.id?.startsWith('mr:') ? db.items.get(d.id.slice(3)) : db.list('gift').find(x => x.origen === d.id);
    if (!g || g.kind !== 'gift' || !g.groupId) return toast('No encuentro ese regalo compartido en Mi Regalario (¿lo borraste?)', 4000);
    const gid = g.groupId, m = members(gid).find(x => normName(x.name) === normName(d.n || '')), payer = g.payer || db.userId();
    if (!m) return toast(`No encuentro a ${d.n} en el grupo de «${g.title}». Apúntalo a mano en la ficha del regalo (💸).`, 6000);
    const parte = splitOf(g, m.user_id) * num(g.price), pagado = pagadoDe(g, m.user_id, payer);
    if (pagado >= parte - 0.005) return toast(`✔ ${m.name} ya tenía pagada su parte de «${g.title}»`, 4000);
    const amount = Math.round(Math.min(num(d.a) || parte - pagado, parte - pagado) * 100) / 100;
    await db.save({ kind: 'gpay', groupId: gid, from: m.user_id, to: payer, amount, date: d.f || todayISO(), note: 'Marcado desde Mi Cuentario', giftId: g.id, origen: d.id });
    render(); return toast(`✔ Apuntado: ${m.name} ha pagado ${eur(amount)} de «${g.title}»`, 4500);
  }
  const g = d?.id?.startsWith('mr:') && db.items.get(d.id.slice(3));
  if (!g || g.kind !== 'gift') return toast('No encuentro ese regalo en Mi Regalario (¿lo borraste?)', 4000);
  if (g.reimbursed) return toast(`✔ «${g.title}» ya estaba marcado como pagado`, 3500);
  await db.save({ ...g, reimbursed: true });
  toast(`✔ Marcado: ${d.n || giverName(g)} ya te ha pagado «${g.title}»`, 4000);
}
function ofrecerCobroCF(g) {
  const d = document.createElement('dialog'), n = esc(giverName(g)); d.className = 'mini-dialog';
  d.innerHTML = `<p style="margin-top:0"><b>✔ ${n} ya te ha pagado «${esc(g.title)}»</b></p>
    <p class="muted small">¿Apuntas también el cobro en Mi Cuentario? Allí pones cómo te lo pagó y a qué cuenta entra.</p>
    <button type="button" class="btn" data-v="si" style="width:100%">💸 Apuntar el cobro en Mi Cuentario</button>
    <button type="button" class="btn secondary" data-x style="width:100%;margin-top:8px">Ahora no</button>`;
  document.body.append(d);
  let hecho = false; const fin = () => { if (hecho) return; hecho = true; if (d.open) d.close(); d.remove(); };
  d.querySelector('[data-v]').onclick = () => { fin();
    const url = 'https://micuentario.web.app/?mrpag=' + cfEnc({ id: 'mr:' + g.id, c: g.title || 'Regalo', debe: giverName(g), p: num(g.price) });
    openOtherApp(`✔ ${giverName(g)} ya me ha pagado «${g.title}»\n💸 Apuntar el cobro en Mi Cuentario: ${url}`, url); };
  d.querySelector('[data-x]').onclick = fin; d.addEventListener('close', fin);
  d.showModal();
}

// ---------- 🧳 Guardado en… (versión 140) ----------
// Marca aparte del estado (se puede guardar antes o después de envolver). Es solo mía: elemento 'gsave' sin groupId,
// así no lo ve el grupo aunque el regalo sea compartido. { kind:'gsave', giftId, place }
// Icono según el nombre del sitio (v141)
const ICOS_SITIO = ['🧳', '🛍️', '🎒', '📦', '🏠', '🚗', '🚪', '🗄️', '🧺', '🎄', '📍'];
const icoSitio = n => { const e = gsitiosItem()?.list?.find(x => x.n === n); if (e?.i) return e.i;
  const t = String(n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return /maleta|equipaje/.test(t) ? '🧳' : /bolsa|bolso/.test(t) ? '🛍️' : /mochila/.test(t) ? '🎒' : /caja|trastero/.test(t) ? '📦' : /casa|piso|habitacion/.test(t) ? '🏠' : /coche|garaje/.test(t) ? '🚗' : /armario|cajon|altillo/.test(t) ? '🚪' : '📍'; };
const puedeGuardar = st => st === 'casa' || st === 'envuelto';
const gsaveOf = id => db.list('gsave').find(x => x.giftId === id && !x.deleted);
const guardadoDe = g => (g?.id && gsaveOf(g.id)?.place) || '';
// Mis sitios (v142): un elemento 'gsitios' por cuenta, sin groupId (solo mío, igual en todos mis aparatos): { list: [{ n, i }] }
const gsitiosItem = () => db.list('gsitios').find(x => !x.deleted);
function sitiosBase() {
  const it = gsitiosItem(); if (it) return (it.list || []).map(x => x.n);
  const s = new Set(['Maleta', 'Bolsa']);
  try { JSON.parse(localStorage.sitiosGuardado || '[]').forEach(x => s.add(x)); } catch {}
  return [...s];
}
function sitiosGuardado(extra = '') {
  const s = new Set(sitiosBase());
  db.list('gsave').forEach(x => x.place && !x.deleted && s.add(x.place));
  if (extra) s.add(extra);
  return [...s].sort((a, b) => a.localeCompare(b, 'es'));
}
async function guardarSitios(fn) {
  const it = gsitiosItem();
  const list = it ? (it.list || []).map(x => ({ ...x })) : sitiosGuardado().map(n => ({ n }));
  fn(list);
  await db.save({ ...(it || {}), id: it?.id || await uuidMine('gsitios'), kind: 'gsitios', list, deleted: false });
}
const addSitio = n => sitiosBase().includes(n) ? null : guardarSitios(l => { if (!l.some(x => x.n === n)) l.push({ n }); });
async function setGuardado(giftId, place) {
  place = String(place || '').trim().slice(0, 40);
  const old = gsaveOf(giftId);
  if (!place) { if (old) await db.remove(old.id); return; }
  if (old?.place === place) return;
  await addSitio(place);
  await db.save({ id: old?.id || await uuidMine('gsave:' + giftId), kind: 'gsave', giftId, place, deleted: false });
}
function guardChip(g) {
  if (!puedeGuardar(g.status)) return '';
  const p = guardadoDe(g);
  return p ? `<button type="button" class="chip guardado" data-act="guardar" data-id="${g.id}" title="Dónde lo tienes guardado (solo lo ves tú). Toca para cambiarlo">${icoSitio(p)} ${esc(p)}</button>`
    : `<button type="button" class="chip" data-act="guardar" data-id="${g.id}" title="Marcar dónde lo has guardado (maleta, bolsa…)">＋ 🧳</button>`;
}
const guardOpts = cur => `<option value="">— No está guardado —</option>${sitiosGuardado(cur).map(x => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${icoSitio(x)} ${esc(x)}</option>`).join('')}<option value="__new">＋ Otro sitio…</option>`;
const guardField = g => `<div class="field" id="guardRow" ${puedeGuardar(g.status) ? '' : 'hidden'}><label class="field" style="margin:0"><span>🧳 ¿Dónde lo has guardado? (solo lo ves tú)</span>
    <select name="guardado">${guardOpts(guardadoDe(g))}</select></label>
    <input name="guardNuevo" placeholder="Nombre del sitio (p. ej. Maleta de Navidad)" maxlength="40" hidden style="margin-top:6px"></div>`;
function guardBind(form) {
  const sel = form.elements.guardado, inp = form.elements.guardNuevo; if (!sel) return;
  sel.addEventListener('change', () => { inp.hidden = sel.value !== '__new'; if (!inp.hidden) inp.focus(); });
  const upd = () => { form.querySelector('#guardRow').hidden = !puedeGuardar(form.querySelector('[name="status"]:checked')?.value); };
  form.querySelectorAll('[name="status"]').forEach(r => r.addEventListener('change', upd));
}
const guardIn = fd => { const v = fd.get('guardado') || ''; return v === '__new' ? String(fd.get('guardNuevo') || '').trim() : v; };
function guardarVentana(g) {
  if (!g) return;
  const cur = guardadoDe(g);
  openSheet({
    title: '🧳 ¿Dónde lo has guardado?',
    body: `<p class="muted small" style="margin-top:0">${esc(g.title)} · solo lo ves tú</p>
      <div class="chips wrap">${sitiosGuardado(cur).map(x => `<button type="button" class="chip ${x === cur ? 'on' : ''}" data-sitio="${esc(x)}">${icoSitio(x)} ${esc(x)}</button>`).join('')}</div>
      <label class="field" style="margin-top:10px"><span>U otro sitio</span><input name="nuevo" placeholder="Nombre del sitio" maxlength="40" autocomplete="off"></label>
      ${cur ? `<button type="button" class="btn danger" id="guardQuitar" style="width:100%">Ya no está guardado</button>` : ''}
      <details style="margin-top:14px" ${guardarVentana.abierto ? 'open' : ''}><summary class="small" style="cursor:pointer;color:var(--green)">✏️ Mis sitios (cambiar el icono o borrar)</summary>
        ${sitiosGuardado().map(x => `<div class="row" style="gap:8px;align-items:center;margin-top:8px">
          <select data-ico="${esc(x)}" style="width:auto;padding:4px">${[...new Set([icoSitio(x), ...ICOS_SITIO])].map(i => `<option ${i === icoSitio(x) ? 'selected' : ''}>${i}</option>`).join('')}</select>
          <span class="grow">${esc(x)}</span><button type="button" class="btn small danger" data-borra="${esc(x)}" title="Borrar este sitio">🗑</button></div>`).join('')}</details>`,
    onOpen: form => {
      const reabrir = () => { guardarVentana.abierto = true; closeSheet(); setTimeout(() => { guardarVentana(db.items.get(g.id)); guardarVentana.abierto = false; }, 60); };
      form.querySelectorAll('[data-ico]').forEach(sel => sel.addEventListener('change', async () => {
        const n = sel.dataset.ico; await guardarSitios(l => { const e = l.find(x => x.n === n); if (e) e.i = sel.value; else l.push({ n, i: sel.value }); }); reabrir(); }));
      form.querySelectorAll('[data-borra]').forEach(b => b.addEventListener('click', async () => {
        const n = b.dataset.borra, usan = db.list('gsave').filter(x => !x.deleted && x.place === n && db.items.get(x.giftId) && !db.items.get(x.giftId).deleted);
        if (!confirm(usan.length ? `Hay ${usan.length === 1 ? '1 regalo guardado' : usan.length + ' regalos guardados'} en «${n}». Si lo borras, se les quita la marca. ¿Borrarlo?` : `¿Borrar «${n}» de tus sitios?`)) return;
        for (const x of db.list('gsave').filter(x => !x.deleted && x.place === n)) await db.remove(x.id);
        await guardarSitios(l => { const k = l.findIndex(x => x.n === n); if (k >= 0) l.splice(k, 1); });
        ui.fPlace = ui.fPlace.filter(x => x !== n); toast('Sitio borrado'); reabrir(); }));
      form.querySelectorAll('[data-sitio]').forEach(b => b.addEventListener('click', async () => { await setGuardado(g.id, b.dataset.sitio); closeSheet(); toast(icoSitio(b.dataset.sitio) + ' Guardado en ' + b.dataset.sitio); }));
      form.querySelector('#guardQuitar')?.addEventListener('click', async () => { await setGuardado(g.id, ''); closeSheet(); toast('Marca quitada'); });
    },
    onSave: async fd => {
      const v = String(fd.get('nuevo') || '').trim();
      if (!v) throw new Error('Toca uno de los sitios o escribe uno nuevo.');
      await setGuardado(g.id, v); toast(icoSitio(v) + ' Guardado en ' + v);
    },
  });
}
function placeOk(g) {
  if (!ui.fPlace.length) return true;
  if (!puedeGuardar(g.status)) return false;
  return ui.fPlace.includes(guardadoDe(g) || '__none');
}
function guardFiltro(all) {
  const gs = all.filter(g => puedeGuardar(g.status));
  if (!db.list('gsave').some(x => !x.deleted) && !ui.fPlace.length) return '';
  const n = k => gs.filter(g => k === '__none' ? !guardadoDe(g) : guardadoDe(g) === k).length;
  const sitios = sitiosGuardado().filter(x => n(x) || ui.fPlace.includes(x));
  const on = v => v ? ui.fPlace.includes(v) : !ui.fPlace.length;
  const c = (v, l) => `<button class="chip ${on(v) ? 'on' : ''}" aria-pressed="${on(v)}" data-act="f-place" data-v="${esc(v)}">${l}</button>`;
  return `<div class="chips"><span class="muted small" style="align-self:center">🧳 Dónde está:</span>${c('', 'Da igual')}${sitios.map(x => c(x, `${icoSitio(x)} ${esc(x)} (${n(x)})`)).join('')}${c('__none', `Sin guardar (${n('__none')})`)}</div>
    ${ui.fPlace.join() === '__none' ? `<p class="muted small" style="margin:-4px 4px 8px">En casa o envueltos que aún no has guardado${!ui.fEvent.includes('all') ? ' (de los eventos elegidos abajo)' : ''}.</p>` : ''}`;
}

// ---------- 📅 Entrega acordada (versión 143) ----------
// Pedidos sin seguimiento que te traen a casa o recoges en la tienda un día concreto. En el regalo: entrega = { t:'casa'|'tienda', d:'AAAA-MM-DD', h, lugar }
// (va con el regalo, así en un regalo a medias las demás ven que no es que no se haya enviado). Los avisos solo para quien lo pagó.
// Notificación en el móvil el mismo día: entregas.sql + avisos-push (a las 9:00).
const miEntrega = g => !g.groupId || g.payer === db.userId();
const fechaCorta = iso => { const d = new Date(iso + 'T12:00'); return `${d.getDate()} ${MESES[d.getMonth()].slice(0, 3)}`; };
const diasA = iso => Math.round((new Date(iso + 'T12:00') - new Date(todayISO() + 'T12:00')) / 864e5);
const entregasHoy = () => gifts().filter(g => g.status === 'pedido' && !g.track && g.entrega?.d === todayISO() && miEntrega(g));
function entregaTxt(g, largo = false) {
  const e = g.entrega, k = diasA(e.d), cuando = k === 0 ? 'hoy' : k === 1 ? 'mañana' : k === -1 ? 'ayer' : 'el ' + fechaCorta(e.d);
  const h = e.h ? ` (${e.h})` : '', l = e.lugar ? ` en ${e.lugar}` : '';
  if (largo) return e.t === 'tienda' ? `🏬 <b>${cap1(cuando)} tienes que recoger «${esc(g.title)}»</b>${esc(l + h)}` : `🏠 <b>${cap1(cuando)} te traen «${esc(g.title)}»</b>${esc(h)}`;
  return e.t === 'tienda' ? `🏬 Recoger ${cuando}${l}${h}` : `🏠 Te lo traen ${cuando}${h}`;
}
const cap1 = t => t.charAt(0).toUpperCase() + t.slice(1);
function entregaPlano(g) {   // sin HTML, para la campanita
  const e = g.entrega, k = diasA(e.d), cuando = k === 0 ? 'Hoy' : k === 1 ? 'Mañana' : 'El ' + fechaCorta(e.d);
  return e.t === 'tienda' ? `🏬 ${cuando} tienes que recoger «${g.title}»${e.lugar ? ' en ' + e.lugar : ''}${e.h ? ' (' + e.h + ')' : ''}.` : `🏠 ${cuando} te traen «${g.title}»${e.h ? ' (' + e.h + ')' : ''}.`;
}
const entregaChip = g => `<button type="button" class="chip track ent${diasA(g.entrega.d) <= 0 ? ' entrega-ya' : ''}" data-act="entrega" data-id="${g.id}" title="Entrega acordada: toca para cambiarla o quitarla">${esc(entregaTxt(g))}</button>`;
function entregaForm(g) {
  if (!g) return;
  const e = g.entrega || {};
  openSheet({
    title: '📅 Entrega acordada',
    body: `<p class="muted small" style="margin-top:0">${esc(g.title)} · para pedidos sin seguimiento que te traen o recoges un día concreto</p>
      <div class="field"><div class="seg">
        <label><input type="radio" name="t" value="casa" ${e.t !== 'tienda' ? 'checked' : ''}><span>🏠<br>Me lo traen a casa</span></label>
        <label><input type="radio" name="t" value="tienda" ${e.t === 'tienda' ? 'checked' : ''}><span>🏬<br>Lo recojo en la tienda</span></label></div></div>
      <label class="field" id="entLugar" ${e.t === 'tienda' ? '' : 'hidden'}><span>¿Dónde?</span><input name="lugar" value="${esc(e.lugar || g.shop || '')}" placeholder="Por ejemplo, IKEA Alcorcón" maxlength="60"></label>
      <label class="field"><span>¿Qué día?</span><input type="date" name="d" value="${esc(e.d || '')}" required></label>
      <label class="field"><span>Hora o franja (opcional)</span><input name="h" value="${esc(e.h || '')}" placeholder="Por ejemplo, de 9 a 14" maxlength="30"></label>
      ${e.d ? `<button type="button" class="btn danger" id="entQuitar" style="width:100%">Quitar la entrega acordada</button>` : ''}`,
    onOpen: form => {
      form.querySelectorAll('[name="t"]').forEach(r => r.addEventListener('change', () => { form.querySelector('#entLugar').hidden = form.querySelector('[name="t"]:checked').value !== 'tienda'; }));
      form.querySelector('#entQuitar')?.addEventListener('click', async () => { const x = { ...db.items.get(g.id) }; delete x.entrega; await db.save(x); closeSheet(); toast('Entrega quitada'); });
    },
    onSave: async fd => {
      const d = String(fd.get('d') || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Pon el día.');
      const t = fd.get('t') === 'tienda' ? 'tienda' : 'casa';
      const ent = { t, d, h: String(fd.get('h') || '').trim(), ...(t === 'tienda' ? { lugar: String(fd.get('lugar') || '').trim() } : {}) };
      await db.save({ ...db.items.get(g.id), entrega: ent });
      toast(t === 'tienda' ? '🏬 Apuntado: te avisaré el día antes y ese día' : '🏠 Apuntado: te avisaré el día antes y ese día', 3500);
      checkEntregas();
    },
  });
}
// Campanita: el día antes y el mismo día
async function checkEntregas() {
  let added = 0;
  for (const g of gifts().filter(g => g.status === 'pedido' && !g.track && g.entrega?.d && miEntrega(g))) {
    const k = diasA(g.entrega.d); if (k !== 0 && k !== 1) continue;
    if (await addNotice(`entrega:${g.id}:${g.entrega.d}:${k}`, { src: 'entrega', giftId: g.id, text: entregaPlano(g) })) added++;
  }
  if (added) renderBell();
}
// Al abrir la app, el mismo día: aviso grande (una vez al día por regalo y aparato)
function entregaGrande(tries = 0) {
  const today = todayISO(), [day, ids = ''] = (localStorage.entregaGrande || '').split(':');
  const seen = day === today ? ids.split(',') : [];
  const hoy = entregasHoy().filter(g => !seen.includes(g.id));
  if (!hoy.length) return;
  if ((sheet.open || document.querySelector('dialog[open]')) && tries < 40) return setTimeout(() => entregaGrande(tries + 1), 1500);
  localStorage.entregaGrande = today + ':' + [...seen, ...hoy.map(g => g.id)].join(',');
  const dlg = document.createElement('dialog');
  dlg.className = 'mini-dialog entrega-dlg';
  dlg.innerHTML = `<div style="font-size:3rem;text-align:center">${hoy.some(g => g.entrega.t === 'tienda') ? '🏬' : '🏠'}</div>
    <h2 style="text-align:center;margin:4px 0 12px">¡Hoy!</h2>
    ${hoy.map(g => `<div class="card clickable" data-g="${g.id}" style="display:flex;gap:10px;align-items:center">${g.photo ? `<img class="thumb" src="${g.photo}" alt="">` : '<div class="thumb">🎁</div>'}<div>${entregaTxt(g, true)}</div></div>`).join('')}
    <div class="btn-row" style="justify-content:center"><button type="button" class="btn" data-x>Entendido</button></div>`;
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector('[data-x]').onclick = () => dlg.close();
  dlg.querySelectorAll('[data-g]').forEach(c => c.addEventListener('click', () => { dlg.close(); const g = db.items.get(c.dataset.g); if (g) giftForm(viewGift(g)); }));
  dlg.addEventListener('close', () => dlg.remove());
}

// ---------- 🕰 Después del evento (historial, 1.ª tanda, 18 dic 2026) ----------
// Al día siguiente de un evento, pregunta qué pasó con mis regalos comprados de ese evento que aún no están en ✅ Entregado
// (las ideas no: quedan en la ficha como «💡 Ideas sin usar»). Solo los míos (sin grupo o los pagué yo), como en las entregas.
// En el regalo: dadoEl (día en que se dio), luego (no volver a preguntar hasta ese día), final:'nodado' (lo devolví / ya no está),
// eraPara {e, n, i, d, p?} (no se dio en ese evento: lo guardé para otra ocasión o es para otra persona; p = para quién era).
const porConfirmar = ev => gifts().filter(g => g.eventId === ev.id && bought(g) && g.status !== 'entregado' && !g.final
  && (!g.luego || g.luego <= todayISO()) && miEntrega(g));
const eventosPorConfirmar = () => events().filter(e => isPast(e) && porConfirmar(e).length)
  .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
async function checkConfirmar() {
  let added = 0;
  for (const e of eventosPorConfirmar())
    if (await addNotice(`confirmar:${e.id}`, { src: 'confirmar', eventId: e.id, text: `${e.icon || '📅'} ¿Cómo fue ${e.name}? Cuéntame si entregaste los regalos.` })) added++;
  if (added) renderBell();
}
function confirmarEvento(ev) {
  const gs = porConfirmar(ev);
  if (!gs.length) return toast('Ya está todo confirmado ✔', 2500);
  const pids = [...new Set(gs.map(g => g.personId || ''))];
  const evOpt = list => `<option value="">Sin evento todavía</option>` + list.map(e => `<option value="${e.id}">${esc(evName(e))}${e.date ? ' · ' + fmtDate(e.date) : ''}</option>`).join('');
  const OPC = [['dado', '✅ Entregado'], ['luego', '⏳ Aún no, se lo daré'], ['guardo', '🎁 No se lo di: lo guardo'], ['otra', '🔁 Es para otra persona'], ['nodado', '🗑 Lo devolví / ya no está']];
  openSheet({
    title: `¿Cómo fue ${ev.name}?`, saveLabel: 'Guardar', cancelLabel: 'Luego',
    body: `<p class="muted small" style="margin-top:0">${ev.icon || '📅'} ${ev.date ? fmtDate(ev.date) + ' · ' : ''}Dime qué pasó con cada regalo. Lo que no marques te lo volveré a preguntar.</p>
      <button type="button" class="btn secondary" id="cfTodo" style="width:100%;margin-bottom:6px">✅ Todo entregado</button>
      ${pids.map(pid => `<h3 class="falta-h">${pid && person(pid) ? esc(person(pid).name) : 'Sin persona'}</h3>` + gs.filter(g => (g.personId || '') === pid).map(g => `<div class="card conf-g" data-g="${g.id}">
        <div class="row" style="gap:10px;align-items:center">${g.photo ? `<img class="thumb" src="${g.photo}" alt="">` : '<div class="thumb">🎁</div>'}
          <div class="grow"><b>${esc(g.title)}</b><div class="muted small">${statusOf(g.status)[2]} ${statusOf(g.status)[1]}${g.luego ? ' · ⏳ me dijiste que aún no' : ''}</div></div></div>
        <div class="chips wrap" style="padding-top:6px">${OPC.filter(o => o[0] !== 'otra' || !g.groupId).map(o => `<label class="chip conf-o"><input type="radio" name="c_${g.id}" value="${o[0]}" hidden>${o[1]}</label>`).join('')}</div>
        <div class="conf-x" data-x="guardo" hidden><label class="field"><span>¿Para cuándo lo guardas?</span><select name="ge_${g.id}">${evOpt(activeEvents().filter(e => inEvent(e, g.personId)))}</select></label></div>
        <div class="conf-x" data-x="otra" hidden><label class="field"><span>¿Para quién?</span><select name="op_${g.id}"><option value="">Elige…</option>${people().filter(p => p.id !== g.personId).map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
          <label class="field"><span>¿Para qué evento?</span><select name="oe_${g.id}">${evOpt(activeEvents())}</select></label></div>
      </div>`).join('')).join('')}`,
    onOpen: form => {
      const sync = c => { const v = c.querySelector('input:checked')?.value; c.querySelectorAll('.conf-o').forEach(l => l.classList.toggle('on', l.querySelector('input').checked)); c.querySelectorAll('.conf-x').forEach(x => { x.hidden = x.dataset.x !== v; }); };
      form.querySelectorAll('.conf-g').forEach(c => c.addEventListener('change', () => sync(c)));
      form.querySelector('#cfTodo').onclick = () => form.querySelectorAll('.conf-g').forEach(c => { c.querySelector('input[value="dado"]').checked = true; sync(c); });
    },
    onSave: async fd => {
      for (const g of gs) if (fd.get('c_' + g.id) === 'otra' && !fd.get('op_' + g.id)) throw new Error(`Elige para quién es «${g.title}».`);
      const era = { e: ev.id, n: ev.name, i: ev.icon || '📅', d: ev.date || '' };
      let n = 0;
      for (const g0 of gs) {
        const v = fd.get('c_' + g0.id); if (!v) continue;
        const g = { ...db.items.get(g0.id) }; delete g.luego;
        if (v === 'dado') { g.status = 'entregado'; g.dadoEl = ev.date || todayISO(); }
        else if (v === 'luego') g.luego = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
        else if (v === 'nodado') g.final = 'nodado';
        else if (v === 'guardo') { g.eraPara = era; g.eventId = fd.get('ge_' + g0.id) || ''; }
        else if (v === 'otra') { g.eraPara = { ...era, p: g0.personId }; g.personId = fd.get('op_' + g0.id); g.alsoFor = []; g.eventId = fd.get('oe_' + g0.id) || ''; }
        await db.save(g); n++;
        const e2 = g.eventId && db.items.get(g.eventId);   // la persona entra en el evento nuevo, como al guardar un regalo
        if (e2 && g.personId && !inEvent(e2, g.personId)) await db.save({ ...e2, people: [...(e2.people || []), g.personId] });
      }
      toast(n ? `✔ Apuntado${n < gs.length ? ' (lo demás te lo volveré a preguntar)' : ''}` : 'No has marcado nada', 3000);
    },
  });
}
// Ficha de la persona: «💡 Ideas sin usar» e «🕰 Historial» (eventos pasados por años), plegados
function histPersona(pasados, sinUsar, grp, abierto) {
  let h = '';
  if (sinUsar.length) h += `<details class="hist"${abierto ? ' open' : ''}><summary>💡 Ideas sin usar (${sinUsar.length})</summary>
    <p class="muted small" style="margin:6px 4px">Ideas de eventos que ya pasaron. Te pueden servir para otra ocasión: ábrela y cámbiale el evento.</p>
    ${sinUsar.map(g => giftRow(g, false, true)).join('')}</details>`;
  if (pasados.length) {
    const n = new Set(pasados.flatMap(([, l]) => l.map(g => g.id))).size;
    const years = [...new Set(pasados.map(([e]) => (e.date || '').slice(0, 4)))];
    h += `<details class="hist"${abierto ? ' open' : ''}><summary>🕰 Historial · ${n} ${n === 1 ? 'regalo' : 'regalos'} en ${pasados.length} ${pasados.length === 1 ? 'evento' : 'eventos'}</summary>
      ${years.map(y => { const ps = pasados.filter(([e]) => (e.date || '').slice(0, 4) === y);
        return `<details class="hist-y"${abierto || years.length === 1 ? ' open' : ''}><summary>${y || 'Sin fecha'} (${ps.reduce((s, [, l]) => s + l.length, 0)})</summary>${ps.map(grp).join('')}</details>`; }).join('')}</details>`;
  }
  return h;
}

// ---------- 📜 Pantalla Historial (2.ª tanda, 18 dic 2026; botón en la barra de abajo) ----------
// Entran: regalos de eventos pasados, los que no se dieron en un evento (eraPara: van con aquel evento y con la persona de entonces)
// y los entregados sin evento. Cómo acabó (`histFin`): dado / pend (sin entregar) / guardo (guardado o para otra persona) / nodado / idea.
// Filtros en ui.h*: persona, año, tipo de evento (cumpleaños juntos; los demás por nombre sin el año), cómo acabó y quién lo regalaba.
const histEv = g => g._h ? { id: 'h:' + (g.ev || '') + (g.d || ''), name: g.ev || 'Sin ocasión', icon: g.icon || '🎁', date: g.d || '' } : g.eraPara ? { id: g.eraPara.e, name: g.eraPara.n, icon: g.eraPara.i, date: g.eraPara.d } : eventOf(g.eventId);
const histFecha = g => g._h ? g.d || '' : histEv(g)?.date || g.dadoEl || '';
const histPids = g => g._h ? [g.personId] : g.eraPara?.p ? [g.eraPara.p] : forPids(g);
const histFin = g => g._h ? g.fin || 'dado' : g.final === 'nodado' ? 'nodado' : g.eraPara ? 'guardo' : isIdea(g) ? 'idea' : g.status === 'entregado' ? 'dado' : 'pend';
const histTipo = ev => !ev ? 'Sin evento' : ev.icon === '🎂' || /^cumple/i.test(ev.name) ? '🎂 Cumpleaños' : `${ev.icon || '📅'} ${ev.name.replace(/\s*\d{4}\s*$/, '')}`;
const histQuien = g => g._h ? (g.de ? 'otros' : g.quien ? 'encargo' : 'yo') : g.groupId ? 'medias' : isMine(g) ? 'yo' : 'encargo';
const histTodos = () => gifts().filter(g => g.eraPara || isPast(eventOf(g.eventId)) || (g.status === 'entregado' && !eventOf(g.eventId))).concat(hgifts().map(h => ({ ...h, _h: true })));
const HIST_FIN = [['', 'Todos'], ['dado', '✅ Entregados'], ['pend', '⏳ Sin entregar'], ['guardo', '↪ Guardados o para otra'], ['nodado', '🗑 No se dieron'], ['idea', '💡 Ideas sin usar']];
function histFiltrar(sinFin = false) {
  const q = normText(ui.hQ || '');
  return histTodos().filter(g => {
    const fin = histFin(g);
    if (!sinFin && (ui.hFin.length ? !ui.hFin.includes(fin) : fin === 'idea')) return false;   // «Todos» = todo menos las ideas sin usar
    if (ui.hPerson.length && !histPids(g).some(p => ui.hPerson.includes(p))) return false;
    if (ui.hYear.length && !ui.hYear.includes(histFecha(g).slice(0, 4))) return false;
    if (ui.hTipo.length && !ui.hTipo.includes(histTipo(histEv(g)))) return false;
    if (ui.hWho.length && !ui.hWho.includes(histQuien(g))) return false;
    if (q && !normText([g.title, g.shop, g.notes, g.quien, ...histPids(g).map(pid => person(pid)?.name)].filter(Boolean).join(' ')).includes(q)) return false;
    return true;
  });
}
const H_FILTROS = ['hFin', 'hPerson', 'hYear', 'hTipo', 'hWho'];
const histLimpiar = () => { ui.hQ = ''; for (const k of H_FILTROS) ui[k] = []; };
function viewHistorial() {
  const todos = histTodos();
  if (!todos.length) return histBotones() + `<div class="empty"><b>📜</b>Aún no hay nada en el historial.<br>
    <span class="small">Cuando pase un evento, aquí verás lo que regalaste a cada persona, lo que no llegaste a dar y las ideas que no usaste.</span></div>`;
  const years = [...new Set(todos.map(g => histFecha(g).slice(0, 4)).filter(Boolean))].sort().reverse();
  const tipos = [...new Set(todos.map(g => histTipo(histEv(g))))].sort((a, b) => a.localeCompare(b, 'es'));
  const pids = [...new Set(todos.flatMap(histPids))].filter(person).sort((a, b) => person(a).name.localeCompare(person(b).name, 'es'));
  const on = (k, v) => v ? ui[k].includes(v) : !ui[k].length;
  const chip = (k, v, l) => `<button class="chip ${on(k, v) ? 'on' : ''}" aria-pressed="${on(k, v)}" data-act="h-f" data-k="${k}" data-v="${esc(v)}">${l}</button>`;
  // Desplegables: cada cosa que se elige se suma y sale debajo como botón; elegirla otra vez o tocar su ✕ la quita
  const puestos = [];
  const sel = (k, l, opts) => {
    puestos.push(...opts.filter(([v]) => ui[k].includes(v)).map(([v, t]) => `<button class="chip on" data-act="h-f" data-k="${k}" data-v="${esc(v)}" aria-label="Quitar ${esc(t)}">${esc(t)} ✕</button>`));
    return `<select data-hsel="${k}" style="width:100%;min-width:0;padding:6px 8px">${[['', l + (ui[k].length ? ` (${ui[k].length})` : '')], ...opts].map(([v, t]) => `<option value="${esc(v)}">${v && ui[k].includes(v) ? '✔ ' : ''}${esc(t)}</option>`).join('')}</select>`;
  };
  const hay = ui.hQ || H_FILTROS.some(k => ui[k].length);
  return histBotones() + `<input id="hSearch" type="search" placeholder="🔍 Buscar: masajeador, libro, una tienda…" value="${esc(ui.hQ || '')}" autocomplete="off" style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:12px;font-size:1rem;background:#fff;margin-bottom:10px">
    <div class="chips wrap">${HIST_FIN.map(([v, l]) => chip('hFin', v, l)).join('')}</div>
    <div class="hist-sels">
      ${sel('hPerson', '👪 Personas', pids.map(pid => [pid, person(pid).name]))}
      ${years.length > 1 ? sel('hYear', '📆 Años', years.map(y => [y, y])) : ''}
      ${tipos.length > 1 ? sel('hTipo', '📅 Eventos', tipos.map(t => [t, t])) : ''}
      ${sel('hWho', '🎁 Quién lo regaló', [['yo', 'Lo regalaba yo'], ['encargo', '🧑‍🎄 Encargos u otra persona'], ['medias', '🤝 A medias'], ['otros', '📥 Del historial de otros']])}
    </div>
    ${puestos.length ? `<div class="chips wrap">${puestos.join('')}</div>` : ''}
    ${hay ? `<div style="margin:2px 4px 8px"><button class="link small" data-act="h-clear">✕ Quitar los filtros</button></div>` : ''}
    <div id="histList"></div>`;
}
function renderHistList() {
  const box = $('#histList'); if (!box) return;
  const gs = histFiltrar(), gasto = sum(gs.filter(g => !g._h && isMine(g) && bought(g) && histFin(g) !== 'nodado').map(myCost));
  if (!gs.length) { box.innerHTML = `<div class="card muted small">No hay nada con estos filtros.</div>`; return; }
  const porEv = new Map();
  for (const g of gs.sort((a, b) => histFecha(b).localeCompare(histFecha(a)))) {
    const e = histEv(g), k = e ? normText(e.name) + '|' + (e.date || '') : '_';
    if (!porEv.has(k)) porEv.set(k, { e, l: [] });
    porEv.get(k).l.push(g);
  }
  let year = null, h = `<p class="muted small" style="margin:4px 4px 10px">${gs.length} ${gs.length === 1 ? 'regalo' : 'regalos'}${gasto ? ` · ${eur(gasto)} gastados (tu parte)` : ''}</p>`;
  for (const { e, l } of porEv.values()) {
    const y = (e?.date || histFecha(l[0])).slice(0, 4) || 'Sin fecha';
    if (y !== year) { h += `<h2 class="hist-year">${y}</h2>`; year = y; }
    h += `<h3 class="falta-h">${e ? `${e.icon || '📅'} ${esc(e.name)}` : '❔ Sin evento'} <span class="muted small">${e?.date?.length === 10 ? fmtDate(e.date) : ''}</span></h3>`
      + l.map(g => g._h ? hRow(g) : giftRow(g, true, false)).join('');
  }
  box.innerHTML = h;
}
function bindHistorial() {
  renderHistList();
  const s = $('#hSearch');
  s?.addEventListener('input', () => { ui.hQ = s.value; renderHistList(); });
  document.querySelectorAll('[data-hsel]').forEach(x => x.addEventListener('change', () => { ui[x.dataset.hsel] = marcar(ui[x.dataset.hsel], x.value); render(); }));
}

// ---------- 📜 Historial: lo que faltaba (3.ª tanda, 18 dic 2026) ----------
// hgift = regalo del historial que no está entre mis regalos, sin groupId (solo mío):
//   ✍️ apuntado a mano «de otros años» (manual) o 📥 importado del PDF que me pasa otra persona (de = quién me lo pasó).
//   {kind:'hgift', personId, title, ev, icon, d ('AAAA-MM-DD' o 'AAAA'), fin, shop, quien (quién lo regaló; vacío = yo), de, manual}
// hmap = quién es quién en los historiales de cada persona {kind:'hmap', de, m: {su id de persona: mi id | '__never'}}.
//   «No me interesa» solo se recuerda si se marca «No volver a preguntar por ella».
// PDF: los datos van escondidos en las propiedades del PDF (Subject = 'MRHIST1:' + base64 del JSON).
const hgifts = () => db.list('hgift').filter(h => !h.deleted);
const HFIN_CHIP = { dado: '✅ Entregado', pend: '⏳ Sin entregar', guardo: '↪ No se dio en ese evento', nodado: '🗑 No se dio', idea: '💡 Idea sin usar' };
const hRow = h => `<div class="card row clickable" data-act="h-edit" data-id="${h.id}">
  <div class="thumb">${h.manual ? '✍️' : '📥'}</div>
  <div class="grow"><div class="title">${esc(h.title)}</div>
    <div class="muted small">${esc(person(h.personId)?.name || '¿?')}${h.shop ? ' · ' + esc(h.shop) : ''}</div>
    <div class="chips wrap" style="padding:5px 0 0"><span class="chip">${HFIN_CHIP[h.fin || 'dado'] || ''}</span>${h.quien ? `<span class="chip giver">🎁 Se lo regaló ${esc(h.quien)}</span>` : ''}${h.de ? `<span class="chip" title="Viene del historial que te pasó">📥 De ${esc(h.de)}</span>` : ''}</div></div></div>`;
const histBotones = () => `<div class="btn-row" style="margin:0 0 10px;flex-wrap:wrap">
  <button class="btn secondary small" data-act="h-manual">✍️ Regalo de otros años</button>
  <button class="btn secondary small" data-act="h-pdf">📄 Enviar en PDF</button>
  <button class="btn secondary small" data-act="h-import">📥 Importar un historial</button></div>`;
function histPersonaBoton(pid) {
  const n = hgifts().filter(h => h.personId === pid).length;
  if (!n && !histTodos().some(g => histPids(g).includes(pid))) return '';
  return `<div class="btn-row"><button class="btn secondary small" data-act="h-persona" data-id="${pid}">📜 Ver su historial completo${n ? ` (con ${n} de otros años o de otras personas)` : ''}</button></div>`;
}

// ⚠️ «¿Ya se lo regalaste?»: algo parecido ya entregado a esa persona (mis regalos o el historial)
function yaRegalado(pid, title, exceptId) {
  const c = [
    ...gifts().filter(g => g.id !== exceptId && g.status === 'entregado' && isFor(g, pid)).map(g => {
      const e = eventOf(g.eventId);
      return { t: g.title, cuando: e ? e.name + (e.date && !/\d{4}$/.test(e.name) ? ' ' + e.date.slice(0, 4) : '') : '', quien: g.groupId || isMine(g) ? 'tú' : giverName(g) };
    }),
    ...hgifts().filter(h => h.personId === pid && (h.fin || 'dado') === 'dado').map(h => ({ t: h.title, cuando: h.ev || (h.d || '').slice(0, 4), quien: h.quien || 'tú' })),
  ];
  return c.map(x => ({ ...x, s: pedParecido(title, x.t) })).filter(x => x.s >= .5).sort((a, b) => b.s - a.s)[0] || null;
}

// ✍️ Regalo de otros años (antes de usar la app)
const OCASIONES = [['Navidad', '🎄', '12-25'], ['Nochebuena', '🎄', '12-24'], ['Reyes', '👑', '01-06'], ['Cumpleaños', '🎂', ''], ['Amigo invisible', '🎅', '12-20'], ['Santo', '😇', ''], ['Aniversario', '💞', ''], ['Día de la Madre', '💐', '05-01'], ['Día del Padre', '👔', '03-19']];
function histManualForm(h = {}) {
  if (!people().length) return toast('Primero añade a la persona en «Personas».', 3500);
  const ocas = (h.ev || '').replace(/\s*\d{4}$/, ''), anio = (h.d || '').slice(0, 4) || String(new Date().getFullYear() - 1);
  openSheet({
    title: h.id ? '✍️ Regalo de otros años' : '✍️ Apuntar un regalo de otros años',
    body: `<p class="muted small" style="margin-top:0">Para que el historial también tenga lo que regalaste antes de usar la app.</p>
      <label class="field"><span>¿Para quién?</span><select name="pid">${people().map(p => `<option value="${p.id}" ${p.id === (h.personId || ui.hPerson[0]) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label class="field"><span>¿Qué le regalaron?</span><input name="t" value="${esc(h.title || '')}" placeholder="Por ejemplo, masajeador de cuello" maxlength="120"></label>
      <div style="display:grid;grid-template-columns:1fr 2fr;gap:8px">
        <label class="field"><span>Año</span><input name="y" type="number" min="1950" max="2100" value="${esc(anio)}" inputmode="numeric"></label>
        <label class="field"><span>¿En qué ocasión?</span><input name="o" list="ocasList" value="${esc(ocas)}" placeholder="Navidad, cumpleaños…" maxlength="40"><datalist id="ocasList">${OCASIONES.map(o => `<option value="${o[0]}">`).join('')}</datalist></label></div>
      <label class="field"><span>¿Quién se lo regaló? (vacío = tú)</span><input name="q" value="${esc(h.quien || '')}" placeholder="Por ejemplo, mi hermana Patri" maxlength="60"></label>
      ${h.id ? '<button type="button" class="btn danger" id="hBorrar" style="width:100%">🗑 Quitar del historial</button>' : ''}`,
    onOpen: f => f.querySelector('#hBorrar')?.addEventListener('click', async () => { if (!confirm(`¿Quitar «${h.title}» del historial?`)) return; await db.remove(h.id); closeSheet(); toast('Quitado'); }),
    onSave: async fd => {
      const t = String(fd.get('t') || '').trim(), y = String(fd.get('y') || '').trim(), o = String(fd.get('o') || '').trim(), pid = fd.get('pid');
      if (!t) throw new Error('Escribe qué le regalaron.');
      if (!/^\d{4}$/.test(y)) throw new Error('Pon el año (por ejemplo, 2023).');
      const oc = OCASIONES.find(x => normText(x[0]) === normText(o)) || (/cumple/i.test(o) ? OCASIONES[3] : null), p = person(pid);
      const md = oc?.[0] === 'Cumpleaños' && p?.bday?.m ? `${String(p.bday.m).padStart(2, '0')}-${String(p.bday.d).padStart(2, '0')}` : oc?.[2] || '';
      await db.save({ ...h, kind: 'hgift', manual: true, personId: pid, title: t, ev: o ? `${oc?.[0] === 'Cumpleaños' || !oc ? o.charAt(0).toUpperCase() + o.slice(1) : oc[0]} ${y}` : y, icon: oc?.[1] || '🎁', d: md ? `${y}-${md}` : y, fin: 'dado', quien: String(fd.get('q') || '').trim() });
      toast('✍️ Apuntado en el historial');
    },
  });
}
function histVer(h) {
  if (!h || h.deleted) return;
  if (h.manual) return histManualForm(h);
  openSheet({
    title: '📥 ' + h.title, cancelLabel: 'Cerrar',
    body: `<div class="card small"><div>Para <b>${esc(person(h.personId)?.name || '¿?')}</b>${h.ev ? ` · ${esc(h.icon || '')} ${esc(h.ev)}` : ''}${(h.d || '').length === 10 ? ` · ${fmtDate(h.d)}` : ''}</div>
      <div>${HFIN_CHIP[h.fin || 'dado']}${h.quien ? ` · se lo regaló ${esc(h.quien)}` : ''}${h.shop ? ` · ${esc(h.shop)}` : ''}</div>
      <div class="muted">Viene del historial que te pasó ${esc(h.de || '¿?')}.</div></div>
      <button type="button" class="btn danger" id="hBorrar" style="width:100%">🗑 Quitar de mi historial</button>`,
    onOpen: f => f.querySelector('#hBorrar').onclick = async () => { await db.remove(h.id); closeSheet(); toast('Quitado'); },
  });
}

// 📄 Historial en PDF (con lo que se ve en la pantalla, según los filtros) para mandarlo por WhatsApp
const miNombre = () => (localStorage.myName || listInfo.mine?.owner_name || '').trim();
const histNombres = () => ui.hPerson.map(p => person(p)?.name).filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' y $1');
function histPdfVentana() {
  const base = ui.hFin.length ? histFiltrar() : histFiltrar(true);
  if (!base.filter(g => !(g._h && g.de)).length) return toast('No hay nada que enviar con estos filtros.', 3000);
  const hay = f => base.some(g => histFin(g) === f);
  openSheet({
    title: '📄 Historial en PDF', saveLabel: 'Preparar',
    body: `<p class="muted small" style="margin-top:0">Sale lo que tienes en la pantalla con los filtros puestos${ui.hPerson.length ? ` (solo ${esc(histNombres())})` : ''}. Lo que te pasaron otras personas no se incluye.</p>
      <label class="field"><span>Tu nombre (para que sepan de quién es)</span><input name="yo" value="${esc(miNombre())}" maxlength="40" placeholder="Por ejemplo, Anuska"></label>
      <label class="check"><input type="checkbox" name="pr"> 💶 Con los precios</label>
      ${!ui.hFin.length && hay('idea') ? '<label class="check"><input type="checkbox" name="id"> 💡 Con las ideas sin usar</label>' : ''}
      ${!ui.hFin.length && (hay('nodado') || hay('guardo')) ? '<label class="check"><input type="checkbox" name="nd"> 🗑 Con los que no se llegaron a dar</label>' : ''}
      <p class="muted small">Si quien lo recibe usa Mi Regalario, puede meterlo en su historial: en el móvil, compartiendo el PDF con la app; en el PC, con «📥 Importar un historial».</p>`,
    onSave: async fd => {
      const yo = String(fd.get('yo') || '').trim(); if (!yo) throw new Error('Escribe tu nombre.');
      if (!localStorage.myName) localStorage.myName = yo;
      const gs = base.filter(g => !(g._h && g.de)).filter(g => ui.hFin.length || ['dado', 'pend'].includes(histFin(g)) || (fd.get('id') && histFin(g) === 'idea') || (fd.get('nd') && ['nodado', 'guardo'].includes(histFin(g))));
      if (!gs.length) throw new Error('Con esas casillas no queda nada que enviar.');
      setTimeout(() => histPdfEnviar(gs, yo, !!fd.get('pr')), 50);
    },
  });
}
const b64Utf8 = s => { const b = new TextEncoder().encode(s); let r = ''; for (let i = 0; i < b.length; i += 8192) r += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(r); };
async function histPdf(gs, yo, precios) {
  const JsPDF = await cargarJspdf(), d = new JsPDF({ unit: 'mm', format: 'a4', compress: true });
  const M = 14, FOTO = 18, FILA = 23, PT = .3528, para = histNombres();
  const titulo = pdfTxt(`Historial de regalos${para ? ' de ' + para : ''}`), fecha = new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
  const letra = (pt, color, negrita) => { d.setFont('helvetica', negrita ? 'bold' : 'normal'); d.setFontSize(pt); d.setTextColor(color); };
  const corta = (t, ancho) => { t = pdfTxt(t); if (d.getTextWidth(t) <= ancho) return t; while (t && d.getTextWidth(t + '…') > ancho) t = t.slice(0, -1); return t.trimEnd() + '…'; };
  const FIN = { dado: 'Entregado', pend: 'Sin entregar', guardo: 'No se dio en ese evento', nodado: 'No se dio', idea: 'Idea sin usar' };
  const orden = [...gs].sort((a, b) => histFecha(b).localeCompare(histFecha(a)));
  let y = 0, pag = 0, anio = null;
  const pie = () => { letra(8.5, '#888888'); d.text('Hecho con Mi Regalario', M, 290); d.text(String(pag), 196, 290, { align: 'right' }); };
  const nueva = () => { if (pag) d.addPage(); pag++; y = 18; if (pag === 1) { letra(20, '#7a1f2e', true); d.text(titulo, M, y); y += 7; letra(10, '#555555'); d.text(pdfTxt(`De ${yo} · a fecha de ${fecha} · ${gs.length} regalo${gs.length === 1 ? '' : 's'}`), M, y); y += 8; } pie(); };
  nueva();
  for (const g of orden) {
    const an = histFecha(g).slice(0, 4) || 'Sin fecha';
    if (an !== anio) { if (y + 10 + FILA > 284) nueva(); letra(14, '#1f4d3a', true); d.text(an, M, y + 5); y += 9; anio = an; }
    if (y + FILA > 284) nueva();
    d.setDrawColor('#e4dfd6'); d.setLineWidth(.3); d.roundedRect(M, y, 182, FILA - 3, 2, 2, 'S');
    const f = !g._h && g.photo && await pdfFoto(g.photo, 200);
    if (f) { const e = Math.min(FOTO / f.w, FOTO / f.h); d.addImage(f.data, 'JPEG', M + 1 + (FOTO - f.w * e) / 2, y + 1 + (FOTO - f.h * e) / 2, f.w * e, f.h * e); }
    else { d.setFillColor('#f6f3ee'); d.roundedRect(M + 1, y + 1, FOTO, FOTO, 1.5, 1.5, 'F'); }
    const tx = M + FOTO + 5, tw = 182 - FOTO - 8, ev = histEv(g);
    letra(11, '#222222', true); d.text(corta(g.title || 'Sin nombre', tw), tx, y + 5.5);
    const quien = g._h ? g.quien : g.groupId ? 'a medias' : isMine(g) ? '' : giverName(g);
    letra(9, '#444444'); d.text(corta([histPids(g).map(pid => person(pid)?.name).filter(Boolean).join(', '), ev ? ev.name : '', (ev?.date || '').length === 10 ? fmtDate(ev.date) : ''].filter(Boolean).join(' · '), tw), tx, y + 10.5);
    letra(9, histFin(g) === 'dado' ? '#2e7d32' : '#8a6d00'); d.text(corta([FIN[histFin(g)], quien ? `lo regaló ${quien}` : '', g.shop, precios && !g._h && hasPrice(g) ? priceTxt(g) : ''].filter(Boolean).join(' · '), tw), tx, y + 15.5);
    y += FILA;
  }
  const datos = { v: 1, de: yo, g: orden.map(g => ({ i: g.id, t: g.title || '', p: person(histPids(g)[0])?.name || '', pi: histPids(g)[0] || '', e: histEv(g)?.name || '', c: histEv(g)?.icon || '', d: histFecha(g), f: histFin(g), s: g.shop || '',
    q: g._h ? g.quien || '' : g.groupId ? `${yo} y otras personas (a medias)` : isMine(g) ? '' : giverName(g) })) };
  d.setProperties({ title: titulo, creator: 'Mi Regalario', subject: 'MRHIST1:' + b64Utf8(JSON.stringify(datos)) });
  return { blob: d.output('blob'), pags: pag, titulo };
}
async function histPdfEnviar(gs, yo, precios) {
  if (NATIVE) { const info = await nativeCall('ShareIn', 'appInfo').catch(() => null); if ((info?.versionCode || 0) < APK_PDF) return alert('Para enviar el PDF, primero actualiza la app: Ajustes → «Guía y app» → Actualizar.'); }
  toast('Preparando el PDF…', 15000);
  let r; try { r = await histPdf(gs, yo, precios); } catch (e) { diag('PDF historial: ' + (e?.message || e)); return toast(/conexión/.test(e?.message || '') ? e.message : 'No se ha podido preparar el PDF', 4500); }
  toast('PDF listo', 800);
  const nombre = r.titulo.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').slice(0, 80) + '.pdf';
  const file = new File([r.blob], nombre, { type: 'application/pdf' }), url = URL.createObjectURL(r.blob);
  const puede = NATIVE || !!navigator.canShare?.({ files: [file] });
  openSheet({
    title: '📄 Historial en PDF', cancelLabel: 'Cerrar',
    body: `<div class="card"><b>${esc(nombre)}</b><div class="muted small">${gs.length} regalo${gs.length === 1 ? '' : 's'} · ${r.pags} página${r.pags === 1 ? '' : 's'}</div>
      <div class="btn-row">${puede ? '<button type="button" class="btn" id="pdfSend">📤 Enviar</button>' : ''}${NATIVE ? '' : `<a class="btn${puede ? ' secondary' : ''}" href="${url}" download="${esc(nombre)}">⬇️ Descargar</a><a class="btn secondary" href="${url}" target="_blank">🖨 Abrir o imprimir</a>`}</div></div>
      <p class="muted small">Es el historial tal y como está hoy. Mejor no se lo mandes a quien sale en él: vería sus regalos.</p>`,
    onOpen: f => {
      const b = f.querySelector('#pdfSend'); if (!b) return;
      b.onclick = async () => {
        if (!NATIVE) return navigator.share({ files: [file] }).catch(() => { });
        try {
          const data = await new Promise(ok => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.readAsDataURL(r.blob); });
          expectReturn();
          await nativeCall('ShareIn', 'shareFile', { data, mime: 'application/pdf', name: nombre, text: '', title: 'Enviar el historial con…' });
        } catch (e) { toast('No se ha podido enviar: ' + (e?.message || ''), 4000); }
      };
    },
  });
}

// 📥 Importar el historial que me pasa otra persona (el mismo PDF)
async function datosHistPdf(file) {
  try {
    const lib = await cargarPdfjs(), pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const s = (await pdf.getMetadata())?.info?.Subject || '';
    if (!s.startsWith('MRHIST1:')) return null;
    const d = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s.slice(8)), c => c.charCodeAt(0))));
    return d?.v === 1 && Array.isArray(d.g) ? d : null;
  } catch { return null; }
}
function histImportarBoton() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'application/pdf,.pdf';
  inp.onchange = async () => {
    const f = inp.files?.[0]; if (!f) return;
    toast('Leyendo el PDF…', 3000);
    const d = await datosHistPdf(f);
    if (!d) return toast('Ese PDF no es un historial de Mi Regalario (tiene que ser el que se hace con «📄 Enviar en PDF»).', 6000);
    importarHistorial(d);
  };
  inp.click();
}
const hmapDe = de => db.list('hmap').find(x => !x.deleted && normName(x.de) === normName(de));
function personaParecida(nombre) {
  const n = normName(nombre), ps = people();
  return ps.find(p => normName(p.name) === n)
    || ps.find(p => { const m = normName(p.name); return m.length > 2 && (n.includes(m) || m.includes(n)); })
    || ps.find(p => { const a = normName(p.name).split(/\s+/), b = n.split(/\s+/); return a.some(w => w.length > 3 && b.some(v => v.length > 3 && v.slice(0, 3) === w.slice(0, 3))); });
}
function importarHistorial(d) {
  const de = String(d.de || 'alguien').trim(), map = hmapDe(de)?.m || {};
  const gente = [...new Map(d.g.filter(x => x.pi).map(x => [x.pi, x.p])).entries()];
  if (!gente.length) return toast('Ese historial está vacío.', 3000);
  const cuenta = pi => d.g.filter(x => x.pi === pi).length;
  const opt = (v, t, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(t)}</option>`;
  openSheet({
    title: `📥 Historial de ${de}`, saveLabel: 'Importar',
    body: `<p class="muted small" style="margin-top:0">${d.g.length} regalo${d.g.length === 1 ? '' : 's'} de ${gente.length} persona${gente.length === 1 ? '' : 's'}. Dime quién es quién para ti (me acordaré para la próxima vez).</p>
      ${gente.map(([pi, nom], k) => {
        const yaEs = map[pi] && map[pi] !== '__never' && person(map[pi]) ? map[pi] : '', nunca = map[pi] === '__never', sug = yaEs || (!nunca && personaParecida(nom)?.id) || '';
        return `<div class="card hi-p" data-k="${k}"><label class="field" style="margin:0"><span>¿Quién es «${esc(nom)}» para ti? <span class="muted">(${cuenta(pi)} regalo${cuenta(pi) === 1 ? '' : 's'})</span></span>
          <select name="m_${k}">${opt('', 'Elige…', !sug && !nunca)}${people().map(p => opt(p.id, p.name, p.id === sug)).join('')}${opt('__new', '＋ Es nueva: añadirla', false)}${opt('__no', '🙅 No me interesa', nunca)}</select></label>
          <label class="check hi-never" ${nunca ? '' : 'hidden'}><input type="checkbox" name="n_${k}" ${nunca ? 'checked' : ''}> No volver a preguntar por ella</label></div>`;
      }).join('')}`,
    onOpen: f => f.querySelectorAll('.hi-p').forEach(c => c.querySelector('select').addEventListener('change', e => { c.querySelector('.hi-never').hidden = e.target.value !== '__no'; })),
    onSave: async fd => {
      const elegido = gente.map((_, k) => fd.get('m_' + k));
      const falta = gente.find((_, k) => !elegido[k]);
      if (falta) throw new Error(`Dime quién es «${falta[1]}» (o elige «No me interesa»).`);
      const m = { ...map }, aMi = {};
      for (let k = 0; k < gente.length; k++) {
        const [pi, nom] = gente[k]; let v = elegido[k];
        if (v === '__new') v = (await db.save({ kind: 'person', name: nom, evMigrated: true, notes: '', photo: null, bday: null })).id;
        if (v === '__no') { if (fd.get('n_' + k)) m[pi] = '__never'; else delete m[pi]; continue; }
        m[pi] = v; aMi[pi] = v;
      }
      const hm = hmapDe(de);
      await db.save({ ...(hm || {}), id: hm?.id || await uuidMine('hmap:' + normName(de)), kind: 'hmap', de, m });
      let nuevos = 0, cambiados = 0;
      for (const x of d.g) {
        const pid = aMi[x.pi]; if (!pid) continue;
        const id = await uuidMine('hgift:' + normName(de) + ':' + x.i), ya = db.items.get(id);
        await db.save({ ...(ya || {}), id, kind: 'hgift', personId: pid, title: x.t, ev: x.e, icon: x.c, d: x.d, fin: x.f, shop: x.s, quien: x.q || de, de, deleted: false });
        ya && !ya.deleted ? cambiados++ : nuevos++;
      }
      toast(nuevos || cambiados ? `📥 ${nuevos} regalo${nuevos === 1 ? '' : 's'} añadido${nuevos === 1 ? '' : 's'} a tu historial${cambiados ? ` (${cambiados} ya estaban)` : ''}` : 'No se ha importado nada', 4500);
      histLimpiar(); setTimeout(() => go('historial'), 100);
    },
  });
}

// Recordar si «🎁 Ya me lo han regalado» está abierto al volver a dibujar la lista
document.addEventListener('toggle', e => { if (e.target.id === 'gotBox') ui.gotOpen = e.target.open; }, true);
