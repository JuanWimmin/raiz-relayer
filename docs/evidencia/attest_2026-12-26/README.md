# Las llaves de los teléfonos de prueba, verificadas

Salida de [`raiz-relayer attest verify`](../../attestation.md) para una llave de un solo uso de cada teléfono, con la lista de revocación que publicaba Google en ese momento.

| Teléfono | Android | KeyMint | Nivel | Paquete | Salida |
|---|---|---|---|---|---|
| motorola moto g04 | 14 | 200 | **B** | [`moto-g04.bundle`](moto-g04.bundle) | [`moto-g04.json`](moto-g04.json) |
| Samsung Galaxy Tab S10 FE | 16 | 300 | **B** | [`samsung-tab-s10-fe.bundle`](samsung-tab-s10-fe.bundle) | [`samsung-tab-s10-fe.json`](samsung-tab-s10-fe.json) |
| OPPO CPH2759 | 16 | 200 | **A** | [`oppo-cph2759.bundle`](oppo-cph2759.bundle) | [`oppo-cph2759.json`](oppo-cph2759.json) |

Las llaves las creó el 26 de diciembre de 2026 una app de ensayo, `com.raiz.sondeo`, y no RAÍZ. Por eso hay que nombrarla con `--app`, y el reto es uno fijo y no el de un bolsillo.

## Repetirlo

Los certificados vencen entre el 1 y el 6 de enero de 2027. Después hay que dar la fecha con `--at`:

```bash
npm run cli -- attest verify docs/evidencia/attest_2026-12-26/moto-g04.bundle \
  --challenge c4b9531e67444e89ff6c8e8cbd10cee993ca9fc4f7c3ecf8fb8320882e1079ca \
  --app com.raiz.sondeo:5f86cdccf5b1b5436cb943c4431650c7d183943ae76ce30013e2e364268ba36a \
  --at 2026-12-27T03:21:23Z
```

El reto es el mismo en los tres. La salida cambia en `live` (`false`, porque se repite), en `date` y en `revocationList`, que será la lista de ese día.
