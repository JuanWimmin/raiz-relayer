# Cadenas de atestación de teléfonos reales

Copias sin cambios de `testdata/` de [android/keyattestation](https://github.com/android/keyattestation/tree/a933713dc758d7f2d224fe78a9fa77b113bae587/testdata),
el verificador de Google, en el commit `a933713dc758d7f2d224fe78a9fa77b113bae587`. Copyright 2024 Google LLC,
[licencia Apache 2.0](../../../../LICENSE).

Cada `.pem` es una cadena que dio un teléfono, y el `.json` del mismo nombre, lo que lee en ella el
verificador de Google. [`google.test.ts`](../../../attest/google.test.ts) comprueba que el de aquí lee lo mismo.
