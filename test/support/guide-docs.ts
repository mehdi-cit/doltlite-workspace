// Shared by the tests that keep the guides (GUIDE.md, MINI-GUIDE.md) true.

/** The anchor GitHub makes of a heading. */
export const slug = (heading: string): string => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-");

/** In-page links `](#anchor)` that no heading of level 2 to 4 answers. */
export function brokenAnchors(markdown: string): string[] {
  const headings = new Set([...markdown.matchAll(/^#{2,4} (.+?)\r?$/gm)].map((m) => slug(m[1] as string)));
  return [...markdown.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1] as string).filter((anchor) => !headings.has(anchor));
}

/** The contents of the fenced code blocks of one language, in order, with `\n` line ends. */
export function codeBlocks(markdown: string, language: string): string[] {
  return [...markdown.replace(/\r\n/g, "\n").matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map((m) => m[1] as string);
}
