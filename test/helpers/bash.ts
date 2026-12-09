import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * El bash con el que los tests corren guiones de verdad: en Linux y macOS, el
 * del sistema; en Windows, el de Git. `null` si no lo hay: los tests que lo
 * necesitan se saltan (en CI, que es Linux, siempre está).
 */
export const bash: string | null = findBash();

function findBash(): string | null {
  if (process.platform !== "win32") return "bash";
  try {
    // …/Git/mingw64/libexec/git-core → …/Git/bin/bash.exe
    const candidate = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "..", "..", "..", "bin", "bash.exe");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}
