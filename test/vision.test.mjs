import { describe, expect, it, vi } from "vitest";
import { APIProvider } from "../src/api-provider";
import {
  fetchValidatedImages,
  isAllowedDiscordImageUrl,
  MAX_IMAGE_BYTES,
  sanitizeDiscordImageRefs,
} from "../src/vision";
import { extractDiscordImageRefs } from "../gateway/discord-gateway.mjs";

const TINY_PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

describe("vision image validation and multimodal formatting", () => {
  it("blocks non-Discord hosts, private IPs, credentials, and disallowed MIME types (SSRF defense)", () => {
    expect(isAllowedDiscordImageUrl("https://cdn.discordapp.com/attachments/1/2/photo.png")).toBe(true);
    expect(isAllowedDiscordImageUrl("https://media.discordapp.net/attachments/1/2/photo.webp")).toBe(true);
    expect(isAllowedDiscordImageUrl("http://cdn.discordapp.com/attachments/1/2/photo.png")).toBe(false);
    expect(isAllowedDiscordImageUrl("https://127.0.0.1/secret.png")).toBe(false);
    expect(isAllowedDiscordImageUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAllowedDiscordImageUrl("https://evil.example/photo.png")).toBe(false);
    expect(isAllowedDiscordImageUrl("https://user:pass@cdn.discordapp.com/a.png")).toBe(false);

    const sanitized = sanitizeDiscordImageRefs([
      { url: "https://cdn.discordapp.com/attachments/1/2/a.png", mimeType: "image/png" },
      { url: "https://evil.example/b.png", mimeType: "image/png" },
      { url: "https://cdn.discordapp.com/attachments/1/2/c.svg", mimeType: "image/svg+xml" },
      { url: "https://media.discordapp.net/attachments/1/2/d.jpg", mimeType: "image/jpg" },
      { url: "https://cdn.discordapp.com/attachments/1/2/e.webp", mimeType: "image/webp" },
      { url: "https://cdn.discordapp.com/attachments/1/2/f.gif", mimeType: "image/gif" },
    ]);
    expect(sanitized).toEqual([
      { url: "https://cdn.discordapp.com/attachments/1/2/a.png", mimeType: "image/png" },
      { url: "https://media.discordapp.net/attachments/1/2/d.jpg", mimeType: "image/jpeg" },
      { url: "https://cdn.discordapp.com/attachments/1/2/e.webp", mimeType: "image/webp" },
    ]);
  });

  it("downloads bounded Discord and Telegram images and rejects oversized payloads", async () => {
    const fetcher = vi.fn(async (url) => {
      if (String(url).includes("/getFile?")) {
        return Response.json({ ok: true, result: { file_path: "photos/file_1.jpg", file_size: 12 } });
      }
      return new Response(TINY_PNG, { headers: { "Content-Type": "image/png" } });
    });

    const images = await fetchValidatedImages(
      [
        { url: "https://cdn.discordapp.com/attachments/1/2/pic.png", mimeType: "image/png" },
        { telegramFileId: "AgACAgUAAxkBAA12345678", mimeType: "image/jpeg" },
      ],
      { fetcher, telegramBotToken: "123456:TESTTOKEN" },
    );
    expect(images).toHaveLength(2);
    expect(images[0].dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(images[1].dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    const oversizeFetcher = vi.fn(async () => new Response("x", {
      headers: { "Content-Type": "image/png", "Content-Length": String(MAX_IMAGE_BYTES + 1) },
    }));
    await expect(fetchValidatedImages(
      [{ url: "https://cdn.discordapp.com/attachments/1/2/huge.png", mimeType: "image/png" }],
      { fetcher: oversizeFetcher },
    )).rejects.toThrow("maximum allowed byte size");
  });

  it.each(["chat/completions", "responses", "messages"])("formats multimodal images cleanly for %s", async (format) => {
    const reply = format === "responses"
      ? { output_text: "Ảnh màu đỏ." }
      : format === "messages"
        ? { content: [{ type: "text", text: "Ảnh màu đỏ." }] }
        : { choices: [{ message: { content: "Ảnh màu đỏ." } }] };
    const fetcher = vi.fn(async () => Response.json(reply));
    const provider = new APIProvider({ LLM_API_KEY: "key", LLM_MODEL: "vision-model", LLM_API_FORMAT: format }, fetcher);
    const out = await provider.complete({
      prompt: "Màu gì?",
      images: [{ dataUrl: "data:image/png;base64,AAAA", mimeType: "image/png" }],
    });
    expect(out).toBe("Ảnh màu đỏ.");
    const sentBody = JSON.parse(fetcher.mock.calls[0][1].body);
    if (format === "chat/completions") {
      expect(sentBody.messages.at(-1).content).toEqual([
        { type: "text", text: "Màu gì?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ]);
    } else if (format === "responses") {
      expect(sentBody.input.at(-1).content).toEqual([
        { type: "input_text", text: "Màu gì?" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      ]);
    } else {
      expect(sentBody.messages.at(-1).content).toEqual([
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "Màu gì?" },
      ]);
    }
  });

  it("extracts valid Discord gateway image attachments and ignores oversize or non-image files", () => {
    const attachments = new Map([
      ["1", { url: "https://cdn.discordapp.com/attachments/1/2/ok.png", contentType: "image/png", size: 1024 }],
      ["2", { url: "https://cdn.discordapp.com/attachments/1/2/big.png", contentType: "image/png", size: MAX_IMAGE_BYTES + 10 }],
      ["3", { url: "https://cdn.discordapp.com/attachments/1/2/doc.pdf", contentType: "application/pdf", size: 512 }],
    ]);
    expect(extractDiscordImageRefs(attachments)).toEqual([
      { url: "https://cdn.discordapp.com/attachments/1/2/ok.png", mimeType: "image/png" },
    ]);
  });
});
