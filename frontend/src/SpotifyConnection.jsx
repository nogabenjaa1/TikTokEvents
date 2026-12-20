import { useState, useEffect, useCallback } from 'react';
import { backendUrl, authHeaders } from './auth';
import { SkeletonRows } from './PanelHelp';
import SpotifyAppGuide from './SpotifyAppGuide';

// Días de conexión a partir de los cuales se avisa que hay que renovarla
// (Spotify la caduca a los 180, ver normalizeStatus).
const RENEW_WARNING_DAYS = 150;

// ─────────────────────────────────────────────
// Conexión con Spotify, la fuente opcional de !play (ver Music.jsx). La fuente
// por defecto es YouTube y no necesita nada; Spotify se elige a mano y exige
// Spotify Premium y tener Spotify abierto y sonando en algún dispositivo. Cada
// licencia conecta SU PROPIA cuenta por OAuth: el backend nunca ve la
// contraseña, solo los tokens que emite Spotify.
// Quién conecta con qué app (ver backend/spotify.js): el admin y los primeros
// Lifetime usan la app de la plataforma; el resto, la suya. Lo decide SIEMPRE
// la respuesta de /api/spotify/status.
// ─────────────────────────────────────────────
function normalizeStatus(data) {
  const access = data.access || { entitled: false, reason: 'no_license', source: null, needsOwnApp: false, holdsSharedSlot: false };
  // Spotify caduca la conexión a los 6 meses de autorizarla (refrescar el token
  // NO la extiende). Se calcula aquí y no al renderizar porque leer la hora en
  // el render no es puro.
  const daysConnected = data.connectedAt ? Math.floor((Date.now() - data.connectedAt) / 86400000) : null;
  const renewSoon = !!data.connected && daysConnected !== null && daysConnected >= RENEW_WARNING_DAYS;
  return { ...data, access, daysConnected, renewSoon };
}

function ownAppReason(total) {
  return `La app de Spotify de la plataforma solo tiene ${total ? `${total} cupos` : 'unos pocos cupos'}, reservados a los primeros Lifetime, así que tu licencia conecta con su propia app. Es gratis y te guiamos paso a paso.`;
}
const SWITCH_TO_OWN_APP_REASON = 'Vas a conectar con tu propia app en lugar de la de la plataforma. Al guardarla se desconecta tu cuenta actual y hay que volver a conectarla.';
const CHANGE_OWN_APP_REASON = 'Pega las credenciales de otra app de Spotify. Al guardarla se desconecta tu cuenta actual y hay que volver a conectarla.';

function Banner({ kind = 'alert', onClose, children }) {
  return (
    <div role={kind === 'alert' ? 'alert' : 'status'} className={`theme-notice theme-notice-roomy flex items-start justify-between gap-3 mb-4 ${kind === 'success' ? 'theme-notice-success' : ''}`}>
      <span>{children}</span>
      <button type="button" onClick={onClose} aria-label="Cerrar aviso" className="flex-shrink-0 leading-none">✕</button>
    </div>
  );
}

