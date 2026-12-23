// `]` ends a link, so the text of a masked link such as `[https://a.b](https://a.b)` stops before it.
const HTTP_LINK = /https?:\/\/[^\s<>"'`\]]+/g;
// Wider than HTTP_LINK: also catches capital schemes, invites and www links with no scheme.
const LINK_START = String.raw`(?:https?:\/\/|www\.|discord(?:app)?\.(?:gg|com\/invite)\/)`;
const ANY_LINK = new RegExp(`(<?)(${LINK_START}[^\\s<>"'\`\\]]+)(>?)`, "gi");
// `[label](link)`. The link may hold one level of balanced parentheses, as in `wiki/A_(b)`.
const MASKED_LINK = new RegExp(
  String.raw`\[([^\[\]\n]*)\]\( *<?(${LINK_START}[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)>? *\)`,
  "gi",
);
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
 * Removes every link not in `allowedLinks`. A masked link keeps its label, a link in `<>` goes
 * with its brackets, as does a `<` never closed, and punctuation trimmed off a bare link stays.
 */
export function removeUnknownLinks(text: string, allowedLinks: readonly string[]): string {
  return text
    .replace(MASKED_LINK, (match: string, label: string, link: string) => {
      if (!allowedLinks.includes(link)) return label;
      // A label emptied by removing a link in it would hide the link, so show it bare.
      return label.trim() ? match : link;
    })
    .replace(ANY_LINK, (match: string, open: string, raw: string, close: string) => {
      const link = trimLink(raw);
      if (allowedLinks.includes(link)) return match;
      return open && close ? "" : raw.slice(link.length) + close;
    });
}

/** Where the link that `index` falls inside starts, if it falls strictly inside one. */
export function startOfLinkAround(text: string, index: number): number | undefined {
  for (const match of text.matchAll(ANY_LINK)) {
    const [, open = "", link = ""] = match;
    const start = match.index + open.length;
    if (start < index && index < start + link.length) return start;
  }
  return undefined;
}
