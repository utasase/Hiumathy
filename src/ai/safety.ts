import { removeUnknownLinks } from "./links.ts";

const DISCORD_MESSAGE_LIMIT = 2000;
// How far back from the cut a space may be and still be cut at.
const WORD_CUT_WINDOW = 100;
const MASS_MENTION = /@(everyone|here)\b/g;
const ROLE_MENTION = /( ?)<@&\d+>/g;

function untilStable(text: string, step: (text: string) => string): string {
  let current = text;
  for (let next = step(current); next !== current; next = step(current)) current = next;
  return current;
}

// Repeated, because removing one mention can join the text around it into another.
function stripMentions(text: string): string {
  return untilStable(text, (current) =>
    current
      .replace(MASS_MENTION, "$1")
      .replace(ROLE_MENTION, (match: string, space: string, offset: number, whole: string) =>
        whole[offset + match.length] === " " ? "" : space,
      ),
  );
}

// Counts UTF-16 units like Discord's limit, but never splits an emoji. Prefers a nearby space.
function cutToLimit(text: string): string {
  if (text.length <= DISCORD_MESSAGE_LIMIT) return text;
  let head = "";
  for (const char of text) {
    if (head.length + char.length > DISCORD_MESSAGE_LIMIT - 1) break;
    head += char;
  }
  const lastSpace = head.search(/\s\S*$/);
  if (lastSpace > 0 && lastSpace >= head.length - WORD_CUT_WINDOW) {
    head = head.slice(0, lastSpace).trimEnd();
  }
  return `${head}…`;
}

/** The text to post for a model answer: the last check before it reaches Discord. */
export function safeAnswer(answer: string, allowedLinks: readonly string[]): string {
  const text = untilStable(stripMentions(answer), (current) =>
    removeUnknownLinks(current, allowedLinks),
  ).trim();
  return cutToLimit(text);
}
