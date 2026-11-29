import { db } from '../shared/firebase.js';
import '../shared/auth.js';
import { logActividad } from '../shared/actividad.js';
import {
  collection, doc, getDoc, getDocs, setDoc, deleteDoc, addDoc, updateDoc, query, orderBy, where, writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";

await window.authGuard('acceso_vm');

// ─────────────────────────────────────────
//   CONSTANTES
// ─────────────────────────────────────────
const ROLES_VM = [
  { id: 'VM_PRESIDENTE',                label: 'Presidente' },
  { id: 'VM_ORACION',                   label: 'Oración' },
  { id: 'VM_TESOROS',                   label: 'Discurso Tesoros' },
  { id: 'VM_JOYAS',                     label: 'Perlas escondidas' },
  { id: 'VM_LECTURA',                   label: 'Lectura Bíblica' },
  { id: 'VM_MINISTERIO_CONVERSACION',   label: 'Min. Conversación' },
  { id: 'VM_MINISTERIO_REVISITA',       label: 'Min. Revisita' },
  { id: 'VM_MINISTERIO_ESCENIFICACION', label: 'Min. Escenificación' },
  { id: 'VM_MINISTERIO_DISCURSO',       label: 'Min. Discurso' },
  { id: 'VM_VIDA_CRISTIANA',            label: 'Vida Cristiana' },
  { id: 'VM_ESTUDIO_CONDUCTOR',         label: 'Conductor Estudio' },
  // "¿Qué diría?" (análisis con el auditorio en Seamos Mejores Maestros).
  // Los ancianos son elegibles siempre, tengan o no el rol marcado; el rol sirve
  // para habilitar a un siervo ministerial concreto. Ver pubsQueDiria().
  { id: 'VM_QUE_DIRIA',                 label: '¿Qué diría?' },
];

// Roles VM que requieren ser varón (mujeres nunca pueden ocuparlos)
const ROLES_VM_SOLO_VARON = [
  'VM_PRESIDENTE','VM_ORACION','VM_TESOROS','VM_JOYAS','VM_LECTURA',
  'VM_MINISTERIO_DISCURSO','VM_VIDA_CRISTIANA','VM_ESTUDIO_CONDUCTOR',
  'VM_QUE_DIRIA',
];

// Roles VM que además requieren privilegio (anciano o siervo ministerial).
// La auto-asignación los prioriza fuertemente para estos roles.
// NOTA: VM_MINISTERIO_DISCURSO NO va acá — el discurso de "Seamos Mejores
// Maestros" es una parte de estudiante que puede dar cualquier varón capacitado
// (≠ del Discurso de Tesoros de 10 min, que sí es VM_TESOROS y privilegiado).
const ROLES_VM_SOLO_PRIVILEGIADO = [
  'VM_PRESIDENTE','VM_ORACION','VM_TESOROS','VM_JOYAS',
  'VM_VIDA_CRISTIANA','VM_ESTUDIO_CONDUCTOR','VM_QUE_DIRIA',
];

// Tipo de parte ministerio → rol VM requerido
const TIPO_MIN_ROL = {
  'conversacion':   'VM_MINISTERIO_CONVERSACION',
  'revisita':       'VM_MINISTERIO_REVISITA',
  'escenificacion': 'VM_MINISTERIO_ESCENIFICACION',
  'discurso':       'VM_MINISTERIO_DISCURSO',
  // "¿Qué diría?" y cualquier otro análisis con el auditorio dentro de Seamos
  // Mejores Maestros: NO es parte de estudiante. Solo sala principal y sin ayudante.
  // Rol propio (no comparte cola con Vida Cristiana) para poder acotar quién la da:
  // ancianos + los siervos ministeriales con el rol marcado. Ver pubsQueDiria().
  'analisis':       'VM_QUE_DIRIA',
};

// Qué rol VM se requiere para cada tipo de slot (slots estáticos)
const SLOT_ROL = {
  'presidente':              'VM_PRESIDENTE',
  'oracionApertura':         'VM_ORACION',
  'oracionCierre':           'VM_ORACION',
  'tesoros.discurso':        'VM_TESOROS',
  'tesoros.joyas':           'VM_JOYAS',
  'tesoros.lecturaBiblica':  'VM_LECTURA',
  'tesoros.lecturaBiblica.ayudante': 'VM_LECTURA',
  'vidaCristiana':           'VM_VIDA_CRISTIANA',
  'estudio.conductor':       'VM_ESTUDIO_CONDUCTOR',
  // ministerio: dinámico por tipo (ver getRolParaSlot)
  // estudio.lector: lo gestiona el módulo Asignaciones
};

// Semana de la visita del superintendente: no se abre la sala auxiliar y el
// Estudio Bíblico de la congregación se reemplaza por su discurso.
const ROL_SUPERINTENDENTE      = 'SUPERINTENDENTE_CIRCUITO';
const VM_TITULO_DISCURSO_SUPER = 'Discurso del superintendente de circuito';

// ─────────────────────────────────────────
//   ESTADO
// ─────────────────────────────────────────
let congreId    = null;
let congreNombre = null;
let publicadores = [];
let semanaData  = null;  // programa de la semana actualmente cargada/editada
let _semanaModificada = false;
let modoEncargado = false;
let vmInitReady = false;
let tieneAuxiliar = false;
let presidenteEsOradorFinal = false;
let semanasLista      = [];  // cache para navegación encargado (orden desc)
let pubFecha          = null; // fecha activa en vista pública
let vmEspeciales      = {};   // { 'YYYY-MM-DD' (lunes) → { tipo, fechaEvento } }
let vmScriptUrl       = null; // Apps Script URL para exportar a Sheets
let vmSheetUrl        = null; // URL de la planilla (solo lectura) para verificar el export
let vmMesesCache      = {};   // { 'YYYY-MM': { encargadoSalaAuxId } }
let vmPublicadoresLoaded = false;
let vmEspecialesLoaded = false;
let vmMirrorSyncStarted = false;

function privateModuleConfigRef() {
  return doc(db, 'congregaciones', congreId, 'config_privada', 'modulos');
}

function vmMesRef(mesISO) {
  return doc(db, 'congregaciones', congreId, 'vmMeses', mesISO);
}

function vmPublicConfigRef() {
  return doc(db, 'congregaciones', congreId, 'vm_config', 'publico');
}

function vmPublicadoresCol() {
  return collection(db, 'congregaciones', congreId, 'vm_publicadores');
}

function vmProgramaCol() {
  return collection(db, 'congregaciones', congreId, 'vm_programa');
}

function vmEspecialesCol() {
  return collection(db, 'congregaciones', congreId, 'vm_especiales');
}

function toPublicVmSemana(semana) {
  return {
    fecha: semana.fecha,
    cancionApertura: semana.cancionApertura || null,
    cancionIntermedia: semana.cancionIntermedia || null,
    cancionCierre: semana.cancionCierre || null,
    presidente: semana.presidente || null,
    oracionApertura: semana.oracionApertura || null,
    oracionCierre: semana.oracionCierre || null,
    tesoros: semana.tesoros || {},
    ministerio: semana.ministerio || [],
    sinSalaAux: semana.sinSalaAux === true,
    vidaCristiana: semana.vidaCristiana || [],
    estudioBiblico: semana.estudioBiblico || {},
    updatedAt: Date.now(),
  };
}

async function syncVmPublicConfig() {
  await setDoc(vmPublicConfigRef(), {
    nombre: congreNombre || congreId,
    tieneAuxiliar: tieneAuxiliar === true,
    updatedAt: Date.now(),
  });
}

// Valor comparable de un doc de espejo: sin updatedAt y con claves ordenadas
function _espejoClave(v) {
  if (Array.isArray(v)) return v.map(_espejoClave);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((o, k) => {
      if (k !== 'updatedAt' && v[k] !== undefined) o[k] = _espejoClave(v[k]);
      return o;
    }, {});
  }
  return v;
}

// Deja `col` igual a `deseados` ({id: data}) tocando solo lo que cambió: escribe lo nuevo o
// distinto y borra lo que sobra. Antes se borraba todo y se reescribía, y mientras tanto el
// visor público veía el programa vacío.
async function syncEspejo(col, deseados) {
  const existing = await getDocs(col);
  const ops = [];
  const vistos = new Set();
  existing.docs.forEach(d => {
    vistos.add(d.id);
    if (!(d.id in deseados)) ops.push(b => b.delete(d.ref));
    else if (JSON.stringify(_espejoClave(d.data())) !== JSON.stringify(_espejoClave(deseados[d.id]))) {
      ops.push(b => b.set(d.ref, deseados[d.id]));
    }
  });
  Object.keys(deseados).forEach(id => {
    if (!vistos.has(id)) ops.push(b => b.set(doc(col, id), deseados[id]));
  });
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach(op => op(batch));
    await batch.commit();
  }
}

async function replaceVmPublicadores() {
  const deseados = {};
  publicadores.forEach(p => {
    deseados[String(p.id)] = { id: String(p.id), nombre: p.nombre || '' };
  });
  await syncEspejo(vmPublicadoresCol(), deseados);
}

async function replaceVmEspecialesPublicos() {
  const deseados = {};
  Object.entries(vmEspeciales).forEach(([fecha, esp]) => {
    deseados[fecha] = { tipo: esp?.tipo || null, fechaEvento: esp?.fechaEvento || null };
  });
  await syncEspejo(vmEspecialesCol(), deseados);
}

async function syncVmProgramaCompleto() {
  const snap = await getDocs(collection(db, 'congregaciones', congreId, 'vidaministerio'));
  const deseados = {};
  snap.docs
    .map(d => d.data())
    .filter(s => s?.fecha && /^\d{4}-\d{2}-\d{2}$/.test(s.fecha))
    .forEach(s => { deseados[s.fecha] = toPublicVmSemana(s); });
  await syncEspejo(vmProgramaCol(), deseados);
}

const VM_TIPO_LABELS = {
  conmemoracion:   'Conmemoración',
  superintendente: 'Visita superintendente',
  asamblea:        'Asamblea',
};
const VM_TIPO_COLORS = {
  conmemoracion:   '#E8C94A',
  superintendente: '#7F77DD',
  asamblea:        '#F09595',
};

// ─────────────────────────────────────────
//   UTILS
// ─────────────────────────────────────────
// fmtDateLocal disponible como global desde ui-utils.js
const fmtDate = fmtDateLocal;

// Normaliza cualquier formato de fecha a YYYY-MM-DD
function parseFechaIso(f) {
  if (!f) return lunesDeHoy();
  if (/^\d{4}-\d{2}-\d{2}$/.test(f)) return f;
  // Formato DD/MM/YYYY (legacy)
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(f)) {
    const [dd, mm, yyyy] = f.split('/');
    return `${yyyy}-${mm}-${dd}`;
  }
  return lunesDeHoy();
}

function fmtDisplay(iso) {
  iso = parseFechaIso(iso);
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function fmtDisplaySemana(iso) {
  const dias = ['dom','lun','mar','mié','jue','vie','sáb'];
  const d = new Date(iso + 'T12:00:00');
  return `${dias[d.getDay()]} ${fmtDisplay(iso)}`;
}

// Muestra el día de la reunión (miércoles +2 días desde el lunes, martes +1 para superintendente)
function fmtDisplayReunion(iso, esSuper) {
  const DIAS = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + (esSuper ? 1 : 2));
  return `${DIAS[d.getDay()]} ${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`;
}

function lunesDeDate(input) {
  const d = input instanceof Date ? new Date(input) : new Date(input + 'T12:00:00');
  const day = d.getDay(); // 0=dom, 1=lun, ..., 6=sáb
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return fmtDate(d);
}

function lunesDeHoy() {
  return lunesDeDate(new Date());
}

// ─────────────────────────────────────────
//   PUBLICADORES
// ─────────────────────────────────────────
function pubsConRol(rol) {
  // "¿Qué diría?" tiene su propio criterio y NO usa el fallback de abajo:
  // si no hay nadie habilitado, el slot queda vacío en vez de ofrecerse a cualquiera.
  if (rol === 'VM_QUE_DIRIA') return pubsQueDiria();

  let base = publicadores.filter(p => p.activo !== false && (p.roles || []).includes(rol));
  // Fallback a todos los activos si nadie tiene ese rol VM todavía
  if (base.length === 0) base = publicadores.filter(p => p.activo !== false);
  // Roles de solo varón: nunca incluir mujeres explícitas (sexo === 'M'),
  // ni siquiera vía fallback. Evita asignar una hermana a Lectura/Tesoros/etc.
  if (ROLES_VM_SOLO_VARON.includes(rol)) base = base.filter(p => p.sexo !== 'M');
  return base;
}

function pubNombresConRol(rol) {
  return pubsConRol(rol).map(p => p.nombre);
}

function esSemanaSuper(fecha) {
  return vmEspeciales[fecha]?.tipo === 'superintendente';
}

// Sala auxiliar efectiva de una semana: la congregación puede tenerla habilitada,
// pero en la semana del superintendente no se abre.
// `semana` es opcional: pasarla siempre que se tenga a mano (es lo más confiable).
// Sin ella se busca por fecha en la semana abierta o en el cache de navegación.
function auxEnSemana(fecha, semana) {
  if (!tieneAuxiliar || esSemanaSuper(fecha)) return false;
  // Marca por semana: casos puntuales en que no se abre la auxiliar (ej. un problema
  // en el Salón). Se guarda en el doc de la semana, no en la congregación.
  const s = semana || semanaPorFecha(fecha);
  return s?.sinSalaAux !== true;
}

// Doc de una semana: la abierta si coincide, o la del cache de navegación.
function semanaPorFecha(fecha) {
  if (semanaData && semanaData.fecha === fecha) return semanaData;
  return semanasLista.find(s => s.fecha === fecha) || null;
}

// "Necesidades de la congregación": parte de Vida Cristiana que siempre da un anciano.
// El título de WOL viene con variantes ("Necesidades locales", o con la duración
// pegada: "Necesidades de la congregación(7 mins.)"), así que se matchea normalizado.
function esNecesidadesLocales(titulo) {
  return /necesidades\s*(de\s*la\s*congregacion|locales)/.test(norm(titulo));
}

// Análisis con el auditorio dentro de "Seamos Mejores Maestros" — hoy es "¿Qué diría?"
// (aparece por primera vez la semana del 21-27 sep 2026). WOL la numera como una parte
// más de la sección, pero no la da un estudiante: la presenta el presidente de la reunión
// u otro anciano o siervo ministerial capacitado, sin ayudante y solo en la sala principal.
// Se detecta por título ("¿Qué diría?" / "¿Qué dirías?") o por la instrucción
// ("Análisis con el auditorio"), que es el marcador genérico de este formato.
function esAnalisisAuditorio(titulo, instruccion) {
  const t = norm(`${titulo || ''} ${instruccion || ''}`);
  return /\bque\s+diria(s|n)?\b/.test(t) || /analisis\s+con\s+el\s+auditorio/.test(t);
}

function esAnalisisMin(parte) {
  return parte?.tipo === 'analisis';
}

// Partes de ministerio de una sola persona (sin ayudante)
function minSinAyudante(parte) {
  return parte?.tipo === 'discurso' || esAnalisisMin(parte);
}

// Partes de ministerio que no se dan en la sala auxiliar
function minSinSalaAux(parte) {
  return esAnalisisMin(parte);
}

// Semanas generadas antes de que existiera el tipo 'analisis' tienen "¿Qué diría?"
// guardada como conversación, con ayudante y sala auxiliar. Se reclasifica al abrirlas
// y se limpian esos campos. Devuelve true si tocó algo (para marcar el dirty state).
function reclasificarAnalisisMin(semana) {
  let cambio = false;
  // Si la lista de hermanos todavía no cargó, no se limpia ningún titular: se prefiere
  // dejar el dato como está antes que borrarlo por no poder validarlo.
  const habilitados = publicadores.length ? new Set(pubsQueDiria().map(p => p.id)) : null;
  (semana?.ministerio || []).forEach(p => {
    if (!p || esAnalisisMin(p)) return;
    if (!esAnalisisAuditorio(p.titulo, p.instruccion)) return;
    p.tipo = 'analisis';
    delete p.ayudante;
    delete p.salaAux;
    // El titular que había venía de la cola de estudiantes (puede ser una hermana o un
    // publicador sin privilegio): si no puede dar esta parte, se libera el slot para
    // que lo tome el ✦ Auto o el encargado a mano.
    if (p.pubId && habilitados && !habilitados.has(p.pubId)) p.pubId = null;
    cambio = true;
  });
  return cambio;
}

// ¿El slot `vidaCristiana.N` de la semana abierta es la parte de Necesidades?
function esSlotNecesidades(key) {
  const m = /^vidaCristiana\.(\d+)$/.exec(key);
  if (!m || !semanaData) return false;
  return esNecesidadesLocales(semanaData.vidaCristiana?.[Number(m[1])]?.titulo);
}

function ancianosActivos() {
  return publicadores.filter(p => p.activo !== false && (p.roles || []).includes('ANCIANO'));
}

// Quiénes pueden dar "¿Qué diría?": todos los ancianos activos (sin necesidad de
// marcarles nada) más los siervos ministeriales que tengan el rol `VM_QUE_DIRIA`
// marcado en su ficha. El resto no entra, ni siquiera por fallback.
// El presidente de la reunión queda excluido aparte, en la auto-asignación.
function pubsQueDiria() {
  return publicadores.filter(p => {
    if (p.activo === false || p.sexo === 'M') return false;
    const roles = p.roles || [];
    if (roles.includes('ANCIANO')) return true;
    return roles.includes('SIERVO_MINISTERIAL') && roles.includes('VM_QUE_DIRIA');
  });
}

// Superintendente de circuito cargado en la lista de hermanos (null si no hay).
function pubSuperintendente() {
  return publicadores.find(p =>
    p.activo !== false && (p.roles || []).includes(ROL_SUPERINTENDENTE)
  ) || null;
}

// Datos de la última parte de Vida Cristiana: estudio normal, o el discurso del
// superintendente en su semana de visita.
function estudioDeSemana(s) {
  const est = s.estudioBiblico || {};
  if (esSemanaSuper(s.fecha)) {
    return {
      esSuper:   true,
      titulo:    VM_TITULO_DISCURSO_SUPER,
      duracion:  est.duracion ?? 30,
      conductor: est.conductor || null,
      lector:    null,
    };
  }
  return {
    esSuper:   false,
    titulo:    est.titulo || '',
    duracion:  est.duracion ?? 30,
    conductor: est.conductor || null,
    lector:    est.lector || null,
  };
}

function nombreDePub(pubId) {
  if (!pubId) return null;
  const p = publicadores.find(x => x.id === pubId);
  return p ? p.nombre : null;
}

function pubIdDeNombre(nombre) {
  if (!nombre) return null;
  const p = publicadores.find(x => x.nombre === nombre);
  return p ? p.id : null;
}

// ─────────────────────────────────────────
//   DATOS DEL SLOT (getters/setters)
// ─────────────────────────────────────────
function getSlotPubId(key) {
  if (!semanaData) return null;
  const parts = key.split('.');
  switch (parts[0]) {
    case 'presidente':      return semanaData.presidente;
    case 'oracionApertura': return semanaData.oracionApertura;
    case 'oracionCierre':   return semanaData.oracionCierre;
    case 'tesoros':
      if (parts[2] === 'ayudante') return semanaData.tesoros?.[parts[1]]?.ayudante;
      return semanaData.tesoros?.[parts[1]]?.pubId;
    case 'ministerio': {
      const idx = parseInt(parts[1]);
      if (parts[2] === 'salaAux') {
        return parts[3] === 'ayudante'
          ? semanaData.ministerio?.[idx]?.salaAux?.ayudante
          : semanaData.ministerio?.[idx]?.salaAux?.pubId;
      }
      if (parts[2] === 'ayudante') return semanaData.ministerio?.[idx]?.ayudante;
      return semanaData.ministerio?.[idx]?.pubId;
    }
    case 'vidaCristiana': {
      const idx = parseInt(parts[1]);
      return semanaData.vidaCristiana?.[idx]?.pubId;
    }
    case 'estudio':
      return parts[1] === 'conductor'
        ? semanaData.estudioBiblico?.conductor
        : semanaData.estudioBiblico?.lector;
    default: return null;
  }
}

function setSlotPubId(key, pubId) {
  if (!semanaData) return;
  _marcarModificada();
  const parts = key.split('.');
  switch (parts[0]) {
    case 'presidente':      semanaData.presidente = pubId; break;
    case 'oracionApertura': semanaData.oracionApertura = pubId; break;
    case 'oracionCierre':   semanaData.oracionCierre   = pubId; break;
    case 'tesoros':
      if (!semanaData.tesoros[parts[1]]) break;
      if (parts[2] === 'ayudante') semanaData.tesoros[parts[1]].ayudante = pubId;
      else semanaData.tesoros[parts[1]].pubId = pubId;
      break;
    case 'ministerio': {
      const idx = parseInt(parts[1]);
      if (!semanaData.ministerio[idx]) break;
      if (parts[2] === 'salaAux') {
        if (!semanaData.ministerio[idx].salaAux) semanaData.ministerio[idx].salaAux = {};
        if (parts[3] === 'ayudante') semanaData.ministerio[idx].salaAux.ayudante = pubId;
        else semanaData.ministerio[idx].salaAux.pubId = pubId;
      } else if (parts[2] === 'ayudante') {
        semanaData.ministerio[idx].ayudante = pubId;
      } else {
        semanaData.ministerio[idx].pubId = pubId;
      }
      break;
    }
    case 'vidaCristiana': {
      const idx = parseInt(parts[1]);
      if (!semanaData.vidaCristiana[idx]) break;
      semanaData.vidaCristiana[idx].pubId = pubId;
      break;
    }
    case 'estudio':
      if (!semanaData.estudioBiblico) semanaData.estudioBiblico = {};
      if (parts[1] === 'conductor') semanaData.estudioBiblico.conductor = pubId;
      else semanaData.estudioBiblico.lector = pubId;
      break;
  }
}

function getRolParaSlot(key) {
  const parts = key.split('.');
  if (parts[0] === 'ministerio') {
    const idx = parseInt(parts[1]);
    const tipo = semanaData?.ministerio?.[idx]?.tipo || 'conversacion';
    return TIPO_MIN_ROL[tipo] || 'VM_MINISTERIO_CONVERSACION';
  }
  if (parts[0] === 'vidaCristiana') return SLOT_ROL['vidaCristiana'];
  return SLOT_ROL[key] || null;
}

function keyToId(key) {
  return key.replace(/\./g, '-');
}

// ─────────────────────────────────────────
//   NAVEGACIÓN
// ─────────────────────────────────────────
function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  document.getElementById('btn-home').classList.toggle('visible', id !== 'view-cover');
  window.scrollTo(0, 0);   // cada pantalla arranca arriba (si no, quedaba a la altura de la anterior)
}

window.goToCover = function() {
  // Sin rol de encargado la portada no sirve (solo tiene «Ver programa», donde ya está): la casita
  // vuelve directo al menú de módulos en vez de dejarlo en una pantalla intermedia.
  if (!puedeVerComoEncargado() && !puedeS89()) { window.location.href = '../index.html#menu'; return; }
  showView('view-cover');
};

function puedeVerComoEncargado() {
  const u = window.currentUser;
  if (!u) return false;
  const roles = u.appRoles || (u.appRol ? [u.appRol] : []);
  return roles.some(r => ['admin_general', 'admin_congre', 'encargado_vm'].includes(r));
}

// Ayudante de VM (rol ayudante_vm): solo los papelitos S-89. No es encargado, así que todo lo lee
// de los espejos públicos (usaEspejoPublico) y no ve el botón Encargado.
function puedeS89() {
  return !puedeVerComoEncargado() && window.hasPermission?.('s89_vm') === true;
}

