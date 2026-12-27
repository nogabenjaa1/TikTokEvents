import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
// Directo de su archivo: './Overlay' trae todos los overlays de OBS, que el panel no usa.
import { AlertSoundListener } from './overlays/AlertOverlays';
import Login from './Login';
import { lazyPanel } from './lazyPanel';
import Dashboard from './Dashboard';
import ExpiryBanner from './ExpiryBanner';
import useAutoLabels from './useAutoLabels';
import { loadSoundEnabled, saveSoundEnabled, loadMonitorSink, saveMonitorSink } from './alertMonitor';
import useEventSounds from './useEventSounds';
import AudioUnlockBanner from './AudioUnlockBanner';
import MusicPlayer from './MusicPlayer';
import { addSeenGift, mergeCatalog } from './giftCatalog';
import { addFeedItem, FEED_MAX } from './feedLogic';
import TtsChat from './TtsChat';
import { unpackElimState } from './elimPacking';
import InterstitialAd from './InterstitialAd';
import { ThemedShell, useTheme } from './ThemeContext';
import { normalizeTheme } from './themeModel';
import { isOverlayMode, loadSession, saveSession, clearSession, buildAuthenticatedSocket, logoutSession, checkSession } from './auth';
import AppSidebar from './app/AppSidebar';
import ViewEnter from './app/ViewEnter';
// Las páginas legales y la 404 se descargan solo al abrirlas (ver lazyPanel).
const LegalNotice = lazyPanel(() => import('./LegalPages').then((m) => ({ default: m.LegalNotice })));
const PrivacyNotice = lazyPanel(() => import('./LegalPages').then((m) => ({ default: m.PrivacyNotice })));
const CookiesNotice = lazyPanel(() => import('./LegalPages').then((m) => ({ default: m.CookiesNotice })));
const NotFoundPage = lazyPanel(() => import('./LegalPages').then((m) => ({ default: m.NotFoundPage })));
import CookieBanner from './CookieBanner';
import AreaHeader from './app/AreaHeader';
import EventsSection from './app/EventsSection';
import useGiftCatalog from './app/useGiftCatalog';
import useSectionRouting from './app/useSectionRouting';
import { FREE_MODES, OVERLAY_APPS, sectionFromPath, NAV_AREAS, areaOf, areaEntryTab } from './app/navigation';
import { TRIAL_AD_INTERVAL_MS } from './adConfig';
import { loadOverlayCustomization, saveOverlayCustomization, defaultOverlayCustomizationMap, OVERLAY_CUSTOMIZE_IDS, copyOverlayVisual } from './overlayCustomization';
import { createSettingsSync, overlayEchoPlan } from './settingsSync';
import { loadLocalEventCache, saveLocalEventSettings, sameEventSettings, ownerFromToken, planLegacyMigration, markLegacyMigrationDone } from './eventSettingsStore';
import { normalizeEventEntry, normalizeEventSettings } from './eventSettingsSchema';
import { createEventSync } from './eventSettingsSync';
import { EventSettingsContext } from './app/eventSettingsContext';
import { getAllEventStatuses } from './app/eventStatus';
import { readStorage, writeStorage } from './safeStorage';

// Paneles pesados cargados bajo demanda (ver lazyPanel.jsx): el overlay de
// OBS y el primer render del panel ya no descargan pagos, Downloader,
// licencias, etc. hasta que se abren.
const ColorSays = lazyPanel(() => import('./Colorsays'));
const Downloader = lazyPanel(() => import('./Downloader'));
const Radar = lazyPanel(() => import('./Radar'));
const LicenseManager = lazyPanel(() => import('./LicenseManager'));
const AdminSystem = lazyPanel(() => import('./AdminSystem'));
const Membership = lazyPanel(() => import('./Membership'));
const ThemeSwitcher = lazyPanel(() => import('./ThemeSwitcher'));
const OverlayLink = lazyPanel(() => import('./OverlayLink'));
// La vista de OBS (?overlay=true) y todos sus overlays: el panel no los carga.
// Sin aviso de carga: un "Cargando..." saldría al aire en el directo.
const OverlayModeView = lazyPanel(() => import('./app/OverlayModeView'), { fallback: null });



const LAST_EVENT_TAB_KEY = 'tkc_last_event_tab';

