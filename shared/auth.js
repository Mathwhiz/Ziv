// auth.js — Autenticación y perfiles de usuario
// Importar en cada página con: import './shared/auth.js' (raíz) o '../shared/auth.js' (módulos)
// Expone en window: waitForAuth, currentUser, hasPermission, authGuard,
//                   signInWithGoogle, signInAnonymousUser, linkWithGoogle,
//                   signOutUser, updateUserProfile

import { db, auth } from './firebase.js';
import {
  GoogleAuthProvider,
  signInWithPopup,
  signInWithCredential,
  signInAnonymously,
  linkWithPopup,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  doc, getDoc, setDoc, updateDoc,
  collection, getDocs,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { PERMISOS, MODULOS_APAGADOS } from './auth-config.js';

// ── Detección de plataforma (Capacitor APK vs browser) ───────────
const _isNative = () => window.Capacitor?.isNativePlatform() === true;

// ── Estado interno ────────────────────────────────────────────────
let _user      = null;   // { ...campos Firestore, _firebaseUser }
let _authReady = false;
let _lastAuthError = null;   // S148: ultimo error al cargar/crear el doc (ver window.lastAuthError)
const _waiters = [];     // resolvers en espera de que auth esté listo
let _fresco = false;     // true cuando _user ya viene de Firestore (no de la caché del dispositivo)
const _frescoWaiters = [];

function normalizeAppRoles(data) {
  if (Array.isArray(data?.appRoles)) return data.appRoles;
  if (typeof data?.appRoles === 'string' && data.appRoles.trim()) return [data.appRoles.trim()];
  if (data?.appRol) return [data.appRol];
  return ['publicador'];
}

const SELF_PROFILE_FIELDS = ['displayName', 'photoURL', 'birthDate', 'sexo', 'primerLogin', 'terminosAceptados', 'terminosVersion', 'terminosFecha', 'tutorialVisto'];

// ── Caché del usuario ────────────────────────────────────────────
// Permite que authGuard resuelva inmediatamente en cada cambio de página
// sin esperar el getDoc de Firestore.
// Desde 2026-11-29 vive en localStorage (antes sessionStorage): así también sirve al abrir la app de cero,
// no solo al pasar de una página a otra. Se borra al cerrar sesión (onAuthStateChanged con null).
function _leerCache() {
  try {
    const raw = localStorage.getItem('_zivUserCache') || sessionStorage.getItem('_zivUserCache');
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function _getCachedUser(uid) {
  const cached = _leerCache();
  return cached && cached.uid === uid ? cached : null;
}
function _setCachedUser(user) {
  try {
    const { _firebaseUser, ...data } = user; // no serializar el objeto Firebase
    localStorage.setItem('_zivUserCache', JSON.stringify(data));
    sessionStorage.removeItem('_zivUserCache');
  } catch {}
}
function _clearUserCache() {
  try { localStorage.removeItem('_zivUserCache'); sessionStorage.removeItem('_zivUserCache'); } catch {}
}
// Último usuario conocido en este dispositivo, para pintar el menú antes de que Firebase recupere la
// sesión (eso tarda ~0,5 s y las tarjetas aparecían recién ahí). Solo lo usa hasPermission mientras
// !_authReady; las pantallas y los guards siguen esperando la sesión real.
const _provisorio = _leerCache();
window.zivUsuarioProvisorio = () => (_authReady ? null : _provisorio);

// ── Normalización de strings para matching ────────────────────────
function normalize(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
}

// ── Matching con publicadores de Firestore ────────────────────────
function matchPublicador(displayName, pubs) {
  const normName   = normalize(displayName);
  const normTokens = normName.split(' ').filter(Boolean);

  // 1. Coincidencia exacta
  const exact = pubs.filter(p => normalize(p.nombre) === normName);
  if (exact.length === 1) return { pub: exact[0], confidence: 'exact' };

  // 2. Todos los tokens del nombre de Google están en el nombre del pub
  const tokens = pubs.filter(p => {
    const n = normalize(p.nombre);
    return normTokens.every(t => n.includes(t));
  });
  if (tokens.length === 1) return { pub: tokens[0], confidence: 'token' };
  if (tokens.length  > 1) return { pub: null, confidence: 'ambiguous', candidates: tokens };

  return { pub: null, confidence: 'none' };
}

async function tryMatch(displayName, congreId) {
  // Un usuario nuevo todavía no está aprobado y las reglas no le dejan leer publicadores:
  // el match usa el espejo público (id + nombre), que es todo lo que necesita.
  // Si falla la lectura, el registro sigue sin match (lo vincula el admin): no debe cortarlo.
  try {
    const snap = await getDocs(collection(db, 'congregaciones', congreId, 'vm_publicadores'));
    const pubs  = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    return matchPublicador(displayName, pubs);
  } catch (e) {
    console.warn('[auth] no se pudo hacer el match con publicadores:', e);
    return { pub: null, confidence: 'none' };
  }
}

// ── Cargar o crear usuario en Firestore ───────────────────────────
async function loadOrCreateUser(fbUser) {
  const ref  = doc(db, 'usuarios', fbUser.uid);
  const snap = await getDoc(ref);

  if (snap.exists()) {
    const data = snap.data();
    // Normalizar a array (backward compat con appRol string legacy)
    const appRoles = normalizeAppRoles(data);
    console.log('[auth] usuario cargado:', { uid: fbUser.uid, appRoles, matchEstado: data.matchEstado, primerLogin: data.primerLogin });
    return { ...data, appRoles, _firebaseUser: fbUser };
  }

  // Sesión anónima — doc mínimo, sin matching, sin perfil obligatorio
  if (fbUser.isAnonymous) {
    const data = {
      uid:               fbUser.uid,
      email:             null,
      displayName:       null,
      photoURL:          null,
      birthDate:         null,
      sexo:              null,
      matchedPublisherId: null,
      congregacionId:    sessionStorage.getItem('congreId') || null,
      appRol:            'anonimo',
      appRoles:          ['anonimo'],
      matchEstado:       'anonimo',
      isAnonymous:       true,
      primerLogin:       false,
      createdAt:         null,
    };
    // No persistir invitados en Firestore: la sesión anónima de Firebase alcanza
    // para mantener el flujo actual sin llenar `usuarios/` de docs descartables.
    return { ...data, _firebaseUser: fbUser };
  }

  // Usuario Google — intentar match automático con publicadores
  const congreId = sessionStorage.getItem('congreId');
  let matchedPublisherId = null;
  let matchEstado        = 'sin_match';

  if (congreId && fbUser.displayName) {
    const m = await tryMatch(fbUser.displayName, congreId);
    if (m.pub) {
      matchedPublisherId = m.pub.id;
      matchEstado        = 'ok';
    } else if (m.confidence === 'ambiguous') {
      matchEstado = 'pendiente';
    }
  }

  // Todo usuario nuevo queda pendiente de aprobación manual del admin,
  // sin importar el resultado del matching (que se sigue guardando como contexto).
  const appRol = 'pendiente';
  const appRoles = [appRol];

  const data = {
    uid:               fbUser.uid,
    email:             fbUser.email,
    displayName:       fbUser.displayName || '',
    photoURL:          fbUser.photoURL    || null,
    birthDate:         null,
    sexo:              null,
    matchedPublisherId,
    congregacionId:    congreId || null,
    appRol,
    appRoles,
    matchEstado,
    isAnonymous:       false,
    primerLogin:       true,
    createdAt:         serverTimestamp(),
  };

  console.log('[auth] nuevo usuario creado:', { uid: fbUser.uid, appRol, matchEstado, congreId });
  await setDoc(ref, data);
  return { ...data, _firebaseUser: fbUser };
}

// ── Listener principal de Auth ────────────────────────────────────
onAuthStateChanged(auth, async (fbUser) => {
  // Fast path: si hay caché válido, resolver waiters sin esperar Firestore
  // Esto elimina el delay visible al navegar entre páginas dentro de la sesión.
  if (fbUser && !_authReady) {
    const cached = _getCachedUser(fbUser.uid);
    if (cached) {
      _user = { ...cached, _firebaseUser: fbUser };
      _authReady = true;
      _waiters.forEach(r => r(_user));
      _waiters.length = 0;
      if (typeof window.updateSessionHeader === 'function') window.updateSessionHeader(_user);
    }
  }

  try {
    _lastAuthError = null;
    if (fbUser) {
      _user = await loadOrCreateUser(fbUser);
      _setCachedUser(_user);
    } else {
      _user = null;
      _clearUserCache();
    }
  } catch (err) {
    console.error('[auth] Error al cargar usuario — authGuard bloqueará el acceso:', err);
    // S148: guardar el error para que la UI pueda DECIR que pasó. Sin esto el fallo es
    // mudo: la pantalla vuelve sola al boton de Google y parece que "no hizo nada"
    // (caso real 07/09: una regla de Firestore rechazaba el create y nadie se enteraba).
    _lastAuthError = err;
    // Si se resolvió desde caché, no nullear _user (datos stale > sin acceso)
    if (!_authReady) _user = null;
  } finally {
    _authReady = true;
    _fresco = true;
    _waiters.forEach(resolve => resolve(_user)); // no-op si ya se resolvió desde caché
    _waiters.length = 0;
    _frescoWaiters.forEach(resolve => resolve(_user));
    _frescoWaiters.length = 0;
    if (typeof window.updateSessionHeader === 'function') window.updateSessionHeader(_user);
    window.dispatchEvent(new CustomEvent('authStateChanged', { detail: { user: _user, error: _lastAuthError } }));
  }
});

// ── API pública (window) ──────────────────────────────────────────

/** Devuelve una Promise que resuelve cuando onAuthStateChanged disparó por primera vez. */
window.waitForAuth = () =>
  _authReady ? Promise.resolve(_user) : new Promise(r => _waiters.push(r));

/**
 * Como waitForAuth, pero espera el doc leído de Firestore (no la caché del dispositivo, que puede tener días:
 * p. ej. dice «pendiente» y el admin ya lo aprobó). Para decisiones que no deben tomarse con datos viejos.
 */
window.waitForAuthFresco = () =>
  _fresco ? Promise.resolve(_user) : new Promise(r => _frescoWaiters.push(r));

/** Usuario actual (null si no está logueado). */
Object.defineProperty(window, 'currentUser', { get: () => _user });

/**
 * Último error al cargar/crear el doc de usuario, o null.
 * Existe para que la UI distinga "cancelaste" de "fallo la escritura": son el mismo
 * silencio en pantalla y causas completamente distintas.
 */
window.lastAuthError = () => _lastAuthError;

/**
 * Verifica si el usuario actual tiene un permiso.
 * @param {string} feature — key de PERMISOS (ej: 'acceso_territorios')
 */
window.hasPermission = (feature) => {
  if (MODULOS_APAGADOS.includes(feature)) return false;
  const u = _user || (_authReady ? null : _provisorio);
  if (!u) return false;
  const roles = normalizeAppRoles(u);
  // Todo usuario aprobado (cualquier rol que no sea pendiente/anónimo) tiene al menos lo del publicador:
  // un encargado_grupo o encargado_edificios "solo" también ve Asignaciones, VM, etc.
  const aprobado = roles.some(r => r !== 'pendiente' && r !== 'anonimo' && PERMISOS[r]);
  if (aprobado && PERMISOS.publicador.includes(feature)) return true;
  return roles.some(r => (PERMISOS[r] || []).includes(feature));
};

/**
 * Guard: si el usuario no tiene el permiso, redirige a index.html.
 * Usar con await al inicio de cada módulo que requiere auth.
 * @param {string} feature
 */
window.authGuard = async (feature) => {
  await window.waitForAuth();
  let allowed = window.hasPermission(feature);
  // Con la caché se deja pasar rápido, pero no se rebota: puede ser vieja (lo aprobaron después)
  if (!allowed && !_fresco) { await window.waitForAuthFresco(); allowed = window.hasPermission(feature); }
  console.log('[authGuard]', feature, {
    uid:        _user?.uid        ?? null,
    appRol:     _user?.appRol     ?? null,
    matchEstado: _user?.matchEstado ?? null,
    isAnonymous: _user?.isAnonymous ?? null,
    allowed,
  });
  if (!allowed) {
    window.location.replace('/?sin_acceso=1');
    throw new Error(`Sin acceso: ${feature}`);
  }
};

/** Abre Google sign-in (popup en browser, nativo en APK Capacitor). */
window.signInWithGoogle = async () => {
  if (_isNative()) {
    // Plugin nativo: Google Sign-In legacy (compatible con todos los Android)
    const { GoogleAuth } = window.Capacitor.Plugins;
    await GoogleAuth.initialize({
      clientId: '161788232097-fek8psb65gkanmo2vijh2mjd877hhbps.apps.googleusercontent.com',
      scopes: ['profile', 'email'],
    });
    const googleUser = await GoogleAuth.signIn();
    const credential = GoogleAuthProvider.credential(googleUser.authentication.idToken);
    const fbResult = await signInWithCredential(auth, credential);
    return fbResult.user;
  }
  const provider = new GoogleAuthProvider();
  const result   = await signInWithPopup(auth, provider);
  return result.user;
};

/** Inicia sesión anónima (flujo "Omitir por ahora"). */
window.signInAnonymousUser = async () => {
  await signInAnonymously(auth);
  // onAuthStateChanged dispara y crea el doc automáticamente
};

/**
 * Vincula una sesión anónima existente con una cuenta de Google.
 * Después del link, el usuario tiene `primerLogin: true` y se redirige a perfil.html.
 */
window.linkWithGoogle = async () => {
  if (!_user?.isAnonymous) throw new Error('No hay sesión anónima activa');

  if (_isNative()) {
    const { GoogleAuth } = window.Capacitor.Plugins;
    await GoogleAuth.initialize({
      clientId: '161788232097-fek8psb65gkanmo2vijh2mjd877hhbps.apps.googleusercontent.com',
      scopes: ['profile', 'email'],
    });
    const googleUser = await GoogleAuth.signIn();
    const credential = GoogleAuthProvider.credential(googleUser.authentication.idToken);
    const fbResult = await signInWithCredential(auth, credential);
    return fbResult.user;
  }
  const provider = new GoogleAuthProvider();
  let result;
  try {
    result = await linkWithPopup(auth.currentUser, provider);
  } catch (err) {
    if (err?.code === 'auth/credential-already-in-use') {
      // La cuenta Google ya existe en Firebase: reutilizar la credencial del
      // popup fallido evita pedirle al usuario que elija la cuenta dos veces.
      const credential = GoogleAuthProvider.credentialFromError(err);
      if (credential) {
        const signInResult = await signInWithCredential(auth, credential);
        return signInResult.user;
      }
      const fbUser = await window.signInWithGoogle();
      return fbUser;
    }
    throw err;
  }
  const fbUser   = result.user;

  const congreId = sessionStorage.getItem('congreId') || _user.congregacionId;
  let matchedPublisherId = null;
  let matchEstado        = 'sin_match';

  if (congreId && fbUser.displayName) {
    const m = await tryMatch(fbUser.displayName, congreId);
    if (m.pub) {
      matchedPublisherId = m.pub.id;
      matchEstado        = 'ok';
    } else if (m.confidence === 'ambiguous') {
      matchEstado = 'pendiente';
    }
  }

  const appRol = 'pendiente';
  const appRoles = [appRol];

  const updates = {
    email:             fbUser.email,
    displayName:       fbUser.displayName || '',
    photoURL:          fbUser.photoURL    || null,
    // birthDate y sexo son obligatorios en la regla de create de `usuarios/{uid}`, y acá
    // casi siempre es un create: los invitados anónimos ya no se persisten (ver arriba),
    // así que este setDoc no está mergeando sobre nada. Sin estos dos campos, vincular
    // una sesión de invitado con Google muere en permission-denied.
    birthDate:         null,
    sexo:              null,
    matchedPublisherId,
    congregacionId:    congreId || null,
    appRol,
    appRoles,
    matchEstado,
    isAnonymous:       false,
    primerLogin:       true,
  };

  console.log('[auth] linkWithGoogle:', { uid: fbUser.uid, appRol, matchEstado, congreId });
  const ref = doc(db, 'usuarios', fbUser.uid);
  await setDoc(ref, { uid: fbUser.uid, createdAt: serverTimestamp(), ...updates }, { merge: true });
  Object.assign(_user, updates, { _firebaseUser: fbUser });
  _setCachedUser(_user);

  if (typeof window.updateSessionHeader === 'function') window.updateSessionHeader(_user);
  window.dispatchEvent(new CustomEvent('authStateChanged', { detail: { user: _user } }));
  return _user;
};

/** Cierra sesión. */
window.signOutUser = async () => {
  _user = null;
  _clearUserCache();
  await signOut(auth);
};

/**
 * Actualiza el perfil del usuario en Firestore y en memoria.
 * @param {Object} data — campos a actualizar en usuarios/{uid}
 */

window.updateUserProfile = async (data) => {
  if (!_user) throw new Error('No hay usuario logueado');
  const safeData = Object.fromEntries(
    Object.entries(data || {}).filter(([key]) => SELF_PROFILE_FIELDS.includes(key))
  );
  if (Object.keys(safeData).length === 0) {
    throw new Error('No hay campos válidos para actualizar');
  }
  const ref = doc(db, 'usuarios', _user.uid);
  await updateDoc(ref, safeData);
  Object.assign(_user, safeData);
  _setCachedUser(_user);
};