window.goToPin = function() {
  if (!vmInitReady || !puedeVerComoEncargado()) return;
  modoEncargado = true;
  goToMenuEnc();
};

window.goToVerPrograma = async function() {
  if (!vmInitReady) return;
  pubFecha = lunesDeHoy();
  mostrarProgramaPublicoCargando();
  showView('view-programa-pub');
  await ensureVmLookupsLoaded();
  scheduleVmMirrorSync();
  await cargarProgramaPublico();
};

// El invitado (sin cuenta) ve solo la semana actual: sin flechas para cambiar de semana
const soloSemanaActual = () => !!window.currentUser?.isAnonymous;

// Título + cargador en la vista pública, para mostrarla antes de tener los datos
function mostrarProgramaPublicoCargando() {
  document.querySelectorAll('#view-programa-pub .pub-nav')
    .forEach(b => { b.style.display = soloSemanaActual() ? 'none' : ''; });
  document.getElementById('pub-semana-titulo').textContent = 'Semana del ' + fmtDisplay(pubFecha);
  document.getElementById('pub-contenido').innerHTML =
    '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
}

window.navSemanaPublico = async function(dir) {
  if (soloSemanaActual()) return;
  const base = parseFechaIso(pubFecha);
  pubFecha = base; // normalizar antes de navegar
  const d = new Date(base + 'T12:00:00');
  d.setDate(d.getDate() + dir * 7);
  pubFecha = isNaN(d.getTime()) ? lunesDeHoy() : fmtDate(d);
  await cargarProgramaPublico();
};

window.navSemana = async function(dir) {
  if (!semanasLista.length || !semanaData) return;
  await _confirmarSiModificada();
  // semanasLista está en orden desc: dir=+1 (siguiente/más nueva) → índice menor
  const idx = semanasLista.findIndex(s => s.fecha === semanaData.fecha);
  if (idx === -1) return;
  const nextIdx = idx + (-dir);
  if (nextIdx >= 0 && nextIdx < semanasLista.length) {
    await goToSemana(semanasLista[nextIdx].fecha);
  }
};

function updateNavBtnsSemana() {
  const idx = semanasLista.findIndex(s => s.fecha === semanaData?.fecha);
  const btnPrev = document.getElementById('btn-sem-prev');
  const btnNext = document.getElementById('btn-sem-next');
  if (btnPrev) btnPrev.disabled = idx === -1 || idx >= semanasLista.length - 1;
  if (btnNext) btnNext.disabled = idx === -1 || idx <= 0;
}

window.goToMenuEnc = async function() {
  await _confirmarSiModificada();
  const sub = document.getElementById('menu-enc-congre-sub');
  if (sub) sub.textContent = congreNombre || '—';
  showView('view-menu-enc');
};

window.cerrarSesionVM = function() {
  modoEncargado = false;
  goToCover();
};

// Volver a Semanas no vuelve a bajar todo el historial: se pinta lo que ya está en memoria
// (guardar / generar / borrar mantienen semanasLista al día) y se refresca en segundo plano
// si la última lectura tiene más de un minuto (por si otro encargado cambió algo).
let _semanasLeidasEn = 0;
let _scrollSemanas = 0;

window.goToSemanas = async function() {
  const desdeSemana = document.getElementById('view-semana').classList.contains('active');
  await _confirmarSiModificada();
  document.getElementById('semanas-congre-sub').textContent = congreNombre || '—';
  const btnCfg = document.getElementById('btn-config-vm');
  if (btnCfg) btnCfg.style.display = modoEncargado ? '' : 'none';
  const btnSheetSem = document.getElementById('btn-sheet-semana');
  if (btnSheetSem) btnSheetSem.style.display = (modoEncargado && vmScriptUrl) ? '' : 'none';
  showView('view-semanas');
  if (_semanasLeidasEn) {
    renderSemanas(semanasLista);
    if (desdeSemana) window.scrollTo(0, _scrollSemanas);   // vuelve a la semana de la que venía
    if (Date.now() - _semanasLeidasEn > 60000) cargarSemanas({ silencioso: true });
    return;
  }
  document.getElementById('semanas-list').innerHTML =
    '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  await ensureVmLookupsLoaded();
  scheduleVmMirrorSync();
  await cargarSemanas();
};

window.goToConfig = function() {
  document.getElementById('config-aux').checked = tieneAuxiliar;
  document.getElementById('config-presidente-orador').checked = presidenteEsOradorFinal;
  showView('view-config');
};

window.guardarConfig = async function() {
  const nuevoAux      = document.getElementById('config-aux').checked;
  const nuevoPresOrad = document.getElementById('config-presidente-orador').checked;
  uiLoading.show('Guardando…');
  try {
    await setDoc(doc(db, 'congregaciones', congreId), {
      tieneAuxiliar: nuevoAux,
      presidenteEsOradorFinal: nuevoPresOrad,
    }, { merge: true });
    tieneAuxiliar           = nuevoAux;
    presidenteEsOradorFinal = nuevoPresOrad;
    await syncVmPublicConfig();
    uiLoading.hide();
    uiToast('Configuración guardada', 'success');
    goToSemanas();
  } catch(e) {
    uiLoading.hide();
    await uiAlert('Error al guardar: ' + e.message);
  }
};

window.goToSemana = async function(fecha) {
  if (document.getElementById('view-semanas').classList.contains('active')) _scrollSemanas = window.scrollY;
  // La lista ya trae la semana completa (misma colección): se abre al instante, sin volver a leerla.
  // Copia: editar sin guardar no tiene que tocar la lista (guardarSemana la reemplaza al guardar).
  const enLista = (!semanaData || semanaData.fecha !== fecha) && semanasLista.find(s => s.fecha === fecha);
  if (enLista) {
    semanaData = clonarSemana(enLista);
    _asigSnapshot = _fotoAsignaciones(semanaData);
  }
  // Si ya está cargada esa semana, no recargamos
  if (!semanaData || semanaData.fecha !== fecha) {
    uiLoading.show('Cargando…');
    try {
      const snap = await getDoc(doc(db, 'congregaciones', congreId, 'vidaministerio', fecha));
      if (snap.exists()) {
        semanaData = snap.data();
      } else if (!semanaData) {
        uiLoading.hide();
        uiToast('No se encontró el programa para esta semana', 'error');
        return;
      }
      _asigSnapshot = _fotoAsignaciones(semanaData);
      uiLoading.hide();
    } catch(e) {
      uiLoading.hide();
      await uiAlert('Error al cargar: ' + e.message);
      return;
    }
  }
  _semanaModificada = false;
  // Antes de renderizar: reclasificar "¿Qué diría?" si la semana se generó con una
  // versión anterior que la guardaba como conversación.
  const _reclas = reclasificarAnalisisMin(semanaData);
  document.getElementById('semana-titulo-display').textContent = 'Semana del ' + fmtDisplay(semanaData.fecha);
  renderSemanaEdit();
  showView('view-semana');
  updateNavBtnsSemana();

  // Si la semana se marcó como del superintendente después de generarla, el estudio
  // pudo quedar con un conductor que ya no corresponde: ese lugar es su discurso.
  const co = esSemanaSuper(semanaData.fecha) ? pubSuperintendente() : null;
  if (co && semanaData.estudioBiblico?.conductor !== co.id) {
    setSlotPubId('estudio.conductor', co.id);
    _marcarModificada();
    renderSemanaEdit();
  }

  if (_reclas) _marcarModificada();
};

window.switchVmTab = function(tabName) {
  document.querySelectorAll('.vm-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.vm-tab-panel').forEach(p => p.classList.toggle('active', p.dataset.tab === tabName));
};

