'use strict';

// Rasm yaratish: Cloudflare Workers AI (FLUX.1 schnell) — bepul tarifda kuniga ~10 000 "neuron".
// Kalitlar: CF_ACCOUNT_ID va CF_AI_TOKEN (.env / Render Environment). Bo'lmasa — funksiya o'chiq.

const MODEL = process.env.CF_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const TIMEOUT_MS = 30000; // FLUX schnell odatda ~2 s
const API_BASE = (process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');

function createImageGen({ accountId, token } = {}) {
  const enabled = Boolean(accountId && token);

  /** @returns {Promise<Buffer>} JPEG rasm. Tarmoq/5xx xatosida bir marta qayta uriniladi */
  async function generate(prompt) {
    try {
      return await generateOnce(prompt);
    } catch (error) {
      const transient = !error.status || error.status >= 500;
      if (!transient || error.limit || error.refused) throw error;
      await new Promise((r) => setTimeout(r, 800));
      return generateOnce(prompt);
    }
  }

  async function generateOnce(prompt) {
    if (!enabled) throw Object.assign(new Error('Rasm yaratish sozlanmagan'), { status: 503 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/run/${MODEL}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: String(prompt).slice(0, 2000), steps: 4 }),
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`Cloudflare token/Account ID noto‘g‘ri (HTTP ${res.status})`), { status: res.status, auth: true });
      }
      if (!res.ok || !data?.result?.image) {
        const message = data?.errors?.[0]?.message || `Cloudflare HTTP ${res.status}`;
        // 429 yoki "neurons" — kunlik bepul limit tugadi; NSFW — model rad etdi
        const limit = res.status === 429 || /limit|neuron|quota|capacity/i.test(message);
        const refused = /nsfw|safety|flagged|inappropriate/i.test(message);
        throw Object.assign(new Error(message), { status: res.status, limit, refused });
      }
      return Buffer.from(data.result.image, 'base64');
    } finally {
      clearTimeout(timer);
    }
  }

  return { enabled, generate, model: MODEL };
}

module.exports = { createImageGen };