// `oauthResult` es el ?spotify=… con el que el backend devolvió al panel tras
// el OAuth (App.jsx lo guarda al arrancar, ver cameFromSpotifyOAuth).
// `onConnectedChange` avisa a Music.jsx si hay una cuenta conectada.
export default function SpotifyConnection({ oauthResult, onOAuthResultConsumed, onConnectedChange }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [banner, setBanner] = useState(oauthResult || null);
  const [connectError, setConnectError] = useState('');
  const [showGuide, setShowGuide] = useState(false);

  const access = status?.access || null;
  const connected = status?.connected ?? false;
  const slotsTotal = status?.sharedSlots?.total ?? null;

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch(`${backendUrl()}/api/spotify/status`, { headers: authHeaders() });
      const data = await res.json();
      if (data.success) setStatus(normalizeStatus(data));
    } catch {
      // Sin red: se queda como estaba y el streamer puede reintentar.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchStatus(); }, [fetchStatus]);
  useEffect(() => { onConnectedChange?.(connected); }, [connected, onConnectedChange]);

  useEffect(() => {
    if (!oauthResult) return;
    if (oauthResult === 'connected') fetchStatus();
    onOAuthResultConsumed?.();
  }, [oauthResult, onOAuthResultConsumed, fetchStatus]);

  const connect = async () => {
    setConnecting(true);
    setConnectError('');
    try {
      const res = await fetch(`${backendUrl()}/api/spotify/connect`, { headers: authHeaders() });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'No se pudo iniciar la conexión');
      window.location.href = data.authUrl;
    } catch (err) {
      setConnectError(err.message || 'No se pudo iniciar la conexión con Spotify.');
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm('¿Desconectar tu cuenta de Spotify? !play deja de funcionar con Spotify hasta que la vuelvas a conectar (o cambies la fuente a YouTube).')) return;
    await fetch(`${backendUrl()}/api/spotify/disconnect`, { method: 'POST', headers: authHeaders() });
    setStatus((current) => (current ? { ...current, connected: false, displayName: null } : current));
  };

  const onAppSaved = async () => {
    setShowGuide(false);
    setBanner('app_saved');
    await fetchStatus();
  };

  const removeOwnApp = async () => {
    if (!window.confirm('¿Quitar tu app de Spotify? Se desconecta tu cuenta y !play deja de funcionar con Spotify hasta que conectes otra.')) return;
    await fetch(`${backendUrl()}/api/spotify/app`, { method: 'DELETE', headers: authHeaders() });
    await fetchStatus();
  };

  const close = () => setBanner(null);

  return (
    <div className="theme-surface w-full max-w-md p-6">
      <div className="flex items-center gap-3 mb-4">
        <h2 className="theme-heading text-lg font-semibold">Cuenta de Spotify</h2>
        {!loading && access?.entitled && (
          connected
            ? <span className="ml-auto text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-full border text-green-300 border-green-500/40 bg-green-500/10">● Conectada</span>
            : <span className="ml-auto text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-full border border-gray-600/50 text-gray-400">Sin conectar</span>
        )}
      </div>

      {banner === 'connected' && (
        <Banner kind="success" onClose={close}>CUENTA DE SPOTIFY CONECTADA. Abre Spotify y deja una canción sonando. Por seguridad el TTS se apaga al volver: si lo usabas, vuelve a activarlo.</Banner>
      )}
      {banner === 'error' && <Banner onClose={close}>NO SE PUDO CONECTAR CON SPOTIFY. INTENTA DE NUEVO.</Banner>}
      {/* Reintentar NO lo arregla: Spotify solo deja conectar las cuentas que
          el dueño de la app agregó a mano a su lista de usuarios. */}
      {banner === 'not_registered' && (
        <Banner onClose={close}>TU CUENTA DE SPOTIFY TODAVÍA NO ESTÁ HABILITADA. Spotify solo deja conectar las cuentas que el administrador agregó a la plataforma: envíale el correo con el que inicias sesión en Spotify y, cuando te confirme que ya la agregó, vuelve a intentarlo.</Banner>
      )}
      {banner === 'not_registered_own' && (
        <Banner onClose={close}>TU CUENTA DE SPOTIFY NO ESTÁ EN LOS USUARIOS DE TU APP. En el dashboard de Spotify abre tu app, entra a Settings → User Management → Add new user, agrega tu nombre y el correo de tu cuenta de Spotify, y vuelve a intentarlo.</Banner>
      )}
      {banner === 'app_saved' && (
        <Banner kind="success" onClose={close}>TU APP DE SPOTIFY QUEDÓ GUARDADA. Ahora pulsa "Conectar con Spotify" para autorizar tu cuenta.</Banner>
      )}

      <div key={loading || !access ? 'loading' : 'ready'} className="tkc-reveal contents">
        {loading || !access ? (
          <SkeletonRows count={2} label="Verificando tu conexión con Spotify…" />
        ) : !access.entitled ? (
          <p className="text-sm text-gray-300">Tu licencia no puede usar Spotify. Cambia la fuente a YouTube para seguir usando !play.</p>
        ) : showGuide || (!connected && access.needsOwnApp) ? (
          <SpotifyAppGuide
            redirectUri={status.redirectUri}
            intro={showGuide ? (access.source === 'own' ? CHANGE_OWN_APP_REASON : SWITCH_TO_OWN_APP_REASON) : ownAppReason(slotsTotal)}
            existingClientId={status.ownApp?.clientId || ''}
            onSaved={onAppSaved}
            onCancel={access.needsOwnApp ? undefined : () => setShowGuide(false)}
          />
        ) : connected ? (
          <>
            <p className="text-sm text-gray-300 mb-1">Conectada como <span className="font-bold text-white">{status.displayName}</span></p>
            <p className="text-[11px] text-gray-500 mb-4">
              {access.source === 'own' ? 'Con tu propia app de Spotify.' : 'Con la app de Spotify de la plataforma.'}
            </p>
            {status.renewSoon && (
              <>
                <p role="status" className="theme-input text-[11px] text-amber-500 leading-snug px-3 py-2 mb-3">
                  Spotify caduca la conexión a los 6 meses de autorizarla y la tuya ya lleva {status.daysConnected} días. Renuévala ahora para empezar otros 6 meses; si no, dejará de funcionar sola y tendrás que volver a conectarla.
                </p>
                <button
                  type="button" onClick={connect} disabled={connecting}
                  className="theme-btn-primary theme-btn-lg w-full font-bold tracking-wide transition-all shadow-lg mb-3 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {connecting ? 'Redirigiendo...' : 'Renovar conexión'}
                </button>
                {connectError && <p role="alert" className="text-[11px] font-bold text-red-500 mb-3">{connectError}</p>}
              </>
            )}
            <button type="button" onClick={disconnect} className="theme-btn-danger theme-btn-lg w-full font-bold tracking-wide transition-all">
              Desconectar
            </button>
            {access.source === 'own' ? (
              <button type="button" onClick={removeOwnApp} className="block mx-auto mt-3 theme-link">Quitar mi app de Spotify</button>
            ) : access.reason !== 'admin' && (
              <button type="button" onClick={() => setShowGuide(true)} className="block mx-auto mt-3 text-[11px] font-bold text-gray-400 underline hover:text-white">Prefiero usar mi propia app</button>
            )}
          </>
        ) : (
          <>
            {access.source === 'shared' && access.reason !== 'admin' && (
              <p role="status" className="theme-input text-[11px] text-gray-400 leading-snug px-3 py-2 mb-4">
                Tienes uno de los {slotsTotal ? `${slotsTotal} cupos` : 'cupos'} de la app de Spotify de la plataforma, reservados a los primeros Lifetime.
              </p>
            )}
            <ol className="text-[11px] text-gray-400 mb-4 leading-snug space-y-1.5 list-decimal list-inside">
              <li>Ten a la mano tu cuenta de <span className="font-bold text-white">Spotify Premium</span>.</li>
              <li>Pulsa el botón: irás a Spotify a autorizar el acceso (nunca vemos tu contraseña).</li>
              <li>Al volver, abre Spotify y deja una canción sonando.</li>
            </ol>
            <button
              type="button" onClick={connect} disabled={connecting}
              className="theme-btn-primary theme-btn-lg w-full font-bold tracking-wide transition-all shadow-lg disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {connecting ? 'Redirigiendo...' : 'Conectar con Spotify'}
            </button>
            {connectError && <p role="alert" className="text-[11px] font-bold text-red-500 mt-3">{connectError}</p>}
            {access.source === 'own' ? (
              <button type="button" onClick={() => setShowGuide(true)} className="block mx-auto mt-3 text-[11px] font-bold text-gray-400 underline hover:text-white">Cambiar mi app de Spotify</button>
            ) : access.reason !== 'admin' && (
              <button type="button" onClick={() => setShowGuide(true)} className="block mx-auto mt-3 text-[11px] font-bold text-gray-400 underline hover:text-white">Prefiero usar mi propia app</button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