function norm(s) { return (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }

window.goToNueva = function() {
  // Fecha sugerida: semana siguiente a la última cargada, o semana actual si no hay ninguna
  let fecha;
  if (semanasLista.length > 0) {
    const ultima = semanasLista[0].fecha; // orden desc → [0] es la más reciente
    const d = new Date(ultima + 'T12:00:00');
    d.setDate(d.getDate() + 7);
    fecha = fmtDate(d);
  } else {
    fecha = lunesDeHoy();
  }
  const fechaEl = document.getElementById('nueva-fecha');
  fechaEl.value = fecha;
  fechaEl.dispatchEvent(new Event('change', { bubbles: true }));
  switchVmTab('generar');
};

// ─────────────────────────────────────────
//   CARGA DE DATOS
// ─────────────────────────────────────────
// Quien no es encargado lee las copias públicas (vm_*): las reglas de Firestore no le dejan
// leer publicadores (datos personales) ni vidaministerio. Para mostrar el programa alcanza.
function usaEspejoPublico() {
  return !puedeVerComoEncargado();
}

async function cargarPublicadores(syncMirror = true) {
  try {
    const espejo = usaEspejoPublico();
    const snap = await getDocs(espejo ? vmPublicadoresCol() : collection(db, 'congregaciones', congreId, 'publicadores'));
    if (espejo) syncMirror = false;
    publicadores = [];
    snap.forEach(d => publicadores.push({ id: d.id, ...d.data() }));
    publicadores.sort((a, b) =>
      (a.nombre || '').localeCompare(b.nombre || '', 'es', { sensitivity: 'base' })
    );
    vmPublicadoresLoaded = true;
    if (syncMirror) await replaceVmPublicadores();
  } catch(e) {
    console.error('Error al cargar publicadores:', e);
  }
}

async function cargarSemanas({ silencioso = false } = {}) {
  const list = document.getElementById('semanas-list');
  if (!silencioso) list.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  try {
    const q = query(
      collection(db, 'congregaciones', congreId, 'vidaministerio'),
      orderBy('fecha', 'desc')
    );
    const snap = await getDocs(q);
    const semanas = [];
    snap.forEach(d => {
      const data = d.data();
      // Filtrar docs con fecha inválida (formato esperado: YYYY-MM-DD)
      if (data.fecha && /^\d{4}-\d{2}-\d{2}$/.test(data.fecha)) {
        semanas.push(data);
      }
    });
    semanasLista = semanas;
    _semanasLeidasEn = Date.now();

    // Precargar encargados de sala aux de todos los meses visibles
    if (modoEncargado && tieneAuxiliar && semanas.length) {
      const meses = [...new Set(semanas.map(s => s.fecha.slice(0, 7)))];
      await Promise.all(meses.map(async mes => {
        if (vmMesesCache[mes]) return;
        try {
          const sn = await getDoc(vmMesRef(mes));
          vmMesesCache[mes] = sn.exists() ? sn.data() : {};
        } catch { vmMesesCache[mes] = {}; }
      }));
    }

    // En segundo plano solo se repinta si el encargado sigue en la lista (y sin moverle el scroll)
    if (!silencioso || document.getElementById('view-semanas').classList.contains('active')) {
      const y = window.scrollY;
      renderSemanas(semanas);
      if (silencioso) window.scrollTo(0, y);
    }
  } catch(e) {
    if (!silencioso) uiErrorCarga(list, e, { reintentar: () => cargarSemanas(), que: 'las semanas' });
  }
}

async function cargarProgramaPublico() {
  let fecha = parseFechaIso(pubFecha);
  pubFecha = fecha; // siempre normalizar
  const el = document.getElementById('pub-contenido');
  document.getElementById('pub-semana-titulo').textContent = 'Semana del ' + fmtDisplay(fecha);
  // Si ya hay un cargador (lo puso goToVerPrograma / init) se deja: reemplazarlo reinicia su animación
  if (!el.querySelector(':scope > .loading-wrap'))
    el.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  try {
    const snap = await getDoc(usaEspejoPublico()
      ? doc(vmProgramaCol(), fecha)
      : doc(db, 'congregaciones', congreId, 'vidaministerio', fecha));
    const banner = vmBannerHtml(fecha);
    if (!snap.exists()) {
      el.innerHTML = banner + '<div class="empty-state">No hay programa cargado para esta semana.<br><span style="color:#3a3a3a;">El encargado todavía no lo subió.</span></div>';
      return;
    }
    el.innerHTML = banner + renderSemanaPublico(snap.data());
  } catch(e) {
    uiErrorCarga(el, e, { reintentar: () => cargarProgramaPublico(), que: 'el programa' });
  }
}

// ─────────────────────────────────────────
//   RENDER — LISTA DE SEMANAS
// ─────────────────────────────────────────
function calcCompletitud(s) {
  // Usa los mismos slots que el auto-assign → siempre en sintonía con la realidad
  // (incluye ayudantes, sala auxiliar, y respeta tipo discurso vs otros)
  const slots = construirSlotsOrdenados(s);
  let filled = 0;
  for (const slot of slots) {
    if (getSlotPubIdFromSemana(s, slot.key)) filled++;
  }
  const total = slots.length;
  if (filled === 0) return { clase: 'vacia', texto: 'Sin asignaciones' };
  if (filled === total) return { clase: 'completa', texto: 'Completa ✓' };
  return { clase: 'parcial', texto: `${filled}/${total} asignados` };
}

async function cargarVmEspeciales(syncMirror = true) {
  try {
    const espejo = usaEspejoPublico();
    const snap = await getDocs(espejo ? vmEspecialesCol() : collection(db, 'congregaciones', congreId, 'semanasEspeciales'));
    if (espejo) syncMirror = false;
    vmEspeciales = {};
    snap.forEach(d => { vmEspeciales[d.id] = d.data(); });
    vmEspecialesLoaded = true;
    if (syncMirror) await replaceVmEspecialesPublicos();
  } catch(e) {
    console.error('Error cargando especiales VM:', e);
  }
}

async function ensureVmLookupsLoaded() {
  const tasks = [];
  if (!vmPublicadoresLoaded) tasks.push(cargarPublicadores(false));
  if (!vmEspecialesLoaded) tasks.push(cargarVmEspeciales(false));
  if (tasks.length) await Promise.all(tasks);
}

function scheduleVmMirrorSync() {
  // Solo un encargado reescribe los espejos (las reglas no se lo permiten a nadie más)
  if (vmMirrorSyncStarted || !vmInitReady || usaEspejoPublico()) return;
  vmMirrorSyncStarted = true;
  window.setTimeout(async () => {
    try {
      await syncVmPublicConfig();
      await Promise.all([
        replaceVmPublicadores(),
        replaceVmEspecialesPublicos(),
        syncVmProgramaCompleto(),
      ]);
    } catch (e) {
      console.error('Error sincronizando espejo público VM:', e);
    }
  }, 0);
}

function vmBannerHtml(fecha) {
  const esp = vmEspeciales[fecha];
  if (!esp) return '';
  const color = VM_TIPO_COLORS[esp.tipo] || '#eee';
  const label = VM_TIPO_LABELS[esp.tipo] || esp.tipo;
  let msg = label;
  if (esp.tipo === 'asamblea')         msg += ' — no hay reuniones esta semana';
  if (esp.tipo === 'superintendente')  msg += ' — reunión el martes · sábado sin lector';
  if (esp.tipo === 'conmemoracion') {
    const dow = new Date(esp.fechaEvento + 'T12:00:00').getDay();
    msg += (dow === 6 || dow === 0) ? ' — sin reunión de fin de semana' : ' — sin reunión de entre semana';
  }
  return `<div class="vm-especial-banner" style="border-left-color:${color};background:${color}18;">
    <span style="color:${color};font-weight:700;">⚠ ${msg}</span>
  </div>`;
}

function renderSemanaCard(s, lunes) {
  const c        = calcCompletitud(s);
  const esp      = vmEspeciales[s.fecha];
  const esActual = s.fecha === lunes;
  const esSuper  = esp?.tipo === 'superintendente';

  // Conmemoración / Asamblea: card simplificada
  if (esp?.tipo === 'conmemoracion' || esp?.tipo === 'asamblea') {
    const labelEsp = esp.tipo === 'asamblea' ? 'Asamblea' : 'Conmemoración';
    const cardColor = VM_TIPO_COLORS[esp.tipo] || '#eee';
    return `
    <div class="semana-card semana-card-conmem${esActual ? ' semana-actual' : ''}" style="border-color:${cardColor}44;background:${cardColor}0a;" onclick="goToSemana('${s.fecha}')" role="button" tabindex="0">
      <div class="semana-card-top">
        <div class="semana-fecha">${fmtDisplayReunion(s.fecha, false)}</div>
        <button class="btn-del-semana" onclick="event.stopPropagation(); eliminarSemana('${s.fecha}')" title="Eliminar semana">×</button>
      </div>
      <div class="semana-conmem-label" style="color:${cardColor};">${labelEsp}</div>
    </div>`;
  }

  const espColor = esp ? (VM_TIPO_COLORS[esp.tipo] || '#eee') : null;
  const espBadge = esp
    ? `<span class="badge-especial" style="background:${espColor}22;color:${espColor};">${VM_TIPO_LABELS[esp.tipo] || esp.tipo}</span>`
    : '';
  const actualBadge = esActual ? '<span class="badge-actual">esta semana</span>' : '';
  const pNombre = nombreDePub(s.presidente);
  const pRow = pNombre
    ? `<div class="semana-mini-row has-data">👤 ${esc(pNombre)}</div>`
    : `<div class="semana-mini-row">👤 Sin presidente</div>`;

  const estadoHtml = c.clase === 'completa'
    ? `<span class="estado-asignado">✓ Asignado</span>`
    : `<div class="estado-${c.clase}">${c.texto}</div>`;

  return `
    <div class="semana-card${esActual ? ' semana-actual' : ''}" onclick="goToSemana('${s.fecha}')" role="button" tabindex="0">
      <div class="semana-card-top">
        <div class="semana-fecha">${fmtDisplayReunion(s.fecha, esSuper)}</div>
        <button class="btn-del-semana" onclick="event.stopPropagation(); eliminarSemana('${s.fecha}')" title="Eliminar semana">×</button>
      </div>
      <div class="semana-card-badges">${actualBadge}${espBadge}</div>
      <div class="semana-card-meta">${pRow}</div>
      ${estadoHtml}
    </div>`;
}

function renderSemanas(semanas) {
  const list = document.getElementById('semanas-list');
  if (!semanas.length) {
    list.innerHTML = '<div class="empty-state">No hay semanas todavía.<br>Tocá <strong>+ Nueva semana</strong> para empezar.</div>';
    return;
  }
  const hoy = lunesDeHoy();

  // Agrupar por mes (desc)
  const grupos = {};
  semanas.forEach(s => {
    const key = s.fecha.substring(0, 7);
    if (!grupos[key]) grupos[key] = [];
    grupos[key].push(s);
  });
  const mesesDesc = Object.keys(grupos).sort().reverse();

  list.innerHTML = mesesDesc.map(key => {
    const [y, m] = key.split('-');
    const label  = `${MESES_ES[parseInt(m) - 1]} ${y}`;
    const cards  = grupos[key].map(s => renderSemanaCard(s, hoy)).join('');

    let acciones = '';
    if (modoEncargado) {
      if (tieneAuxiliar) {
        const auxId  = vmMesesCache[key]?.encargadoSalaAuxId;
        const auxNom = auxId ? (nombreDePub(auxId) || '…') : 'Sala aux';
        acciones += `<button class="vm-mes-aux-btn" onclick="abrirPickerAuxMes('${key}')" title="Encargado Sala Auxiliar del mes">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="8" r="4"/><path d="M6 20v-1a6 6 0 0112 0v1"/></svg>
          <span id="aux-mes-${key}">${esc(auxNom)}</span>
        </button>`;
      }
      if (vmScriptUrl) {
        acciones += `<button class="vm-mes-action-btn vm-mes-sheets-btn" onclick="exportarMesASheets('${key}')" title="Exportar a Excel (Google Sheets)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M5 21h14"/></svg>
          Excel
        </button>`;
      }
      acciones += `<button class="vm-mes-action-btn vm-mes-s89-btn" onclick="generarS89('${key}')" title="Formulario S-89">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
        S-89
      </button>`;
    }

    return `<section class="semanas-mes">
    <div class="semanas-mes-hdr-row">
      <span class="semanas-mes-hdr-txt">${label}</span>
      ${acciones ? `<div class="semanas-mes-acciones">${acciones}</div>` : ''}
    </div>
    <div class="semanas-mes-grid">${cards}</div>
    </section>`;
  }).join('');
}

window.eliminarSemanaActual = function() {
  if (semanaData?.fecha) eliminarSemana(semanaData.fecha);
};

window.eliminarSemana = async function(fecha) {
  const ok = await uiConfirm({
    title: 'Eliminar semana',
    msg: `¿Eliminar el programa de la semana del ${fmtDisplay(fecha)}? Esta acción no se puede deshacer.`,
    confirmText: 'Eliminar',
    cancelText: 'Cancelar',
    type: 'danger',
  });
  if (!ok) return;
  try {
    await deleteDoc(doc(db, 'congregaciones', congreId, 'vidaministerio', fecha));
    await deleteDoc(doc(db, 'congregaciones', congreId, 'vm_programa', fecha));
    semanasLista = semanasLista.filter(s => s.fecha !== fecha);
    _invalidarVmStats();
    renderSemanas(semanasLista);
    uiToast('Semana eliminada', 'success');
  } catch(e) {
    uiToast('Error al eliminar: ' + e.message, 'error');
  }
};

// ─────────────────────────────────────────
//   RENDER — PROGRAMA PÚBLICO (solo lectura)
// ─────────────────────────────────────────
function renderSemanaPublico(s) {
  const row = (titulo, pubId, extra) => {
    const nombre = nombreDePub(pubId);
    return `<div class="pub-parte-row">
      <div class="pub-parte-titulo">${esc(titulo)}</div>
      <div class="pub-parte-nombre">${nombre ? esc(nombre) : '<span class="pub-parte-sin">—</span>'}${extra || ''}</div>
    </div>`;
  };

  let html = '';

  // Presidencia
  html += `<div class="pub-seccion">
    <div class="pub-seccion-hdr">Presidencia</div>
    ${row('Presidente', s.presidente)}
    ${row('Oración apertura', s.oracionApertura)}
    ${row('Oración cierre', s.oracionCierre)}
  </div>`;

  // Canciones
  const cancionStr = [s.cancionApertura, s.cancionIntermedia, s.cancionCierre]
    .map((c, i) => c ? `${['Ap.','Int.','Cie.'][i]} ${c}` : null).filter(Boolean).join(' · ');
  if (cancionStr) {
    html += `<div style="font-size:12px;color:var(--k-tx-555555, #555);margin-bottom:14px;padding-left:1px;">${cancionStr}</div>`;
  }

  // Tesoros
  const aux  = auxEnSemana(s.fecha, s);
  const lect = s.tesoros?.lecturaBiblica;
  let lectRow;
  if (aux && lect?.ayudante) {
    const lNombre    = nombreDePub(lect.pubId);
    const lAuxNombre = nombreDePub(lect.ayudante);
    lectRow = `<div class="pub-parte-row">
      <div class="pub-parte-titulo">${esc(lect.titulo || 'Lectura Bíblica')}</div>
      <div class="pub-parte-nombre" style="text-align:right;">
        ${lNombre   ? `<div>${esc(lNombre)}</div>`   : '<div><span class="pub-parte-sin">—</span></div>'}
        ${lAuxNombre ? `<div style="font-size:11px;color:var(--k-tx-888888, #888);">${esc(lAuxNombre)}</div>` : ''}
      </div>
    </div>`;
  } else {
    lectRow = row(lect?.titulo || 'Lectura Bíblica', lect?.pubId);
  }
  html += `<div class="pub-seccion">
    <div class="pub-seccion-hdr">1. Tesoros de la Palabra de Dios</div>
    ${row(s.tesoros?.discurso?.titulo || 'Discurso', s.tesoros?.discurso?.pubId)}
    ${row(s.tesoros?.joyas?.titulo || 'Perlas escondidas', s.tesoros?.joyas?.pubId)}
    ${lectRow}
  </div>`;

  // Ministerio
  if (s.ministerio?.length) {
    const minRows = s.ministerio.map(p => {
      const nombre   = nombreDePub(p.pubId);
      // Discurso / análisis con el auditorio: una sola persona. Se ignora cualquier
      // ayudante o sala auxiliar que haya quedado guardado de un tipo anterior.
      const ayNombre = minSinAyudante(p) ? null : nombreDePub(p.ayudante);
      const mainStr  = nombre
        ? esc(nombre) + (ayNombre ? ` / ${esc(ayNombre)}` : '')
        : (ayNombre ? esc(ayNombre) : null);
      let auxStr = null;
      if (aux && !minSinSalaAux(p) && p.salaAux?.pubId) {
        const auxN   = nombreDePub(p.salaAux.pubId);
        const auxAyN = nombreDePub(p.salaAux.ayudante);
        if (auxN) auxStr = esc(auxN) + (auxAyN ? ` / ${esc(auxAyN)}` : '');
      }
      return `<div class="pub-parte-row">
        <div class="pub-parte-titulo">${esc(p.titulo || 'Parte')}</div>
        <div class="pub-parte-nombre" style="text-align:right;">
          ${mainStr ? `<div>${mainStr}</div>` : '<div><span class="pub-parte-sin">—</span></div>'}
          ${auxStr  ? `<div style="font-size:11px;color:var(--k-tx-888888, #888);">${auxStr}</div>` : ''}
        </div>
      </div>`;
    }).join('');
    html += `<div class="pub-seccion">
      <div class="pub-seccion-hdr">2. Seamos Mejores Maestros</div>
      ${minRows}
    </div>`;
  }

  // Vida Cristiana
  const vcPartes = (s.vidaCristiana || []).map(p => row(p.titulo || 'Parte', p.pubId)).join('');
  const estudio  = estudioDeSemana(s);
  const estudioHtml = (s.estudioBiblico || estudio.esSuper) ? `<div class="pub-parte-row">
    <div class="pub-parte-titulo">${esc(estudio.titulo || 'Estudio Bíblico')}</div>
    <div class="pub-parte-nombre" style="text-align:right;">
      ${estudio.conductor ? `<div>${esc(nombreDePub(estudio.conductor) || '—')}</div>` : '<div class="pub-parte-sin">—</div>'}
      ${estudio.lector ? `<div style="font-size:11px;color:var(--k-tx-888888, #888);">Lec. ${esc(nombreDePub(estudio.lector) || '')}</div>` : ''}
    </div>
  </div>` : '';
  html += `<div class="pub-seccion">
    <div class="pub-seccion-hdr">3. Nuestra Vida Cristiana</div>
    ${vcPartes}${estudioHtml}
  </div>`;

  return html;
}

// ─────────────────────────────────────────
//   RENDER — PROGRAMA EDITABLE
// ─────────────────────────────────────────
function renderAsigRow(label, key, pubId) {
  const nombre = nombreDePub(pubId);
  return `<div class="asig-row">
    <span class="asig-label">${label}</span>
    <button class="asignar-btn${nombre ? '' : ' empty'}" onclick="asignarSlot('${key}')">
      <span class="asig-icon">👤</span>
      <span id="asig-${keyToId(key)}">${nombre ? esc(nombre) : 'Asignar'}</span>
    </button>
  </div>`;
}

function renderAsigBtn(key, pubId, defaultLabel) {
  const nombre = nombreDePub(pubId);
  return `<button class="asignar-btn${nombre ? '' : ' empty'}" onclick="asignarSlot('${key}')">
    <span class="asig-icon">👤</span>
    <span id="asig-${keyToId(key)}">${nombre ? esc(nombre) : defaultLabel}</span>
  </button>`;
}

function renderParteItem(key, label, parte, opts = {}) {
  const quitar = opts.onRemove
    ? `<button class="btn-quitar-parte" onclick="${opts.onRemove}" title="Quitar">×</button>`
    : '';
  const dur = parte?.duracion ? `<span class="parte-dur-badge">${parte.duracion} min</span>` : '';

  // Discurso de ministerio con sala auxiliar: una persona por sala, sin ayudante.
  // El análisis con el auditorio ("¿Qué diría?") es la excepción: solo sala principal,
  // así que no lleva ni divisor de salas ni picker de auxiliar.
  const aux          = auxEnSemana(semanaData?.fecha, semanaData) && !minSinSalaAux(parte);
  const esMinisterio = key.startsWith('ministerio.');
  const spLabel = (aux && esMinisterio)
    ? `<div class="sala-divider"><span>Sala Principal</span></div>` : '';
  const auxHtml = (aux && esMinisterio)
    ? `<div class="sala-divider"><span>Sala Auxiliar</span></div>
       ${renderAsigBtn(key + '.salaAux', parte?.salaAux?.pubId, 'Asignar hermano')}`
    : '';

  // Para ministerio: input editable muestra la instrucción (referencia de WOL).
  // Para tesoros/vidaCristiana: muestra el título.
  const inputValue   = esMinisterio ? (parte?.instruccion || '') : (parte?.titulo || '');
  const inputHandler = esMinisterio ? `onInstruccionChange('${key}', this.value)` : `onTituloChange('${key}', this.value)`;
  const inputPlaceholder = esMinisterio ? 'Instrucciones…' : 'Título de la parte…';

  return `<div class="parte-item">
    <div class="parte-meta-row">
      <span class="parte-label-text">${label}</span>${dur}${quitar}
    </div>
    ${renderTipoInstruccionHtml(key, parte)}
    <input class="parte-titulo-input" type="text"
           placeholder="${inputPlaceholder}"
           value="${esc(inputValue)}"
           oninput="${inputHandler}">
    ${spLabel}
    ${renderAsigBtn(key, parte?.pubId, 'Asignar hermano')}
    ${auxHtml}
  </div>`;
}

function renderParteItemConAyudante(key, label, parte, opts = {}) {
  const ayKey       = key + '.ayudante';
  const quitar      = opts.onRemove
    ? `<button class="btn-quitar-parte" onclick="${opts.onRemove}" title="Quitar">×</button>`
    : '';
  const dur         = parte?.duracion ? `<span class="parte-dur-badge">${parte.duracion} min</span>` : '';
  const isMinisterio = key.startsWith('ministerio.');
  const aux          = auxEnSemana(semanaData?.fecha, semanaData);

  // Cuando hay sala auxiliar, etiquetar la sala principal explícitamente
  const spLabel  = aux ? `<div class="sala-divider"><span>Sala Principal</span></div>` : '';
  // Para lectura bíblica: el botón "ayudante" se convierte en "Sala Auxiliar"
  const ayLabel  = (aux && !isMinisterio) ? 'Sala Auxiliar' : '+ Ayudante';
  // En lectura bíblica ese botón es el lector de la sala auxiliar: si la congregación
  // tiene auxiliar pero esta semana no se abre (superintendente), no se ofrece.
  const sinAyudante = !isMinisterio && tieneAuxiliar && !aux;

  // Para ministerio: bloque extra con dos pickers para la sala auxiliar
  let auxHtml = '';
  if (aux && isMinisterio) {
    const auxKey   = key + '.salaAux';
    const auxAyKey = auxKey + '.ayudante';
    auxHtml = `
      <div class="sala-divider"><span>Sala Auxiliar</span></div>
      <div class="asig-double-row">
        ${renderAsigBtn(auxKey, parte?.salaAux?.pubId, 'Asignar hermano')}
        ${renderAsigBtn(auxAyKey, parte?.salaAux?.ayudante, '+ Ayudante')}
      </div>`;
  }

  return `<div class="parte-item">
    <div class="parte-meta-row">
      <span class="parte-label-text">${label}</span>${dur}${quitar}
    </div>
    ${renderTipoInstruccionHtml(key, parte)}
    <input class="parte-titulo-input" type="text"
           placeholder="${isMinisterio ? 'Instrucciones…' : 'Título de la parte…'}"
           value="${esc(isMinisterio ? (parte?.instruccion || '') : (parte?.titulo || ''))}"
           oninput="${isMinisterio ? `onInstruccionChange('${key}', this.value)` : `onTituloChange('${key}', this.value)`}">
    ${spLabel}
    ${sinAyudante
      ? renderAsigBtn(key, parte?.pubId, 'Asignar hermano')
      : `<div class="asig-double-row">
      ${renderAsigBtn(key, parte?.pubId, 'Asignar hermano')}
      ${renderAsigBtn(ayKey, parte?.ayudante, ayLabel)}
    </div>`}
    ${auxHtml}
  </div>`;
}

function renderSemanaEdit() {
  if (!semanaData) return;
  const s = semanaData;
  let html = vmBannerHtml(s.fecha);

  // ── Semana puntual sin sala auxiliar (sinSalaAux). Solo si la congregación tiene auxiliar y no es la
  // semana del superintendente (ahí ya no se abre).
  if (tieneAuxiliar && !esSemanaSuper(s.fecha)) {
    const sin = s.sinSalaAux === true;
    html += `<label class="vm-sinaux${sin ? ' on' : ''}">
      <input type="checkbox" ${sin ? 'checked' : ''} onchange="toggleSinSalaAux(this.checked, this)">
      <span class="vm-sinaux-track" aria-hidden="true"><span class="vm-sinaux-thumb"></span></span>
      <span class="vm-sinaux-tx"><b>Esta semana sin sala auxiliar</b><small>${sin
        ? 'No hay auxiliar: sin sus lugares, sin sus S-89 ni auto-asignación, y el programa público muestra una sola sala.'
        : 'Prendelo si esta semana no se abre la auxiliar (por ejemplo, un problema en el Salón).'}</small></span>
    </label>`;
  }

  // ── Canciones y Presidencia
  html += `<div class="seccion-bloque">
    <div class="seccion-hdr hdr-general">
      <span class="seccion-hdr-icon">♪</span> Canciones y Presidencia
    </div>
    <div class="canciones-row">
      <div class="cancion-item">
        <label>Apertura</label>
        <input type="number" min="1" max="150" class="cancion-input"
               value="${s.cancionApertura || ''}"
               placeholder="Nro"
               oninput="onTituloChange('cancion.apertura', this.value)">
      </div>
      <div class="cancion-item">
        <label>Intermedia</label>
        <input type="number" min="1" max="150" class="cancion-input"
               value="${s.cancionIntermedia || ''}"
               placeholder="Nro"
               oninput="onTituloChange('cancion.intermedia', this.value)">
      </div>
      <div class="cancion-item">
        <label>Cierre</label>
        <input type="number" min="1" max="150" class="cancion-input"
               value="${s.cancionCierre || ''}"
               placeholder="Nro"
               oninput="onTituloChange('cancion.cierre', this.value)">
      </div>
    </div>
    ${renderAsigRow('Presidente', 'presidente', s.presidente)}
    ${renderAsigRow('Oración apertura', 'oracionApertura', s.oracionApertura)}
    ${renderAsigRow('Oración cierre', 'oracionCierre', s.oracionCierre)}
  </div>`;

  // ── Tesoros
  html += `<div class="seccion-bloque">
    <div class="seccion-hdr hdr-tesoros">
      <span class="seccion-hdr-num">1</span> Tesoros de la Palabra de Dios
    </div>
    ${renderParteItem('tesoros.discurso', 'Discurso', s.tesoros?.discurso)}
    ${renderParteItem('tesoros.joyas', 'Perlas escondidas', s.tesoros?.joyas)}
    ${renderParteItemConAyudante('tesoros.lecturaBiblica', 'Lectura Bíblica', s.tesoros?.lecturaBiblica)}
  </div>`;

  // ── Ministerio
  // tipo 'discurso' / 'analisis' → 1 participante (sin ayudante)
  const minPartes = (s.ministerio || []).map((p, i) => {
    const key  = `ministerio.${i}`;
    const opts = { onRemove: `quitarParte('ministerio',${i})` };
    return minSinAyudante(p)
      ? renderParteItem(key, `Parte ${i + 1}`, p, opts)
      : renderParteItemConAyudante(key, `Parte ${i + 1}`, p, opts);
  }).join('');
  const btnAddMin = s.ministerio?.length < 4
    ? `<button class="btn-agregar-parte" onclick="agregarParte('ministerio')">+ Agregar parte</button>` : '';
  html += `<div class="seccion-bloque">
    <div class="seccion-hdr hdr-ministerio">
      <span class="seccion-hdr-num">2</span> Seamos Mejores Maestros
    </div>
    ${minPartes}${btnAddMin}
  </div>`;

  // ── Vida Cristiana
  const vcPartes = (s.vidaCristiana || []).map((p, i) =>
    renderParteItem(
      `vidaCristiana.${i}`, `Parte ${i + 1}`, p,
      { onRemove: `quitarParte('vidaCristiana',${i})` }
    )
  ).join('');
  const btnAddVC = (s.vidaCristiana?.length || 0) < 3
    ? `<button class="btn-agregar-parte" onclick="agregarParte('vidaCristiana')">+ Agregar parte</button>` : '';

  const est = estudioDeSemana(s);
  // Semana del superintendente: el estudio se reemplaza por su discurso — un solo
  // orador (él), sin lector y con el título fijo.
  const estudioHtml = est.esSuper
    ? `<div class="parte-item estudio-item">
    <div class="parte-meta-row">
      <span class="parte-label-text">${esc(VM_TITULO_DISCURSO_SUPER)}</span>
      <span class="parte-dur-badge">${est.duracion} min</span>
    </div>
    ${renderAsigBtn('estudio.conductor', est.conductor, 'Superintendente')}
  </div>`
    : `<div class="parte-item estudio-item">
    <div class="parte-meta-row">
      <span class="parte-label-text">Estudio Bíblico Congregacional</span>
      <span class="parte-dur-badge">30 min</span>
    </div>
    <input class="parte-titulo-input" type="text"
           placeholder="Libro/capítulo o tema…"
           value="${esc(est.titulo || '')}"
           oninput="onTituloChange('estudio', this.value)">
    <div class="asig-double-row">
      ${renderAsigBtn('estudio.conductor', est.conductor, 'Conductor')}
      ${renderAsigBtn('estudio.lector', est.lector, 'Lector')}
    </div>
  </div>`;

  html += `<div class="seccion-bloque">
    <div class="seccion-hdr hdr-vida">
      <span class="seccion-hdr-num">3</span> Nuestra Vida Cristiana
    </div>
    ${vcPartes}${btnAddVC}${estudioHtml}
  </div>`;

  html += `<div style="height:2rem;"></div>`;

  document.getElementById('semana-content').innerHTML = html;
}

// ─────────────────────────────────────────
//   EDICIÓN — HANDLERS
// ─────────────────────────────────────────
window.onTituloChange = function(key, value) {
  if (!semanaData) return;
  _marcarModificada();
  const parts = key.split('.');
  if (parts[0] === 'cancion') {
    const campo = { apertura: 'cancionApertura', intermedia: 'cancionIntermedia', cierre: 'cancionCierre' }[parts[1]];
    if (campo) semanaData[campo] = parseInt(value) || null;
  } else if (parts[0] === 'tesoros') {
    if (semanaData.tesoros?.[parts[1]]) semanaData.tesoros[parts[1]].titulo = value;
  } else if (parts[0] === 'ministerio') {
    const idx = parseInt(parts[1]);
    if (semanaData.ministerio?.[idx]) semanaData.ministerio[idx].titulo = value;
  } else if (parts[0] === 'vidaCristiana') {
    const idx = parseInt(parts[1]);
    if (semanaData.vidaCristiana?.[idx]) semanaData.vidaCristiana[idx].titulo = value;
  } else if (parts[0] === 'estudio') {
    if (!semanaData.estudioBiblico) semanaData.estudioBiblico = {};
    semanaData.estudioBiblico.titulo = value;
  }
};

window.onInstruccionChange = function(key, value) {
  if (!semanaData) return;
  _marcarModificada();
  const parts = key.split('.');
  if (parts[0] === 'ministerio') {
    const idx = parseInt(parts[1]);
    if (semanaData.ministerio?.[idx]) semanaData.ministerio[idx].instruccion = value;
  }
};

// Hermanos elegibles para un slot, con filtros DUROS (no se muestran los demás):
//   · Rol (pubsConRol ya excluye mujeres en roles solo-varón).
//   · Privilegio: en roles privilegiados, solo anciano/siervo ministerial.
//     Con fallback: si nadie privilegiado tiene el rol, se muestran todos.
//   · Sexo del ayudante: debe coincidir con el titular ya asignado (sin fallback;
//     mujer→solo mujeres, varón→solo varones). Sexo desconocido (null) pasa.
// Devuelve array de pubs.
function _elegiblesParaSlot(key) {
  // Semana del superintendente: el estudio es su discurso → solo él es elegible
  // (si no está cargado en la lista de hermanos, se cae al filtro normal).
  if (key === 'estudio.conductor' && esSemanaSuper(semanaData?.fecha)) {
    const co = pubSuperintendente();
    if (co) return [co];
  }

  // Necesidades de la congregación: siempre la da un anciano (filtro duro, sin
  // fallback a siervos ministeriales como el resto de los roles privilegiados).
  if (esSlotNecesidades(key)) {
    const ancianos = ancianosActivos();
    if (ancianos.length) return ancianos;
  }

  const rol = getRolParaSlot(key);
  let base = rol ? pubsConRol(rol) : publicadores.filter(p => p.activo !== false);

  // Privilegio (con fallback si no hay ninguno privilegiado con el rol)
  if (rol && ROLES_VM_SOLO_PRIVILEGIADO.includes(rol)) {
    const priv = base.filter(p => esPrivilegiadoPub(p.id));
    if (priv.length) base = priv;
  }

  // Ayudante: mismo sexo que el titular ya asignado
  if (key.endsWith('.ayudante') && semanaData) {
    const sexoReq = sexoDePub(getSlotPubIdFromSemana(semanaData, key.replace(/\.ayudante$/, '')));
    if (sexoReq) base = base.filter(p => !p.sexo || p.sexo === sexoReq);
  }
  return base;
}

// Orden de prioridad (mismo criterio que la auto-asignación: rotación, descanso,
// balance de salas) sobre el conjunto YA filtrado de elegibles. Las penalizaciones
// blandas (ya tiene parte esta semana, no disponible) empujan abajo sin ocultar.
// Devuelve un array de NOMBRES.
function _ordenPrioridadNombresSlot(key, elegibles) {
  if (!semanaData) return null;
  const rol = getRolParaSlot(key);
  if (!rol) return null;
  const lista     = elegibles || _elegiblesParaSlot(key);
  const cola      = calcularColasVM()[rol] || [];
  const posEnCola = new Map(cola.map((id, i) => [id, i]));
  const stats     = calcularVmStats();
  const fecha     = semanaData.fecha;

  const todosSlots = construirSlotsOrdenados(semanaData);
  const slot       = todosSlots.find(s => s.key === key);
  const salaSlot   = slot ? slotSalaMinisterio(slot) : null;
  const parejaCon  = slot ? slotParejaCon(semanaData, slot) : null;

  // Quiénes ya tienen alguna parte esta semana (excluyendo este mismo slot)
  const enSemana = new Set();
  todosSlots.forEach(s => {
    if (s.key === key) return;
    const pid = getSlotPubIdFromSemana(semanaData, s.key);
    if (pid) enSemana.add(pid);
  });

  const scored = lista.map(p => {
    const cand = p.id;
    let score = (posEnCola.has(cand) ? posEnCola.get(cand) : 9999) * 0.001;
    const ult = stats.ultimaGlobal[cand];
    if (ult) {
      const d = _diasEntre(fecha, ult);
      if (d < VM_DESCANSO_DIAS) score += 1000 + (VM_DESCANSO_DIAS - d);
    }
    // Igual que en autoAsignarSemana: a quien tiene la sala fijada no se le aplica
    // el balance de salas (su diff solo crece y lo dejaría sin partes).
    if (salaSlot && !salaFijaDePub(cand)) {
      const sc = stats.salaCount[cand] || { prin: 0, aux: 0 };
      const diff = salaSlot === 'aux' ? (sc.aux - sc.prin) : (sc.prin - sc.aux);
      if (diff > 0) score += VM_SALA_PESO * diff;
    }
    if (parejaCon && parejaCon !== cand) {
      const ultPar = stats.ultimaPareja[_clavePareja(parejaCon, cand)];
      if (ultPar) {
        const dp = _diasEntre(fecha, ultPar);
        if (dp < VM_COMPANERO_DIAS) score += VM_COMPANERO_PESO * (1 + (VM_COMPANERO_DIAS - dp) / VM_COMPANERO_DIAS);
      }
    }
    if (enSemana.has(cand)) score += 50000;
    if (noDispEnSemana(cand, fecha)) score += 200000;
    return { nombre: p.nombre, score };
  });
  scored.sort((a, b) => a.score - b.score || a.nombre.localeCompare(b.nombre));
  return scored.map(s => s.nombre);
}

window.asignarSlot = async function(key) {
  const rol = getRolParaSlot(key);
  const elegibles = _elegiblesParaSlot(key);
  const conductores = elegibles.map(p => p.nombre);
  const ordenPrioridad = rol ? _ordenPrioridadNombresSlot(key, elegibles) : null;
  const currentId = getSlotPubId(key);
  const currentNombre = nombreDePub(currentId) || '';

  const result = await uiConductorPicker({ conductores, value: currentNombre, label: 'Asignar hermano', ordenPrioridad });
  if (result === null) return;

  const pubId = result ? pubIdDeNombre(result) : null;
  setSlotPubId(key, pubId);

  // Actualizar solo el texto del botón (sin re-render completo)
  const el = document.getElementById('asig-' + keyToId(key));
  if (el) {
    const vacio = key.includes('ayudante') ? '+ Ayudante'
      : key === 'estudio.lector'    ? 'Lector'
      : key === 'estudio.conductor' ? (esSemanaSuper(semanaData?.fecha) ? 'Superintendente' : 'Conductor')
      : 'Asignar hermano';
    el.textContent = result || vacio;
    el.closest('.asignar-btn')?.classList.toggle('empty', !result);
  }
};

window.agregarParte = function(seccion) {
  if (!semanaData) return;
  _marcarModificada();
  if (seccion === 'ministerio') {
    if ((semanaData.ministerio?.length || 0) >= 4) { uiToast('Máximo 4 partes en esta sección', 'error'); return; }
    semanaData.ministerio = semanaData.ministerio || [];
    semanaData.ministerio.push({ titulo: '', tipo: 'conversacion', duracion: null, pubId: null, ayudante: null });
  } else if (seccion === 'vidaCristiana') {
    if ((semanaData.vidaCristiana?.length || 0) >= 3) { uiToast('Máximo 3 partes en esta sección', 'error'); return; }
    semanaData.vidaCristiana = semanaData.vidaCristiana || [];
    semanaData.vidaCristiana.push({ titulo: '', tipo: 'parte', duracion: null, pubId: null });
  }
  renderSemanaEdit();
};

window.quitarParte = function(seccion, idx) {
  if (!semanaData) return;
  _marcarModificada();
  if (seccion === 'ministerio') {
    if ((semanaData.ministerio?.length || 0) <= 1) { uiToast('Debe haber al menos una parte', 'error'); return; }
    semanaData.ministerio.splice(idx, 1);
  } else if (seccion === 'vidaCristiana') {
    semanaData.vidaCristiana = semanaData.vidaCristiana || [];
    semanaData.vidaCristiana.splice(idx, 1);
  }
  renderSemanaEdit();
};

function _marcarModificada() {
  _semanaModificada = true;
  const btn = document.querySelector('#vm-action-bar .btn-primary');
  if (btn) btn.textContent = 'Guardar *';
}

function _resetModificada() {
  _semanaModificada = false;
  const btn = document.querySelector('#vm-action-bar .btn-primary');
  if (btn) btn.textContent = 'Guardar';
}

async function _confirmarSiModificada() {
  if (!_semanaModificada) return true;
  const resp = await uiConfirm({
    title: '¿Guardar cambios?',
    msg: 'Hay cambios sin guardar en esta semana.',
    confirmText: 'Guardar',
    cancelText: 'Descartar',
    type: 'warn',
  });
  if (resp) await window.guardarSemana();
  else {
    // Descartar de verdad: si no, al volver a abrir la misma semana aparecían los cambios descartados
    const orig = semanaData && semanasLista.find(s => s.fecha === semanaData.fecha);
    if (orig) semanaData = clonarSemana(orig);
  }
  _semanaModificada = false;
  return true;
}

// Copia profunda de una semana para editarla aparte de semanasLista. structuredClone no sirve:
// convierte los Timestamp de Firestore en objetos comunes y setDoc los guardaría como mapas.
function clonarSemana(v) {
  if (Array.isArray(v)) return v.map(clonarSemana);
  if (v && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonarSemana(x)]));
  }
  return v;
}

