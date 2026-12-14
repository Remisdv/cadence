import { describe, expect, it } from "vitest";
import { baseName, imageFiles, imageMention, imageTooBig, toBase64 } from "./pasted";

const transfer = (files: File[], items?: File[]) =>
  ({
    files,
    items: (items ?? []).map((file) => ({ kind: "file", getAsFile: () => file })),
  }) as unknown as DataTransfer;

describe("images collées", () => {
  const png = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
  const pdf = new File(["x"], "cours.pdf", { type: "application/pdf" });

  it("garde seulement les images, depuis `files` ou `items`", () => {
    expect(imageFiles(transfer([png, pdf]))).toEqual([png]);
    expect(imageFiles(transfer([], [png]))).toEqual([png]);
    expect(imageFiles(transfer([pdf]))).toEqual([]);
    expect(imageFiles(null)).toEqual([]);
  });

  it("lit une image en base64 sans préfixe", async () => {
    expect(await toBase64(png)).toBe("AQID");
  });

  it("nomme et mentionne les fichiers joints", () => {
    expect(baseName("C:\\Temp\\x\\image-collee.png")).toBe("image-collee.png");
    expect(imageMention("pieces-jointes/a.png")).toBe("[image jointe : pieces-jointes/a.png]");
    expect(imageTooBig(png)).toBeNull();
  });
});
