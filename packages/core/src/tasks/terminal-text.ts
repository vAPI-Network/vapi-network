/** A 32-byte hex run or any ballot word in an error message. */
export const ECHOED_VOTE = /[0-9a-f]{64}|outcome|toWorker|ballot|salt|vote/iu;

/**
 * Hosted text (titles, names, messages) made safe for one terminal line: control, line
 * separator and bidi characters are escaped, so a title cannot fake a second line or
 * reorder what follows it. A label that contains the renderer's delimiters is quoted.
 */
export function terminalText(text: string, field: "body" | "label" = "body"): string {
  const escaped = JSON.stringify(text).replace(
    /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return field === "label" && /[·:()"]/u.test(text) ? escaped : escaped.slice(1, -1);
}