// ─────────────────────────────────────────
//   VALIDACIÓN PRE-GUARDADO — Mejora A
// ─────────────────────────────────────────
function _slotLabel(semana, key) {
  const parts = key.split('.');
  switch (parts[0]) {
    case 'presidente':      return 'Presidente';
    case 'oracionApertura': return 'Oración apertura';
    case 'oracionCierre':   return 'Oración cierre';
    case 'tesoros':
      if (parts[1] === 'discurso') return 'Tesoros · Discurso';
      if (parts[1] === 'joyas')    return 'Perlas escondidas';
      if (parts[1] === 'lecturaBiblica')
        return parts[2] === 'ayudante' ? 'Lectura Bíblica (sala aux.)' : 'Lectura Bíblica';
      return key;
    case 'ministerio': {
      const idx = parseInt(parts[1]);
      let base = `Ministerio ${idx + 1}`;
      if (parts[2] === 'salaAux') base += parts[3] === 'ayudante' ? ' (sala aux. ayud.)' : ' (sala aux.)';
      else if (parts[2] === 'ayudante') base += ' (ayudante)';
      return base;
    }
    case 'vidaCristiana': return `Vida Cristiana ${parseInt(parts[1]) + 1}`;
    case 'estudio':       return 'Conductor del estudio';
    default: return key;
  }
}

// ─────────────────────────────────────────
//   ESTADO DE SLOTS
// ─────────────────────────────────────────
let _asigSnapshot = null;

function _fotoAsignaciones(semana) {
  const out = {};
  if (!semana) return out;
  construirSlotsOrdenados(semana).forEach(s => {
    out[s.key] = getSlotPubIdFromSemana(semana, s.key) || null;
  });
  return out;
}

function _nombrePub(pubId) {
  if (!pubId) return null;
  return publicadores.find(p => p.id === pubId)?.nombre || pubId;
}

function _diffAsignaciones(antes, semana) {
  const ahora  = _fotoAsignaciones(semana);
  const claves = new Set([...Object.keys(antes || {}), ...Object.keys(ahora)]);
  const cambios = [];
  claves.forEach(k => {
    const de = (antes || {})[k] || null;
    const a  = ahora[k] || null;
    if (de === a) return;
    cambios.push({
      slot: k, label: _slotLabel(semana, k),
      de, deNombre: _nombrePub(de),
      a,  aNombre:  _nombrePub(a),
    });
  });
  return cambios;
}

function _logCambiosAsignaciones(semana, accion, antes) {
  try {
    if (!semana) return;
    const cambios = _diffAsignaciones(antes, semana);
    if (!cambios.length) return;
    const n = cambios.length;
    logActividad(
      congreId, 'vida-ministerio', accion,
      `Semana ${semana.fecha} — ${n} ${n === 1 ? 'asignación' : 'asignaciones'}`,
      { semana: semana.fecha, cambios },
    );
  } catch (_) { /* nunca romper el guardado por el log */ }
}

// Devuelve { vacios:[], repetidos:[], sexo:[], noDisp:[] } con labels de slots problemáticos.
function _validarSemana(semana) {
  const slots = construirSlotsOrdenados(semana);
  const vacios = [], sexo = [], noDisp = [];
  const porPub = {}; // pubId → [labels]

  for (const slot of slots) {
    const pubId = getSlotPubIdFromSemana(semana, slot.key);
    const label = _slotLabel(semana, slot.key);

    if (!pubId) { vacios.push(label); continue; }

    // Repetidos — excepto presidente = oración de cierre cuando está la opción activa
    const esCierrePresidente = presidenteEsOradorFinal && slot.key === 'oracionCierre'
      && pubId === getSlotPubIdFromSemana(semana, 'presidente');
    if (!esCierrePresidente) {
      (porPub[pubId] = porPub[pubId] || []).push(label);
    }

    // Sexo inválido: mujer en rol de solo varón
    if (LH_ROLES_SOLO_VARON.includes(slot.rolRequerido) && sexoDePub(pubId) === 'M') {
      sexo.push(`${esc(nombreDePub(pubId) || '?')} → ${label}`);
    }

    // Asignado pero marcado no disponible esa semana
    if (noDispEnSemana(pubId, semana.fecha)) {
      noDisp.push(`${esc(nombreDePub(pubId) || '?')} → ${label}`);
    }
  }

  const repetidos = Object.entries(porPub)
    .filter(([, labels]) => labels.length > 1)
    .map(([pubId, labels]) => `${esc(nombreDePub(pubId) || '?')}: ${labels.join(', ')}`);

  return { vacios, repetidos, sexo, noDisp };
}

function _hayProblemas(v) {
  return v.vacios.length || v.repetidos.length || v.sexo.length || v.noDisp.length;
}

function _validacionHtml(v) {
  const bloque = (titulo, items, color) => items.length
    ? `<div style="margin-top:10px;"><div style="font-weight:700;color:${color};font-size:13px;margin-bottom:4px;">${titulo}</div>`
      + `<div style="font-size:12px;color:var(--text-secondary);line-height:1.5;">${items.map(esc).join('<br>')}</div></div>`
    : '';
  return `<div style="text-align:left;">`
    + bloque(`⚠ Sexo inválido (${v.sexo.length})`, v.sexo, '#F09595')
    + bloque(`↻ Repetidos en la semana (${v.repetidos.length})`, v.repetidos, '#EF9F27')
    + bloque(`🚫 No disponibles asignados (${v.noDisp.length})`, v.noDisp, '#EF9F27')
    + bloque(`○ Sin asignar (${v.vacios.length})`, v.vacios, 'var(--text-muted)')
    + `</div>`;
}

// Interruptor «Esta semana sin sala auxiliar». Al prenderlo se sacan las asignaciones de la auxiliar de esta
// semana (pidiendo confirmación si había alguna): sin eso quedaban guardadas aunque no se mostraran.
// La lectura de la auxiliar vive en lecturaBiblica.ayudante.
window.toggleSinSalaAux = async function(on, input) {
  if (!semanaData) return;
  if (on) {
    const lect = semanaData.tesoros?.lecturaBiblica;
    const asignados = [
      lect?.ayudante,
      ...(semanaData.ministerio || []).flatMap(p => [p.salaAux?.pubId, p.salaAux?.ayudante]),
    ].filter(Boolean);
    if (asignados.length) {
      const ok = await uiConfirm({
        title: 'Semana sin sala auxiliar',
        msg: `Se quitan ${asignados.length === 1 ? 'la asignación' : `las ${asignados.length} asignaciones`} de la sala auxiliar de esta semana.`,
        confirmText: 'Quitar', type: 'warn',
      });
      if (!ok) { if (input) input.checked = false; return; }
    }
    semanaData.sinSalaAux = true;
    if (lect) lect.ayudante = null;
    (semanaData.ministerio || []).forEach(p => { delete p.salaAux; });
  } else {
    delete semanaData.sinSalaAux;   // los lugares de la auxiliar se vuelven a crear al asignar (setSlotPubId)
  }
  _marcarModificada();
  renderSemanaEdit();
};

window.guardarSemana = async function() {
  if (!semanaData) return;

  // Mejora A — validar antes de guardar
  const v = _validarSemana(semanaData);
  // Si la semana no tiene nada asignado todavía (ej. recién importada de WOL),
  // no molestar con "sin asignar" — solo importan los problemas reales.
  const algoAsignado = construirSlotsOrdenados(semanaData)
    .some(s => getSlotPubIdFromSemana(semanaData, s.key));
  if (!algoAsignado) v.vacios = [];
  if (_hayProblemas(v)) {
    const ok = await uiConfirm({
      title: 'Revisá antes de guardar',
      msg: _validacionHtml(v),
      confirmText: 'Guardar igual',
      cancelText: 'Revisar',
      type: 'warn',
    });
    if (!ok) return;
  }

  uiLoading.show('Guardando…');
  try {
    const ref = doc(db, 'congregaciones', congreId, 'vidaministerio', semanaData.fecha);
    await setDoc(ref, semanaData);
    await setDoc(doc(db, 'congregaciones', congreId, 'vm_programa', semanaData.fecha), toPublicVmSemana(semanaData));
    // Reflejar el guardado en semanasLista para que las stats (carga/colas) queden frescas
    const _idxSL = semanasLista.findIndex(s => s.fecha === semanaData.fecha);
    if (_idxSL >= 0) semanasLista[_idxSL] = clonarSemana(semanaData);
    else { semanasLista.push(clonarSemana(semanaData)); semanasLista.sort((a, b) => b.fecha.localeCompare(a.fecha)); }
    _invalidarVmStats();
    _resetModificada();
    uiLoading.hide();
    uiToast('Programa guardado', 'success');
    logActividad(congreId, 'vida-ministerio', 'guardado', 'Semana ' + semanaData.fecha);
    _logCambiosAsignaciones(semanaData, 'edicion', _asigSnapshot);
    _asigSnapshot = _fotoAsignaciones(semanaData);
    window.lanzarPelotaFestejo?.('⚽');
  } catch(e) {
    uiLoading.hide();
    await uiAlert('Error al guardar: ' + e.message);
  }
};

// ─────────────────────────────────────────
//   IMPORTACIÓN WOL
// ─────────────────────────────────────────
// Proxies en orden de preferencia — si uno falla se prueba el siguiente
const WOL_PROXIES = [
  { build: url => `https://super-math-a40f.ziv-congsur.workers.dev/?url=${encodeURIComponent(url)}`, text: r => r.text() },
  { build: url => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,           text: r => r.text() },
  { build: url => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,                text: async r => { const j = await r.json(); return j.contents; } },
];

function wolUrl(fecha) {
  const [y, m, d] = fecha.split('-').map(Number);
  return `https://wol.jw.org/es/wol/dt/r4/lp-s/${y}/${m}/${d}`;
}


const TIPO_MIN_LABELS = { conversacion: 'De casa en casa', revisita: 'Revisita', escenificacion: 'Escenificación', discurso: 'Discurso', analisis: 'Análisis con el auditorio' };
const TIPO_MIN_COLORS = { conversacion: '#5BA3D9', revisita: '#EF9F27', escenificacion: '#97C459', discurso: '#7F77DD', analisis: '#D85A30' };

function renderTipoInstruccionHtml(key, parte) {
  if (!key.startsWith('ministerio.')) return '';
  const tipo  = parte?.tipo;
  const color = TIPO_MIN_COLORS[tipo] || '#888';
  // Chip muestra el nombre específico del WOL (h3), no el label genérico del tipo.
  // El color sigue indicando el tipo (azul=conversacion, etc.)
  const displayText = parte?.titulo || TIPO_MIN_LABELS[tipo] || tipo;
  const chip = tipo
    ? `<span class="tipo-chip" style="background:${color}22;color:${color};border:1px solid ${color}44;">${esc(displayText)}</span>`
    : '';
  return chip ? `<div class="parte-tipo-row">${chip}</div>` : '';
}

function parseDur(text) {
  const m = text?.match(/\((\d+)\s*min/);
  return m ? parseInt(m[1]) : null;
}

function limpiaTitulo(text) {
  if (!text) return '';
  // Quita el número de párrafo tipo "1. " al inicio si lo hay
  return text.replace(/^\d+\.\s*/, '').trim();
}

// Detecta el tipo de parte de "Seamos mejores maestros" desde el título e instrucción.
// tipo 'discurso' / 'analisis' → solo 1 participante (sin ayudante)
// los demás → estudiante principal + ayudante
function tipoMinisterioDesdeWOL(titulo, instruccion) {
  // Primero: análisis con el auditorio ("¿Qué diría?"). Va antes que el resto porque
  // su instrucción incluye el modo de predicación ("DE CASA EN CASA", etc.) y si no
  // caería en 'conversacion' por el fallback.
  if (esAnalisisAuditorio(titulo, instruccion)) return 'analisis';
  const t = (titulo + ' ' + (instruccion || '')).toLowerCase();
  if (t.includes('conversación') || t.includes('conversacion')) return 'conversacion';
  if (t.includes('revisita'))                                    return 'revisita';
  if (t.includes('escenificación') || t.includes('escenificacion')) return 'escenificacion';
  if (t.includes('discurso'))                                    return 'discurso';
  return 'conversacion'; // fallback — la mayoría son conversaciones
}

function parseWOL(html) {
  const doc     = new DOMParser().parseFromString(html, 'text/html');
  const root    = doc.querySelector('article#article') || doc;
  const allH3   = Array.from(root.querySelectorAll('h3, h4'));
  const allFlat = Array.from(root.querySelectorAll('*'));

  // Partes numeradas: h3/h4 cuyo texto empieza con "N. "
  const numbered = allH3
    .filter(h => /^\d+\.\s/.test(h.textContent.trim()))
    .map(h => {
      const m = h.textContent.trim().match(/^(\d+)\.\s+(.+)/);
      return { num: parseInt(m[1]), titulo: m[2].trim(), el: h, duracion: null };
    });

  if (numbered.length < 3) return null;

  // Duración: primer elemento con "(X mins.)" entre este h3 y el siguiente
  // No filtramos solo hojas porque párrafos de ministerio tienen links adentro
  numbered.forEach((part, i) => {
    const startIdx = allFlat.indexOf(part.el) + 1;
    const endIdx   = numbered[i + 1] ? allFlat.indexOf(numbered[i + 1].el) : allFlat.length;
    for (let j = startIdx; j < endIdx; j++) {
      const d = parseDur(allFlat[j].textContent);
      if (d) {
        part.duracion = d;
        // Capturar instruccion: texto del mismo elemento, sin el prefijo "(X mins.) "
        const raw = allFlat[j].textContent.trim();
        const stripped = raw.replace(/^\(\d+\s*mins?\.\)\s*/i, '').trim();
        part.instruccion = stripped || null;
        break;
      }
    }
  });

  // Canciones: WOL puede usar "Cántico" o "Canción" según la versión
  const songRe  = /[CcÁá](?:á|a)ntico|Canci[oó]n/i;
  const songNum = h => h.textContent.match(/\d+/)?.[0] || '';
  // Apertura: h3 con canción Y oración juntas (antes de las partes numeradas)
  const openH3     = allH3.find(h => songRe.test(h.textContent) && /oraci[oó]n/i.test(h.textContent));
  // Intermedia: h3 con solo número de canción (sin "oración"), entre Tesoros y Vida Cristiana
  const midSongH3  = allH3.find(h => songRe.test(h.textContent) && !/oraci[oó]n/i.test(h.textContent));
  // Cierre: último h3 con canción (con o sin oración)
  const closeH3    = [...allH3].reverse().find(h => songRe.test(h.textContent));
  const midSongPos = midSongH3 ? allH3.indexOf(midSongH3) : -1;

  // Tesoros: siempre las primeras 3 partes numeradas
  const tesorosParts = numbered.slice(0, 3);
  const restParts    = numbered.slice(3);

  let ministrioParts, vidaParts;
  if (midSongPos !== -1) {
    ministrioParts = restParts.filter(p => allH3.indexOf(p.el) < midSongPos);
    vidaParts      = restParts.filter(p => allH3.indexOf(p.el) > midSongPos);
  } else {
    // Fallback sin canción intermedia: última parte = estudio, las demás van a ministerio
    ministrioParts = restParts.slice(0, -1);
    vidaParts      = restParts.slice(-1);
  }

  // Última parte de vida cristiana = estudio bíblico
  const estudioH3      = vidaParts.length ? vidaParts[vidaParts.length - 1] : null;
  const vidaSinEstudio = vidaParts.slice(0, -1);

  const ministerio = ministrioParts.length
    ? ministrioParts.map(p => {
        const tipo = tipoMinisterioDesdeWOL(p.titulo, p.instruccion);
        const base = { titulo: p.titulo, tipo, duracion: p.duracion, instruccion: p.instruccion ?? null, pubId: null };
        return minSinAyudante(base) ? base : { ...base, ayudante: null };
      })
    : [
        { titulo: '', tipo: 'conversacion', duracion: null, instruccion: null, pubId: null, ayudante: null },
        { titulo: '', tipo: 'conversacion', duracion: null, instruccion: null, pubId: null, ayudante: null },
        { titulo: '', tipo: 'conversacion', duracion: null, instruccion: null, pubId: null, ayudante: null },
      ];

  const vidaCristiana = vidaSinEstudio.length
    ? vidaSinEstudio.map(p => ({ titulo: p.titulo, tipo: 'parte', duracion: p.duracion, pubId: null }))
    : [{ titulo: '', tipo: 'parte', duracion: null, pubId: null }];

  return {
    canciones: {
      apertura:    songNum(openH3  || {}),
      intermedia:  songNum(midSongH3 || {}),
      cierre:      songNum(closeH3 || {}),
    },
    tesoros: {
      discurso:       { titulo: tesorosParts[0]?.titulo || '',                  duracion: tesorosParts[0]?.duracion || 10, pubId: null },
      joyas:          { titulo: tesorosParts[1]?.titulo || 'Perlas escondidas', duracion: tesorosParts[1]?.duracion || 10, pubId: null },
      lecturaBiblica: { titulo: tesorosParts[2]?.titulo || '',                  duracion: tesorosParts[2]?.duracion || 4,  pubId: null, ayudante: null,
                        instruccion: tesorosParts[2]?.instruccion ?? null },  // «Pr 3:1-10 (th lección 10)»: de acá sale la lección del S-89
    },
    ministerio,
    vidaCristiana,
    estudioBiblico: { titulo: estudioH3?.titulo || '', duracion: estudioH3?.duracion || 30, conductor: null, lector: null },
  };
}

async function fetchWOL(fecha) {
  const target = wolUrl(fecha);
  let lastErr;
  for (const proxy of WOL_PROXIES) {
    const ctrl = new AbortController();
    const id   = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(proxy.build(target), { signal: ctrl.signal });
      clearTimeout(id);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await proxy.text(res);
    } catch(e) {
      clearTimeout(id);
      console.warn(`WOL proxy falló (${e.message}), probando siguiente…`);
      lastErr = e;
    }
  }
  throw lastErr || new Error('Todos los proxies fallaron');
}

// Aplica títulos/duraciones importados sin pisar las asignaciones ya hechas
function aplicarWOLaSemana(importado) {
  if (!importado || !semanaData) return;

  const merge = (destParte, srcParte) => {
    if (!destParte || !srcParte) return;
    if (srcParte.titulo) destParte.titulo = srcParte.titulo;
    if (srcParte.duracion) destParte.duracion = srcParte.duracion;
  };

  // Canciones
  if (importado.canciones) {
    if (importado.canciones.apertura)   semanaData.cancionApertura   = parseInt(importado.canciones.apertura);
    if (importado.canciones.intermedia) semanaData.cancionIntermedia = parseInt(importado.canciones.intermedia);
    if (importado.canciones.cierre)     semanaData.cancionCierre     = parseInt(importado.canciones.cierre);
  }

  merge(semanaData.tesoros.discurso,       importado.tesoros.discurso);
  merge(semanaData.tesoros.joyas,          importado.tesoros.joyas);
  merge(semanaData.tesoros.lecturaBiblica, importado.tesoros.lecturaBiblica);
  if (semanaData.tesoros.lecturaBiblica && importado.tesoros.lecturaBiblica?.instruccion) {
    semanaData.tesoros.lecturaBiblica.instruccion = importado.tesoros.lecturaBiblica.instruccion;
  }

  // Ministerio: reemplaza la lista completa de títulos/duraciones, conserva pubIds
  const minOld = semanaData.ministerio || [];
  semanaData.ministerio = importado.ministerio.map((p, i) => {
    // El tipo puede cambiar respecto de lo que había guardado (ej: una parte que
    // estaba como 'conversacion' y ahora se detecta como análisis con el auditorio):
    // solo se conservan los campos que el tipo nuevo realmente usa.
    const conAyudante = !minSinAyudante(p);
    const conSalaAux  = auxEnSemana(semanaData.fecha, semanaData) && !minSinSalaAux(p);
    return {
      ...p,
      instruccion: p.instruccion ?? null,
      pubId: minOld[i]?.pubId ?? null,
      ...(conAyudante ? { ayudante: minOld[i]?.ayudante ?? null } : {}),
      ...(conSalaAux  ? { salaAux:  minOld[i]?.salaAux  ?? { pubId: null, ayudante: null } } : {}),
    };
  });

  // Vida Cristiana: ídem
  const vcOld = semanaData.vidaCristiana || [];
  semanaData.vidaCristiana = importado.vidaCristiana.map((p, i) => ({
    ...p,
    pubId: vcOld[i]?.pubId ?? null,
  }));

  // Estudio Bíblico: solo título
  if (importado.estudioBiblico.titulo) {
    semanaData.estudioBiblico = semanaData.estudioBiblico || {};
    semanaData.estudioBiblico.titulo = importado.estudioBiblico.titulo;
  }
}

// ─────────────────────────────────────────
//   AUTO-ASIGNACIÓN VM (Fase 4)
// ─────────────────────────────────────────

// Retorna array ordenado de slots para una semana:
// [{ key, rolRequerido, esAyudante, esSalaAux }, ...]
function construirSlotsOrdenados(semana) {
  const slots = [];
  const aux   = auxEnSemana(semana.fecha, semana); // en la semana del super no hay sala auxiliar

  slots.push({ key: 'presidente',      rolRequerido: 'VM_PRESIDENTE' });
  slots.push({ key: 'oracionApertura', rolRequerido: 'VM_ORACION' });
  slots.push({ key: 'oracionCierre',   rolRequerido: 'VM_ORACION' });
  slots.push({ key: 'tesoros.discurso',       rolRequerido: 'VM_TESOROS' });
  slots.push({ key: 'tesoros.joyas',          rolRequerido: 'VM_JOYAS' });
  slots.push({ key: 'tesoros.lecturaBiblica', rolRequerido: 'VM_LECTURA' });
  if (aux) {
    slots.push({ key: 'tesoros.lecturaBiblica.ayudante', rolRequerido: 'VM_LECTURA', esAyudante: true });
  }

  const ministerio = semana.ministerio || [];
  ministerio.forEach((parte, i) => {
    const rol = TIPO_MIN_ROL[parte.tipo] || 'VM_MINISTERIO_CONVERSACION';
    if (minSinSalaAux(parte)) {
      // Análisis con el auditorio ("¿Qué diría?"): una sola persona, sala principal.
      // `sinSala` la deja fuera del balance de salas — no tiene contraparte en la
      // auxiliar, así que contarla como "Principal" desbalancearía a quien la dé.
      // `noPresidente`: la auto-asignación siempre la da a otro anciano/siervo, no
      // al presidente de la reunión (el encargado sí puede asignársela a mano).
      slots.push({ key: `ministerio.${i}`, rolRequerido: rol, sinSala: true, noPresidente: true });
      return;
    }
    slots.push({ key: `ministerio.${i}`, rolRequerido: rol });
    if (parte.tipo === 'discurso') {
      // Discurso: sin ayudante, pero sala auxiliar sí tiene su propia persona
      if (aux) {
        slots.push({ key: `ministerio.${i}.salaAux`, rolRequerido: rol, esSalaAux: true });
      }
    } else {
      slots.push({ key: `ministerio.${i}.ayudante`, rolRequerido: rol, esAyudante: true });
      if (aux) {
        slots.push({ key: `ministerio.${i}.salaAux`,          rolRequerido: rol, esSalaAux: true });
        slots.push({ key: `ministerio.${i}.salaAux.ayudante`, rolRequerido: rol, esSalaAux: true, esAyudante: true });
      }
    }
  });

  const vc = semana.vidaCristiana || [];
  vc.forEach((parte, i) => {
    // Necesidades de la congregación: siempre un anciano y por defecto el presidente
    // de la reunión → no rota por cola ni cuenta para la rotación de Vida Cristiana.
    const nec = esNecesidadesLocales(parte?.titulo);
    slots.push({
      key: `vidaCristiana.${i}`,
      rolRequerido: 'VM_VIDA_CRISTIANA',
      ...(nec ? { esNecesidades: true, noRota: true } : {}),
    });
  });

  // Fix #2: en la semana del superintendente el estudio se reemplaza por su
  // discurso → no hay conductor de estudio que asignar/validar/contar.
  if (vmEspeciales[semana.fecha]?.tipo !== 'superintendente') {
    slots.push({ key: 'estudio.conductor', rolRequerido: 'VM_ESTUDIO_CONDUCTOR' });
  }

  return slots;
}

