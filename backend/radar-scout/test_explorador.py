import tempfile
import unittest
from pathlib import Path

from explorador import Registro, buscar_huevos, leer_ingreso

SERVIDOR = "0f4c1a52-7d0e-4b56-9a51-3f1de2a7c001"
ENTRA = f"2026-12-27T00:00:00Z,1.0,1a,6 [FLog::Output] ! Joining game '{SERVIDOR}' place 107778070777162 at 10.0.0.1\r\n"


class Ingreso(unittest.TestCase):
    def test_formatos(self):
        for texto, valor in [("$35.5B/s", 35.5e9), ("$ 1.2T / s", 1.2e12), ("$1,250/s", 1250), ("3,6K/S", 3600), ("$35/s", 35), ("$2Qa/sec", 2e15)]:
            self.assertAlmostEqual(leer_ingreso(texto), valor, msg=texto)
        for texto in ["$12.4M", "10/20", "hola", "$0/s"]:
            self.assertIsNone(leer_ingreso(texto), texto)


class Carteles(unittest.TestCase):
    def test_dos_carteles_juntos_no_se_mezclan(self):
        huevos, _ = buscar_huevos([
            ("Void Dragon Egg", 100, 100, 300, 130), ("Eternal", 160, 140, 240, 170), ("$35.5B/s", 150, 180, 250, 210),
            ("Kitsune Egg", 340, 100, 500, 130), ("Divine", 390, 140, 450, 170), ("$1.2T/s", 380, 180, 460, 210),
        ])
        self.assertEqual({(h["name"], h["value"], h["rarity"]) for h in huevos},
                         {("Void Dragon Egg", 35.5e9, "eternal"), ("Kitsune Egg", 1.2e12, "divine")})

    def test_en_espanol_y_en_una_linea(self):
        huevos, _ = buscar_huevos([("Huevo de Dragón", 0, 0, 200, 30), ("Cósmico $12M/s", 0, 35, 200, 65)])
        self.assertEqual(huevos, [{"name": "Huevo de Dragon", "value": 12e6, "rarity": "cosmic"}])

    def test_mascota_y_dinero_propio_se_descartan(self):
        huevos, descartes = buscar_huevos([("Snake", 0, 0, 80, 30), ("$3.6K/s", 0, 35, 80, 65), ("$12.4M", 0, 900, 90, 930)])
        self.assertEqual(huevos, [])
        self.assertEqual(len(descartes), 1)


class Servidor(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.log = Path(self.dir.name) / "0.700_x_Player_ABC_last.log"
        self.registro = Registro(self.dir.name)

    def escribir(self, texto):
        with open(self.log, "ab") as f:
            f.write(texto.encode())
        self.registro.actualizar()

    def test_entrar_y_salir(self):
        self.registro.actualizar()  # sin registros todavía
        self.escribir(ENTRA[:60])
        self.assertIsNone(self.registro.servidor, "línea a medio escribir")
        self.escribir(ENTRA[60:])
        self.assertEqual((self.registro.servidor, self.registro.juego), (SERVIDOR, "107778070777162"))
        self.escribir("x [FLog::Network] Time to disconnect replication data: 1\n")
        self.assertIsNone(self.registro.servidor)

    def test_servidor_privado(self):
        self.escribir(ENTRA + "[FLog::GameJoinLoadTime] Report game_join_loadtime: placeid:1, referral_page:RequestPrivateGame, universeid:2, userid:3\n")
        self.assertTrue(self.registro.privado)
        self.escribir(ENTRA)
        self.assertFalse(self.registro.privado, "el siguiente servidor empieza de cero")


if __name__ == "__main__":
    unittest.main()
