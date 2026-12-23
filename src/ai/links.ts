const HTTP_LINK = /https?:\/\/[^\s<>"'`]+/g;
// Wider than HTTP_LINK: also catches capital schemes, invites and www links with no scheme.
const ANY_LINK = /( ?)((?:https?:\/\/|www\.|discord(?:app)?\.(?:gg|com\/invite)\/)[^\s<>"'`]+)/gi;
const TRAILING_MARKUP = /[*_~|.,;:!?]$/;

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

// A `)` the URL itself opened, as in `wiki/A_(b)`, is part of it.
function hasUnmatchedCloseParen(link: string): boolean {
  return link.endsWith(")") && count(link, ")") > count(link, "(");
}

// Strips markdown and punctuation that end a sentence.
function trimLink(link: string): string {
  let trimmed = link;
  while (TRAILING_MARKUP.test(trimmed) || hasUnmatchedCloseParen(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

/** Every http(s) link in the texts, once each, in order of first appearance. */
export function collectLinks(texts: readonly string[]): string[] {
  const links = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(HTTP_LINK)) {
      links.add(trimLink(match[0]));
    }
  }
  return [...links];
}

/**
 * Removes every link not in `allowedLinks`. Punctuation trimmed off a link stays, and a removal
 * between two spaces leaves one.
 */
export function removeUnknownLinks(text: string, allowedLinks: readonly string[]): string {
  return text.replace(
    ANY_LINK,
    (match: string, space: string, raw: string, offset: number, whole: string) => {
      const link = trimLink(raw);
      if (allowedLinks.includes(link)) return match;
      const rest = raw.slice(link.length);
      const next = rest[0] ?? whole[offset + match.length];
      return (next === " " ? "" : space) + rest;
    },
  );
}