// Lee/escribe pubId directamente sobre un objeto semana arbitrario (no el global semanaData)
function getSlotPubIdFromSemana(semana, key) {
  const parts = key.split('.');
  switch (parts[0]) {
    case 'presidente':      return semana.presidente;
    case 'oracionApertura': return semana.oracionApertura;
    case 'oracionCierre':   return semana.oracionCierre;
    case 'tesoros':
      if (parts[2] === 'ayudante') return semana.tesoros?.[parts[1]]?.ayudante;
      return semana.tesoros?.[parts[1]]?.pubId;
    case 'ministerio': {
      const idx = parseInt(parts[1]);
      if (parts[2] === 'salaAux') {
        return parts[3] === 'ayudante'
          ? semana.ministerio?.[idx]?.salaAux?.ayudante
          : semana.ministerio?.[idx]?.salaAux?.pubId;
      }
      if (parts[2] === 'ayudante') return semana.ministerio?.[idx]?.ayudante;
      return semana.ministerio?.[idx]?.pubId;
    }
    case 'vidaCristiana':
      return semana.vidaCristiana?.[parseInt(parts[1])]?.pubId;
    case 'estudio':
      return parts[1] === 'conductor'
        ? semana.estudioBiblico?.conductor
        : semana.estudioBiblico?.lector;
    default: return null;
  }
}

function setSlotPubIdOnSemana(semana, key, pubId) {
  const parts = key.split('.');
  switch (parts[0]) {
    case 'presidente':      semana.presidente = pubId; break;
    case 'oracionApertura': semana.oracionApertura = pubId; break;
    case 'oracionCierre':   semana.oracionCierre   = pubId; break;
    case 'tesoros':
      if (!semana.tesoros?.[parts[1]]) break;
      if (parts[2] === 'ayudante') semana.tesoros[parts[1]].ayudante = pubId;
      else semana.tesoros[parts[1]].pubId = pubId;
      break;
    case 'ministerio': {
      const idx = parseInt(parts[1]);
      if (!semana.ministerio?.[idx]) break;
      if (parts[2] === 'salaAux') {
        if (!semana.ministerio[idx].salaAux) semana.ministerio[idx].salaAux = {};
        if (parts[3] === 'ayudante') semana.ministerio[idx].salaAux.ayudante = pubId;
        else semana.ministerio[idx].salaAux.pubId = pubId;
      } else if (parts[2] === 'ayudante') {
        semana.ministerio[idx].ayudante = pubId;
      } else {
        semana.ministerio[idx].pubId = pubId;
      }
      break;
    }
    case 'vidaCristiana': {
      const idx = parseInt(parts[1]);
      if (!semana.vidaCristiana?.[idx]) break;
      semana.vidaCristiana[idx].pubId = pubId;
      break;
    }
    case 'estudio':
      if (!semana.estudioBiblico) semana.estudioBiblico = {};
      if (parts[1] === 'conductor') semana.estudioBiblico.conductor = pubId;
      else semana.estudioBiblico.lector = pubId;
      break;
  }
}

// ─────────────────────────────────────────
//   STATS DEL HISTORIAL (memoizadas) — Mejora D
// ─────────────────────────────────────────
// Se recalculan desde semanasLista (más robusto que persistir un denormalizado),
// pero se cachean por "versión" para no recorrer todo el historial en cada llamada.
// La versión es una firma barata; además se invalida explícitamente al guardar/eliminar.
let _vmStatsCache = null;
const VM_CARGA_DIAS = 90; // ventana de "carga reciente" (≈ 3 meses)

function _vmStatsVersion() {
  const n = semanasLista.length;
  return `${n}:${semanasLista[0]?.fecha || ''}:${semanasLista[n - 1]?.fecha || ''}`;
}

function _invalidarVmStats() { _vmStatsCache = null; }

// Fisher-Yates: shuffle uniforme (reemplaza el sort(()=>Math.random()-0.5) sesgado)
function _shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Recorre TODO el historial una sola vez y devuelve:
//   ultimaPorRol  { rolId → { pubId → 'YYYY-MM-DD' } }
//   ultimaGlobal  { pubId → 'YYYY-MM-DD' }      (cualquier rol)
//   cargaReciente { pubId → nº de partes en los últimos VM_CARGA_DIAS }
function calcularVmStats() {
  const ver = _vmStatsVersion();
  if (_vmStatsCache && _vmStatsCache.version === ver) return _vmStatsCache;

  const ultimaPorRol  = {};
  ROLES_VM.forEach(r => { ultimaPorRol[r.id] = {}; });
  const ultimaGlobal  = {};
  const cargaReciente = {};
  // Balance de salas: cuántas veces cada hermano dio en Principal vs Auxiliar
  // (solo cuenta slots de Ministerio, que es donde existe la sala auxiliar).
  const salaCount = {}; // { pubId → { prin, aux } }
  // Última vez que dos hermanos hicieron una parte de Ministerio juntos.
  const ultimaPareja = {}; // { 'idA|idB' (ordenado) → 'YYYY-MM-DD' }

  const corte = new Date();
  corte.setDate(corte.getDate() - VM_CARGA_DIAS);
  const corteISO = fmtDate(corte);

  const ordenadas = [...semanasLista].sort((a, b) => a.fecha.localeCompare(b.fecha));
  for (const semana of ordenadas) {
    // Parejas de Ministerio (titular + ayudante, en cada sala) de esta semana
    (semana.ministerio || []).forEach(p => {
      const sa = p?.salaAux || {};
      [[p?.pubId, p?.ayudante], [sa.pubId, sa.ayudante]].forEach(([a, b]) => {
        if (a && b) ultimaPareja[_clavePareja(a, b)] = semana.fecha;
      });
    });

    const slots = construirSlotsOrdenados(semana);
    for (const slot of slots) {
      const pubId = getSlotPubIdFromSemana(semana, slot.key);
      if (!pubId) continue;
      // slot.noRota (Necesidades): no mueve la cola de su rol — no es una parte que
      // se reparta por rotación. Sí cuenta para recencia global y carga.
      if (!slot.noRota) {
        if (!ultimaPorRol[slot.rolRequerido]) ultimaPorRol[slot.rolRequerido] = {};
        ultimaPorRol[slot.rolRequerido][pubId] = semana.fecha;
      }
      if (!ultimaGlobal[pubId] || semana.fecha > ultimaGlobal[pubId]) ultimaGlobal[pubId] = semana.fecha;
      if (semana.fecha >= corteISO) cargaReciente[pubId] = (cargaReciente[pubId] || 0) + 1;
      const sala = slotSalaMinisterio(slot);
      if (sala) {
        if (!salaCount[pubId]) salaCount[pubId] = { prin: 0, aux: 0 };
        salaCount[pubId][sala]++;
      }
    }
  }

  _vmStatsCache = { version: ver, ultimaPorRol, ultimaGlobal, cargaReciente, salaCount, ultimaPareja };
  return _vmStatsCache;
}

// Construye una cola de asignación por rol usando TODO el historial.
// Ordena cada lista por fecha de última asignación (más antigua primero, nunca asignado primero).
// Retorna { rolId → [pubId, ...] } — las colas se mutan in-place durante la asignación.
function calcularColasVM() {
  const { ultimaPorRol } = calcularVmStats();

  // Para cada rol: ordenar por fecha de última asignación (más antigua → va primero).
  // Shuffle previo (Fisher-Yates) para romper empates de forma uniforme.
  const colas = {};
  ROLES_VM.forEach(r => {
    const lista  = pubsConRol(r.id);
    const fechas = ultimaPorRol[r.id] || {};
    const ordenada = _shuffle(lista).sort((a, b) => {
      const fa = fechas[a.id] || '0000-00-00'; // nunca asignado → máxima prioridad
      const fb = fechas[b.id] || '0000-00-00';
      return fa.localeCompare(fb);
    });
    colas[r.id] = ordenada.map(p => p.id);
  });

  return colas;
}

function sexoDePub(pubId) {
  if (!pubId) return null;
  const p = publicadores.find(x => x.id === pubId);
  return p ? (p.sexo || null) : null;
}

// Mejora C — ¿el hermano está marcado como no disponible esa semana (lunes ISO)?
function noDispEnSemana(pubId, fechaLunes) {
  if (!pubId || !fechaLunes) return false;
  const p = publicadores.find(x => x.id === pubId);
  return !!(p && Array.isArray(p.noDisponible) && p.noDisponible.includes(fechaLunes));
}

// ¿El hermano es anciano o siervo ministerial?
function esPrivilegiadoPub(pubId) {
  const p = publicadores.find(x => x.id === pubId);
  return !!(p && (p.roles || []).some(r => r === 'ANCIANO' || r === 'SIERVO_MINISTERIAL'));
}

// Días entre dos fechas ISO (YYYY-MM-DD)
function _diasEntre(isoA, isoB) {
  return Math.abs(new Date(isoA + 'T12:00:00') - new Date(isoB + 'T12:00:00')) / 86400000;
}

// Ventana de "descanso": se intenta no repetir a alguien que tuvo cualquier
// parte en los últimos N días (se relaja si no hay alternativa).
const VM_DESCANSO_DIAS = 21;

// Peso de la preferencia de balance de salas (Principal vs Auxiliar).
// Escalonado entre la rotación fina (≈0.001) y el descanso (≥1000): equilibra
// las salas pero cede ante el descanso y el privilegio.
const VM_SALA_PESO = 15;

// Variedad de compañero en Ministerio: se evita repetir la misma dupla
// (titular + ayudante) dentro de esta ventana. Sin esto, titular y ayudante salen
// de la misma cola y vuelven al fondo pegados → tienden a reencontrarse cada vuelta
// (medido: duplas repitiendo cada ~90 días, y algunas 3 veces).
const VM_COMPANERO_DIAS = 180;
// Peso escalonado: por debajo del descanso (≥1000) para no romperlo, y por encima
// del balance de salas (15·diff) → la variedad de compañero pesa más que la sala.
// Va de VM_COMPANERO_PESO (hace 180 días) a 2× (la semana pasada).
const VM_COMPANERO_PESO = 400;

// Clave estable para una dupla, sin importar el orden.
function _clavePareja(a, b) {
  return [a, b].sort().join('|');
}

// Con quién formaría dupla este slot: solo aplica al ayudante de una parte de
// Ministerio (el "ayudante" de la Lectura es el lector de la sala auxiliar, no un
// compañero, así que queda afuera).
function slotParejaCon(semana, slot) {
  if (!slot.esAyudante || !slot.key.startsWith('ministerio.')) return null;
  return getSlotPubIdFromSemana(semana, slot.key.replace(/\.ayudante$/, '')) || null;
}

// Sala de un slot, SOLO para partes de Ministerio (único lugar con sala auxiliar).
// Devuelve 'prin' | 'aux' | null (null = no aplica balance/fijado de sala).
function slotSalaMinisterio(slot) {
  if (!slot.key.startsWith('ministerio.')) return null;
  if (slot.sinSala) return null; // análisis con el auditorio: no hay sala A/B que balancear
  return slot.esSalaAux ? 'aux' : 'prin';
}

// Sala fija configurada en la ficha del hermano (override manual).
// publicadores/{id}.vmSala === 'principal' | 'auxiliar' (cualquier otra cosa = ambas).
function salaFijaDePub(pubId) {
  const p = publicadores.find(x => x.id === pubId);
  const v = p?.vmSala;
  return (v === 'principal' || v === 'auxiliar') ? v : null;
}

// Copia profunda de un mapa de conteo de salas { pubId → { prin, aux } }.
function _clonSalaCount(src) {
  const out = {};
  for (const k in src) out[k] = { prin: src[k].prin, aux: src[k].aux };
  return out;
}

// Asigna publicadores en slots de una semana.
// colas: { rolId → [pubId, ...] } ordenadas por rotación de rol — se mutan in-place.
// soloVacios: respeta slots ya asignados y solo rellena los null.
// ultimaGlobal: { pubId → fechaISO } última parte de cualquier rol; se actualiza in-place
//   (en generación masiva se comparte entre semanas para acumular el "descanso").
//
// Selección por PUNTAJE (menor = mejor):
//   · Restricciones DURAS (descartan): ya asignado esta semana, no disponible,
//     sexo inválido (mujer en rol solo-varón / ayudante de distinto sexo).
//   · Preferencias BLANDAS (suman puntaje, se relajan solas si no hay alternativa):
//       privilegio en roles que lo requieren  (peso alto)
//       descanso global: tuvo parte hace < VM_DESCANSO_DIAS  (peso medio)
//       rotación por rol: orden en la cola  (desempate fino)
function autoAsignarSemana(semana, colas, { soloVacios = false, ultimaGlobal = null, salaGlobal = null, parejaGlobal = null } = {}) {
  const slots = construirSlotsOrdenados(semana);
  const enEstaSemana = new Set();
  const _stats  = calcularVmStats();
  const ultGlob = ultimaGlobal || { ..._stats.ultimaGlobal };
  // Conteo de salas (Principal/Auxiliar) running — en generación masiva se comparte
  // entre semanas para que el balance se acumule semana a semana.
  const salaRun = salaGlobal || _clonSalaCount(_stats.salaCount);
  // Última vez que cada dupla trabajó junta — running, igual que los anteriores.
  const parejaRun = parejaGlobal || { ..._stats.ultimaPareja };

  // Semana del superintendente: el estudio es su discurso. No entra en las colas
  // (no rota con nadie) — se asigna directo al hermano marcado como Sup. de Circuito
  // en la lista de hermanos, y queda excluido del resto de las partes de la semana.
  if (esSemanaSuper(semana.fecha)) {
    const co = pubSuperintendente();
    if (co) {
      setSlotPubIdOnSemana(semana, 'estudio.conductor', co.id);
      enEstaSemana.add(co.id);
    }
  }

  if (soloVacios) {
    for (const slot of slots) {
      const actual = getSlotPubIdFromSemana(semana, slot.key);
      if (actual) enEstaSemana.add(actual);
    }
  }

  for (const slot of slots) {
    if (soloVacios && getSlotPubIdFromSemana(semana, slot.key)) continue;

    // Oración de cierre = presidente cuando la opción está activa
    if (presidenteEsOradorFinal && slot.key === 'oracionCierre') {
      const presId = getSlotPubIdFromSemana(semana, 'presidente');
      if (presId) setSlotPubIdOnSemana(semana, 'oracionCierre', presId);
      continue;
    }

    // Necesidades de la congregación: la da un anciano y por defecto el presidente
    // de la reunión. No sale de la cola — depende de variantes que el encargado
    // resuelve a mano después (el picker solo le ofrece ancianos).
    if (slot.esNecesidades) {
      const presId = getSlotPubIdFromSemana(semana, 'presidente');
      if (presId) setSlotPubIdOnSemana(semana, slot.key, presId);
      continue;
    }

    const rolId = slot.rolRequerido;
    const cola = colas[rolId];
    if (!cola || cola.length === 0) continue;

    // Ayudante: debe coincidir el sexo con el titular ya asignado.
    let sexoRequerido = null;
    if (slot.esAyudante) {
      const principalKey = slot.key.replace(/\.ayudante$/, '');
      sexoRequerido = sexoDePub(getSlotPubIdFromSemana(semana, principalKey));
    }
    const rolPriv = ROLES_VM_SOLO_PRIVILEGIADO.includes(rolId);
    const rolVaron = ROLES_VM_SOLO_VARON.includes(rolId);
    // "¿Qué diría?": nunca al presidente de la reunión. `enEstaSemana` ya lo excluye
    // (se asigna antes), pero se deja explícito para que no dependa del orden de slots.
    const presExcluido = slot.noPresidente ? getSlotPubIdFromSemana(semana, 'presidente') : null;
    const salaSlot = slotSalaMinisterio(slot); // 'prin' | 'aux' | null
    const parejaCon = slotParejaCon(semana, slot); // titular de la dupla, si aplica

    let mejor = null, mejorScore = Infinity, mejorPos = -1;
    for (let i = 0; i < cola.length; i++) {
      const cand = cola[i];
      // ── Restricciones DURAS ──
      if (enEstaSemana.has(cand)) continue;
      if (presExcluido && cand === presExcluido) continue;
      if (noDispEnSemana(cand, semana.fecha)) continue;
      if (rolVaron && sexoDePub(cand) === 'M') continue;
      if (sexoRequerido) {
        const sc = sexoDePub(cand);
        if (sc && sc !== sexoRequerido) continue;
      }
      // Sala fija del hermano (override manual, solo Ministerio): si está fijado a
      // una sala, no se le asigna ningún slot de la otra.
      if (salaSlot) {
        const fija = salaFijaDePub(cand);
        if (fija === 'principal' && salaSlot === 'aux')  continue;
        if (fija === 'auxiliar'  && salaSlot === 'prin') continue;
      }
      // ── Preferencias BLANDAS (puntaje) ──
      let score = i * 0.001; // desempate: respeta la rotación por rol de la cola
      if (rolPriv && !esPrivilegiadoPub(cand)) score += 100000;
      const ult = ultGlob[cand];
      if (ult) {
        const dias = _diasEntre(semana.fecha, ult);
        if (dias < VM_DESCANSO_DIAS) score += 1000 + (VM_DESCANSO_DIAS - dias);
      }
      // Balance de salas: penaliza darle a alguien la sala en la que ya está
      // sobre-representado, para que con el tiempo nadie quede atrapado en A o B.
      // Balance de salas: NO aplica a quien tiene la sala fijada (vmSala). Su diff
      // prin-aux solo puede crecer, así que la penalización lo iría dejando sin
      // partes (medido: de ~10 a ~1 al año). Balancear salas a quien solo puede
      // estar en una no tiene sentido.
      if (salaSlot && !salaFijaDePub(cand)) {
        const sc = salaRun[cand] || { prin: 0, aux: 0 };
        const diff = salaSlot === 'aux' ? (sc.aux - sc.prin) : (sc.prin - sc.aux);
        if (diff > 0) score += VM_SALA_PESO * diff;
      }
      // Variedad de compañero: penaliza repetir la misma dupla dentro de la ventana.
      // Cuanto más reciente fue la última vez juntos, más pesa.
      if (parejaCon && parejaCon !== cand) {
        const ultPar = parejaRun[_clavePareja(parejaCon, cand)];
        if (ultPar) {
          const d = _diasEntre(semana.fecha, ultPar);
          if (d < VM_COMPANERO_DIAS) {
            score += VM_COMPANERO_PESO * (1 + (VM_COMPANERO_DIAS - d) / VM_COMPANERO_DIAS);
          }
        }
      }
      if (score < mejorScore) { mejorScore = score; mejor = cand; mejorPos = i; }
    }

    if (mejor) {
      setSlotPubIdOnSemana(semana, slot.key, mejor);
      enEstaSemana.add(mejor);
      ultGlob[mejor] = semana.fecha; // actualizar recencia global para slots/semanas siguientes
      if (salaSlot) {
        if (!salaRun[mejor]) salaRun[mejor] = { prin: 0, aux: 0 };
        salaRun[mejor][salaSlot]++;
      }
      if (parejaCon) parejaRun[_clavePareja(parejaCon, mejor)] = semana.fecha;
      cola.splice(mejorPos, 1);
      cola.push(mejor);
    }
  }
}

// Devuelve true si la semana debe saltarse al auto-asignar según tipoEspecial
function debeSkipAutoAsignar(fecha) {
  const esp = vmEspeciales[fecha];
  if (!esp) return false;
  if (esp.tipo === 'asamblea') return true;
  if (esp.tipo === 'conmemoracion') {
    // Solo saltear si el evento es entre semana (no hay reunión VM)
    if (!esp.fechaEvento) return true;
    const d = new Date(esp.fechaEvento + 'T12:00:00');
    const dow = d.getDay(); // 0=dom, 6=sab
    return dow !== 0 && dow !== 6; // entre semana → saltear
  }
  return false; // superintendente → asignar normalmente
}

window.autocompletarHermanos = async function() {
  if (!semanaData) return;
  const ok = await uiConfirm({
    title: 'Auto-asignar hermanos',
    msg: 'Se van a completar los slots vacíos de esta semana. Los hermanos ya asignados no se tocan.',
    confirmText: 'Auto-asignar',
    cancelText: 'Cancelar',
    type: 'purple',
  });
  if (!ok) return;

  const _antesAuto = _fotoAsignaciones(semanaData);
  const colas = calcularColasVM();
  autoAsignarSemana(semanaData, colas, { soloVacios: true });
  _logCambiosAsignaciones(semanaData, 'auto_asignar', _antesAuto);
  _marcarModificada();
  renderSemanaEdit();
  uiToast('Hermanos auto-asignados', 'success');
};

window.reimportarDeWOL = async function() {
  if (!semanaData) return;
  const ok = await uiConfirm({
    title: 'Reimportar de WOL',
    msg: 'Se van a actualizar los títulos y duraciones desde wol.jw.org. Las asignaciones de hermanos no se tocan.',
    confirmText: 'Importar',
    cancelText: 'Cancelar',
    type: 'info',
  });
  if (!ok) return;
  uiLoading.show('Importando de WOL…');
  try {
    const html = await fetchWOL(semanaData.fecha);
    const importado = parseWOL(html);
    if (!importado) throw new Error('No se reconoció el formato de la página.');
    aplicarWOLaSemana(importado);
    _marcarModificada();
    uiLoading.hide();
    renderSemanaEdit();
    uiToast('Programa importado de WOL', 'success');
  } catch(e) {
    uiLoading.hide();
    await uiAlert(`No se pudo importar: ${e.message}\n\nPodés cargar los títulos manualmente.`);
  }
};

