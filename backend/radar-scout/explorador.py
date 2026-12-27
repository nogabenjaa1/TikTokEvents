"""Explorador del radar: avisa qué huevos hay en el servidor donde estás jugando.

No toca Roblox: lee el registro que el propio juego escribe en el disco (de ahí
sale el id del servidor) y el texto que se ve en su ventana (OCR).
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

CADA_SEGUNDOS = 2.5
LATIDO_SEGUNDOS = 20
REPETIR_SEGUNDOS = 15  # cada cuánto se vuelve a avisar de un huevo que sigue ahí

# ── En qué servidor estás ───────────────────────────────────
RE_ENTRA = re.compile(r"! Joining game '([0-9a-fA-F-]{36})' place (\d+) at ")
RE_ORIGEN = re.compile(r"Report game_join_loadtime:.*referral_page:([^,\s]+)")
SALIDAS = ("Time to disconnect replication data:", "leaveUGCGameInternal")
RE_PRIVADO = re.compile(r"PrivateGame|ReservedServer", re.I)


class Registro:
    """Sigue el registro más nuevo de Roblox y recuerda el servidor actual."""

    def __init__(self, carpeta):
        self.carpeta = Path(carpeta)
        self.archivo = None
        self.posicion = 0
        self.resto = b""
        self._salir()

    def _salir(self):
        self.servidor = None
        self.juego = None
        self.privado = False

    def linea(self, texto):
        entra = RE_ENTRA.search(texto)
        if entra:
            self.servidor, self.juego, self.privado = entra.group(1).lower(), entra.group(2), False
            return
        origen = RE_ORIGEN.search(texto)
        if origen and RE_PRIVADO.search(origen.group(1)):
            self.privado = True
        elif any(s in texto for s in SALIDAS):
            self._salir()

    def actualizar(self):
        try:
            archivos = [p for p in self.carpeta.glob("*.log") if "player" in p.name.lower()]
            nuevo = max(archivos, key=lambda p: p.stat().st_mtime, default=None)
            if nuevo is None:
                return
            if nuevo != self.archivo:
                self.archivo, self.posicion, self.resto = nuevo, 0, b""
                self._salir()
            with open(nuevo, "rb") as f:
                f.seek(self.posicion)
                datos = f.read()
                self.posicion = f.tell()
        except OSError:
            return  # Roblox lo está rotando: se reintenta en la próxima vuelta
        # La última línea puede estar a medio escribir: se guarda para después.
        *lineas, self.resto = (self.resto + datos).split(b"\n")
        for linea in lineas:
            self.linea(linea.decode("utf-8", "replace"))


# ── Qué huevos se ven ───────────────────────────────────────
ESCALAS = {"": 1, "K": 1e3, "M": 1e6, "B": 1e9, "T": 1e12, "QA": 1e15, "QI": 1e18}
# El OCR confunde a veces "/s" con "/5" o "/S", y la coma con el punto.
RE_INGRESO = re.compile(r"\$?\s*(\d[\d.,]*)\s*(QA|QI|[KMBT])?\s*/\s*[S5](?:EC)?(?![A-Z0-9])", re.I)
RAREZAS = {
    "common": "common", "comun": "common", "uncommon": "uncommon", "poco comun": "uncommon",
    "rare": "rare", "raro": "rare", "epic": "epic", "epico": "epic", "legendary": "legendary", "legendario": "legendary",
    "mythic": "mythic", "mitico": "mythic", "cosmic": "cosmic", "cosmico": "cosmic", "secret": "secret", "secreto": "secret",
    "divine": "divine", "divino": "divine", "eternal": "eternal", "eterno": "eternal",
}
RE_RAREZA = re.compile(r"\b(" + "|".join(sorted(RAREZAS, key=len, reverse=True)) + r")\b", re.I)
RE_HUEVO = re.compile(r"\b(eggs?|huevos?)\b", re.I)


def sin_acentos(texto):
    return texto.translate(str.maketrans("áéíóúüÁÉÍÓÚÜ", "aeiouuAEIOUU"))


def leer_ingreso(texto):
    """'$35.5B/s' -> 35500000000.0; None si no es un ingreso."""
    m = RE_INGRESO.search(texto)
    if not m:
        return None
    numero, escala = m.group(1).rstrip(".,"), (m.group(2) or "").upper()
    if re.fullmatch(r"\d{1,3}([.,]\d{3})+", numero) and not escala:
        numero = re.sub(r"[.,]", "", numero)  # 1,250/s
    else:
        numero = numero.replace(",", ".")
    try:
        valor = float(numero) * ESCALAS[escala]
    except ValueError:
        return None
    return valor if valor > 0 else None


def buscar_huevos(textos, exigir_huevo=True):
    """textos: [(texto, x1, y1, x2, y2)]. Devuelve (huevos, descartes).

    El cartel de un huevo son varias líneas centradas una sobre otra (nombre,
    rareza, ingreso). Se parte de cada ingreso y se juntan las líneas vecinas.
    """
    textos = [(sin_acentos(t[0]).strip(), *t[1:]) for t in textos]
    ingresos = [i for i, t in enumerate(textos) if leer_ingreso(t[0]) is not None]
    centro = lambda t: ((t[1] + t[3]) / 2, (t[2] + t[4]) / 2)

    # Cada línea va con el ingreso más cercano, así dos carteles juntos no se mezclan.
    grupos = {i: [textos[i]] for i in ingresos}
    for j, t in enumerate(textos):
        if j in grupos:
            continue
        x, y = centro(t)
        mejor = None
        for i in ingresos:
            base = textos[i]
            alto = max(base[4] - base[2], t[4] - t[2])
            bx, by = centro(base)
            dx, dy = abs(x - bx), abs(y - by)
            if dy <= alto * 4.5 and dx <= max(base[3] - base[1], t[3] - t[1]) * 0.6 and (mejor is None or dy + dx < mejor[0]):
                mejor = (dy + dx, i)
        if mejor:
            grupos[mejor[1]].append(t)

    huevos, descartes = {}, []
    for i, grupo in grupos.items():
        grupo.sort(key=lambda t: t[2])
        junto = " | ".join(t[0] for t in grupo)
        if exigir_huevo and not RE_HUEVO.search(junto):
            descartes.append((junto, "no dice Egg/Huevo"))
            continue
        rareza = RE_RAREZA.search(junto)
        candidatos = []
        for t in grupo:
            limpio = RE_INGRESO.sub(" ", t[0])
            # Una línea que solo es la rareza no es el nombre; en "Rare Owl Egg" se quita.
            limpio = RE_RAREZA.sub(" ", limpio, count=1)
            limpio = re.sub(r"[^A-Za-zÑñ0-9' .-]", " ", limpio)
            limpio = re.sub(r"\s+", " ", limpio).strip(" .-'")
            if len(re.findall(r"[A-Za-zÑñ]", limpio)) >= 3:
                candidatos.append(limpio)
        nombre = next((c for c in candidatos if RE_HUEVO.search(c)), candidatos[0] if candidatos else None)
        if not nombre:
            descartes.append((junto, "sin nombre legible"))
            continue
        valor = leer_ingreso(textos[i][0])
        huevos[(nombre.lower(), valor)] = {
            "name": nombre[:40], "value": valor, "rarity": RAREZAS[rareza.group(1).lower()] if rareza else None,
        }
    return list(huevos.values()), descartes


class Lector:
    def __init__(self):
        import logging
        from rapidocr import RapidOCR
        logging.getLogger("RapidOCR").setLevel(logging.ERROR)
        # Dos hilos: que leer la pantalla no le quite fluidez al juego.
        self.motor = RapidOCR(params={
            "Global.log_level": "error", "Global.use_cls": False,
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        })

    def leer(self, imagen):
        r = self.motor(imagen)
        if r.boxes is None:
            return []
        return [
            (texto, min(p[0] for p in caja), min(p[1] for p in caja), max(p[0] for p in caja), max(p[1] for p in caja))
            for texto, caja in zip(r.txts, r.boxes)
        ]


# ── Ventana de Roblox (Windows) ─────────────────────────────
def ventana_roblox():
    """Zona visible de la ventana de Roblox, o None si no está al frente."""
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    u.GetForegroundWindow.restype = wintypes.HWND
    hwnd = wintypes.HWND(u.GetForegroundWindow())
    titulo = ctypes.create_unicode_buffer(64)
    u.GetWindowTextW(hwnd, titulo, 64)
    clase = ctypes.create_unicode_buffer(64)
    u.GetClassNameW(hwnd, clase, 64)
    # La clase distingue el juego de una pestaña del navegador llamada "Roblox".
    if titulo.value != "Roblox" or clase.value != "WINDOWSCLIENT":
        return None
    r, p = wintypes.RECT(), wintypes.POINT(0, 0)
    u.GetClientRect(hwnd, ctypes.byref(r))
    u.ClientToScreen(hwnd, ctypes.byref(p))
    if r.right < 200 or r.bottom < 200:
        return None
    return {"left": p.x, "top": p.y, "width": r.right, "height": r.bottom}


# ── Envío ───────────────────────────────────────────────────
class LicenciaInvalida(Exception):
    pass


def enviar(config, servidor, juego, huevos):
    cuerpo = json.dumps({"jobId": servidor, "placeId": juego, "eggs": huevos[:40]}).encode()
    pedido = urllib.request.Request(config["servidor"] + "/api/radar/report", data=cuerpo, method="POST", headers={
        "Content-Type": "application/json", "Authorization": "Bearer " + config["token"], "User-Agent": "explorador-radar/1",
    })
    try:
        with urllib.request.urlopen(pedido, timeout=10):
            return True
    except urllib.error.HTTPError as e:
        try:
            mensaje = json.loads(e.read()).get("error") or ""
        except ValueError:
            mensaje = ""
        if e.code == 401:
            raise LicenciaInvalida(mensaje) from None
        print(f"  El radar no aceptó el aviso ({e.code}). {mensaje}")
    except OSError as e:
        print(f"  Sin conexión con el radar: {e}")
    return False


def describir(huevo):
    valor = huevo["value"]
    for sufijo, escala in reversed(ESCALAS.items()):
        if valor >= escala:
            return f"{huevo['name']} (${valor / escala:.4g}{sufijo}/s)"
    return huevo["name"]


def mostrar_diagnostico(textos, huevos, descartes):
    print("Texto leído:", [t[0] for t in textos])
    print("Huevos:", [describir(h) for h in huevos])
    for texto, motivo in descartes:
        print(f"Descartado ({motivo}): {texto}")


def explorar(config, diagnostico):
    import ctypes
    import numpy
    import mss
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # coordenadas reales con la pantalla escalada
    except (AttributeError, OSError):
        pass
    registro = Registro(Path(os.environ["LOCALAPPDATA"]) / "Roblox" / "logs")
    print("Cargando el lector de pantalla...")
    lector = Lector()
    exigir = config.get("exigir_palabra_huevo", True)
    estado, enviados, ultimo_envio, servidor = None, {}, 0.0, None

    def avisar(texto):
        nonlocal estado
        if texto != estado:
            print(time.strftime("[%H:%M:%S] ") + texto)
            estado = texto

    with mss.mss() as pantalla:
        while True:
            inicio = time.monotonic()
            registro.actualizar()
            if registro.servidor != servidor:
                servidor, enviados, ultimo_envio = registro.servidor, {}, 0.0
            if not servidor:
                avisar("Esperando a que entres al juego.")
            elif registro.juego not in config["juegos"]:
                avisar("Estás en otro juego: no se envía nada.")
            elif registro.privado:
                avisar("Estás en un servidor privado: no se envía nada.")
            else:
                zona = ventana_roblox()
                huevos = []
                if zona:
                    avisar("Explorando tu servidor.")
                    textos = lector.leer(numpy.asarray(pantalla.grab(zona))[:, :, :3])
                    huevos, descartes = buscar_huevos(textos, exigir)
                    if diagnostico:
                        mostrar_diagnostico(textos, huevos, descartes)
                else:
                    avisar("Roblox no está al frente: en pausa.")
                ahora = time.monotonic()
                clave = lambda h: (h["name"].lower(), h["value"])
                nuevos = [h for h in huevos if ahora - enviados.get(clave(h), -1e9) > REPETIR_SEGUNDOS]
                if nuevos or ahora - ultimo_envio > LATIDO_SEGUNDOS:
                    ultimo_envio = ahora  # también si falla: no insistir sin pausa
                    if enviar(config, servidor, registro.juego, nuevos):
                        for h in nuevos:
                            if clave(h) not in enviados:
                                print("  Huevo enviado: " + describir(h))
                            enviados[clave(h)] = ahora
            time.sleep(max(0.5, CADA_SEGUNDOS - (time.monotonic() - inicio)))


def main():
    p = argparse.ArgumentParser(description="Explorador del radar de huevos")
    p.add_argument("--diagnostico", action="store_true", help="muestra todo lo que lee y lo que descarta")
    p.add_argument("--imagen", help="prueba con una captura guardada, sin enviar nada")
    args = p.parse_args()
    if args.imagen:
        lector = Lector()
        textos = lector.leer(args.imagen)
        mostrar_diagnostico(textos, *buscar_huevos(textos))
        return 0
    if sys.platform != "win32":
        print("El explorador funciona en Windows.")
        return 1
    try:
        config = json.loads((Path(__file__).parent / "config.json").read_text(encoding="utf-8"))
        config["servidor"], config["token"], config["juegos"]
    except (OSError, ValueError, KeyError):
        print("Falta config.json o está dañado. Descarga de nuevo el explorador desde el radar.")
        return 1
    try:
        explorar(config, args.diagnostico)
    except LicenciaInvalida as e:
        print(e)
        return 1
    except KeyboardInterrupt:
        print("Explorador cerrado.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
