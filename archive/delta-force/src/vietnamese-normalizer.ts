export interface NormalizedVietnamese {
  original: string;
  normalized: string;
  folded: string;
}

const SAFE_ALIASES: Readonly<Record<string, string>> = {
  ko: "không",
  k: "không",
  kh: "không",
  k0: "không",
  dc: "được",
  "đc": "được",
  cx: "cũng",
};

export const foldVietnamese = (value: string): string => value
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/đ/g, "d");

const replaceWords = (
  value: string,
  replacements: Readonly<Record<string, string>>,
): string => value.replace(/[\p{L}\p{N}]+/gu, (word) => replacements[word] ?? word);

export function normalizeVietnameseForRouting(input: string): NormalizedVietnamese {
  const original = input;
  const compact = input
    .normalize("NFKC")
    .toLocaleLowerCase("vi")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
  let normalized = replaceWords(compact, SAFE_ALIASES);
  const context = foldVietnamese(normalized);

  if (/\b(?:troi|mua|thoi tiet|may gio|ngay may|thu may)\b/.test(context)) {
    normalized = replaceWords(normalized, { hn: "hôm nay" });
  }
  if (/\b(?:la|cai|lam|noi|an) j\b/.test(foldVietnamese(normalized))) {
    normalized = replaceWords(normalized, { j: "gì" });
  }

  return { original, normalized, folded: foldVietnamese(normalized) };
}
