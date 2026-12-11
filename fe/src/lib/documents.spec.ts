import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PDF_SIZE, uploadDocument, validatePdf } from "./documents";

const pdf = (name = "document.pdf", type = "application/pdf") => new File(["%PDF-1.4\n%%EOF"], name, { type });
const uploaded = { id: "123", filename: "123.pdf", originalName: "document.pdf", size: 14, mimetype: "application/pdf" };

afterEach(() => vi.unstubAllGlobals());

describe("PDF validation", () => {
  it("accepts uppercase extension and missing browser MIME type", async () => {
    await expect(validatePdf(pdf("DOCUMENT.PDF", ""))).resolves.toBeUndefined();
  });

  it.each([
    [new File([], "empty.pdf", { type: "application/pdf" }), "empty"],
    [pdf("document.txt"), "Only PDF"],
    [pdf("document.pdf", "text/plain"), "Only PDF"],
    [new File(["not a PDF"], "fake.pdf"), "valid PDF header"],
  ])("rejects invalid file %s", async (file, message) => {
    await expect(validatePdf(file)).rejects.toThrow(message);
  });

  it("accepts exactly 100 MB and rejects one byte over before reading content", async () => {
    // Override metadata to exercise the boundary without allocating 100 MB.
    const file = pdf();
    Object.defineProperty(file, "size", { value: MAX_PDF_SIZE, configurable: true });
    await expect(validatePdf(file)).resolves.toBeUndefined();
    Object.defineProperty(file, "size", { value: MAX_PDF_SIZE + 1 });
    const read = vi.spyOn(file, "slice");
    await expect(validatePdf(file)).rejects.toThrow("too large");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("upload API", () => {
  it("sends one multipart file with a normalized MIME type and no explicit Content-Type", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(uploaded, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    await expect(uploadDocument(pdf("document.pdf", ""))).resolves.toEqual(uploaded);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/upload");
    expect(options.method).toBe("POST");
    expect(new Headers(options.headers).has("Content-Type")).toBe(false);
    expect(Array.from(options.body.keys())).toEqual(["file"]);
    const file = options.body.get("file") as File;
    expect(file.type).toBe("application/pdf");
    expect(file.name).toBe("document.pdf");
    expect(await file.text()).toBe(await pdf().text());
  });

  it("does not send invalid files", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(uploadDocument(pdf("bad.txt"))).rejects.toThrow("Only PDF");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [413, null, "100 MB"],
    [400, { message: "Invalid PDF" }, "Invalid PDF"],
    [400, { message: ["First error", "Second error"] }, "First error Second error"],
    [500, null, "HTTP 500"],
    [201, { unexpected: true }, "unexpected response"],
  ])("handles HTTP %s responses", async (status, body, message) => {
    const fetch = vi.fn().mockResolvedValue(Response.json(body, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(uploadDocument(pdf())).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("handles non-JSON success responses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not JSON", { status: 201 })));
    await expect(uploadDocument(pdf())).rejects.toThrow("unexpected response");
  });

  it("reports network failures without retrying", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetch);
    await expect(uploadDocument(pdf())).rejects.toThrow("Unable to reach the server");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