// ─────────────────────────────────────────
//   CREAR SEMANA NUEVA
// ─────────────────────────────────────────
window.crearSemana = async function() {
  const fechaInput = document.getElementById('nueva-fecha').value;
  if (!fechaInput) { uiToast('Seleccioná una fecha', 'error'); return; }

  const fechaBase     = lunesDeDate(fechaInput);
  const nSemanas      = parseInt(document.getElementById('nueva-n-semanas').value) || 1;
  const reemplazar    = document.getElementById('nueva-reemplazar').checked;
  const autoAsignar   = document.getElementById('nueva-auto-asignar').checked;
  const colasAA       = autoAsignar ? calcularColasVM() : null;
  // Recencia global compartida entre las semanas del lote (para el descanso)
  const ultGlobAA     = autoAsignar ? { ...calcularVmStats().ultimaGlobal } : null;
  // Conteo de salas compartido entre las semanas del lote (para el balance A/B)
  const salaGlobAA    = autoAsignar ? _clonSalaCount(calcularVmStats().salaCount) : null;
  // Últimas duplas compartidas entre las semanas del lote (para la variedad de compañero)
  const parejaGlobAA  = autoAsignar ? { ...calcularVmStats().ultimaPareja } : null;

  let primeraFecha = null;

  for (let i = 0; i < nSemanas; i++) {
    const d = new Date(fechaBase + 'T12:00:00');
    d.setDate(d.getDate() + i * 7);
    const fecha = fmtDate(d);

    uiLoading.show(nSemanas > 1 ? `Generando semana ${i + 1} de ${nSemanas}…` : 'Verificando…');

    // Verificar si ya existe
    let yaExiste = false;
    try {
      const snap = await getDoc(doc(db, 'congregaciones', congreId, 'vidaministerio', fecha));
      yaExiste = snap.exists();
    } catch(e) {
      uiLoading.hide();
      uiToast(`Error verificando ${fmtDisplay(fecha)}: ${e.message}`, 'error');
      continue;
    }

    if (yaExiste && !reemplazar) continue; // saltar sin preguntar

    // Estructura base — fallback nMin=3, nVC=1 si WOL falla
    semanaData = {
      fecha,
      cancionApertura:   null,
      cancionIntermedia: null,
      cancionCierre:     null,
      presidente:        null,
      oracionApertura:   null,
      oracionCierre:     null,
      tesoros: {
        discurso:       { titulo: '', duracion: 10, pubId: null },
        joyas:          { titulo: 'Perlas escondidas', duracion: 10, pubId: null },
        lecturaBiblica: { titulo: '', duracion: 4, pubId: null, ayudante: null },
      },
      ministerio:    Array.from({ length: 3 }, () => ({
        titulo: '', tipo: 'conversacion', duracion: null, pubId: null, ayudante: null,
        ...(auxEnSemana(fecha) ? { salaAux: { pubId: null, ayudante: null } } : {}),
      })),
      vidaCristiana: [{ titulo: '', tipo: 'parte', duracion: null, pubId: null }],
      estudioBiblico: { titulo: '', duracion: 30, conductor: null, lector: null },
    };

    // Siempre intentar importar de WOL
    uiLoading.show(nSemanas > 1 ? `Importando WOL semana ${i + 1}…` : 'Importando programa de WOL…');
    try {
      const html = await fetchWOL(fecha);
      const importado = parseWOL(html);
      if (importado) {
        aplicarWOLaSemana(importado);
      } else {
        uiToast(`${fmtDisplay(fecha)}: no se pudo parsear WOL — se creó con estructura base`, 'error');
      }
    } catch(e) {
      uiToast(`${fmtDisplay(fecha)}: WOL no disponible — se creó con estructura base`, 'error');
    }

    // Auto-asignar hermanos si está activo
    if (autoAsignar && colasAA && !debeSkipAutoAsignar(fecha)) {
      autoAsignarSemana(semanaData, colasAA, { ultimaGlobal: ultGlobAA, salaGlobal: salaGlobAA, parejaGlobal: parejaGlobAA });
      _logCambiosAsignaciones(semanaData, 'generacion', {});
    }

    // Guardar en Firestore
    try {
      await setDoc(doc(db, 'congregaciones', congreId, 'vidaministerio', fecha), semanaData);
      await setDoc(doc(db, 'congregaciones', congreId, 'vm_programa', fecha), toPublicVmSemana(semanaData));
      _asigSnapshot = _fotoAsignaciones(semanaData);
    } catch(e) {
      uiLoading.hide();
      uiToast(`Error guardando ${fmtDisplay(fecha)}: ${e.message}`, 'error');
      continue;
    }

    // Actualizar semanasLista
    const idxExistente = semanasLista.findIndex(s => s.fecha === fecha);
    if (idxExistente >= 0) semanasLista[idxExistente] = semanaData;
    else semanasLista.push(semanaData);

    if (!primeraFecha) primeraFecha = fecha;
  }

  semanasLista.sort((a, b) => b.fecha.localeCompare(a.fecha));
  _invalidarVmStats();
  uiLoading.hide();

  if (!primeraFecha) {
    uiToast('No se generó ninguna semana (todas ya existían)', 'error');
    return;
  }

  uiToast(nSemanas === 1 ? 'Semana creada' : `${nSemanas} semanas generadas`, 'success');

  if (nSemanas > 1) {
    renderSemanas(semanasLista);
    switchVmTab('semanas');
    showView('view-semanas');
  } else {
    semanaData = semanasLista.find(s => s.fecha === primeraFecha);
    document.getElementById('semana-titulo-display').textContent = 'Semana del ' + fmtDisplay(primeraFecha);
    renderSemanaEdit();
    showView('view-semana');
    updateNavBtnsSemana();
  }
};

// ─────────────────────────────────────────
//   COMPARTIR FOTO (html2canvas)
// ─────────────────────────────────────────
window.compartirSemanaFoto = function() {
  const el = document.getElementById('pub-contenido');
  if (!el) return;
  uiLoading.show('Generando imagen…');
  const prevBg  = el.style.background;
  const prevPad = el.style.padding;
  el.style.background = 'var(--k-bg-1e1e1e, #1e1e1e)';
  el.style.padding    = '16px';
  html2canvas(el, {
    backgroundColor: '#1e1e1e',
    scale: 2,
    useCORS: true,
    logging: false,
  }).then(canvas => {
    el.style.background = prevBg;
    el.style.padding    = prevPad;
    uiLoading.hide();
    const link = document.createElement('a');
    const semStr = (pubFecha || lunesDeHoy()).replace(/-/g, '');
    link.download = `vm-semana-${semStr}.jpg`;
    link.href = canvas.toDataURL('image/jpeg', 0.92);
    link.click();
  }).catch(e => {
    el.style.background = prevBg;
    el.style.padding    = prevPad;
    uiLoading.hide();
    uiToast('Error al generar imagen: ' + e.message, 'error');
  });
};

// ─────────────────────────────────────────
//   ENCARGADO SALA AUXILIAR DEL MES
// ─────────────────────────────────────────
window.abrirPickerAuxMes = async function(mesISO) {
  if (!modoEncargado || !tieneAuxiliar) return;

  // Presidentes del mes (van al fondo de la lista)
  const presidentesDelMes = new Set(
    semanasLista
      .filter(s => s.fecha.startsWith(mesISO))
      .map(s => s.presidente)
      .filter(Boolean)
  );

  // Ancianos activos: primero los que no presiden en el mes, al fondo los que sí
  // (se pueden elegir igual por si surge un imprevisto)
  const ancianos = publicadores.filter(p =>
    p.activo !== false && (p.roles || []).includes('ANCIANO')
  );
  const porNombre = (a, b) => a.nombre.localeCompare(b.nombre, 'es');
  const libres    = ancianos.filter(p => !presidentesDelMes.has(p.id)).sort(porNombre);
  const ocupados  = ancianos.filter(p =>  presidentesDelMes.has(p.id)).sort(porNombre);
  const candidatos = [...libres, ...ocupados];

  if (!candidatos.length) {
    await uiAlert('No hay ancianos activos cargados.', 'Sin candidatos');
    return;
  }

  const etiqueta = p => presidentesDelMes.has(p.id) ? `${p.nombre} (preside este mes)` : p.nombre;

  const auxActualId  = vmMesesCache[mesISO]?.encargadoSalaAuxId || null;
  const auxActual    = auxActualId ? candidatos.find(p => p.id === auxActualId) : null;
  const auxActualNom = auxActual ? etiqueta(auxActual) : '';

  // uiConductorPicker espera array de strings (nombres)
  const result  = await uiConductorPicker({
    conductores: candidatos.map(etiqueta),
    value: auxActualNom,
    label: 'Encargado Sala Auxiliar',
  });

  if (result === undefined || result === null) return; // cancelado

  // Mapear etiqueta elegida de vuelta a pubId
  const elegido  = candidatos.find(p => etiqueta(p) === result) || null;
  const nuevoId  = elegido?.id || null;
  try {
    await setDoc(vmMesRef(mesISO), { encargadoSalaAuxId: nuevoId }, { merge: true });
    if (!vmMesesCache[mesISO]) vmMesesCache[mesISO] = {};
    vmMesesCache[mesISO].encargadoSalaAuxId = nuevoId;
    const el = document.getElementById(`aux-mes-${mesISO}`);
    if (el) el.textContent = nuevoId ? (nombreDePub(nuevoId) || '…') : 'Sala aux';
    uiToast('Guardado', 'success');
  } catch(e) {
    uiToast('Error al guardar: ' + e.message, 'error');
  }
};

// ─────────────────────────────────────────
//   EXPORTAR A SHEETS
// ─────────────────────────────────────────
const MESES_ES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio',
                  'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

function apiFetchVM(payload) {
  // Fire-and-forget: no-cors no permite leer la respuesta del POST
  console.log('[VM export] fetch enviando (fire & forget)…', payload.action);
  fetch(vmScriptUrl, {
    method:    'POST',
    mode:      'no-cors',
    keepalive: true,
    headers:   { 'Content-Type': 'text/plain' },
    body:      JSON.stringify(payload),
  }).then(() => console.log('[VM export] fetch completó'))
    .catch(err => console.warn('[VM export] fetch error (ignorado):', err));
  // El POST es ciego (no-cors). Verificamos LEYENDO la planilla después: el endpoint
  // gviz/CSV es legible anónimo y NO requiere permiso de edición ni avisa al propietario.
  _verificarExportSheets(payload);
}

// Extrae el ID de planilla de una URL de Google Sheets (o lo devuelve si ya es un ID)
function _sheetIdFromUrl(url) {
  if (!url) return null;
  const m = String(url).match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{30,}$/.test(url) ? url : null;
}

// Lee la pestaña del mes vía gviz/CSV y compara con lo que se mandó. No bloquea el export
// ni lanza errores hacia afuera: si no hay URL de planilla configurada, no hace nada.
async function _verificarExportSheets(payload) {
  const sheetId = _sheetIdFromUrl(vmSheetUrl);
  if (!sheetId || !payload || !payload.hoja || !Array.isArray(payload.semanas)) return;

  // Filas esperadas en orden (concatenación de todas las semanas del payload).
  const expFilas = [];
  payload.semanas.forEach(s => (s.filas || []).forEach(f => expFilas.push(f)));
  const norm = v => String(v == null ? '' : v).trim().toLowerCase();
  const headerEsp = norm(_semanaHeaderText(payload.semanas[0].fecha));

  const base = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(payload.hoja)}`;
  console.log(`[VM verify] "${payload.hoja}" — ${expFilas.length} filas a confirmar (posicional)`);
  uiLoading.show('Verificando la planilla…');

  // El Apps Script tarda ~5-10s y gviz puede cachear unos segundos → reintentos espaciados.
  // Comparación POSICIONAL fila por fila (col A/B/C): se ubica el encabezado de la primera
  // semana en el CSV y se cotejan las filas en orden. Así un nombre que cambió de lugar NO
  // pasa como OK aunque exista en otra fila (el bug del `includes` suelto).
  const espera = [4000, 4000, 4000];
  let leyoCsv = false, ultDif = 0;
  for (let intento = 0; intento < espera.length; intento++) {
    await new Promise(r => setTimeout(r, espera[intento]));
    let filasCsv;
    try {
      const resp = await fetch(`${base}&_=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) { console.log(`[VM verify] intento ${intento+1}: HTTP ${resp.status}`); continue; }
      if (!(resp.headers.get('content-type') || '').includes('csv')) { console.log(`[VM verify] intento ${intento+1}: no es CSV (¿planilla sin acceso de lectura?)`); continue; }
      leyoCsv = true;
      filasCsv = _parseCsv(await resp.text());
    } catch (e) { console.log(`[VM verify] intento ${intento+1}: fetch error`, e); continue; }

    const startIdx = filasCsv.findIndex(r => norm(r[0]) === headerEsp);
    if (startIdx < 0) { console.log(`[VM verify] intento ${intento+1}: no encuentro el encabezado de la semana en el CSV`); continue; }

    const dif = [];
    for (let i = 0; i < expFilas.length; i++) {
      const e = expFilas[i] || [], c = filasCsv[startIdx + i] || [];
      if (norm(e[0]) !== norm(c[0]) || norm(e[1]) !== norm(c[1]) || norm(e[2]) !== norm(c[2]))
        dif.push(`fila ${i+1}: esperaba [${norm(e[0])}|${norm(e[1])}|${norm(e[2])}] hay [${norm(c[0])}|${norm(c[1])}|${norm(c[2])}]`);
    }
    console.log(`[VM verify] intento ${intento+1}: ${dif.length} diferencias`, dif.slice(0, 4));
    ultDif = dif.length;
    if (dif.length === 0) {
      uiLoading.hide();
      // La semana llegó bien, pero la pestaña puede ser la del año anterior renombrada a mano
      // ("Octubre 25" → "Octubre 26") con las semanas viejas todavía adentro, o haber quedado
      // desordenada: con el chequeo posicional eso pasaba en verde. Exportar el mes la limpia.
      const problema = _pestanaSheetsSucia(filasCsv, payload.semanas[0].fecha);
      if (problema) {
        console.log(`[VM verify] "${payload.hoja}": ${problema}`);
        uiToast(`Se guardó, pero la pestaña "${payload.hoja}" ${problema}. Exportá el mes completo para dejarla limpia.`, 'error', 9000);
      } else {
        uiToast(`✓ Planilla "${payload.hoja}" verificada`, 'success', 4000);
      }
      return;
    }
  }

  uiLoading.hide();
  if (!leyoCsv) {
    // No se pudo leer la planilla → no podemos confirmar (no afirmamos que falló)
    uiToast(`No se pudo verificar "${payload.hoja}" (no se pudo leer la planilla).`, 'error', 7000);
    return;
  }

  // La planilla NO refleja lo que se mandó → popup modal (más visible que un toast)
  const reintentar = await uiConfirm({
    title: 'No se guardó en la planilla',
    msg: `El programa de "${payload.hoja}" no llegó a Google Sheets (se detectaron ${ultDif} diferencia${ultDif === 1 ? '' : 's'}). Lo más probable es falta de permiso de edición sobre la planilla. Revisá el acceso y reintentá.`,
    confirmText: 'Reintentar',
    cancelText: 'Cerrar',
    type: 'warn',
  });
  if (reintentar) apiFetchVM(payload);
}

// Revisa los encabezados "Semana del …" de la pestaña leída por CSV. Devuelve la descripción
// del problema (para el toast) o null si está sana: todas las semanas del mismo año que la
// exportada y en orden cronológico. Tolera encabezados escritos a mano ("Semana del 06 al 12
// de Octubre de 2025", "Semana del 27 Octubre al 02 de Noviembre de 2025"): el mes de inicio
// es el primer nombre de mes del texto (si no hay, se asume el de la semana exportada).
function _pestanaSheetsSucia(filasCsv, fechaISO) {
  const anio   = String(fechaISO).slice(0, 4);
  const mesExp = Number(String(fechaISO).slice(5, 7));
  const headers = filasCsv.map(r => String(r[0] || '').trim()).filter(h => /^semana del/i.test(h));
  const otrosAnios = [...new Set(headers.map(h => (h.match(/(\d{4})\s*$/) || [])[1]).filter(a => a && a !== anio))];
  if (otrosAnios.length) return `también tiene semanas de ${otrosAnios.join(' y ')}`;
  const reMes  = new RegExp(`\\b(${MESES_ES.join('|')})\\b`, 'i');
  const claves = headers.map(h => {
    const dia  = Number((h.match(/semana del\s+(\d{1,2})/i) || [])[1]);
    const mesM = h.match(reMes);   // primer mes por posición en el texto (no por orden del array)
    const mes  = mesM ? MESES_ES.findIndex(m => m.toLowerCase() === mesM[1].toLowerCase()) + 1 : 0;
    return (mes || mesExp) * 100 + dia;
  }).filter(Number.isFinite);
  if (claves.some((c, i) => i > 0 && c <= claves[i - 1])) return 'quedó con las semanas desordenadas';
  return null;
}

// Parser CSV (RFC4180): maneja comillas, comas y saltos de línea dentro de campos.
function _parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function _semanaHeaderText(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const start = new Date(y, m - 1, d);
  const end   = new Date(y, m - 1, d + 6);
  const ds = start.getDate();           // sin cero a la izquierda (como el sheet oficial)
  const de = end.getDate();
  const mesIni = MESES_ES[start.getMonth()];
  const mesFin = MESES_ES[end.getMonth()];
  // Semana dentro del mismo mes vs. semana que cruza de mes
  if (start.getMonth() === end.getMonth())
    return `Semana del ${ds} al ${de} de ${mesIni} de ${y}`;
  return `Semana del ${ds} de ${mesIni} al ${de} de ${mesFin} de ${y}`;
}

// Modalidad de predicación para partes de ministerio (como el sheet oficial:
// "DE CASA EN CASA", "PREDICACIÓN INFORMAL", "PREDICACIÓN PÚBLICA").
// Sale de la instrucción de WOL. Si no hay coincidencia clara → no agrega nada
// (nunca pone una modalidad equivocada).
function _modalidadMin(p) {
  const txt = ((p.titulo || '') + ' ' + (p.instruccion || '')).toLowerCase();
  if (/casa\s+en\s+casa/.test(txt)) return '. DE CASA EN CASA';
  if (/informal/.test(txt))         return '. PREDICACIÓN INFORMAL';
  if (/p[úu]blic/.test(txt))        return '. PREDICACIÓN PÚBLICA';
  return '';
}

function formatSemanaParaSheets(s) {
  const rows = [];
  const aux = auxEnSemana(s.fecha, s);
  const wk  = _semanaHeaderText(s.fecha);
  const n   = id => (id && nombreDePub(id)) || '';
  const par = (pid, aid) => { const sp = n(pid); const ay = n(aid); return sp ? (ay ? `${sp} - ${ay}` : sp) : ''; };
  // 3 columnas (A/B/C). La columna D "Semana_ID" la calcula el Apps Script
  // por fill-down del header de semana → desacoplado, no se rompe por versión.
  const push = (a, b, c) => rows.push([a, b || '', c || '']);

  push(wk, '', '');
  push('Oración',                          n(s.oracionApertura));
  push('1 mins. Palabras de Introducción', n(s.presidente));

  push('Tesoros de la Biblia', '', '');
  const disc  = s.tesoros?.discurso        || {};
  const joyas = s.tesoros?.joyas           || {};
  const lb    = s.tesoros?.lecturaBiblica  || {};
  push(`1. ${disc.duracion  ?? 10} mins. ${disc.titulo  || 'Discurso'}`, n(disc.pubId));
  push(`2. ${joyas.duracion ?? 10} mins. Busquemos perlas escondidas`,   n(joyas.pubId));
  if (aux) push('', 'Sala Principal', 'Sala Auxiliar');
  push(`3. ${lb.duracion ?? 4} mins. Lectura de la Biblia`,
    n(lb.pubId), aux ? n(lb.ayudante) : '');

  push('Seamos Mejores Maestros', '', '');
  let num = 4;
  (s.ministerio || []).forEach(p => {
    const t  = `${num}. ${p.duracion ?? 3} mins. ${p.titulo || 'Parte'}${_modalidadMin(p)}`;
    const sp = minSinAyudante(p) ? n(p.pubId) : par(p.pubId, p.ayudante);
    // Análisis con el auditorio ("¿Qué diría?"): solo sala principal → columna SA vacía
    const sa = (aux && !minSinSalaAux(p))
      ? (p.tipo === 'discurso' ? n(p.salaAux?.pubId) : par(p.salaAux?.pubId, p.salaAux?.ayudante))
      : '';
    push(t, sp, sa);
    num++;
  });

  push('Nuestra Vida Cristiana', '', '');
  (s.vidaCristiana || []).forEach(p => {
    push(`${num}. ${p.duracion ?? 10} mins. ${p.titulo || 'Parte'}`, n(p.pubId));
    num++;
  });
  const est = estudioDeSemana(s);
  const estTitulo = est.esSuper ? VM_TITULO_DISCURSO_SUPER : 'Estudio bíblico de la congregación';
  push(`${num}. ${est.duracion} mins. ${estTitulo}`, n(est.conductor));

  push('3 mins. Palabras de conclusión', n(s.presidente));
  push('Oración',                        n(s.oracionCierre));
  return rows;
}

window.exportarMesASheets = async function(mesISO) {
  if (!vmScriptUrl || !mesISO) return;
  const [anio, mes] = mesISO.split('-').map(Number);
  const hojaName     = `${MESES_ES[mes-1]} ${String(anio).slice(2)}`;
  const semanasDelMes = semanasLista.filter(s => s.fecha.startsWith(mesISO)).slice().reverse();

  if (!semanasDelMes.length) {
    await uiAlert(`No hay semanas cargadas para ${hojaName}.`, 'Sin datos');
    return;
  }

  const semanasData = semanasDelMes.map(s => ({
    fecha: s.fecha,
    filas: formatSemanaParaSheets(s),
  }));
  const auxId = vmMesesCache[mesISO]?.encargadoSalaAuxId;
  const encargadoNombre = (tieneAuxiliar && auxId) ? (nombreDePub(auxId) || '') : '';

  apiFetchVM({
    action: 'saveVMMes',
    hoja: hojaName,
    encargadoAux: encargadoNombre,
    semanas: semanasData,
  });

  // El feedback ahora lo da el overlay "Verificando la planilla…" + resultado (verde/modal)
};

window.exportarMesImagen = async function(mesISO) {
  const [y, m] = mesISO.split('-').map(Number);
  const label  = `${MESES_ES[m-1]} ${y}`;

  // Semanas del mes en orden ascendente
  const semanasDelMes = semanasLista.filter(s => s.fecha.startsWith(mesISO)).slice().reverse();
  if (!semanasDelMes.length) {
    uiToast('No hay semanas para este mes', 'error');
    return;
  }

  await ensureVmLookupsLoaded();

  const auxId      = vmMesesCache[mesISO]?.encargadoSalaAuxId;
  const auxNombre  = (tieneAuxiliar && auxId) ? (nombreDePub(auxId) || '') : '';
  const auxLine    = auxNombre
    ? `<div style="font-size:12px;color:var(--k-tx-888888, #888);margin-bottom:10px;">Sala Auxiliar: ${esc(auxNombre)}</div>`
    : '';

  // Cargar datos completos de Firestore (semanasLista tiene todo pero por si acaso)
  const semanasData = await Promise.all(semanasDelMes.map(async s => {
    let data = s;
    if (!s.tesoros) {
      try {
        const sn = await getDoc(doc(db, 'congregaciones', congreId, 'vidaministerio', s.fecha));
        if (sn.exists()) data = sn.data();
      } catch { /* usar lo que hay */ }
    }
    return data;
  }));

  // Render de cada semana con su encabezado de fecha — grilla 2 columnas
  const dd = n => String(n).padStart(2, '0');
  const cellsHtml = semanasData.map(s => {
    const inicio = new Date(s.fecha + 'T12:00:00');
    const fin    = new Date(inicio);
    fin.setDate(fin.getDate() + 6);
    const rango = `${dd(inicio.getDate())}/${dd(inicio.getMonth()+1)} al ${dd(fin.getDate())}/${dd(fin.getMonth()+1)}`;
    return `<div style="background:var(--k-bg-1e1e1e, #1e1e1e);border-radius:12px;padding:12px;overflow:hidden;">
      <div style="font-size:10px;font-weight:700;color:var(--k-tx-ef9f27, #EF9F27);margin-bottom:10px;padding-bottom:6px;border-bottom:1px solid var(--border-primary, #2e3033);letter-spacing:0.06em;text-transform:uppercase;">Semana ${rango}</div>
      ${renderSemanaPublico(s)}
    </div>`;
  }).join('');

  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:fixed;left:-9999px;top:0;background:#1a1c1f;padding:20px;width:820px;box-sizing:border-box;';
  wrap.innerHTML = `
    <div style="font-size:17px;font-weight:800;color:var(--k-tx-ef9f27, #EF9F27);margin-bottom:4px;">${esc(label)}</div>
    ${auxLine}
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">${cellsHtml}</div>
  `;
  document.body.appendChild(wrap);

  uiLoading.show('Generando imagen…');
  html2canvas(wrap, { backgroundColor: '#1a1c1f', scale: 2, useCORS: true, logging: false })
    .then(canvas => {
      document.body.removeChild(wrap);
      uiLoading.hide();
      const link = document.createElement('a');
      link.download = `vm-${mesISO}.jpg`;
      link.href = canvas.toDataURL('image/jpeg', 0.92);
      link.click();
    })
    .catch(e => {
      if (wrap.parentNode) document.body.removeChild(wrap);
      uiLoading.hide();
      uiToast('Error al generar imagen: ' + e.message, 'error');
    });
};

