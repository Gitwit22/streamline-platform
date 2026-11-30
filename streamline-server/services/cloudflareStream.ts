/**
 * Cloudflare Stream API calls for room stream media (rules in
 * lib/cloudflareStreamPure.ts). Credentials: CLOUDFLARE_ACCOUNT_ID +
 * CLOUDFLARE_STREAM_API_TOKEN (Stream:Edit). Never logs the token or URLs.
 */
import { type StreamConfig } from "../lib/cloudflareStreamPure";

type FetchFn = typeof fetch;

export class StreamApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: number | null = null,
  ) {
    super(message);
    this.name = "StreamApiError";
  }
}

const API = "https://api.cloudflare.com/client/v4";

async function cfJson(res: Response): Promise<any> {
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.success === false) {
    const first = Array.isArray(body?.errors) ? body.errors[0] : null;
    throw new StreamApiError(
      `cloudflare stream ${res.status}${first?.message ? `: ${String(first.message).slice(0, 200)}` : ""}`,
      res.status,
      typeof first?.code === "number" ? first.code : null,
    );
  }
  return body?.result ?? null;
}

export function createStreamClient(cfg: StreamConfig, fetchImpl: FetchFn = fetch) {
  const base = `${API}/accounts/${cfg.accountId}/stream`;
  const auth = { Authorization: `Bearer ${cfg.apiToken}` };

  return {
    /**
     * Provisions a one-time tus upload URL (direct creator upload). The
     * browser uploads to it; our server never handles the bytes.
     */
    async createTusUpload(opts: { sizeBytes: number; metadata: string; creator: string }): Promise<{ uploadUrl: string; cfUid: string }> {
      const res = await fetchImpl(`${base}?direct_user=true`, {
        method: "POST",
        headers: {
          ...auth,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": String(opts.sizeBytes),
          "Upload-Metadata": opts.metadata,
          "Upload-Creator": opts.creator,
        },
      });
      if (!res.ok) await cfJson(res); // throws with Cloudflare's message
      const uploadUrl = res.headers.get("location") || "";
      const cfUid = res.headers.get("stream-media-id") || "";
      if (!/^https:\/\//i.test(uploadUrl) || !/^[a-f0-9]{32}$/i.test(cfUid)) {
        throw new StreamApiError("cloudflare stream: upload URL or media id missing", 502);
      }
      return { uploadUrl, cfUid };
    },

    /** Video details, or null when the video doesn't exist (deleted / never uploaded). */
    async getVideo(cfUid: string): Promise<any | null> {
      const res = await fetchImpl(`${base}/${encodeURIComponent(cfUid)}`, { headers: auth });
      if (res.status === 404) return null;
      return cfJson(res);
    },

    /** Signed playback token (private videos), expiring at `exp` (unix seconds). */
    async createToken(cfUid: string, exp: number): Promise<string> {
      const res = await fetchImpl(`${base}/${encodeURIComponent(cfUid)}/token`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ exp }),
      });
      const result = await cfJson(res);
      const token = typeof result?.token === "string" ? result.token : "";
      if (!token) throw new StreamApiError("cloudflare stream: no token in response", 502);
      return token;
    },

    /** Deletes the video. Already gone counts as deleted (idempotent). */
    async deleteVideo(cfUid: string): Promise<void> {
      const res = await fetchImpl(`${base}/${encodeURIComponent(cfUid)}`, { method: "DELETE", headers: auth });
      if (res.status === 404) return;
      if (!res.ok) await cfJson(res);
    },
  };
}

export type StreamClient = ReturnType<typeof createStreamClient>;
