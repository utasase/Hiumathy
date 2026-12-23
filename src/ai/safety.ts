import { removeUnknownLinks, startOfLinkAround } from "./links.ts";

const DISCORD_MESSAGE_LIMIT = 2000;
// How far back from the cut a space may be and still be cut at.
const WORD_CUT_WINDOW = 100;
const MASS_MENTION = /@(everyone|here)/g;
const ROLE_MENTION = /<@&\d+>/g;
// Code is matched first and kept as is, so only spacing outside code changes.
const CODE = String.raw`(\`\`\`[\s\S]*?\`\`\`|\`[^\`\n]*\`)`;
// Only before punctuation that ends a word, so `!help` and `?rank` keep their space.
const SPACE_BEFORE_PUNCTUATION = new RegExp(`${CODE}|(?<=\\S) +(?=[.,;:!?]+(?:\\s|$))`, "g");
const SPACE_RUN = new RegExp(`${CODE}|(?<=\\S) {2,}`, "g");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function untilStable(text: string, step: (text: string) => string): string {
  let current = text;
  for (let next = step(current); next !== current; next = step(current)) current = next;
  return current;
}

function stripMentions(text: string): string {
  return text.replace(MASS_MENTION, "$1").replace(ROLE_MENTION, "");
}

// Mid-line only, so indentation at the start of a line stays.
function tidySpaces(text: string): string {
  return text
    .replace(SPACE_BEFORE_PUNCTUATION, (_match: string, code?: string) => code ?? "")
    .replace(SPACE_RUN, (_match: string, code?: string) => code ?? " ");
}

// Counts UTF-16 units like Discord's limit, but never splits a character such as an emoji.
// Prefers a nearby space, and never cuts inside a link.
function cutToLimit(text: string): string {
  if (text.length <= DISCORD_MESSAGE_LIMIT) return text;
  let end = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (end + segment.length > DISCORD_MESSAGE_LIMIT - 1) break;
    end += segment.length;
  }
  let head = text.slice(0, end);
  const lastSpace = head.search(/\s\S*$/);
  if (lastSpace > 0 && lastSpace >= end - WORD_CUT_WINDOW) {
    head = head.slice(0, lastSpace);
  } else {
    const linkStart = startOfLinkAround(text, end);
    if (linkStart !== undefined) head = text.slice(0, linkStart);
  }
  return `${head.trimEnd()}…`;
}

/** The text to post for a model answer: the last check before it reaches Discord. */
export function safeAnswer(answer: string, allowedLinks: readonly string[]): string {
  // Together and repeated, because removing a mention can join a link and the reverse.
  const cleaned = untilStable(answer, (current) =>
    removeUnknownLinks(stripMentions(current), allowedLinks),
  );
  return cutToLimit(tidySpaces(cleaned).trim());
}
