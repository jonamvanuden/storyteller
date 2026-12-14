/** Shot 1's caption without the opening line (it is already on screen at the top). Pure: runs in the Remotion bundle. */
export function captionAfterOpener(caption: string, opener: string | undefined): string {
  const c = caption.replace(/\s+/g, " ").trim();
  if (!opener || !c.startsWith(opener)) return caption;
  return c.slice(opener.length).trim();
}
