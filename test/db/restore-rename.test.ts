/**
 * Apartar una base dañada cuando falla el renombrado de su archivo principal
 * (src/db/restore.ts). El fallo se simula sobre `renameSync`; lo demás es real:
 * SQLite, el -wal que deja un proceso muerto y la página pisada.
 *
 * Va en su propio archivo porque `vi.mock` vale para todo el archivo.
 */
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checksumPathOf, fileStamp, sha256File } from "../../src/db/backup.js";
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { restoreBackup } from "../../src/db/restore.js";
import { expectDbError } from "../helpers/expect.js";
import { FIXTURE_FILE } from "../helpers/fixture.js";
import { startHolder } from "../helpers/process.js";
import { tmpDir } from "../helpers/tmp.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

/** Hora fija para el nombre `.damaged-<fecha>`. */
const T0 = 1_796_126_400_000;

it("si falla el renombrado del archivo principal, lo demás vuelve a su sitio y el -wal no se pierde: si SQLite ya lo había borrado, su copia se queda apartada y el error dice dónde", async () => {
  const dir = tmpDir();
  const snapshot = join(dir, basename(FIXTURE_FILE));
  fs.copyFileSync(FIXTURE_FILE, snapshot);
  fs.copyFileSync(checksumPathOf(FIXTURE_FILE), checksumPathOf(snapshot));

  // Una base del relayer con filas. Otro proceso confirma 5 más y muere sin
  // cerrar (quedan en el -wal), y se pisa una página de datos a media base: la
  // cabecera sigue diciendo que es del relayer.
  const dest = join(dir, "viva", "relayer.db");
  const live = openDatabase(dest);
  migrate(live);
  const insert = live.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('relleno', ?, 0, 1, 1)");
  for (let i = 0; i < 400; i += 1) insert.run([`clave-${String(i).padStart(4, "0")}-${"x".repeat(60)}`]);
  live.close();
  const holder = await startHolder(dest, 5);
  await holder.kill();
  const bytes = fs.readFileSync(dest);
  const pageSize = bytes.readUInt16BE(16);
  const middle = pageSize * Math.floor(bytes.length / pageSize / 2);
  fs.writeFileSync(dest, bytes.fill(0xff, middle, middle + pageSize));
  const wal = sha256File(`${dest}-wal`);
  const shm = sha256File(`${dest}-shm`);

  const aside = `${dest}.damaged-${fileStamp(T0)}`;
  const { renameSync: realRename } = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (basename(String(to)) === basename(aside)) throw Object.assign(new Error("EPERM simulado"), { code: "EPERM" });
    realRename(from, to);
  });
  onTestFinished(() => {
    vi.mocked(fs.renameSync).mockImplementation(realRename);
  });

  const e = expectDbError(() => restoreBackup(snapshot, dest, { now: () => T0 }), "RESTORE_FAILED");
  expect(e.message).toContain("EPERM simulado");
  expect(e.message).toContain("no se sustituyó");

  // El -shm vuelve a su sitio, y no queda ningún temporal.
  const files = fs.readdirSync(dirname(dest)).sort();
  expect(sha256File(`${dest}-shm`)).toBe(shm);
  // El -wal no se pierde: hay exactamente un archivo con sus bytes.
  const withWal = files.filter((f) => f.endsWith("-wal") && sha256File(join(dirname(dest), f)) === wal);
  expect(withWal).toHaveLength(1);
  if (withWal[0] === basename(`${dest}-wal`)) {
    // SQLite no lo borró: volvió a su sitio con lo demás.
    expect(files).toEqual(["relayer.db", "relayer.db-shm", "relayer.db-wal"]);
  } else {
    // SQLite lo borró al cerrar la conexión que intentó leer la base: la copia
    // que se sacó antes de abrirla queda apartada, y el error dice dónde.
    expect(withWal[0]).toBe(`${basename(aside)}-wal`);
    expect(files).toEqual(["relayer.db", "relayer.db-shm", `${basename(aside)}-wal`]);
    expect(e.message).toContain(`${aside}-wal`);
  }
});
