const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

export const decodeHtmlEntities = (value: string): string => {
  let decoded = value;
  for (let pass = 0; pass < 2; pass += 1) {
    decoded = decoded
      .replace(/&#(\d+);?/g, (entity, decimal: string) => {
        const codePoint = Number(decimal);
        return Number.isSafeInteger(codePoint) && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      })
      .replace(/&#x([\da-f]+);?/gi, (entity, hex: string) => {
        const codePoint = Number.parseInt(hex, 16);
        return Number.isSafeInteger(codePoint) && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      })
      .replace(/&([a-z]+);/gi, (entity, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? entity);
  }
  return decoded;
};

export const normalizeDiscordContent = (content: string): string => {
  const normalized = decodeHtmlEntities(content)
    .replace(/\r\n?/g, "\n")
    .replace(/(?:^|\n)[ \t]*(?:EOF|\[DONE\])[ \t]*(?=\n|$)/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const fenceCount = normalized.match(/```/g)?.length ?? 0;
  return fenceCount % 2 === 0 ? normalized : `${normalized}\n\`\`\``;
};

const splitAtBoundary = (value: string, limit: number): number => {
  const window = value.slice(0, limit + 1);
  const candidates = [
    window.lastIndexOf("\n\n"),
    window.lastIndexOf("\n"),
    Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "), window.lastIndexOf("… ")) + 1,
    window.lastIndexOf(" "),
  ];
  return candidates.find((index) => index >= Math.floor(limit / 2)) ?? limit;
};

export const splitDiscordContent = (content: string, limit = 2_000): string[] => {
  const chunks: string[] = [];
  let remaining = normalizeDiscordContent(content);
  while (remaining.length > limit) {
    const cut = splitAtBoundary(remaining, limit - 8);
    let chunk = remaining.slice(0, cut).trimEnd();
    let next = remaining.slice(cut).trimStart();
    const fences = chunk.match(/```/g)?.length ?? 0;
    if (fences % 2 === 1) {
      const language = chunk.match(/```([^\n`]*)[^]*$/)?.[1]?.trim() ?? "";
      chunk += "\n```";
      next = `\`\`\`${language}\n${next}`;
    }
    chunks.push(chunk);
    remaining = next;
  }
  if (remaining) chunks.push(remaining);
  return chunks.length ? chunks : [""];
};