// ─────────────────────────────────────────
//   S-89
// ─────────────────────────────────────────

function s89FechaReunion(semana) {
  // Reunión VM: miércoles (+2); semana de superintendente → martes (+1)
  const offset = esSemanaSuper(semana.fecha) ? 1 : 2;
  const d = new Date(semana.fecha + 'T12:00:00');
  d.setDate(d.getDate() + offset);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

// Lección del estudiante sacada de la instrucción de WOL: «DE CASA EN CASA. (lmd lección 3 punto 4)» →
// «lmd lección 3, punto 4». Si hay dos referencias («lff lección 19 punto 6 (th lección 19)») vale la última.
function s89Leccion(instruccion) {
  const ms = [...String(instruccion || '').matchAll(/\b(lmd|th|lff|be)\s+lecci[oó]n\s+(\d+)(?:\s*,?\s*punto\s+(\d+))?/gi)];
  const m = ms[ms.length - 1];
  if (!m) return '';
  return `${m[1].toLowerCase()} lección ${m[2]}${m[3] ? `, punto ${m[3]}` : ''}`;
}

// «4 (lmd lección 3, punto 3)», o solo el número si la parte no trae lección
const s89Intervencion = s => `${s.intervencion}${s.leccion ? ` (${s.leccion})` : ''}`;

function s89SlipsDeSemana(semana) {
  const slips = [];
  const fecha = s89FechaReunion(semana);
  const aux   = auxEnSemana(semana.fecha, semana);

  const add = (pubId, ayudanteId, intervencion, sala, leccion) => {
    const nombre = nombreDePub(pubId);
    if (!nombre) return;
    slips.push({ nombre, ayudante: nombreDePub(ayudanteId) || '', fecha, intervencion, sala, leccion });
  };

  // Lectura Bíblica → intervención 3
  // SP: pubId; SA: ayudante (así lo almacena el app cuando tieneAuxiliar)
  const lecLectura = s89Leccion(semana.tesoros?.lecturaBiblica?.instruccion);
  add(semana.tesoros?.lecturaBiblica?.pubId, null, 3, 'principal', lecLectura);
  if (aux) {
    add(semana.tesoros?.lecturaBiblica?.ayudante, null, 3, 'auxiliar', lecLectura);
  }

  // Seamos Mejores Maestros → intervenciones 4, 5, 6 …
  (semana.ministerio || []).forEach((parte, i) => {
    const num = 4 + i;
    // Análisis con el auditorio ("¿Qué diría?"): no es asignación de estudiante,
    // la da el presidente u otro anciano/siervo ministerial → no lleva S-89.
    if (esAnalisisMin(parte)) return;
    const conAyudante = !minSinAyudante(parte);
    const lec = s89Leccion(parte.instruccion);
    add(parte.pubId, conAyudante ? parte.ayudante : null, num, 'principal', lec);
    if (aux && parte.salaAux?.pubId) {
      add(parte.salaAux.pubId, conAyudante ? parte.salaAux.ayudante : null, num, 'auxiliar', lec);
    }
  });

  return slips;
}

function s89SlipHtml(s, idx) {
  const e  = t => (t || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const chk = sel => sel
    ? '<div class="s89-caja" style="background:#000;color:var(--k-tx-ffffff, #fff);font-weight:900;">✓</div>'
    : '<div class="s89-caja"></div>';

  return `
<div class="s89-wrap">
  <div class="s89-persona-label">${e(s.nombre)}${s.sala === 'auxiliar' ? ' · Sala auxiliar' : ''}</div>
  <div class="s89-slip" id="s89-slip-${idx}">
    <div class="s89-slip-titulo">Asignación para la reunión<br>Vida y Ministerio Cristianos</div>
    <div class="s89-campo">
      <span class="s89-etiqueta">Nombre:</span>
      <span class="s89-linea">${e(s.nombre)}</span>
    </div>
    <div class="s89-campo">
      <span class="s89-etiqueta">Ayudante:</span>
      <span class="s89-linea">${e(s.ayudante)}</span>
    </div>
    <div class="s89-campo">
      <span class="s89-etiqueta">Fecha:</span>
      <span class="s89-linea">${e(s.fecha)}</span>
    </div>
    <div class="s89-campo">
      <span class="s89-etiqueta">Intervención núm.:</span>
      <span class="s89-linea">${e(s89Intervencion(s))}</span>
    </div>
    <div class="s89-se-en">Se presentará en:</div>
    <div class="s89-opciones">
      <div class="s89-opcion">${chk(s.sala==='principal')} Sala principal</div>
      <div class="s89-opcion">${chk(s.sala==='auxiliar')} Sala auxiliar núm. 1</div>
      <div class="s89-opcion">${chk(false)} Sala auxiliar núm. 2</div>
    </div>
    <div class="s89-nota">
      <b>Nota al estudiante:</b> En la <i>Guía de actividades</i>
      encontrará la información que necesita para su intervención.
      Repase también las indicaciones que se describen en las
      <i>Instrucciones para la reunión Vida y Ministerio Cristianos</i> (S-38).
    </div>
    <div class="s89-codigo">S-89-S 11/23</div>
  </div>
  <button class="s89-btn-wa" onclick="window.s89Whatsapp(${idx})">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 0C5.373 0 0 5.373 0 12c0 2.127.558 4.126 1.533 5.856L.054 23.447a.5.5 0 00.603.61l5.7-1.493A11.942 11.942 0 0012 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 21.818a9.814 9.814 0 01-5.032-1.387l-.36-.214-3.733.979.996-3.638-.235-.374A9.818 9.818 0 012.182 12C2.182 6.57 6.57 2.182 12 2.182S21.818 6.57 21.818 12 17.43 21.818 12 21.818z"/></svg>
    Enviar por WhatsApp
  </button>
  <button class="s89-btn-img" onclick="window.s89Compartir(${idx})">
    📷 Compartir imagen
  </button>
</div>`;
}

function s89MostrarOverlay(slips, titulo) {
  if (!slips.length) {
    uiToast('No hay hermanos asignados en Lectura ni Ministerio', 'error');
    return;
  }
  document.getElementById('s89-titulo').textContent = titulo;
  document.getElementById('s89-lista').innerHTML = slips.map((s, i) => s89SlipHtml(s, i)).join('');
  // Guardar slips en variable accesible para los botones
  window._s89Slips = slips;
  document.getElementById('s89-overlay').style.display = 'block';
  document.getElementById('s89-overlay').scrollTop = 0;
}

window.cerrarS89 = function() {
  document.getElementById('s89-overlay').style.display = 'none';
};

// Texto que acompaña a la imagen en WhatsApp: solo el mensaje del ayudante. El resto manda la imagen sola
// (cada uno escribe lo que quiera en WhatsApp).
function s89TextoWhatsapp() {
  return s89Mensaje();
}

// Imagen del papelito (html2canvas sobre la vista previa) como archivo JPG
async function s89ImagenArchivo(idx) {
  const el = document.getElementById(`s89-slip-${idx}`);
  if (!el || typeof html2canvas === 'undefined') throw new Error('html2canvas no disponible');
  const canvas = await html2canvas(el, { scale: 3, backgroundColor: '#ffffff', useCORS: true, logging: false });
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.96));
  const nombre = window._s89Slips?.[idx]?.nombre?.split(' ')[0] || 'S89';
  return new File([blob], `s89-${nombre}.jpg`, { type: 'image/jpeg' });
}

function s89Bajar(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
}

// Comparte la imagen del papelito. Con `conTexto` (botón WhatsApp) va el mensaje como texto al pie.
// Sin poder compartir archivos (casi todas las PC): baja la imagen y, con texto, abre WhatsApp con el mensaje.
async function s89CompartirImagen(idx, conTexto) {
  const s = window._s89Slips?.[idx];
  if (!s) return;
  uiLoading.show('Generando imagen…');
  let file;
  try {
    file = await s89ImagenArchivo(idx);
  } catch (err) {
    uiLoading.hide();
    uiToast('Error al generar imagen', 'error');
    console.error(err);
    return;
  }
  uiLoading.hide();
  const text = (conTexto && s89TextoWhatsapp()) || undefined;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: `S-89 – ${s.nombre}`, text }); }
    catch { /* cancelado por el usuario */ }
    return;
  }
  s89Bajar(file);
  if (text) window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank');
}

window.s89Whatsapp  = idx => s89CompartirImagen(idx, true);
window.s89Compartir = idx => s89CompartirImagen(idx, false);

