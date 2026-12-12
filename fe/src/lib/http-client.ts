const baseUrl = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:3001";

export function publicApiUrl(path: string): string {
  return apiUrl(baseUrl, path);
}

function apiUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export class ApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export async function apiFetch(path: string, options?: RequestInit, base = baseUrl): Promise<Response> {
  const headers = new Headers(options?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  try {
    return await fetch(apiUrl(base, path), {
      ...options,
      headers,
    });
  } catch (cause) {
    if (options?.signal?.aborted || (cause instanceof Error && cause.name === "AbortError")) throw cause;
    throw new Error("Unable to reach the server. Check your connection and try again.");
  }
}

export async function responseError(response: Response, context: "request" | "upload" = "request"): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 413 && context === "upload") return new ApiError("The file is too large. Choose a PDF up to 100 MB.", 413);
  const message = body && typeof body === "object" && "message" in body ? body.message : null;
  const details = typeof message === "string" ? message :
    Array.isArray(message) && message.every((item) => typeof item === "string") ? message.join(" ") : null;
  return new ApiError(details || `${context === "upload" ? "Upload" : "Request"} failed (HTTP ${response.status}). Please try again.`, response.status);
}

export async function httpRequest(path: string, options?: RequestInit, base?: string): Promise<unknown> {
  const response = await apiFetch(path, options, base);
  if (!response.ok) throw await responseError(response);
  return response.json().catch(() => null);
}
