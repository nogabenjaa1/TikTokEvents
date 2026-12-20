import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { SECTION_PATHS, EVENT_TAB_PATHS, sectionFromPath, sectionTitle, sectionDescription } from './navigation';
import { trackPageview } from '../analytics';

// Mantiene sincronizados la sección/pestaña del panel y la barra de direcciones (más el título de la pestaña del
// navegador). `sidebarMode`/`eventsTab` siguen siendo el estado de siempre en App.jsx; esto solo habla con el router.
export default function useSectionRouting({ overlayMode, sidebarMode, setSidebarMode, eventsTab, setEventsTab }) {
  const location = useLocation();
  const navigate = useNavigate();

  // ── URLs reales para cada sección (pedido explícito) ──
  // sidebarMode/eventsTab siguen siendo el estado de siempre (todo el
  // render de más abajo sigue leyendo esas dos variables tal cual, sin
  // tocar ningún `setSidebarMode(...)`/`setEventsTab(...)` existente) --
  // estos dos efectos son los ÚNICOS que hablan con el router, en las dos
  // direcciones:
  //  1) estado -> URL: cada vez que cambian, empuja el pathname
  //     correspondiente (si no es ya ese) para que la barra de direcciones
  //     siempre refleje dónde está el streamer.
  //  2) URL -> estado: si el pathname cambia por afuera (atrás/adelante del
  //     navegador, un enlace externo), corrige sidebarMode/eventsTab para
  //     que coincidan.
  // Nunca se pisan en bucle: si ya coinciden, cada lado no hace nada (React
  // ya evita el re-render si el estado nuevo es idéntico al viejo). Se
  // corta temprano en modo overlay -- esa URL (?overlay=true&screen=...) es
  // la que ya está pegada en OBS de streamers reales, no se toca para nada.
  useEffect(() => {
    // La página 404 deja la dirección tal cual (la ruta que no existe).
    if (overlayMode || sidebarMode === 'notfound') return;
    const targetPath = sidebarMode === 'events'
      ? `/${SECTION_PATHS.events}/${EVENT_TAB_PATHS[eventsTab] || EVENT_TAB_PATHS.king}`
      : `/${SECTION_PATHS[sidebarMode] || SECTION_PATHS.dashboard}`;
    if (location.pathname !== targetPath) navigate(targetPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayMode, sidebarMode, eventsTab]);

  useEffect(() => {
    if (overlayMode) return;
    const { section, tab } = sectionFromPath(location.pathname);
    setSidebarMode(section);
    if (section === 'events' && tab) setEventsTab(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayMode, location.pathname]);

  // La subnavegación de eventos se desplaza en pantallas angostas: al
  // cambiar de pestaña (o llegar por un enlace directo) la activa se centra
  // para que nunca quede escondida fuera de la vista.
  useEffect(() => {
    if (overlayMode || sidebarMode !== 'events') return;
    document.querySelector('[data-events-tab-active="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }, [overlayMode, sidebarMode, eventsTab]);

  // Analítica propia (sin cookies): una visita por página abierta. Solo
  // rutas reales; las que no existen las descarta el servidor.
  useEffect(() => {
    if (overlayMode) return;
    trackPageview(location.pathname);
  }, [overlayMode, location.pathname]);

  // Título de la pestaña del navegador (pedido explícito: que siempre sea
  // visible en qué sección está, no un "TikTokEvents" fijo sin importar
  // dónde navegue).
  useEffect(() => {
    if (overlayMode) return;
    document.title = sectionTitle(sidebarMode, eventsTab);
    // Descripción y enlace canónico de cada página (buscadores y vista previa
    // al compartir). index.html trae los de la portada para quien no corre JS.
    document.querySelector('meta[name="description"]')?.setAttribute('content', sectionDescription(sidebarMode));
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical && sidebarMode !== 'notfound') canonical.setAttribute('href', `${window.location.origin}${window.location.pathname}`);
  }, [overlayMode, sidebarMode, eventsTab]);
}
