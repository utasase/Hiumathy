import { BLOCKED_WORDS } from "./blocked-words.ts";
import { LINK_PATTERN, trimLink } from "./knowledge.ts";

const DISCORD_MESSAGE_LIMIT = 2000;
const REFUSAL = "Not saying that.";
const BLOCKED_WORD_PATTERN = new RegExp(`\\b(?:${BLOCKED_WORDS.join("|")})\\b`, "i");
const MASS_MENTION = /@(everyone|here)\b/g;
const ROLE_MENTION = /<@&\d+>/g;

// Only the link itself goes; punctuation trimmed off it stays in the sentence.
function removeUnknownLinks(text: string, allowedLinks: readonly string[]): string {
  const allowed = new Set(allowedLinks);
  return text.replace(LINK_PATTERN, (match) => {
    const link = trimLink(match);
    return allowed.has(link) ? match : match.slice(link.length);
  });
}

/** The text to post for a model answer: the last check before it reaches Discord. */
export function safeAnswer(answer: string, allowedLinks: readonly string[]): string {
  // NFKC so lookalike letters cannot slip a blocked word past the check.
  if (BLOCKED_WORD_PATTERN.test(answer.normalize("NFKC"))) return REFUSAL;
  const text = removeUnknownLinks(answer, allowedLinks)
    .replace(MASS_MENTION, "$1")
    .replace(ROLE_MENTION, "");
  return text.length > DISCORD_MESSAGE_LIMIT
    ? `${text.slice(0, DISCORD_MESSAGE_LIMIT - 1)}…`
    : text;
}