function s89GenerarHtml(slips, { autoPrint = false } = {}) {
  const e = t => (t||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const caja = sel => `<span style="display:inline-block;width:16px;height:16px;border:1.5px solid var(--k-bd-000000, #000);text-align:center;line-height:14px;font-size:13px;font-weight:900;vertical-align:middle;font-family:sans-serif;">${sel ? '✓' : ''}</span>`;

  const slipHtml = s => `
<div class="s89-print-slip">
  <div style="font-size:15pt;font-weight:700;text-align:center;text-transform:uppercase;line-height:1.35;margin-bottom:9mm;letter-spacing:0.01em;">
    Asignación para la reunión<br>Vida y Ministerio Cristianos
  </div>
  <div style="display:flex;align-items:flex-end;gap:4px;margin-bottom:7mm;">
    <b style="white-space:nowrap;font-size:13pt;">Nombre:</b>
    <span style="flex:1;border-bottom:1.5px solid var(--k-bd-000000, #000);font-size:13pt;padding-left:4px;">${e(s.nombre)}</span>
  </div>
  <div style="display:flex;align-items:flex-end;gap:4px;margin-bottom:7mm;">
    <b style="white-space:nowrap;font-size:13pt;">Ayudante:</b>
    <span style="flex:1;border-bottom:1.5px solid var(--k-bd-000000, #000);font-size:13pt;padding-left:4px;">${e(s.ayudante)}</span>
  </div>
  <div style="display:flex;align-items:flex-end;gap:4px;margin-bottom:7mm;">
    <b style="white-space:nowrap;font-size:13pt;">Fecha:</b>
    <span style="flex:1;border-bottom:1.5px solid var(--k-bd-000000, #000);font-size:13pt;padding-left:4px;">${e(s.fecha)}</span>
  </div>
  <div style="display:flex;align-items:flex-end;gap:4px;margin-bottom:7mm;">
    <b style="white-space:nowrap;font-size:13pt;">Intervención núm.:</b>
    <span style="flex:1;border-bottom:1.5px solid var(--k-bd-000000, #000);font-size:13pt;padding-left:4px;">${e(s89Intervencion(s))}</span>
  </div>
  <div style="font-size:13pt;font-weight:700;margin-bottom:5mm;">Se presentará en:</div>
  <div style="margin-left:8mm;font-size:13pt;">
    <div style="margin-bottom:4mm;">${caja(s.sala==='principal')}&nbsp;&nbsp;Sala principal</div>
    <div style="margin-bottom:4mm;">${caja(s.sala==='auxiliar')}&nbsp;&nbsp;Sala auxiliar núm. 1</div>
    <div>${caja(false)}&nbsp;&nbsp;Sala auxiliar núm. 2</div>
  </div>
  <div style="padding-top:5mm;border-top:0.5px solid #bbb;font-size:9.5pt;line-height:1.45;margin-top:auto;">
    <b>Nota al estudiante:</b> En la <i>Guía de actividades</i> encontrará la información
    que necesita para su intervención. Repase también las indicaciones que se describen en las
    <i>Instrucciones para la reunión Vida y Ministerio Cristianos</i> (S-38).
  </div>
  <div style="font-size:8pt;color:var(--k-tx-555555, #555);margin-top:4mm;">S-89-S 11/23</div>
</div>`;

  // 2 por página (en vez de 4) → tamaño mucho más cercano al original
  const paginas = [];
  for (let i = 0; i < slips.length; i += 2) paginas.push(slips.slice(i, i + 2));
  const printScript = autoPrint ? `<script>window.onload=()=>setTimeout(()=>window.print(),300);<\/script>` : '';

  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>S-89</title>
<style>
* { box-sizing:border-box; margin:0; padding:0; }
body { font-family:'Times New Roman',Times,serif; background:#fff; color:#000; }
.pagina { width:210mm; margin:0 auto; page-break-after:always; }
.s89-print-slip {
  padding:14mm 16mm 10mm;
  border-bottom:1px dashed #aaa;
  display:flex; flex-direction:column;
  min-height:148mm;
}
.s89-print-slip:last-child { border-bottom:none; }
@media print { @page { size:A4; margin:0; } body { margin:0; } }
</style></head><body>
${paginas.map(p => `<div class="pagina">${p.map(slipHtml).join('')}</div>`).join('')}
${printScript}
</body></html>`;
}

window.s89Imprimir = function() {
  const slips = window._s89Slips;
  if (!slips?.length) return;
  const html = s89GenerarHtml(slips, { autoPrint: true });
  const win = window.open('', '_blank');
  win.document.write(html);
  win.document.close();
};

window.s89Descargar = async function() {
  const slips = window._s89Slips;
  if (!slips?.length) return;

  uiLoading.show('Generando PDF…');
  const tempStyle = document.createElement('style');
  const container = document.createElement('div');

  try {
    // Cargar jsPDF si todavía no está
    if (!window.jspdf) {
      await new Promise((res, rej) => {
        const sc = document.createElement('script');
        sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
        sc.onload = res; sc.onerror = rej;
        document.head.appendChild(sc);
      });
    }

    // Parsear el HTML del print e inyectarlo en el documento vivo
    // (html2canvas no funciona dentro de iframes)
    const parsed = new DOMParser().parseFromString(s89GenerarHtml(slips), 'text/html');
    tempStyle.textContent = Array.from(parsed.querySelectorAll('style')).map(s => s.textContent).join('\n');
    document.head.appendChild(tempStyle);

    container.style.cssText = 'position:fixed;left:-9999px;top:0;z-index:-1;background:#fff;';
    Array.from(parsed.querySelectorAll('.pagina')).forEach(p => container.appendChild(document.adoptNode(p)));
    document.body.appendChild(container);

    await new Promise(r => setTimeout(r, 300)); // esperar layout

    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageEls = container.querySelectorAll('.pagina');

    for (let i = 0; i < pageEls.length; i++) {
      if (i > 0) pdf.addPage();
      const canvas = await html2canvas(pageEls[i], {
        scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false,
      });
      // Mantener proporción real del canvas sobre la página A4
      const pxToMm = 210 / canvas.width;
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, 210, canvas.height * pxToMm);
    }

    const fecha = slips[0]?.fecha?.replace(/\//g, '-') || 'vm';
    pdf.save(`s89-${fecha}.pdf`);
    uiToast('PDF descargado ✓', 'success');

  } catch(err) {
    console.error('s89Descargar:', err);
    uiToast('Error al generar PDF', 'error');
  } finally {
    if (tempStyle.parentNode) document.head.removeChild(tempStyle);
    if (container.parentNode) document.body.removeChild(container);
    uiLoading.hide();
  }
};

window.generarS89Semana = function() {
  if (!semanaData) return;
  const slips = s89SlipsDeSemana(semanaData);
  const d = new Date(semanaData.fecha + 'T12:00:00');
  const titulo = `S-89 — ${d.getDate()}/${d.getMonth()+1}/${d.getFullYear()}`;
  s89MostrarOverlay(slips, titulo);
};

window.generarS89 = function(mesISO, fuente = semanasLista) {
  const semanas = fuente
    .filter(s => s.fecha?.startsWith(mesISO))
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
  if (!semanas.length) { uiToast('No hay semanas cargadas para ese mes', 'error'); return; }
  const slips = semanas.flatMap(s89SlipsDeSemana);
  const [anio, mes] = mesISO.split('-');
  s89MostrarOverlay(slips, `S-89 — ${MESES_ES[Number(mes)-1]} ${anio}`);
};

// Mensaje que el ayudante manda con cada papelito (WhatsApp e imagen). Lo edita en su pantalla y queda
// guardado en el dispositivo; el encargado sigue con el mensaje de siempre.
const S89_MSG_DEFAULT = 'Hola, ¡buenas tardes! ¿Cómo andás? Te paso esta asignación para la reunión. '
  + 'Cualquier duda o consulta pueden comunicarse con Enzo Acosta o conmigo. ¡Muchas gracias y bendiciones!';
const s89MsgKey = () => `ziv_s89_mensaje_${congreId}`;

function s89Mensaje() {
  if (!puedeS89()) return '';
  try {
    const v = localStorage.getItem(s89MsgKey());
    if (v !== null) return v.trim();
  } catch {}
  return S89_MSG_DEFAULT;
}

window.s89GuardarMensaje = function(v) {
  try { localStorage.setItem(s89MsgKey(), v); } catch {}
};

window.s89RestablecerMensaje = function() {
  try { localStorage.removeItem(s89MsgKey()); } catch {}
  document.getElementById('s89-msg').value = S89_MSG_DEFAULT;
};

// ── Pantalla «Papelitos S-89» del ayudante de VM ──
// Las semanas salen de vm_programa (misma forma que vidaministerio: trae ayudantes, sala auxiliar y
// sinSalaAux) y los nombres de vm_publicadores: el ayudante no lee publicadores ni vidaministerio.
let _s89Semanas = [];

window.goToS89 = async function() {
  if (!vmInitReady || !puedeS89()) return;
  const cont = document.getElementById('s89-meses');
  cont.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  document.getElementById('s89-msg').value = s89Mensaje();
  showView('view-s89');
  try {
    // Desde el mes pasado: los papelitos se mandan para lo que viene
    const d = new Date();
    const desde = fmtDate(new Date(d.getFullYear(), d.getMonth() - 1, 1));
    const [snap] = await Promise.all([
      getDocs(query(vmProgramaCol(), where('fecha', '>=', desde))),
      ensureVmLookupsLoaded(),
    ]);
    _s89Semanas = snap.docs.map(x => x.data())
      .filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s?.fecha || ''))
      .sort((a, b) => a.fecha.localeCompare(b.fecha));
    renderS89Meses();
  } catch (e) {
    uiErrorCarga(cont, e, { reintentar: () => window.goToS89(), que: 'los papelitos' });
  }
};

function renderS89Meses() {
  const cont = document.getElementById('s89-meses');
  if (!_s89Semanas.length) {
    cont.innerHTML = '<div class="empty-state">Todavía no hay programa cargado para los próximos meses.</div>';
    return;
  }
  const porMes = {};
  _s89Semanas.forEach(s => (porMes[s.fecha.slice(0, 7)] ||= []).push(s));
  const hoy = lunesDeHoy();
  cont.innerHTML = Object.entries(porMes).map(([mes, semanas]) => {
    const [anio, m] = mes.split('-');
    const total = semanas.reduce((n, s) => n + s89SlipsDeSemana(s).length, 0);
    const filas = semanas.map(s => {
      const n = s89SlipsDeSemana(s).length;
      const actual = s.fecha === hoy ? ' actual' : '';
      return `<button class="s89-sem${actual}" ${n ? '' : 'disabled'} onclick="s89AyudanteSemana('${s.fecha}')">
        <span class="s89-sem-fecha">Semana del ${fmtDisplay(s.fecha).slice(0, 5)}${actual ? ' · esta semana' : ''}</span>
        <span class="s89-sem-n">${n ? `${n} papelito${n === 1 ? '' : 's'}` : 'Sin papelitos'}</span>
      </button>`;
    }).join('');
    return `<section class="s89-mes">
      <div class="semanas-mes-hdr-row">
        <span class="semanas-mes-hdr-txt">${MESES_ES[Number(m) - 1]} ${anio}</span>
        <button class="vm-mes-action-btn vm-mes-s89-btn" ${total ? '' : 'disabled'} onclick="s89AyudanteMes('${mes}')">Todo el mes · ${total}</button>
      </div>
      <div class="s89-sems">${filas}</div>
    </section>`;
  }).join('');
}

window.s89AyudanteMes = function(mes) {
  window.generarS89(mes, _s89Semanas);
};

window.s89AyudanteSemana = function(fecha) {
  const s = _s89Semanas.find(x => x.fecha === fecha);
  if (!s) return;
  const d = new Date(fecha + 'T12:00:00');
  s89MostrarOverlay(s89SlipsDeSemana(s), `S-89 — ${d.getDate()}/${d.getMonth()+1}/${d.getFullYear()}`);
};

window.exportarSemanaActualASheets = function() {
  if (!vmScriptUrl || !semanaData) return;
  const mes  = semanaData.fecha.slice(0, 7);
  const anio = Number(mes.slice(0, 4));
  const mesN = Number(mes.slice(5, 7));
  const hojaName = `${MESES_ES[mesN-1]} ${String(anio).slice(2)}`;
  const encargadoNombre = (tieneAuxiliar && vmMesesCache[mes]?.encargadoSalaAuxId)
    ? (nombreDePub(vmMesesCache[mes].encargadoSalaAuxId) || '') : '';

  apiFetchVM({
    action: 'saveVMSemana',
    hoja: hojaName,
    encargadoAux: encargadoNombre,
    semanas: [{ fecha: semanaData.fecha, filas: formatSemanaParaSheets(semanaData) }],
  });
  // El feedback ahora lo da el overlay "Verificando la planilla…" + resultado (verde/modal)
};

// ─────────────────────────────────────────
//   INIT
// ─────────────────────────────────────────
(async function init() {
  const savedId     = sessionStorage.getItem('congreId');
  const savedNombre = sessionStorage.getItem('congreNombre');

  if (!savedId) {
    window.location.href = '../index.html';
    return;
  }

  congreId     = savedId;
  congreNombre = savedNombre;
  logActividad(congreId, 'vida-ministerio', 'apertura');
  document.getElementById('cover-congre').textContent = congreNombre || '—';

  // Sin rol de encargado, el cover queda con un solo botón útil ("Ver programa") —
  // se va directo ahí: la vista entra ya con su cargador (sin mostrar la portada
  // y saltar después) y se completa cuando llegan los datos. Esa carga va EN PARALELO
  // con el fetch de config de abajo (no depende de ella).
  const esEncargadoVM = puedeVerComoEncargado();
  const conPortada = esEncargadoVM || puedeS89();
  let verProgramaPrefetch = null;
  if (!conPortada) {
    verProgramaPrefetch = ensureVmLookupsLoaded();
    pubFecha = lunesDeHoy();
    mostrarProgramaPublicoCargando();
    showView('view-programa-pub');
    window.zivBootListo();
  }

  try {
    const [snap, privateSnap] = await Promise.all([
      getDoc(doc(db, 'congregaciones', congreId)),
      getDoc(privateModuleConfigRef()).catch(() => null),
    ]);
    if (!snap.exists()) { window.location.href = '../index.html'; return; }
    const data = snap.data();
    const privateData = privateSnap?.exists?.() ? privateSnap.data() : {};
    const mergedConfig = { ...data, ...privateData };
    tieneAuxiliar           = data.tieneAuxiliar === true;
    presidenteEsOradorFinal = data.presidenteEsOradorFinal === true;
    vmScriptUrl = mergedConfig.vmScriptUrl || null;
    vmSheetUrl  = mergedConfig.vmSheetUrl || null;  // opt-in explícito: sin esto, no se verifica (no usar sheetsUrl como fallback)
    vmInitReady = true;
    const btnEnc = document.getElementById('btn-encargado-vm');
    if (btnEnc) btnEnc.style.display = esEncargadoVM ? '' : 'none';
    const btnS89 = document.getElementById('btn-s89-vm');
    if (btnS89) btnS89.style.display = puedeS89() ? '' : 'none';
    if (conPortada) {
      // Recién ahora: antes, "Encargado" no respondía (goToPin espera vmInitReady)
      showView('view-cover');
      window.zivBootListo();
    } else {
      await verProgramaPrefetch;
      scheduleVmMirrorSync();
      await cargarProgramaPublico();
    }
  } catch(e) {
    console.error('Error al inicializar:', e);
    if (conPortada) showView('view-cover');
    else uiErrorCarga(document.getElementById('pub-contenido'), e, { reintentar: () => location.reload(), que: 'el programa' });
    window.zivBootListo();
  }
})();

// ─────────────────────────────────────────
//   LISTA DE HERMANOS (VM)
// ─────────────────────────────────────────

const LH_ROLES_ASIGN = [
  { id: 'LECTOR', label: 'Lector' }, { id: 'SONIDO', label: 'Sonido' },
  { id: 'PLATAFORMA', label: 'Plataforma' }, { id: 'MICROFONISTAS', label: 'Micrófonos' },
  { id: 'ACOMODADOR_AUDITORIO', label: 'Acod. Auditorio' }, { id: 'ACOMODADOR_ENTRADA', label: 'Acod. Entrada' },
  { id: 'PRESIDENTE', label: 'Pres. Reunión' }, { id: 'REVISTAS', label: 'Revistas' },
  { id: 'PUBLICACIONES', label: 'Publicaciones' },
];
const LH_ROLES_VM = [
  { id: 'VM_PRESIDENTE', label: 'Presidente' }, { id: 'VM_ORACION', label: 'Oración' },
  { id: 'VM_TESOROS', label: 'Disc. Tesoros' }, { id: 'VM_JOYAS', label: 'Perlas escondidas' },
  { id: 'VM_LECTURA', label: 'Lectura Bíblica' },
  { id: 'VM_MINISTERIO_CONVERSACION', label: 'Min. Conversación' },
  { id: 'VM_MINISTERIO_REVISITA', label: 'Min. Revisita' },
  { id: 'VM_MINISTERIO_ESCENIFICACION', label: 'Min. Escenificación' },
  { id: 'VM_MINISTERIO_DISCURSO', label: 'Min. Discurso' },
  { id: 'VM_VIDA_CRISTIANA', label: 'Vida Cristiana' },
  { id: 'VM_ESTUDIO_CONDUCTOR', label: 'Conductor Estudio' },
  // Solo hace falta marcarlo en siervos ministeriales: los ancianos ya son
  // elegibles para "¿Qué diría?" sin tenerlo. Ver pubsQueDiria().
  { id: 'VM_QUE_DIRIA', label: '¿Qué diría? (s. min.)' },
];
const LH_TODOS_ROLES = [...LH_ROLES_ASIGN, ...LH_ROLES_VM];

let _lhListaVisible      = [];
let _lhEditandoId        = null;
let _lhModalSexo         = null;
let _lhModalPrivilegiado = false; // true si el pub tiene ANCIANO o SIERVO_MINISTERIAL
let _lhModalNoDisp       = []; // Mejora C — fechas (lunes ISO) en que el hermano no está disponible
let _lhModalSala         = null; // override de sala fija en Ministerio: 'principal' | 'auxiliar' | null (ambas)

const LH_PRIVILEGIO = { ANCIANO: 'Anciano', SIERVO_MINISTERIAL: 'Siervo ministerial' };

function _lhRolLabel(id) {
  return LH_TODOS_ROLES.find(r => r.id === id)?.label || id;
}

function _lhPubCol() {
  return collection(db, 'congregaciones', congreId, 'publicadores');
}

window.goToListaHermanos = async function() {
  document.getElementById('lista-hermanos-sub').textContent = congreNombre || '—';
  if (!vmPublicadoresLoaded) {
    showView('view-lista-hermanos');
    document.getElementById('lh-list').innerHTML =
      '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  }
  await ensureVmLookupsLoaded();
  document.getElementById('lh-search').value = '';
  document.getElementById('lh-rol').value = '';
  // VM solo edita roles de la Escuela (VM_*). Los roles de Asignaciones y
  // privilegio (anciano/siervo/conductores) se gestionan en Administrador y
  // se preservan intactos al guardar desde acá.
  _lhFiltrar();
  showView('view-lista-hermanos');
};

// ─────────────────────────────────────────
//   CARGA DE HERMANOS — Mejora B
// ─────────────────────────────────────────
window.goToCarga = async function() {
  document.getElementById('carga-congre-sub').textContent = congreNombre || '—';
  showView('view-carga');
  if (!vmPublicadoresLoaded || !semanasLista.length) {
    document.getElementById('carga-list').innerHTML =
      '<div class="loading-wrap"><div class="spinner"></div><div class="loading-txt">Cargando…</div></div>';
  }
  await ensureVmLookupsLoaded();
  if (!semanasLista.length) await cargarSemanas();
  renderCarga();
};

function renderCarga() {
  const cont = document.getElementById('carga-list');
  if (!cont) return;
  const activos = publicadores.filter(p => p.activo !== false);
  if (!activos.length) {
    cont.innerHTML = '<div class="empty-state">No hay hermanos cargados.</div>';
    return;
  }
  const stats     = calcularVmStats();
  const lunesHoy  = lunesDeHoy();

  const filas = activos.map(p => {
    const futuras = (Array.isArray(p.noDisponible) ? p.noDisponible : [])
      .filter(f => f >= lunesHoy);
    return {
      p,
      carga:  stats.cargaReciente[p.id] || 0,
      ultima: stats.ultimaGlobal[p.id] || null,
      futuras: futuras.length,
    };
  });

  // Más cargados primero; a igualdad, los que hace más no participan; luego alfabético
  filas.sort((a, b) =>
    b.carga - a.carga ||
    (a.ultima || '').localeCompare(b.ultima || '') ||
    norm(a.p.nombre).localeCompare(norm(b.p.nombre))
  );

  cont.innerHTML = filas.map(({ p, carga, ultima, futuras }) => {
    const cls = carga === 0 ? 'vm-carga-c0' : carga >= 4 ? 'vm-carga-chi' : 'vm-carga-clow';
    const ultimaTxt = ultima ? `Última: ${esc(fmtDisplay(ultima))}` : 'Nunca asignado';
    const ndTxt = futuras ? ` · <span class="nd">${futuras} sem. no disp.</span>` : '';
    return `<div class="vm-carga-row">
      <div class="vm-carga-info">
        <div class="vm-carga-nombre">${esc(p.nombre)}</div>
        <div class="vm-carga-sub">${ultimaTxt}${ndTxt}</div>
      </div>
      <div class="vm-carga-count ${cls}">${carga}<small>3 MESES</small></div>
    </div>`;
  }).join('');
}

function _lhRenderLista(lista) {
  _lhListaVisible = lista;
  const el = document.getElementById('lh-list');
  if (!lista.length) {
    el.innerHTML = '<div class="empty-state">No hay hermanos cargados.</div>';
    return;
  }
  el.innerHTML = lista.map(h => {
    // Solo lo que importa en VM: privilegio + roles VM (Asignaciones se ve en Administrador)
    const asignChips = (h.roles || []).filter(r => LH_PRIVILEGIO[r])
      .map(r => `<span class="vm-rol-chip" style="background:rgba(90,163,217,0.12);color:var(--k-tx-5ba3d9, #5BA3D9);border-color:rgba(90,163,217,0.3);">${esc(LH_PRIVILEGIO[r])}</span>`).join('');
    const vmChips = (h.roles || []).filter(r => r.startsWith('VM_'))
      .map(r => `<span class="vm-rol-chip">${esc(_lhRolLabel(r))}</span>`).join('');
    const inactivoChip = h.activo === false
      ? '<span class="vm-inactivo-chip">🚫 Inactivo</span>' : '';
    const chips = (inactivoChip + asignChips + vmChips) || '<span style="font-size:11px;color:var(--text-muted);">Sin partes de VM</span>';
    const sexoChip = h.sexo === 'H'
      ? `<button type="button" class="chip-sexo chip-sexo-h zb" onclick="event.stopPropagation();toggleSexoVM('${h.id}','H')" title="Hombre — clic para cambiar" aria-label="Hombre — cambiar">♂</button>`
      : h.sexo === 'M'
        ? `<button type="button" class="chip-sexo chip-sexo-m zb" onclick="event.stopPropagation();toggleSexoVM('${h.id}','M')" title="Mujer — clic para cambiar" aria-label="Mujer — cambiar">♀</button>`
        : `<button type="button" class="chip-sexo chip-sexo-none zb" onclick="event.stopPropagation();toggleSexoVM('${h.id}',null)" title="Sin género — clic para asignar" aria-label="Sin género — asignar">·</button>`;
    return `<div class="vm-hermano-row" onclick="abrirEditarVM('${h.id}')" role="button" tabindex="0" aria-label="Editar a ${esc(h.nombre)}">
      <div class="vm-hermano-info">
        <div class="hermano-nombre-row" style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
          ${sexoChip}
          <div class="vm-hermano-nombre">${esc(h.nombre)}</div>
        </div>
        <div class="vm-hermano-roles">${chips}</div>
      </div>
      <div class="vm-hermano-actions">
        <button class="btn-del-hermano-vm" onclick="event.stopPropagation();confirmarEliminarVM('${h.id}')" aria-label="Eliminar a ${esc(h.nombre)}">✕</button>
      </div>
    </div>`;
  }).join('');
}

function _lhFiltrar() {
  const q   = norm(document.getElementById('lh-search')?.value || '');
  const rol = document.getElementById('lh-rol')?.value || '';
  const verInactivos = rol === '__inactivos__';
  _lhRenderLista(publicadores.filter(h => {
    const activo = h.activo !== false;
    if (verInactivos ? activo : !activo) return false;          // activos vs inactivos
    if (q && !norm(h.nombre).includes(q)) return false;          // búsqueda
    if (rol === '__sin_roles__') return !(h.roles || []).some(r => r.startsWith('VM_'));
    if (rol && !verInactivos) return (h.roles || []).includes(rol);
    return true;
  }));
}

window.filtrarListaHermanosVM = _lhFiltrar;

function _lhActualizarNavModal(id) {
  const idx   = _lhListaVisible.findIndex(p => p.id === id);
  const total = _lhListaVisible.length;
  const visible = idx !== -1 && total > 1;
  document.getElementById('lh-modal-nav-row').style.display  = visible ? 'flex' : 'none';
  document.getElementById('lh-modal-nav-counter').textContent = visible ? `${idx + 1} de ${total}` : '';
  document.getElementById('lh-modal-nav-prev').disabled = idx <= 0;
  document.getElementById('lh-modal-nav-next').disabled = idx >= total - 1;
}

function _lhRenderSexoBtns() {
  ['H', 'M'].forEach(s => {
    document.getElementById('lh-btn-sexo-' + s)
      ?.classList.toggle('btn-sexo-active', _lhModalSexo === s);
  });
}

// Selector de sala fija (override de Ministerio). Solo se muestra si tieneAuxiliar.
function _lhRenderSalaBtns() {
  const sec = document.getElementById('lh-seccion-sala');
  if (sec) sec.style.display = tieneAuxiliar ? '' : 'none';
  const map = { ambas: null, principal: 'principal', auxiliar: 'auxiliar' };
  Object.entries(map).forEach(([key, val]) => {
    document.getElementById('lh-btn-sala-' + key)
      ?.classList.toggle('btn-sala-active', _lhModalSala === val);
  });
}

window.selectSalaVM = function(val) {
  _lhModalSala = (val === 'principal' || val === 'auxiliar') ? val : null;
  _lhRenderSalaBtns();
};

// Roles VM que requieren ser varón (alias de la constante canónica de arriba)
const LH_ROLES_SOLO_VARON = ROLES_VM_SOLO_VARON;
// Roles VM que además requieren ser anciano o siervo ministerial
const LH_ROLES_SOLO_PRIVILEGIADO = ROLES_VM_SOLO_PRIVILEGIADO;

function _lhActualizarRolesSegunSexo() {
  const esMujer = _lhModalSexo === 'M';
  const esVaronNoPriv = _lhModalSexo === 'H' && !_lhModalPrivilegiado;

  // Roles VM solo para varón
  LH_ROLES_SOLO_VARON.forEach(rolId => {
    const ocultar = esMujer;
    const cb = document.getElementById('lhcb-' + rolId);
    if (!cb) return;
    const label = cb.closest('label');
    if (ocultar) {
      cb.checked = false;
      if (label) label.style.display = 'none';
    } else {
      if (label) label.style.display = '';
    }
  });

  // Roles VM solo para varón privilegiado (anciano o siervo ministerial)
  LH_ROLES_SOLO_PRIVILEGIADO.forEach(rolId => {
    if (esMujer) return; // ya oculto por el bloque anterior
    const cb = document.getElementById('lhcb-' + rolId);
    if (!cb) return;
    const label = cb.closest('label');
    if (esVaronNoPriv) {
      cb.checked = false;
      if (label) label.style.display = 'none';
    } else {
      if (label) label.style.display = '';
    }
  });
}

window.selectSexoVM = function(s) {
  _lhModalSexo = (_lhModalSexo === s) ? null : s;
  _lhRenderSexoBtns();
  _lhActualizarRolesSegunSexo();
};

// ── Mejora C — disponibilidad en el modal de hermano ──
function _lhRenderNoDisp() {
  const cont = document.getElementById('lh-nodisp-chips');
  if (!cont) return;
  if (!_lhModalNoDisp.length) {
    cont.innerHTML = '<span class="lh-nodisp-empty">Disponible todas las semanas</span>';
    return;
  }
  const ordenadas = [..._lhModalNoDisp].sort();
  cont.innerHTML = ordenadas.map(f =>
    `<span class="lh-nodisp-chip">Sem. ${esc(fmtDisplay(f))}
      <button type="button" onclick="lhQuitarNoDisp('${f}')" title="Quitar">✕</button></span>`
  ).join('');
}

window.lhAgregarNoDisp = async function() {
  const sel = await uiDatePicker({ label: 'Semana no disponible' });
  if (!sel) return;
  const lunes = lunesDeDate(sel); // ya devuelve YYYY-MM-DD (lunes de esa semana)
  if (!_lhModalNoDisp.includes(lunes)) _lhModalNoDisp.push(lunes);
  _lhRenderNoDisp();
};

window.lhQuitarNoDisp = function(fecha) {
  _lhModalNoDisp = _lhModalNoDisp.filter(f => f !== fecha);
  _lhRenderNoDisp();
};

window.abrirNuevoVM = function() {
  _lhEditandoId        = null;
  _lhModalSexo         = null;
  _lhModalPrivilegiado = false;
  _lhModalNoDisp       = [];
  _lhModalSala         = null;
  document.getElementById('lh-modal-titulo').textContent = 'Nuevo hermano';
  document.getElementById('lh-modal-nombre').value = '';
  document.getElementById('lh-modal-status').textContent = '';
  LH_ROLES_VM.forEach(r => {
    const cb = document.getElementById('lhcb-' + r.id);
    if (cb) cb.checked = false;
  });
  _lhRenderSexoBtns();
  _lhRenderSalaBtns();
  _lhActualizarRolesSegunSexo();
  _lhRenderNoDisp();
  const btnAct = document.getElementById('lh-btn-activo');
  if (btnAct) btnAct.style.display = 'none';
  document.getElementById('lh-modal-nav-row').style.display = 'none';
  document.getElementById('modal-hermano-vm').style.display = 'flex';
  document.getElementById('lh-modal-nombre').focus();
};

window.abrirEditarVM = function(id) {
  const h = publicadores.find(p => p.id === id);
  if (!h) return;
  _lhEditandoId        = id;
  _lhModalSexo         = h.sexo || null;
  _lhModalPrivilegiado = (h.roles || []).some(r => r === 'ANCIANO' || r === 'SIERVO_MINISTERIAL');
  _lhModalNoDisp       = Array.isArray(h.noDisponible) ? [...h.noDisponible] : [];
  _lhModalSala         = (h.vmSala === 'principal' || h.vmSala === 'auxiliar') ? h.vmSala : null;
  document.getElementById('lh-modal-titulo').textContent = h.nombre;   // textContent ya no interpreta HTML
  document.getElementById('lh-modal-nombre').value = h.nombre;
  document.getElementById('lh-modal-status').textContent = '';
  LH_ROLES_VM.forEach(r => {
    const cb = document.getElementById('lhcb-' + r.id);
    if (cb) cb.checked = (h.roles || []).includes(r.id);
  });
  _lhRenderSexoBtns();
  _lhRenderSalaBtns();
  _lhActualizarRolesSegunSexo();
  _lhRenderNoDisp();
  _lhActualizarNavModal(id);
  const btnAct = document.getElementById('lh-btn-activo');
  if (btnAct) {
    const activo = h.activo !== false;
    btnAct.style.display = '';
    btnAct.textContent = activo ? 'Desactivar hermano' : '↩ Reactivar hermano';
    btnAct.classList.toggle('btn-reactivar', !activo);
  }
  document.getElementById('modal-hermano-vm').style.display = 'flex';
};

window.cerrarModalHermanoVM = function() {
  document.getElementById('modal-hermano-vm').style.display = 'none';
  _lhEditandoId = null;
};

// Roles a guardar desde la ficha VM: toma los VM_* marcados en el form y
// PRESERVA intactos todos los roles no-VM (asignaciones, anciano/siervo,
// conductores, superintendente) — esos se gestionan en Administrador.
function _lhRolesParaGuardar(existingRoles) {
  const seleccionVM = LH_ROLES_VM
    .filter(r => document.getElementById('lhcb-' + r.id)?.checked)
    .map(r => r.id);
  const otros = (existingRoles || []).filter(rid => !rid.startsWith('VM_'));
  return [...otros, ...seleccionVM];
}

async function _lhGuardarSilencioso() {
  if (!_lhEditandoId) return true;
  const nombre = document.getElementById('lh-modal-nombre').value.trim();
  if (!nombre) return false;
  const existing = publicadores.find(p => p.id === _lhEditandoId);
  const roles = _lhRolesParaGuardar(existing?.roles);
  const data = { nombre, roles, noDisponible: _lhModalNoDisp, vmSala: _lhModalSala || null };
  if (_lhModalSexo) data.sexo = _lhModalSexo;
  else if (existing?.sexo) data.sexo = null;
  try {
    await updateDoc(doc(db, 'congregaciones', congreId, 'publicadores', _lhEditandoId), data);
    const idx = publicadores.findIndex(p => p.id === _lhEditandoId);
    if (idx >= 0) publicadores[idx] = { ...publicadores[idx], ...data };
    publicadores.sort((a, b) => norm(a.nombre).localeCompare(norm(b.nombre)));
    return true;
  } catch(e) { return false; }
}

window.navHermanoVM = async function(dir) {
  const idx = _lhListaVisible.findIndex(p => p.id === _lhEditandoId);
  if (idx === -1) return;
  const next = _lhListaVisible[idx + dir];
  if (!next) return;
  if (_lhEditandoId) {
    const ok = await _lhGuardarSilencioso();
    if (ok) { _lhFiltrar(); uiToast('Guardado', 'success'); }
    else       uiToast('No se pudo guardar', 'error');
  }
  abrirEditarVM(next.id);
};

window.guardarHermanoVM = async function() {
  const nombre = document.getElementById('lh-modal-nombre').value.trim();
  if (!nombre) { uiToast('Ingresá un nombre', 'error'); return; }
  const status = document.getElementById('lh-modal-status');
  status.style.color = 'var(--k-tx-888888, #888)'; status.textContent = 'Guardando…';
  if (!_lhEditandoId) {
    const roles = _lhRolesParaGuardar(null);
    const data = { nombre, roles, activo: true, noDisponible: _lhModalNoDisp };
    if (_lhModalSexo) data.sexo = _lhModalSexo;
    if (_lhModalSala) data.vmSala = _lhModalSala;
    try {
      const ref = await addDoc(_lhPubCol(), data);
      publicadores.push({ id: ref.id, ...data });
      publicadores.sort((a, b) => norm(a.nombre).localeCompare(norm(b.nombre)));
      cerrarModalHermanoVM();
      _lhFiltrar();
      uiToast('Hermano agregado', 'success');
    } catch(e) {
      status.style.color = 'var(--k-tx-f09595, #F09595)'; status.textContent = 'Error: ' + e.message;
    }
    return;
  }
  const ok = await _lhGuardarSilencioso();
  if (ok) { cerrarModalHermanoVM(); _lhFiltrar(); uiToast('Guardado', 'success'); }
  else     { status.style.color = 'var(--k-tx-f09595, #F09595)'; status.textContent = 'Error al guardar'; }
};

// Desactivar / reactivar — conserva el historial, oculta de lista y auto-asignación
window.toggleActivoHermanoVM = async function() {
  if (!_lhEditandoId) return;
  const h = publicadores.find(p => p.id === _lhEditandoId);
  if (!h) return;
  const activo = h.activo !== false;
  const ok = await uiConfirm({
    title: activo ? 'Desactivar hermano' : 'Reactivar hermano',
    msg: activo
      ? `${esc(h.nombre)} dejará de aparecer en la lista y en la auto-asignación. Su historial se conserva y podés reactivarlo cuando quieras (filtro "Inactivos").`
      : `${esc(h.nombre)} volverá a aparecer en la lista y en la auto-asignación.`,
    confirmText: activo ? 'Desactivar' : 'Reactivar',
    cancelText: 'Cancelar',
    type: activo ? 'warn' : 'info',
  });
  if (!ok) return;
  const data = activo ? { activo: false, bajaEn: fmtDate(new Date()) } : { activo: true, bajaEn: null };
  try {
    await updateDoc(doc(db, 'congregaciones', congreId, 'publicadores', _lhEditandoId), data);
    const idx = publicadores.findIndex(p => p.id === _lhEditandoId);
    if (idx >= 0) publicadores[idx] = { ...publicadores[idx], ...data };
    cerrarModalHermanoVM();
    _lhFiltrar();
    uiToast(activo ? 'Hermano desactivado' : 'Hermano reactivado', 'success');
  } catch(e) { uiToast('Error: ' + e.message, 'error'); }
};

window.confirmarEliminarVM = async function(id) {
  const nombre = esc(publicadores.find(p => p.id === id)?.nombre || 'este hermano');
  const ok = await uiConfirm({
    title: 'Eliminar hermano',
    msg: `¿Eliminar a ${nombre}? Esta acción no se puede deshacer.`,
    confirmText: 'Eliminar', cancelText: 'Cancelar', type: 'danger',
  });
  if (!ok) return;
  try {
    await deleteDoc(doc(db, 'congregaciones', congreId, 'publicadores', id));
    publicadores = publicadores.filter(p => p.id !== id);
    _lhFiltrar();
    uiToast('Eliminado', 'success');
  } catch(e) { uiToast('Error: ' + e.message, 'error'); }
};

window.toggleSexoVM = async function(id, currentSexo) {
  const nextSexo = currentSexo === 'H' ? 'M' : currentSexo === 'M' ? null : 'H';
  try {
    await updateDoc(doc(db, 'congregaciones', congreId, 'publicadores', id), { sexo: nextSexo });
    const idx = publicadores.findIndex(p => p.id === id);
    if (idx >= 0) publicadores[idx] = { ...publicadores[idx], sexo: nextSexo };
    _lhFiltrar();
  } catch(e) { uiToast('Error: ' + e.message, 'error'); }
};
