/**
 * The two patterns that tests/english-only.test.ts uses to find Spanish text, shared so other
 * tests can check generated output (demo data, tool results, build output) the same way. This
 * file holds the Spanish word list on purpose, so the English-only scan skips it.
 */

/** Letters and marks that English text does not use. */
export const SPANISH_CHARACTERS = /[áéíóúüñÁÉÍÓÚÜÑ¿¡]/;

/** Common Spanish words that are not English words. */
export const SPANISH_WORDS = /\b(que|para|porque|cuando|pero|tambien|esta|este|estos|esto|herramienta|herramientas|sesion|usuario|usuarios|trabajo|trabajos|tienes|haces|hacer|puedes|debe|deben|nuevo|nueva|cada|aqui|donde|despues|antes|siempre|nunca|ahora|todos|todas)\b/i;

/** True when a line of text has a Spanish letter or word. */
export function hasSpanish(line: string): boolean {
  return SPANISH_CHARACTERS.test(line) || SPANISH_WORDS.test(line);
}
