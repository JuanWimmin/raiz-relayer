# Cómo contribuir

Gracias por el interés. Este documento resume lo que hace falta para que un cambio entre.

## Requisitos

- Node 24 (la versión exacta está en `.nvmrc`; `package.json` rechaza otras líneas mayores).
- npm, que viene con Node.

```bash
npm ci
npm run typecheck
npm test
```

Los tests unitarios usan un RPC falso y no tocan la red. La sonda (`npm run sonda`) sí lee testnet y no necesita secretos.

## Reglas

1. **Un PR por cambio**, contra `main`, que se fusiona con squash. Nadie empuja directo a `main`.
2. **Primero el test de la afirmación nueva, después el código.** La suite completa en verde antes de pedir revisión.
3. **CI es la fuente de verdad.** Lo que toque testnet con secretos corre en GitHub Actions, no en el equipo de nadie.
4. **Ningún secreto** en el repositorio, en los logs ni en los fixtures. Las claves de ejemplo son claves de prueba marcadas como tales.
5. **Cero dependencias nuevas de producción** sin justificarlas por escrito en el PR.
6. **Español** en comentarios y documentación; identificadores en inglés.
7. **Lo que no se pudo comprobar, se dice** en el PR, en una sección "Lo que no se probó".

## Versiones fijadas

- La imagen base del `Dockerfile` va fijada por digest y las acciones de GitHub por SHA de commit. Dependabot propone las actualizaciones.
- Si sube la versión de Node de la imagen, sube también `.nvmrc` en el mismo PR.

## Seguridad

Las vulnerabilidades no se reportan en issues ni en PR públicos: ver [`SECURITY.md`](SECURITY.md).

## Licencia de los aportes

El proyecto se distribuye bajo la [Licencia Apache 2.0](LICENSE). Al enviar un aporte aceptas que se publique bajo esa misma licencia, como dice su sección 5.
