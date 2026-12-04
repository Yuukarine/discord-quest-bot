import { describe, expect, it } from "vitest";
import { normalizeDiscordContent, splitDiscordContent } from "../src/discord-content";

describe("Discord content", () => {
  it("decodes repeated HTML entities and removes transport markers", () => {
    expect(normalizeDiscordContent("REST&#x20;&#x20;API\nEOF\n&amp;#x41;\n[DONE]")).toBe("REST  API\nA");
  });

  it("splits at sentence boundaries without dropping long content", () => {
    const content = `${"Câu đầu. ".repeat(240)}Câu cuối.`;
    const chunks = splitDiscordContent(content);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2_000)).toBe(true);
    expect(chunks.every((chunk) => /[.!?…`]$/.test(chunk))).toBe(true);
    expect(chunks.join(" ")).toBe(content.trim());
  });

  it("closes and reopens fenced code across Discord messages", () => {
    const chunks = splitDiscordContent(`\`\`\`ts\n${"const value = 1;\n".repeat(180)}\`\`\``);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => (chunk.match(/\`\`\`/g)?.length ?? 0) % 2 === 0)).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 2_000)).toBe(true);
  });
});
