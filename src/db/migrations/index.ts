/**
 * Lista ordenada de migraciones. Solo hacia adelante: no hay "down".
 *
 * Para añadir una: crear `NNNN_nombre.ts` con la versión siguiente y sumarla al
 * final de esta lista. Nunca se edita ni se reordena una que ya salió en un tag.
 */
import type { Migration } from "../migrate.js";
import { migration0001 } from "./0001_core.js";
import { migration0002 } from "./0002_invites.js";
import { migration0003 } from "./0003_events.js";
import { migration0004 } from "./0004_pockets.js";

export const MIGRATIONS: readonly Migration[] = [migration0001, migration0002, migration0003, migration0004];