export default function App() {
  const overlayMode = isOverlayMode();
  const [session, setSession] = useState(() => loadSession());
  const [socket, setSocket] = useState(null);
  // Un solo dispositivo activo por licencia: si otro dispositivo se loguea
  // con la misma key, el backend nos desconecta y avisa por este evento.
  const [kickedOutMessage, setKickedOutMessage] = useState('');

  // Único punto que cierra la sesión "de golpe" con un mensaje claro — lo
  // dispara tanto el socket (`session_replaced`, ver más abajo) como
  // cualquier fetch HTTP que reciba un 401 de sesión inválida (ver
  // LicenseManager.jsx). Antes SOLO el socket pasaba por acá, así que un
  // 401 en Licencias dejaba un cartel de error suelto ahí mientras el
  // resto de la app (socket ya conectado de antes) seguía funcionando —
  // ahora cualquiera de los dos casos lleva al mismo login limpio.
  //
  // Bug real reportado: el panel de Licencias "peleaba" con el scroll
  // (subía y bajaba solo) hasta llegar arriba del todo. Causa: esta
  // función era un closure NUEVO en cada render de App -- y App re-renderiza
  // muy seguido en vivo (decenas de listeners de socket, ver más abajo).
  // LicenseManager.jsx la recibe como `onSessionInvalid` y la mete en la
  // dependencia de un useCallback/useEffect propio que vuelve a pedir la
  // lista de licencias cada vez que esta identidad cambia -- con `useCallback`
  // (todo lo que usa adentro es estable: clearSession es una función de
  // módulo, setKickedOutMessage/setSession son setters de React) esta
  // función ahora mantiene la MISMA identidad entre renders, así que ya no
  // dispara ese refetch en cadena que hacía crecer y encoger la lista
  // (por el "Cargando licencias...") mientras el streamer scrolleaba.
  const handleSessionInvalid = useCallback((message) => {
    clearSession();
    setKickedOutMessage(message);
    setSession(null);
  }, []);

  // Ads periódicos para licencia trial: se muestra un interstitial cada
  // TRIAL_AD_INTERVAL_MS (3 cada 2 horas) mientras haya sesión trial activa
  // en el panel — es un beneficio de la prueba gratis vs. el invitado sin
  // cuenta, que ve ads con más frecuencia dentro de Color Says (ver ese
  // componente). Nunca corre en el overlay de OBS.
  const [trialAdOpen, setTrialAdOpen] = useState(false);

  const [state, setState]         = useState({ isActive: false, mode: 'idle', timeLeft: 0 });
  const [zubState, setZubState]   = useState({ isActive: false, mode: 'idle', timeLeft: 0, top3: [], winner: null });
  const [elimState, setElimState] = useState({ isActive: false, mode: 'idle', timeLeft: 0, participants: [], lastEliminated: null, winner: null });
  const [rouletteState, setRouletteState] = useState({ isActive: false, mode: 'idle', entryMode: 'chat', timeLeft: 0, entries: [], lastEliminated: null, winner: null });
  // Rankings continuos (sin partida/ganador, ver tenant.js) para los
  // overlays angostos de Top Tap-Tap y Top Gifter.
  const [tapTapState, setTapTapState] = useState({ leaderboard: [] });
  // Diagnóstico de Tap-Tap (pedido explícito, reporte de bug: "solo
  // registra 1-2 usuarios") — cuenta cada 'like' crudo recibido de TikTok,
  // llegue o no a sumar al ranking, para poder ver en el panel si el
  // problema es de recepción o de procesamiento (ver tapTapDiagnostics en
  // tenant.js).
  const [tapTapDiagnostics, setTapTapDiagnostics] = useState({ totalReceived: 0, totalSettled: 0, distinctUserCount: 0, lastEventAt: null, lastEventUsername: null, lastSettledAt: null });
  const [gifterState, setGifterState] = useState({ leaderboard: [] });
  // Modo Extensible: cuenta regresiva que crece con follows/regalos, con su
  // propio overlay horizontal (?screen=extensible) — no participa del
  // selector activeApp.
  const [extensibleState, setExtensibleState] = useState({ isActive: false, finished: false, baseTime: 60, secondsPerFollow: 5, secondsPerGift: 3, timeLeft: 0 });
  // Modo Versus: héroes contra villanos, sin timer (contador, no cuenta
  // regresiva) — con su propio overlay (?screen=versus), tampoco participa
  // del selector activeApp.
  const [versusState, setVersusState] = useState({ isActive: false, paused: false, heroLabel: 'HÉROES', villainLabel: 'VILLANOS', heroAction: '', villainAction: '', heroScore: 0, villainScore: 0, extensibleLinkEnabled: false, heroes: [], villains: [], extHeroes: [], extVillains: [] });
  // Objetivo (meta de regalos en monedas o de seguidores nuevos, pedido
  // explícito) — acumulador simple sin paso del tiempo, con su propio
  // overlay horizontal (?screen=goal), no participa del selector activeApp.
  const [goalState, setGoalState] = useState({ isActive: false, finished: false, targetType: 'coins', target: 0, current: 0, title: '' });
  // Espectadores en vivo (para el overlay de chat, ?screen=chat) — un solo
  // número centralizado, mismo criterio que gifterState/tapTapState.
  const [viewerCount, setViewerCount] = useState(0);
  // Cola de canciones pedidas por chat con !play (ver Music.jsx) — mismo
  // patrón que tapTapState/gifterState: un solo estado centralizado que
  // sirve al panel, a su reproductor (MusicPlayer) y al overlay propio
  // (?screen=musicqueue).
  const [musicQueueState, setMusicQueueState] = useState({ queue: [], nowPlaying: null, volume: 50 });
  // Quién puede usar !play/!skip — vive en el backend (no en localStorage
  // como TTS) porque el permiso lo aplica el SERVIDOR, no el navegador de
  // cada espectador.
  const [musicSettingsState, setMusicSettingsState] = useState({ enabled: true, allUsers: false, moderators: true, fanMembers: false, minFanLevel: 1, maxQueueSize: 8, volume: 50 });

  // Arranca en la sección que indique la URL (pedido explícito de URLs
  // reales, ver SECTION_PATHS/sectionFromPath más arriba) -- sin sesión y
  // sin una ruta reconocida, cae en Color Says (de acceso libre, con ads)
  // en vez de Rey del Trono (bloqueado sin sesión), mismo criterio de
  // siempre: así cualquiera que abre el sitio a secas cae directo donde se
  // muestran los anuncios. Se calcula UNA vez acá (no en un efecto) para
  // que no haya un parpadeo mostrando la sección por defecto antes de
  // corregirse a la de la URL real. EXCEPCIÓN: si venimos de la vuelta del
  // OAuth de Spotify (fuente opcional de !play, ver Music.jsx), el backend
  // redirige aquí con ?spotify=connected|not_registered|not_registered_own|error
  // y no hay forma de "recordar" en qué pestaña estaba el streamer antes de
  // irse a autorizar: se arranca directo en TikTokEvents -> Música, que es
  // donde se muestra ese aviso.
  const cameFromSpotifyOAuth = new URLSearchParams(window.location.search).has('spotify');
  // El resultado se guarda en el primer render: el efecto de "estado -> URL"
  // reescribe la URL sin la query antes de que el panel de Música (carga
  // perezosa) llegue a montarse. Se consume una sola vez para no repetir el
  // aviso al volver a esa pestaña.
  const [spotifyOAuthResult, setSpotifyOAuthResult] = useState(() => new URLSearchParams(window.location.search).get('spotify'));
  const consumeSpotifyOAuthResult = useCallback(() => setSpotifyOAuthResult(null), []);
  const initialRoute = sectionFromPath(window.location.pathname);
  const [sidebarMode, setSidebarMode] = useState(() => (cameFromSpotifyOAuth ? 'events' : initialRoute.section));
  // Pestaña activa dentro de la sección "TikTokEvents" (ver EVENT_TABS).
  const [eventsTab, setEventsTab] = useState(() => (cameFromSpotifyOAuth ? 'spotify' : (initialRoute.tab || 'king')));

  // Estado para el Overlay
  const [activeApp, setActiveApp] = useState('king');
  // Tema (acento) que el overlay debe reflejar — le llega por
  // socket desde el tenant, nunca de su propio localStorage: el overlay
  // corre en la ventana de OBS, un navegador aparte que nunca comparte
  // sesión con el panel de control.
  const [overlayTheme, setOverlayTheme] = useState({ style: 'default', accent: 'purple', customColor: '#7C3AED' });
  // El panel SÍ tiene su propio tema local (useTheme, persistido en este
  // dispositivo); lo usamos acá solo para emitirlo al backend cada vez que
  // cambia, para que el overlay lo replique. `setAccent`: pedido explícito de
  // que el tema no se pierda al entrar desde otro navegador/computadora —
  // cuando llega la sincronización inicial del backend (ver theme_updated
  // más abajo), corrige TAMBIÉN el acento propio del panel en este
  // dispositivo, no solo `overlayTheme`. Es un no-op si ya coinciden.
  const { style: panelThemeStyle, accent: panelThemeAccent, customColor: panelThemeCustomColor, setAccent } = useTheme();
  // Nombre accesible para los campos que solo tienen un texto vecino (ver useAutoLabels.js).
  useAutoLabels(!overlayMode);

  // Personalización de fondo + color de usuario por overlay (ver
  // overlayCustomization.js) — MISMO patrón de dos estados que el tema de
  // arriba: `overlayCustomization` es lo que llega del backend y es lo que
  // de verdad se usa para pintar cada overlay (panel y OBS por igual);
  // `panelOverlayDraft` es la copia local, persistida en este dispositivo,
  // que edita el modal "Personalizar" de OverlayLink.jsx — cada cambio ahí
  // se re-emite al backend, que lo reenvía a todo el room (overlay de OBS
  // incluido) como `overlay_customization_update`.
  const [overlayCustomization, setOverlayCustomizationState] = useState(defaultOverlayCustomizationMap());
  const [panelOverlayDraft, setPanelOverlayDraft] = useState(() => loadOverlayCustomization());

  // Refs con el valor MÁS RECIENTE de tema/personalización -- declaradas
  // ACÁ (antes del listener de sockets de más abajo, que solo depende de
  // [socket] y por lo tanto ve una foto vieja de panelThemeStyle/
  // panelOverlayDraft en su closure) para poder comparar, en el momento
  // exacto en que llega un eco del backend, "¿esto que emití hace un rato
  // sigue siendo lo que el streamer tiene ahora, o ya cambió algo más
  // nuevo mientras tanto?".
  const panelThemeRef = useRef({ style: panelThemeStyle, accent: panelThemeAccent, customColor: panelThemeCustomColor });
  useEffect(() => { panelThemeRef.current = { style: panelThemeStyle, accent: panelThemeAccent, customColor: panelThemeCustomColor }; }, [panelThemeStyle, panelThemeAccent, panelThemeCustomColor]);
  const panelOverlayDraftRef = useRef(panelOverlayDraft);

  // Ajustes guardados de cada evento (ver eventSettingsStore.js y
  // eventSettingsSync.js). La copia de este navegador es de la cuenta con
  // sesión (`eventOwner`): al cambiar de cuenta se cambia de copia.
  // `epochs` sube, por evento, cuando llega del servidor algo distinto de lo
  // que se mostraba, para que ese panel se vuelva a abrir con esos valores.
  const eventOwner = ownerFromToken(session?.token);
  const [eventSettingsOwner, setEventSettingsOwner] = useState(eventOwner);
  const [initialEventCache] = useState(() => loadLocalEventCache(eventOwner));
  const [eventSettings, setEventSettings] = useState(initialEventCache.settings);
  // Lo último confirmado por el servidor según la copia de este navegador
  // (ver loadLocalEventCache): con eso, lo que se cambió y no llegó a
  // confirmarse sigue pendiente después de recargar.
  const [eventConfirmed, setEventConfirmed] = useState(initialEventCache.base);
  const [eventSettingsEpochs, setEventSettingsEpochs] = useState({});
  const [eventSyncNotice, setEventSyncNotice] = useState(null);
  const [eventSyncTick, setEventSyncTick] = useState(0);
  const [eventBaseTick, setEventBaseTick] = useState(0);
  if (eventSettingsOwner !== eventOwner) {
    const cache = loadLocalEventCache(eventOwner);
    setEventSettingsOwner(eventOwner);
    setEventSettings(cache.settings);
    setEventConfirmed(cache.base);
    setEventSettingsEpochs({});
    setEventSyncNotice(null);
  }
  const eventSettingsRef = useRef(eventSettings);
  useEffect(() => { eventSettingsRef.current = eventSettings; }, [eventSettings]);
  const eventConfirmedRef = useRef(eventConfirmed);
  useEffect(() => { eventConfirmedRef.current = eventConfirmed; }, [eventConfirmed]);
  const eventOwnerRef = useRef(eventOwner);
  useEffect(() => { eventOwnerRef.current = eventOwner; }, [eventOwner]);
  const eventsTabRef = useRef(eventsTab);
  useEffect(() => { eventsTabRef.current = eventsTab; }, [eventsTab]);
  const [eventSync] = useState(() => createEventSync());
  const eventEmitTimeoutRef = useRef(null);
  const migratingEventsRef = useRef(null);
  const eventRetryRef = useRef({ timer: null, delay: 5000 });
  // Paneles que hay que volver a abrir con lo nuevo cuando se termine de
  // editar (ver deferEventReopen más abajo).
  const deferredEventsRef = useRef(new Set());
  // Un panel manda solo los campos que se cambiaron (ver useEventDraft); cada
  // ajuste se guarda ya con la forma que le da el servidor (ver
  // eventSettingsSchema.js), para poder comparar lo de aquí con lo de allá.
  const updateEventSettings = useCallback((id, patch) => {
    setEventSettings((prev) => {
      const entry = normalizeEventEntry(id, { ...(prev[id] || {}), ...patch });
      if (!entry || sameEventSettings(prev[id], entry)) return prev;
      return { ...prev, [id]: entry };
    });
  }, []);
  const dismissEventSyncNotice = useCallback(() => setEventSyncNotice(null), []);
  // ¿El streamer está escribiendo en el panel de este evento? (el foco está en
  // un campo dentro del panel abierto, ver data-event-panel en EventsSection).
  const isEditingEventPanel = (id) => {
    if (id !== eventsTabRef.current) return false;
    const panel = document.querySelector('[data-event-panel]');
    const active = document.activeElement;
    return !!(panel && active && panel.contains(active) && active.matches('input, textarea, select, [contenteditable="true"]'));
  };
  const deferEventReopen = (ids) => {
    const pending = deferredEventsRef.current;
    const wasEmpty = pending.size === 0;
    ids.forEach((id) => pending.add(id));
    if (!wasEmpty) return;
    const onFocusOut = () => setTimeout(() => {
      if ([...pending].some(isEditingEventPanel)) return;
      document.removeEventListener('focusout', onFocusOut);
      const reopen = [...pending];
      pending.clear();
      setEventSettingsEpochs((prev) => ({ ...prev, ...Object.fromEntries(reopen.map((id) => [id, (prev[id] || 0) + 1])) }));
      setEventSyncNotice((n) => (n?.deferred ? { ...n, deferred: false } : n));
    }, 0);
    document.addEventListener('focusout', onFocusOut);
  };
  const eventSettingsContext = useMemo(
    () => ({ settings: eventSettings, update: updateEventSettings, epochs: eventSettingsEpochs, notice: eventSyncNotice, dismissNotice: dismissEventSyncNotice }),
    [eventSettings, updateEventSettings, eventSettingsEpochs, eventSyncNotice, dismissEventSyncNotice],
  );
  useEffect(() => { panelOverlayDraftRef.current = panelOverlayDraft; }, [panelOverlayDraft]);

  // Bug real reportado: cambiar rápido varias veces un ajuste del modal de
  // personalizar overlays (o un swatch de tema) podía "pisarse" con el eco
  // que el backend reenvía de un cambio anterior (mismo tab incluido, ver
  // Tenant.broadcast en tenant.js) -- como el efecto que emite depende del
  // propio estado, ese pisado encima disparaba un reenvío del valor viejo,
  // dejando el panel trabado en algo distinto de lo último elegido. Mismo
  // arreglo que TtsChat.jsx: debounce en el emit (ver más abajo) + ignorar
  // un eco si no coincide con lo último que mandamos (=> hay un cambio
  // local más nuevo que ese eco todavía no vio).
  const themeEmitTimeoutRef = useRef(null);
  const lastEmittedThemeRef = useRef(null);
  const overlayEmitTimeoutRef = useRef(null);
  const lastEmittedOverlayRef = useRef(null);
  // Lo último que se sabe que tiene el servidor: lo que es igual a eso no se manda.
  const overlayServerRef = useRef(null);
  // Bug real (pérdida de datos), en el tema y en la personalización de
  // overlays: al conectarse, el panel mandaba lo que tuviera este navegador
  // (o los valores de fábrica, si no tenía nada) antes de recibir lo guardado,
  // y el servidor lo guardaba encima. Ver settingsSync.js: en cada conexión no
  // se manda nada hasta recibir el estado del servidor, y entonces se adopta
  // salvo que la persona haya cambiado algo mientras tanto.
  const sameTheme = (a, b) => !!a && !!b && a.style === b.style && a.accent === b.accent && a.customColor === b.customColor;
  // Un objeto por pestaña, creado una sola vez con lo que había al cargar.
  const [themeSync] = useState(() => createSettingsSync({ initial: { style: panelThemeStyle, accent: panelThemeAccent, customColor: panelThemeCustomColor }, same: sameTheme }));
  const [overlaySync] = useState(() => createSettingsSync({ initial: panelOverlayDraft, same: (a, b) => JSON.stringify(a) === JSON.stringify(b) }));

  // Premio COMPARTIDO entre Rey del Trono/Zubastinis/Eliminación/Ruleta
  // (título + imagen opcional) — se setea desde cualquiera de los cuatro
  // paneles y se aplica a todos (ver PrizeEditor.jsx/tenant.js). El
  // backend es la fuente de verdad.
  const [prize, setPrize] = useState(null);

  // Estado de Color Says (dados), sincronizado hacia/desde el overlay
  // especial de Colores (?screen=colors) — ver Colorsays.jsx/tenant.js.
  const [diceState, setDiceState] = useState({ diceCount: 4, diceResult: [], rolling: false });

  // ── Login TikTok normalizado: compartido entre Rey del Trono,
  // Zubastinis, Eliminación y cualquier módulo futuro que necesite la conexión live ──
  // connectionStatus: idle | checking | error | connecting | connected
  //   idle/checking/error -> todavía no se confirmó que el username exista.
  //   connecting          -> el username existe, esperando confirmar que esté EN VIVO.
  //   connected           -> conexión live confirmada (único estado que habilita "START").
  const [username, setUsername]                 = useState('');
  const [connectionStatus, setConnectionStatus]  = useState('idle');
  const [connectionError, setConnectionError]    = useState('');
  // El catálogo es lo que TikTok devuelve (`giftsList`) más los regalos que
  // van llegando en el directo y que su lista no traía (`seenGifts`, ver
  // giftCatalog.js). `allGifts` es lo que ven todos los selectores. No hay
  // forma de crear regalos a mano.
  const [seenGifts, setSeenGifts]                 = useState([]);
  // Actividad en vivo del Dashboard (regalos, seguidores, stickers): el servidor
  // manda un resumen al conectar y luego cada evento (ver LiveFeed.jsx).
  const [feed, setFeed]                           = useState([]);
  // Versión anterior: regalos escritos a mano en este navegador. Ya no existen.
  useEffect(() => { try { localStorage.removeItem('tkc_extra_gifts'); } catch { /* sin almacenamiento */ } }, []);
  // Sonido en ESTA pestaña (ver alertMonitor.js y overlayAudio.js): el panel
  // reproduce todo el sonido y los overlays de OBS son solo visuales. Activado,
  // salida de audio elegida y si hay un overlay de alertas abierto (lo avisa el
  // servidor).
  const [soundEnabled, setSoundEnabledState]      = useState(loadSoundEnabled);
  const [monitorSink, setMonitorSinkState]        = useState(loadMonitorSink);
  const [alertsOverlayConnected, setAlertsOverlayConnected] = useState(false);
  const setSoundEnabled = (on) => { setSoundEnabledState(on); saveSoundEnabled(on); };
  const setMonitorSink = (id, label) => { const sink = { id, label }; setMonitorSinkState(sink); saveMonitorSink(sink); };
  // Salud del sistema (ver SystemHealth.jsx): estado real del socket con el
  // servidor y del motor de voz, más el aviso de "el servidor se reinició".
  const [socketConnected, setSocketConnected]  = useState(false);
  // Efectos de los juegos y sonido de Objetivo: los reproduce el panel. "Listo"
  // llega un momento después de conectar, para que el estado que entra de golpe
  // al conectar (o tras un reinicio del servidor) no dispare efectos viejos.
  const [soundsReady, setSoundsReady]             = useState(false);
  useEffect(() => {
    if (!socketConnected) { setSoundsReady(false); return undefined; }
    const timer = setTimeout(() => setSoundsReady(true), 2500);
    return () => clearTimeout(timer);
  }, [socketConnected]);
  useEventSounds(
    { king: state, zub: zubState, elim: elimState, roulette: rouletteState, goal: goalState },
    { enabled: soundEnabled && !overlayMode, ready: soundsReady, sinkId: monitorSink.id },
  );
  const [ttsEngine, setTtsEngine]              = useState('idle');
  const [serverRestarted, setServerRestarted]  = useState(false);
  const bootIdRef = useRef(null);
  useSectionRouting({ overlayMode, sidebarMode, setSidebarMode, eventsTab, setEventsTab });

  // Control remoto del TTS para el shortcut del Dashboard (ver
  // TtsChat.jsx/Dashboard.jsx) -- `ttsEnabled` es solo para MOSTRAR el
  // estado actual (TtsChat sigue siendo el dueño real, avisa cada cambio
  // vía onEnabledChange); `ttsRef` es cómo el Dashboard lo prende/apaga.
  const ttsRef = useRef(null);
  const [ttsEnabled, setTtsEnabled] = useState(false);

  const usernameRef = useRef(username);
  useEffect(() => { usernameRef.current = username; }, [username]);
  // Se pone en `true` la PRIMERA vez que el streamer toca el campo a mano
  // (ver handleSetUsername) — hasta entonces, un `username` vacío significa
  // "todavía no sabemos si el backend ya tenía algo conectado", no "el
  // streamer quiere desconectar". Distinción clave para la persistencia de
  // la conexión (ver comentario grande más abajo, en el useEffect que
  // decide cuándo mandar `set_desired_username(null)`).
  const hasEditedUsernameRef = useRef(false);
  const handleSetUsername = (value) => {
    hasEditedUsernameRef.current = true;
    setForceUnlockUsername(false);
    setUsername(value);
  };
  // Se pone en `true` cuando el backend confirma que el LIVE terminó de
  // verdad (ver socket.on('live_stream_ended') más abajo) — pisa el
  // bloqueo normal de `usernameLocked` (que solo mira si algún modo sigue
  // "activo") para el caso puntual de una partida que quedó activa sin
  // ganador porque la conexión se cortó a mitad de camino: sin esto, el
  // campo se quedaba bloqueado para siempre y, como la conexión ahora
  // persiste solo (ver `set_desired_username`), cada F5 reintentaba con el
  // mismo usuario y repetía el mismo error sin parar.
  const [forceUnlockUsername, setForceUnlockUsername] = useState(false);
  const forceUnlockRef = useRef(false);
  useEffect(() => { forceUnlockRef.current = forceUnlockUsername; }, [forceUnlockUsername]);
  // Se pone en `true` justo antes de adoptar el username que ya tenía
  // conectado el backend (ver socket.on('live_status') más abajo) — el
  // useEffect de sincronización lo lee UNA vez para saltarse el flujo de
  // "checking..."/2s de debounce/set_desired_username de nuevo: eso es lo
  // que hacía que la conexión SE VIERA como si arrancara de cero en cada
  // F5 (el backend nunca la perdió, pero el panel igual mostraba
  // "Buscando..." -> "Conectando..." un rato largo antes de confirmar lo
  // que ya sabía por `live_status`).
  const isAdoptingRef = useRef(false);

  // Crea (o destruye) el socket cuando hay con qué autenticarlo: la license
  // key de la URL en modo overlay, o el JWT de la sesión logueada. Cada
  // licencia vive en su propio "room" del lado del backend (Tenant), así
  // que este mismo socket ya llega aislado del resto de las licencias.
  //
  // Depende del token y no de la sesión entera: la sesión se actualiza sola
  // cuando cambia la licencia (ver 'license_updated'), y eso no debe cortar
  // y rehacer la conexión.
  //
  // Si el servidor rechaza la conexión por la licencia (vencida, revocada),
  // socket.io no vuelve a intentar solo. El overlay de OBS reintenta cada
  // 30 s, así que vuelve por su cuenta cuando el admin extiende la licencia
  // (antes quedaba muerto hasta recargarlo, y eso empujaba a regenerar la
  // clave). El panel pregunta si su sesión sigue valiendo: si no, lleva al
  // inicio de sesión con el motivo; si sí (un rechazo pasajero), reintenta.
  const sessionToken = session?.token || null;
  useEffect(() => {
    if (!overlayMode && !sessionToken) { setSocket(null); return; }
    const s = buildAuthenticatedSocket();
    setSocket(s);
    if (!s) return undefined;
    let retryTimer = null;
    let disposed = false;
    const retry = (ms) => { clearTimeout(retryTimer); retryTimer = setTimeout(() => { if (!disposed) s.connect(); }, ms); };
    const onConnectError = (err) => {
      if (s.active || err?.message !== 'unauthorized') return; // los cortes de red los reintenta socket.io solo
      if (overlayMode) { retry(30000); return; }
      checkSession().then(({ valid, error }) => {
        if (disposed) return;
        if (valid === false) handleSessionInvalid(error || 'Tu licencia venció o fue desactivada.');
        else retry(15000);
      });
    };
    s.on('connect_error', onConnectError);
    return () => { disposed = true; clearTimeout(retryTimer); s.off('connect_error', onConnectError); s.disconnect(); };
  }, [overlayMode, sessionToken, handleSessionInvalid]);

  // La licencia cambió (el admin la extendió o la editó, se aplicó una
  // compra) o el panel se acaba de conectar: se actualiza la sesión guardada
  // al momento, sin volver a iniciar sesión. Ver pushLicenseState en el backend.
  useEffect(() => {
    if (overlayMode || !socket) return undefined;
    const onLicenseUpdated = (license) => {
      const current = loadSession();
      if (!current?.token || !license) return;
      const updated = { ...current, ...license };
      if (JSON.stringify(updated) === JSON.stringify(current)) return;
      saveSession(updated);
      setSession(updated);
    };
    socket.on('license_updated', onLicenseUpdated);
    return () => socket.off('license_updated', onLicenseUpdated);
  }, [socket, overlayMode]);

  useEffect(() => {
    if (!socket) return;
    // Socket nuevo = sesión nueva: lo que se cambió antes de iniciar sesión no
    // es de esta cuenta (ver rebase en settingsSync.js).
    themeSync.rebase(panelThemeRef.current);
    overlaySync.rebase(panelOverlayDraftRef.current);
    eventSync.rebase(eventSettingsRef.current, eventConfirmedRef.current, eventOwnerRef.current);

    socket.on('state_update',    setState);
    socket.on('contest_started', setState);
    socket.on('timer_updated',   setState);
    socket.on('gift_received',   setState);
    socket.on('snipe_started',   setState);
    socket.on('winner_declared', setState);

    socket.on('zub_state_update',    setZubState);
    socket.on('zub_timer_updated',   setZubState);
    socket.on('zub_snipe_started',   setZubState);
    socket.on('zub_winner_declared', setZubState);

    // El servidor manda la lista de entradas en formato compacto (cada foto una
    // sola vez, ver elimPacking.js): se rearma antes de guardarla.
    const onElimState = (next) => setElimState(unpackElimState(next));
    socket.on('elim_state_update',    onElimState);
    socket.on('elim_timer_updated',   onElimState);
    // Segundero liviano (solo el reloj): se mezcla sobre el último estado
    // completo en vez de reemplazarlo -- ver timerTick en el backend.
    socket.on('elim_tick', (tick) => setElimState((prev) => ({ ...prev, ...tick })));
    socket.on('elim_eliminated',      onElimState);
    socket.on('elim_winner_declared', onElimState);
    // Quién regaló en la ronda (panel de entradas): aviso chico, sin la lista completa.
    socket.on('elim_recent_gifters', ({ recentGifters } = {}) => setElimState((prev) => ({ ...prev, recentGifters: recentGifters || [] })));

    socket.on('roulette_state_update',    setRouletteState);
    socket.on('roulette_timer_updated',   setRouletteState);
    socket.on('roulette_tick', (tick) => setRouletteState((prev) => ({ ...prev, ...tick })));
    socket.on('roulette_spin_started',    setRouletteState);
    // Bug real (encontrado ahora, pedido explícito de que la ruleta gire
    // antes de cada eliminado): faltaba escuchar este evento — el backend
    // ya lo emitía en cada sub-giro (ver beginRouletteSubSpin en
    // tenant.js) con el currentSpinIndex al día, pero como nadie lo
    // escuchaba acá, el overlay nunca se enteraba de los sub-giros
    // intermedios, solo del arranque y del resultado final del batch.
    socket.on('roulette_step_started',    setRouletteState);
    socket.on('roulette_step',            setRouletteState);
    socket.on('roulette_winner_declared', setRouletteState);

    socket.on('taptap_state_update', setTapTapState);
    socket.on('taptap_diagnostics_update', setTapTapDiagnostics);
    socket.on('gifter_state_update', setGifterState);
    socket.on('extensible_state_update', setExtensibleState);
    socket.on('versus_state_update', setVersusState);
    socket.on('goal_state_update', setGoalState);
    socket.on('viewer_count_update', ({ viewerCount: count }) => setViewerCount(count || 0));
    socket.on('music_queue_update', setMusicQueueState);
    socket.on('music_settings_update', setMusicSettingsState);

    // Escuchar cambios de app activa (para el overlay)
    socket.on('active_app_changed', setActiveApp);
    socket.on('prize_updated', setPrize);
    socket.on('dice_state_update', setDiceState);
    // El overlay se pinta con el tema que le llega acá — nunca con su
    // propio localStorage (ver comment de overlayTheme más arriba). Pedido
    // explícito: TAMBIÉN corrige el acento propio del panel en este
    // dispositivo (setAccent) para que no haga falta re-elegirlo al entrar
    // desde otro navegador/computadora.
    socket.on('theme_updated', (raw) => {
      // Lo guardado puede venir de una versión vieja (material Cute): se lleva
      // al tema maestro conservando el acento (ver normalizeTheme).
      const t = normalizeTheme(raw);
      // Primer estado de esta conexión (ver settingsSync.js): adoptarlo, o
      // mandar el propio si la persona cambió el tema mientras tanto.
      const decision = themeSync.receive(t, panelThemeRef.current);
      if (decision === 'keep-local') {
        if (!overlayMode) {
          socket.emit('set_theme', panelThemeRef.current);
          themeSync.sent(panelThemeRef.current);
          lastEmittedThemeRef.current = panelThemeRef.current;
        }
        return;
      }
      if (decision === 'adopt') {
        setOverlayTheme(t);
        setAccent(t.accent, t.customColor);
        return;
      }
      // Ver comentario de themeEmitTimeoutRef/lastEmittedThemeRef más
      // arriba: mientras haya un envío pendiente, o este eco no coincida
      // con lo último que mandamos, hay un cambio local más nuevo en
      // camino -- se ignora, el propio debounce va a mandar (y confirmar)
      // el valor final en un momento.
      if (themeEmitTimeoutRef.current) return;
      const sent = lastEmittedThemeRef.current;
      const current = panelThemeRef.current;
      if (sent && (sent.style !== current.style || sent.accent !== current.accent || sent.customColor !== current.customColor)) return;
      setOverlayTheme(t);
      setAccent(t.accent, t.customColor);
    });
    // Ídem para la personalización de overlays: además de `overlayCustomization`
    // (con la que se pinta todo), corrige `panelOverlayDraft` (la copia que
    // edita el modal "Personalizar" y que se re-emite en cada reconexión,
    // ver el useEffect de abajo) — sin esto, un dispositivo nuevo pisaría en
    // silencio lo ya guardado con sus propios valores de fábrica apenas se
    // conectara.
    // Ajustes guardados de cada evento: al conectar, o porque otra pestaña
    // cambió algo (ver eventSettingsSync.js). Lo pendiente de aquí no se pisa;
    // lo que cambió en otro lado se muestra (y se avisa si ese panel estaba
    // abierto). La primera vez, además, se suben las claves de antes de este
    // navegador si son de esta cuenta (ver planLegacyMigration).
    socket.on('event_settings_update', (raw) => {
      if (overlayMode) return;
      const server = normalizeEventSettings(raw);
      const local = eventSettingsRef.current;
      const firstAfterConnect = !eventSync.canSend();
      const result = eventSync.receive(server, local);
      let { merged, pending } = result;
      const { replaced, conflicts } = result;
      if (firstAfterConnect) {
        const plan = planLegacyMigration({ owner: eventOwnerRef.current, server });
        if (plan) {
          merged = { ...merged, ...plan };
          migratingEventsRef.current = Object.keys(plan);
          pending = [...new Set([...pending, ...Object.keys(plan)])];
        }
      }
      if (!sameEventSettings(merged, local)) { eventSettingsRef.current = merged; setEventSettings(merged); }
      setEventBaseTick((n) => n + 1);
      // Todo panel cuyo valor cambió se vuelve a abrir con lo nuevo (lo que llegó
      // de otro lado y lo recuperado de las claves de antes). Salvo el que se
      // está editando: volver a abrirlo le quitaba el cursor del campo a mitad
      // de escribir. Ese se vuelve a abrir al salir del panel; mientras tanto,
      // lo que se cambie ahí se guarda igual, campo por campo, sin volver a
      // subir los campos que llegaron de la otra pestaña.
      const changed = Object.keys({ ...merged, ...local }).filter((id) => !sameEventSettings(merged[id], local[id]));
      const deferred = changed.filter(isEditingEventPanel);
      const now = changed.filter((id) => !deferred.includes(id));
      if (now.length) setEventSettingsEpochs((prev) => ({ ...prev, ...Object.fromEntries(now.map((id) => [id, (prev[id] || 0) + 1])) }));
      if (deferred.length) deferEventReopen(deferred);
      // Al conectar es lo normal (la copia de aquí se pone al día): no se avisa.
      if (conflicts.length) setEventSyncNotice({ kind: 'conflict', ids: conflicts });
      else if (replaced.length && !firstAfterConnect) setEventSyncNotice({ kind: 'remote', ids: replaced, deferred: deferred.length > 0 });
      if (pending.length) setEventSyncTick((n) => n + 1);
    });

    socket.on('overlay_customization_update', (map) => {
      const decision = overlaySync.receive(map, panelOverlayDraftRef.current);
      if (decision === 'keep-local') {
        if (!overlayMode) {
          socket.emit('set_overlay_customization', panelOverlayDraftRef.current);
          overlaySync.sent(panelOverlayDraftRef.current);
          lastEmittedOverlayRef.current = panelOverlayDraftRef.current;
        }
        return;
      }
      // Lo que llega igual a lo que ya se ve no se vuelve a poner (ver
      // overlayEchoPlan: así se cortó un bucle de envíos sin fin).
      const plan = overlayEchoPlan({
        decision, incoming: map, shown: panelOverlayDraftRef.current,
        lastSent: lastEmittedOverlayRef.current, sending: !!overlayEmitTimeoutRef.current,
      });
      if (plan.adopt) { overlayServerRef.current = map; setOverlayCustomizationState(map); }
      if (plan.replaceShown) setPanelOverlayDraft(map);
    });

    // Botón "Refrescar overlays" del panel (ver OverlayLink.jsx) — solo las
    // ventanas de overlay (OBS/TikTok LIVE Studio, o una pestaña de preview)
    // deben recargarse; el panel también recibe este evento (mismo room)
    // pero lo ignora a propósito, o se recargaría solo a mitad de una
    // edición cada vez que el streamer use el botón.
    socket.on('force_overlay_refresh', () => {
      if (overlayMode) window.location.reload();
    });

    // Un solo dispositivo activo por licencia: si nos desconectan por esto,
    // volvemos a la pantalla de login con un mensaje claro (el overlay,
    // autenticado con la key cruda, nunca recibe este evento).
    socket.on('session_replaced', () => {
      handleSessionInvalid('Cerraste la sesión aquí porque la licencia se usó desde otro dispositivo.');
    });

    // Estado real de la conexión live a TikTok. El backend reintenta solo
    // (cada 3s) mientras haya un username deseado, así que si se cae la
    // conexión mientras seguimos con el mismo username escrito, volvemos a
    // "connecting" en vez de "error" (el backend ya está reintentando).
    const onLiveConnected = () => { setConnectionError(''); setConnectionStatus('connected'); setForceUnlockUsername(false); };
    const onLiveDisconnected = () => {
      if (usernameRef.current.trim()) setConnectionStatus('connecting');
    };
    // Al conectar (o reconectar) el socket, el backend cuenta qué username
    // tiene REALMENTE conectado/intentando conectar ahora mismo (ver
    // attachSocket en tenant.js) — si el streamer todavía no tocó el campo
    // a mano esta vez (recién recargó la página, por ejemplo), adoptamos
    // ese valor en vez de dejar el campo vacío: así el efecto de más abajo
    // vuelve a mandar `set_desired_username` con el MISMO username en vez
    // de `null`, y la conexión real (que el backend nunca perdió) sigue
    // intacta — sin esto, cada F5 mataba la conexión de TikTok de verdad.
    // `isAdoptingRef`: sin esto, el panel VOLVÍA A MOSTRAR "Buscando..." /
    // "Conectando..." un rato largo en cada F5 (el efecto de sincronización
    // de más abajo siempre pasaba por su debounce de 2s + `checking` antes
    // de confirmar), dando la sensación de que se reconectaba de cero
    // aunque el backend nunca hubiera perdido nada — se refleja acá mismo
    // el estado que el backend YA confirmó, sin ese paso intermedio.
    socket.on('live_status', ({ desiredUsername, connected }) => {
      setConnectionStatus(connected ? 'connected' : desiredUsername ? 'connecting' : 'idle');
      if (desiredUsername && !hasEditedUsernameRef.current) {
        isAdoptingRef.current = true;
        setUsername(desiredUsername);
        setConnectionStatus(connected ? 'connected' : 'connecting');
      }
    });
    socket.on('live_connected', onLiveConnected);
    socket.on('live_disconnected', onLiveDisconnected);
    socket.on('live_connection_error', ({ message } = {}) => {
      setConnectionError(message || 'No se pudo conectar al LIVE.');
      setConnectionStatus('error');
    });
    // El backend confirma que el LIVE se cortó de verdad (no un bache
    // momentáneo) y ya dejó de reintentar solo (ver ensureTikTokConnection
    // en tenant.js) — libera el campo aunque algún modo haya quedado
    // "activo" sin ganador por la desconexión a mitad de partida, para
    // poder ingresar otro usuario o reintentar el mismo de forma
    // controlada, en vez de quedar bloqueado repitiendo el mismo error.
    socket.on('disconnect', () => {
      themeSync.disconnected();
      overlaySync.disconnected();
      eventSync.disconnected();
    });

    socket.on('live_stream_ended', ({ username: endedUsername } = {}) => {
      setForceUnlockUsername(true);
      setConnectionStatus('error');
      setConnectionError(`El directo de @${endedUsername || usernameRef.current} terminó. Ingresa un usuario para iniciar una nueva sesión.`);
    });

    return () => socket.off();
    // overlayMode no cambia en toda la vida de la página, y handleSessionInvalid y setAccent no usan estado viejo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket]);

  // Emite el tema del panel al backend cada vez que cambia (y una vez al
  // conectar, para sincronizar de entrada) — nunca en modo overlay, que solo
  // debe RECIBIR el tema, jamás pisarlo con el suyo propio. Debounce a
  // propósito (ver comentario de themeEmitTimeoutRef más arriba): colapsa
  // una racha de clicks/cambios en un solo envío con el valor final, en
  // vez de uno por cambio.
  useEffect(() => {
    if (overlayMode || !socket) return;
    if (themeEmitTimeoutRef.current) clearTimeout(themeEmitTimeoutRef.current);
    themeEmitTimeoutRef.current = setTimeout(() => {
      themeEmitTimeoutRef.current = null;
      // Sin el estado del servidor todavía (o sin conexión) no se manda: el
      // cambio queda aquí y se decide al recibirlo (ver settingsSync.js).
      if (!themeSync.canSend()) return;
      const payload = { style: panelThemeStyle, accent: panelThemeAccent, customColor: panelThemeCustomColor };
      socket.emit('set_theme', payload);
      themeSync.sent(payload);
      lastEmittedThemeRef.current = payload;
    }, 300);
    return () => { if (themeEmitTimeoutRef.current) clearTimeout(themeEmitTimeoutRef.current); };
  }, [socket, overlayMode, panelThemeStyle, panelThemeAccent, panelThemeCustomColor, themeSync]);

  // Mismo criterio que el efecto de arriba, para la personalización de
  // overlays: se persiste en este dispositivo y se re-emite cada vez que
  // cambia (y una vez al conectar) — nunca en modo overlay, que solo debe
  // RECIBIRLA (ver overlayCustomization arriba).
  useEffect(() => {
    saveOverlayCustomization(panelOverlayDraft);
  }, [panelOverlayDraft]);

  // Estado real de cada evento (ver eventStatus.js), para el Dashboard y la
  // barra de Eventos.
  const eventStatuses = Object.fromEntries(getAllEventStatuses(
    { king: state, zub: zubState, elim: elimState, roulette: rouletteState, versus: versusState, extensible: extensibleState, goal: goalState },
    eventSettings,
  ).map((st) => [st.id, st]));

  // Área de navegación de lo que se ve y la última pestaña usada en cada área
  // de Directo (ver goArea más abajo): volver a "Juegos" abre el último juego.
  const activeArea = areaOf(sidebarMode, eventsTab);
  const [lastTabByArea, setLastTabByArea] = useState({});
  useEffect(() => {
    const tab = sidebarMode === 'color' ? 'color' : sidebarMode === 'events' ? eventsTab : null;
    if (!tab || !activeArea) return;
    setLastTabByArea((prev) => (prev[activeArea] === tab ? prev : { ...prev, [activeArea]: tab }));
  }, [sidebarMode, eventsTab, activeArea]);

  // El último evento que se abrió en este navegador, para el "Seguir donde lo
  // dejaste" del Dashboard (dato de comodidad, no de la cuenta).
  const [lastEventTab, setLastEventTab] = useState(() => readStorage(LAST_EVENT_TAB_KEY));
  useEffect(() => {
    if (overlayMode || sidebarMode !== 'events') return;
    setLastEventTab(eventsTab);
    writeStorage(LAST_EVENT_TAB_KEY, eventsTab);
  }, [overlayMode, sidebarMode, eventsTab]);

  // Qué juego del overlay compartido (?screen=games) está en curso. Al
  // iniciarse uno, el overlay pasa a mostrarlo aunque se haya iniciado desde
  // otra pestaña o dispositivo (ver switchGamesOverlay más abajo).
  const gameInProgress = { king: state.isActive, zub: zubState.isActive, elim: elimState.isActive, roulette: rouletteState.isActive };
  const startedGameRef = useRef({});
  useEffect(() => {
    if (overlayMode || !socket) return;
    const now = { king: state.isActive, zub: zubState.isActive, elim: elimState.isActive, roulette: rouletteState.isActive };
    const started = OVERLAY_APPS.find((id) => now[id] && !startedGameRef.current[id]);
    startedGameRef.current = now;
    if (started && activeApp !== started) socket.emit('set_active_app', started);
  }, [socket, overlayMode, state.isActive, zubState.isActive, elimState.isActive, rouletteState.isActive, activeApp]);

  // Ajustes de eventos: copia en este navegador y envío al servidor con espera
  // (un deslizador o un campo de texto no manda un mensaje por cada paso).
  useEffect(() => {
    saveLocalEventSettings(eventSettingsOwner, eventSettings, eventSync.baseFor(eventSettingsOwner) || eventConfirmed);
  }, [eventSettingsOwner, eventSettings, eventSync, eventConfirmed, eventBaseTick]);
  // Solo los eventos que cambiaron (ver outgoing en eventSettingsSync.js). Lo
  // enviado sigue pendiente hasta que el servidor responde que lo aceptó: si
  // la conexión se corta antes, se vuelve a mandar al reconectar.
  useEffect(() => {
    if (overlayMode || !socket) return;
    const send = () => {
      eventEmitTimeoutRef.current = null;
      const out = eventSync.outgoing(eventSettings);
      if (!out) return;
      socket.emit('set_event_settings', out, (reply) => {
        const retry = eventRetryRef.current;
        if (!reply?.ok || !reply.accepted) {
          // El servidor lo recibió pero no lo pudo guardar: sigue pendiente (no
          // se da por guardado), se avisa y se vuelve a intentar cada vez más
          // espaciado, hasta 2 minutos.
          if (reply?.error === 'save_failed') {
            setEventSyncNotice({ kind: 'save-failed', ids: Object.keys(out) });
            if (!retry.timer) {
              retry.timer = setTimeout(() => { retry.timer = null; setEventSyncTick((n) => n + 1); }, retry.delay);
              retry.delay = Math.min(retry.delay * 2, 120000);
            }
          }
          return;
        }
        retry.delay = 5000;
        eventSync.accepted(normalizeEventSettings(reply.accepted));
        setEventBaseTick((n) => n + 1);
        setEventSyncNotice((n) => (n?.kind === 'save-failed' ? null : n));
        const migrating = migratingEventsRef.current;
        if (migrating && migrating.every((id) => reply.accepted[id])) {
          markLegacyMigrationDone();
          migratingEventsRef.current = null;
        }
      });
    };
    if (eventEmitTimeoutRef.current) clearTimeout(eventEmitTimeoutRef.current);
    eventEmitTimeoutRef.current = setTimeout(send, 400);
    // Recargar o cerrar la pestaña justo después de un cambio: se manda ya en
    // vez de esperar (y si no llega, la copia de aquí lo conserva como pendiente).
    const flush = () => {
      if (!eventEmitTimeoutRef.current) return;
      clearTimeout(eventEmitTimeoutRef.current);
      send();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      if (eventEmitTimeoutRef.current) clearTimeout(eventEmitTimeoutRef.current);
    };
  }, [socket, overlayMode, eventSettings, eventSync, eventSyncTick]);

  useEffect(() => {
    if (overlayMode || !socket) return;
    if (overlayEmitTimeoutRef.current) clearTimeout(overlayEmitTimeoutRef.current);
    overlayEmitTimeoutRef.current = setTimeout(() => {
      overlayEmitTimeoutRef.current = null;
      if (!overlaySync.canSend()) return;
      // Lo que se acaba de recibir de otra pestaña ya está en el servidor: si se
      // reenviaba, cada cambio con dos pestañas abiertas costaba dos mensajes a
      // todos los overlays y dos escrituras.
      if (sameEventSettings(panelOverlayDraft, overlayServerRef.current)) return;
      socket.emit('set_overlay_customization', panelOverlayDraft);
      overlaySync.sent(panelOverlayDraft);
      lastEmittedOverlayRef.current = panelOverlayDraft;
    }, 300);
    return () => { if (overlayEmitTimeoutRef.current) clearTimeout(overlayEmitTimeoutRef.current); };
  }, [socket, overlayMode, panelOverlayDraft, overlaySync]);

  // Tema y personalización de overlays: antes se reenviaban a ciegas en cada
  // reconexión, de cuando el servidor los tenía solo en memoria. Ahora los
  // guarda en la base y los manda al conectar; lo que haga falta reenviar
  // (un cambio hecho sin conexión) lo decide settingsSync.js al recibirlos.
  // Estado de la conexión con el servidor + detección de reinicios: cada
  // arranque del backend tiene un id distinto; si un panel que seguía abierto
  // recibe un id nuevo, el servidor se reinició y todo lo que vivía en
  // memoria (partidas, rankings, conexión con TikTok) se perdió.
  // Overlays: si el servidor se reinició (casi siempre un deploy), la fuente
  // de OBS se recarga sola para tomar el código nuevo -- si no, seguiría
  // horas con el paquete viejo y sin entender los eventos nuevos. Recargar
  // cuesta solo el index.html: los /assets/ quedan en caché.
  useEffect(() => {
    if (!overlayMode || !socket) return;
    let firstBootId = null;
    const onBoot = ({ bootId } = {}) => {
      if (!bootId) return;
      if (firstBootId && firstBootId !== bootId) window.location.reload();
      firstBootId = bootId;
    };
    socket.on('server_boot', onBoot);
    return () => socket.off('server_boot', onBoot);
  }, [socket, overlayMode]);

  useEffect(() => {
    if (overlayMode || !socket) return;
    const onConnect = () => setSocketConnected(true);
    const onDisconnect = () => setSocketConnected(false);
    const onBoot = ({ bootId } = {}) => {
      if (!bootId) return;
      if (bootIdRef.current && bootIdRef.current !== bootId) setServerRestarted(true);
      bootIdRef.current = bootId;
    };
    setSocketConnected(socket.connected);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('server_boot', onBoot);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('server_boot', onBoot);
    };
  }, [socket, overlayMode]);

  useEffect(() => {
    if (overlayMode || !socket) return;
    const resync = () => {
      // Tema y personalización de overlays ya NO se mandan aquí: el servidor
      // envía lo guardado al conectar y settingsSync.js decide (antes este
      // envío ciego era el que pisaba lo guardado desde un navegador nuevo).
      // Mismo motivo que arriba, para la conexión de TikTok: si el backend
      // se reinició (a diferencia de un simple F5 del panel, ahí sí se
      // pierde la conexión real con TikTok — un reinicio del proceso no
      // hay forma de evitarlo) mientras esta pestaña seguía abierta, el
      // socket reconecta solo pero el Tenant nuevo arranca sin
      // desiredUsername. Reafirmarlo acá lo reconecta sin que el streamer
      // tenga que volver a escribir el usuario. EXCEPTO si el backend ya
      // confirmó que ese LIVE terminó (ver socket.on('live_stream_ended')):
      // reafirmarlo acá reiniciaría el mismo reintento infinito que se
      // acaba de cortar, con solo que el socket reconecte por cualquier
      // otro motivo (ej. un bache de red del lado del navegador).
      const current = usernameRef.current.trim().replace(/^@+/, '');
      if (current && !forceUnlockRef.current) socket.emit('set_desired_username', current);
    };
    socket.on('connect', resync);
    return () => socket.off('connect', resync);
  }, [socket, overlayMode]);

  // Cadencia de ads de la licencia trial (ver TRIAL_AD_INTERVAL_MS). Si deja
  // de ser trial a mitad de un anuncio ya abierto (logout, upgrade a paga),
  // ese anuncio no se corta solo — el usuario lo cierra con su propio botón
  // "Continuar", que igual no vuelve a abrirse porque el interval ya se limpió.
  useEffect(() => {
    if (overlayMode || session?.licenseType !== 'trial') return;
    const id = setInterval(() => setTrialAdOpen(true), TRIAL_AD_INTERVAL_MS);
    return () => clearInterval(id);
  }, [overlayMode, session?.licenseType]);

  // Conectar al LIVE y cargar regalos son operaciones independientes. La
  // lista de regalos puede fallar o venir vacía aunque el usuario sí esté en
  // vivo, por lo que nunca debe bloquear la conexión (TTS tampoco la necesita).
  useEffect(() => {
    if (!socket || overlayMode) return;

    const normalizedUsername = username.trim().replace(/^@+/, '');
    if (!normalizedUsername) {
      setConnectionStatus('idle');
      setConnectionError('');
      // OJO: `username` arranca vacío en cada carga de la página, así que
      // este bloque también corre en el primer render de una sesión que en
      // realidad SÍ tiene una conexión real viva del lado del backend
      // (Tenant vive en memoria, sobrevive a un F5 aunque no a un reinicio
      // del proceso). Mandar `set_desired_username(null)` acá pisaría esa
      // conexión sin que el streamer lo haya pedido. Solo se manda de
      // verdad una vez que el streamer tocó el campo a mano (ver
      // handleSetUsername) — recién ahí un campo vacío significa
      // "desconectar", no "todavía no sabemos nada".
      if (hasEditedUsernameRef.current) {
        socket.emit('set_desired_username', null);
      }
      return;
    }

    if (isAdoptingRef.current) {
      isAdoptingRef.current = false;
      return;
    }

    setConnectionStatus('checking');

    const timeoutId = setTimeout(() => {
      // Socket.io guarda el emit incluso si todavía está terminando su propio
      // handshake. El tenant se encarga de reintentar cada 3 segundos.
      setConnectionStatus('connecting');
      setConnectionError('');
      socket.emit('set_desired_username', normalizedUsername);
    }, 2000);

    return () => clearTimeout(timeoutId);
  }, [username, socket, overlayMode]);

  const giftsList = useGiftCatalog({ session, socketConnected, overlayMode, connectionStatus, username });
  const allGifts = useMemo(() => mergeCatalog(giftsList, seenGifts), [giftsList, seenGifts]);

  // Avisos del servidor: si hay un overlay de alertas abierto, y los regalos que
  // van llegando en el directo (que la lista que bajó TikTok puede no traer):
  // se agregan a los selectores sin recargar nada.
  useEffect(() => {
    if (!socket || overlayMode) return undefined;
    const onOverlayStatus = (status) => setAlertsOverlayConnected(!!status?.connected);
    const onGiftSeen = (gift) => setSeenGifts((prev) => addSeenGift(prev, gift));
    socket.on('alerts_overlay_status', onOverlayStatus);
    socket.on('gift_seen', onGiftSeen);
    const onFeedSnapshot = (items) => setFeed(Array.isArray(items) ? items.slice(0, FEED_MAX) : []);
    const onFeedItem = (item) => setFeed((prev) => addFeedItem(prev, item));
    socket.on('feed_snapshot', onFeedSnapshot);
    socket.on('feed_item', onFeedItem);
    return () => {
      socket.off('alerts_overlay_status', onOverlayStatus);
      socket.off('gift_seen', onGiftSeen);
      socket.off('feed_snapshot', onFeedSnapshot);
      socket.off('feed_item', onFeedItem);
    };
  }, [socket, overlayMode]);


  if (overlayMode) {
    return (
      <OverlayModeView
        socket={socket} state={state} zubState={zubState} elimState={elimState} rouletteState={rouletteState} activeApp={activeApp} prize={prize}
        overlayTheme={overlayTheme} overlayCustomization={overlayCustomization} diceState={diceState}
        tapTapState={tapTapState} gifterState={gifterState} musicQueueState={musicQueueState}
        extensibleState={extensibleState} versusState={versusState} goalState={goalState} viewerCount={viewerCount}
      />
    );
  }

  const logout = () => {
    if (session) logoutSession(); // best-effort, no bloquea el logout local
    socket?.disconnect();
    clearSession();
    setSession(null);
    setSidebarMode('color');
  };

  // El username queda bloqueado mientras cualquier módulo que dependa de la
  // conexión live esté activo (todos comparten la misma conexión) — salvo
  // que el backend ya haya confirmado que el LIVE terminó de verdad
  // (`forceUnlockUsername`, ver socket.on('live_stream_ended')): eso puede
  // pasar con un modo todavía "activo" sin ganador porque la conexión se
  // cortó a mitad de partida, y bloquear el campo en ese caso solo dejaba
  // al streamer sin forma de ingresar otro usuario ni de reintentar.
  // Eliminación offstream no usa TikTok: no bloquea el usuario.
  const usernameLocked = !forceUnlockUsername && (state.isActive || zubState.isActive || (elimState.isActive && !elimState.offstream) || rouletteState.isActive || extensibleState.isActive || versusState.isActive);

  // Solo Color Says y Tema son de acceso libre; el resto necesita sesión
  // (licencia paga o prueba gratis) — sin ella se muestra el login
  // embebido con la opción de prueba gratis en el panel principal.
  const needsAccess = (modeId) => !session && !FREE_MODES.includes(modeId);

  const onLoggedIn = () => { setKickedOutMessage(''); setSession(loadSession()); };

  // Handlers del modal "Personalizar" (ver OverlayCustomizePanel.jsx,
  // abierto desde OverlayLink.jsx) — actualizan el DRAFT local, nunca
  // `overlayCustomization` directo (ese solo lo escribe el socket, ver
  // comentario en su declaración más arriba).
  const updateOverlayCustomization = (id, entry) => {
    setPanelOverlayDraft((prev) => ({ ...prev, [id]: entry }));
  };
  // Solo el aspecto (ver copyOverlayVisual): antes se copiaba el objeto
  // entero y se perdían el volumen de las Alertas y la animación del Chat.
  const applyOverlayCustomizationToAll = (id) => {
    setPanelOverlayDraft((prev) => {
      const entry = prev[id];
      return Object.fromEntries(OVERLAY_CUSTOMIZE_IDS.map((oid) => [oid, oid === id ? entry : copyOverlayVisual(entry, prev[oid])]));
    });
  };

  // Cambio de pestaña dentro de TikTokEvents: además del estado, el overlay
  // de juegos de OBS pasa a mostrar ese juego (solo si tiene overlay y hay
  // socket). Salvo que OTRO juego esté en curso: antes, con un juego en vivo,
  // bastaba con abrir otra pestaña para revisar su configuración y el overlay
  // de los espectadores cambiaba de juego a mitad de la partida. En ese caso
  // el overlay se queda donde está y cambia solo al iniciar el otro juego
  // (ver el efecto de gameInProgress más arriba).
  const switchGamesOverlay = (tabId) => {
    if (!socket || !OVERLAY_APPS.includes(tabId)) return;
    const busy = OVERLAY_APPS.find((id) => id !== tabId && gameInProgress[id]);
    if (!busy) socket.emit('set_active_app', tabId);
  };

  // Shortcut del Dashboard: ir directo a una pestaña de TikTokEvents --
  // misma lógica que ya usan los botones de la subsidebar.
  const goToEventTab = (tabId) => {
    setSidebarMode('events');
    setEventsTab(tabId);
    switchGamesOverlay(tabId);
  };

  // Navegación por áreas (ver NAV_AREAS en app/navigation.js). Las pestañas
  // de un área de Directo incluyen Color Says ('color'), que tiene su propia
  // ruta; el resto son pestañas de TikTokEvents.
  const selectAreaTab = (tabId) => {
    if (tabId === 'color') setSidebarMode('color');
    else goToEventTab(tabId);
  };
  const goArea = (areaId) => {
    const tab = areaEntryTab(areaId, lastTabByArea);
    if (tab) { selectAreaTab(tab); return; }
    const area = NAV_AREAS.find((a) => a.id === areaId);
    if (area?.mode) setSidebarMode(area.mode);
  };

  return (
    <ThemedShell className="flex flex-col tkc-app-enter tkc-shell">
    <EventSettingsContext.Provider value={eventSettingsContext}>
      <a href="#contenido-principal" className="tkc-skip-link">Saltar al contenido</a>
      {kickedOutMessage && (
        <div className="w-full bg-red-500/10 border-b border-red-500/40 text-red-700 text-[11px] font-bold text-center py-1.5 tracking-wide flex-shrink-0">
          {kickedOutMessage}
        </div>
      )}
      {serverRestarted && (
        <div role="alert" className="w-full bg-amber-500/10 border-b border-amber-500/40 text-amber-700 text-[11px] font-bold text-center py-1.5 px-3 tracking-wide flex-shrink-0 flex items-center justify-center gap-3">
          <span>El servidor se reinició. Tus partidas, rankings y cola de música se restauraron (los juegos quedan en PAUSA: revísalos y reanúdalos). Tu conexión con TikTok se restablece sola; lo ocurrido en los últimos segundos antes del reinicio puede faltar.</span>
          <button type="button" onClick={() => setServerRestarted(false)} aria-label="Cerrar aviso" className="flex-shrink-0 leading-none">✕</button>
        </div>
      )}
      {/* Recordatorio de vencimiento (ver expiry.js): lleva directo a renovar. */}
      <ExpiryBanner session={session} hidden={sidebarMode === 'membership'} onRenew={() => setSidebarMode('membership')} />
      {/* El sonido de alertas y eventos lo pone este panel: hay que avisar si el navegador aún lo bloquea.
          Sin sesión no hay socket ni nada que suene, así que no se le muestra a un visitante. */}
      <AudioUnlockBanner enabled={soundEnabled && !!session} />
    <div className="flex flex-col md:flex-row flex-1 min-h-0">
      <AppSidebar
        activeArea={activeArea} onNavigate={goArea} session={session} connectionStatus={connectionStatus}
        gameRunning={state.isActive || zubState.isActive || elimState.isActive || rouletteState.isActive}
        onEnter={() => goToEventTab('king')} onLogout={logout}
      />

      <main id="contenido-principal" tabIndex={-1} className="tkc-main-pad flex-1 min-w-0 min-h-0 flex flex-col overflow-y-auto focus:outline-none">
        {/* Cada sección (menos Eventos, que anima solo su panel para que su
            barra de pestañas no se mueva) entra con un fade corto al
            elegirla -- ver .tkc-view-enter. Va con `key` para que la
            animación se repita en cada cambio; las secciones ya se montaban
            de cero al elegirlas, así que esto no cambia nada de su estado. */}
        {sidebarMode !== 'events' && (
        <ViewEnter key={sidebarMode}>
        {/* Pedido explicito: página principal con accesos directos. Sin
            sesión igual se ve (versión reducida, ver Dashboard.jsx) -- no
            hace falta needsAccess acá porque cada shortcut ya lleva a una
            sección que sabe mostrar su propio login embebido si hace falta. */}
        {sidebarMode === 'dashboard' && (
          <Dashboard
            session={session} connectionStatus={connectionStatus} username={username}
            setUsername={handleSetUsername} connectionError={connectionError}
            usernameLocked={usernameLocked} onDisconnectTikTok={() => handleSetUsername('')}
            eventStatuses={eventStatuses} lastEventTab={lastEventTab}
            ttsEnabled={ttsEnabled} ttsLocked={needsAccess('tts')}
            onToggleTts={() => ttsRef.current?.toggleEnabled()}
            socketConnected={socketConnected} ttsEngine={ttsEngine} feed={feed}
            onResetVoice={() => ttsRef.current?.resetEngine()}
            onReconnectTikTok={() => socket?.emit('force_reconnect')}
            onGoSection={setSidebarMode}
            onGoEventTab={selectAreaTab}
          />
        )}
        {sidebarMode === 'overlay' && (
          <OverlayLink
            socket={socket} tapTapState={tapTapState} tapTapDiagnostics={tapTapDiagnostics} gifterState={gifterState} musicQueueState={musicQueueState}
            extensibleState={extensibleState} versusState={versusState} diceState={diceState}
            goalState={goalState} viewerCount={viewerCount}
            overlayCustomization={panelOverlayDraft} onCustomizeChange={updateOverlayCustomization} onApplyToAll={applyOverlayCustomizationToAll}
          />
        )}
        {/* Color Says es de acceso libre: no necesita sesión ni socket para
            jugar (la lógica es 100% local), y con sesión sincroniza el
            estado con el overlay especial de Colores. `tier` (regular/pro/
            vip/admin, ver dice_tier en la licencia) solo gatea el Modo
            Seguro (exclusivo de Admin) — es un nivel de Color Says
            independiente de session.isAdmin (que sigue siendo exclusivo del
            panel de Licencias, no algo que se compre). El WIN BONUS ya NO
            lo otorga el tier: depende de `winBonusUnlocked`
            (session.diceWinBonusUnlocked), una excepción manual que un
            admin prende por licencia puntual desde el panel de Licencias —
            Admin lo tiene siempre, sin depender de este flag (ver
            Colorsays.jsx). Sin sesión, tier es 'regular' y sin bono
            (probabilidades limpias). `isGuest` (sin sesión) es lo que gatea
            los ads dentro del propio componente — ver Colorsays.jsx. */}
        {sidebarMode === 'color' && (
          <div className="flex flex-col flex-1 min-h-0">
            <AreaHeader
              area="games" activeTab="color" onSelectTab={selectAreaTab} eventStatuses={eventStatuses}
              socketConnected={socketConnected} connectionStatus={connectionStatus} ttsEnabled={ttsEnabled} ttsEngine={ttsEngine}
            />
            <ColorSays tier={session?.diceTier || 'regular'} winBonusUnlocked={!!session?.diceWinBonusUnlocked} socket={socket} isGuest={!session} />
          </div>
        )}
        {sidebarMode === 'downloader' && (
          needsAccess('downloader') ? (
            <Login embedded onLoggedIn={onLoggedIn} onWantsMembership={() => setSidebarMode('membership')} notice="Necesitas una licencia o una prueba gratis para usar el Downloader." />
          ) : (
            <Downloader />
          )
        )}
        {/* Pública: el backend decide qué ve quien no tiene licencia. */}
        {sidebarMode === 'radar' && <Radar session={session} onEnter={() => goToEventTab('king')} onGoMembership={() => setSidebarMode('membership')} />}
        {sidebarMode === 'theme' && <ThemeSwitcher />}
        {/* A diferencia de king/zub/elim/tts, Membership NO pide sesión para
            verse: los planes y precios son públicos, y recién pide un alias
            al momento de pagar (ver Membership.jsx/ensureSession) — así
            alguien sin cuenta también puede llegar a comprar directo. */}
        {sidebarMode === 'membership' && (
          <Membership session={session} onSessionUpdate={setSession} onNavigate={setSidebarMode} />
        )}
        {sidebarMode === 'legal' && <LegalNotice onNavigate={setSidebarMode} />}
        {sidebarMode === 'privacy' && <PrivacyNotice onNavigate={setSidebarMode} />}
        {sidebarMode === 'cookies' && <CookiesNotice onNavigate={setSidebarMode} />}
        {sidebarMode === 'notfound' && <NotFoundPage onNavigate={setSidebarMode} />}
        {sidebarMode === 'licenses' && session?.isAdmin && <LicenseManager onSessionInvalid={handleSessionInvalid} />}
        {sidebarMode === 'system' && session?.isAdmin && <AdminSystem onSessionInvalid={handleSessionInvalid} />}
        </ViewEnter>
        )}

        {sidebarMode === 'events' && (
          <EventsSection
            eventsTab={eventsTab} onSelectTab={selectAreaTab} eventStatuses={eventStatuses} socketConnected={socketConnected} connectionStatus={connectionStatus}
            ttsEnabled={ttsEnabled} ttsEngine={ttsEngine} needsAccess={needsAccess} onLoggedIn={onLoggedIn} onGoMembership={() => setSidebarMode('membership')}
            socket={socket} username={username} giftsList={allGifts} prize={prize} activeApp={activeApp}
            overlayTheme={overlayTheme} overlayCustomization={overlayCustomization}
            state={state} zubState={zubState} elimState={elimState} rouletteState={rouletteState} extensibleState={extensibleState} versusState={versusState} goalState={goalState}
            musicQueueState={musicQueueState} musicSettingsState={musicSettingsState}
            spotifyOAuthResult={spotifyOAuthResult} onOAuthResultConsumed={consumeSpotifyOAuthResult}
            panelOverlayDraft={panelOverlayDraft} onCustomizeChange={updateOverlayCustomization} onApplyToAll={applyOverlayCustomizationToAll}
            soundEnabled={soundEnabled} onSoundEnabledChange={setSoundEnabled} alertsOverlayConnected={alertsOverlayConnected}
            monitorSink={monitorSink} onMonitorSinkChange={setMonitorSink} viewerCount={viewerCount}
          />
        )}
        {/* Permanece montado siempre (no solo dentro de "events") para que la
            lectura activa no se interrumpa si el streamer se va a otra
            sección mientras TTS sigue leyendo el chat en voz alta. */}
        {/* La música de !play suena en el panel, como el resto del sonido
            (ver MusicPlayer.jsx): montado siempre, en cualquier sección. */}
        <MusicPlayer socket={socket} state={musicQueueState} enabled={soundEnabled && !!session} sinkId={monitorSink.id} />
        <TtsChat ref={ttsRef} socket={socket} connectionStatus={connectionStatus} visible={sidebarMode === 'events' && eventsTab === 'tts' && !needsAccess('tts')} onEnabledChange={setTtsEnabled} onEngineStatusChange={setTtsEngine} />

        {/* Pedido explicito: el streamer no escuchaba sus propias alertas de
            sonido (solo llegaban a los espectadores por OBS) -- esto suena
            en SU navegador sin importar en qué pestaña del panel esté, no
            solo en la de Alertas. El visual lo sigue viendo en OBS (ahí
            tiene pegada esa URL aparte). SIEMPRE montado (antes era
            `{soundEnabled && (...)}`): desmontarlo tira la cola entera (ver
            el comentario en AlertSoundListener) y perdía alertas ya
            encoladas cada vez que se apagaba el sonido un momento -- ahora
            solo se le pasa `muted` y la cola sigue viva. */}
        <AlertSoundListener socket={socket} customize={overlayCustomization.alerts} sinkId={monitorSink.id} muted={!soundEnabled} />

      </main>
    </div>

    {/* Envuelto en un div: .themed-app fuerza
        position: relative en sus hijos directos y anularía el fixed del aviso
        (quedaba en el flujo y movía la página: lo detectó la auditoría de CLS). */}
    <div><CookieBanner onNavigate={setSidebarMode} /></div>
    <InterstitialAd open={trialAdOpen} onDone={() => setTrialAdOpen(false)} title="Gracias por probar BenjaApis" />
    {/* Destino de las ventanas emergentes que se montan con un portal (ver
        OverlayCustomizePanel.jsx): va al final, dentro del tema (hereda sus
        colores) y después del aviso de cookies. Como
        .themed-app pone z-index: 1 a cada hijo directo, el que va más abajo
        en el documento queda encima: antes un botón flotante tapaba el
        "Listo" de Personalizar en el celular. */}
    <div id="tkc-modal-root" />
    </EventSettingsContext.Provider>
    </ThemedShell>
  );
}
