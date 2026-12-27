/**
 * Un texto de fuera, para citarlo en un mensaje. Lo que no se ve (saltos de línea,
 * secuencias de la terminal, marcas que cambian el orden de las letras) queda
 * escrito como `\u{…}`: sin esto, quien manda el texto podría tapar el mensaje en
 * la pantalla y poner otro.
 */
export const visible = (text: string): string =>
  text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${(char.codePointAt(0) as number).toString(16)}}`);
