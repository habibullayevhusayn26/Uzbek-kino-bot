'use strict';

// Rasm yaratish: Cloudflare Workers AI — bepul tarifda kuniga ~10 000 "neuron".
// - O'lcham so'ralmasa: FLUX.1 schnell, 1024×1024 (arzon: ~58 neuron)
// - O'lcham so'ralsa:   FLUX.2 klein 4B, istalgan o'lcham 64…2048 px (16 ga karrali; 26 neuron / 512×512 bo'lak)
// Kalitlar: CF_ACCOUNT_ID va CF_AI_TOKEN (.env / Render Environment). Bo'lmasa — funksiya o'chiq.

const MODEL = process.env.CF_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const SIZED_MODEL = process.env.CF_IMAGE_MODEL_SIZED || '@cf/black-forest-labs/flux-2-klein-4b';
const TIMEOUT_MS = 45000; // schnell ~2 s, klein ~3-6 s
const API_BASE = (process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');

const MIN_SIDE = 64;
const MAX_SIDE = 2048; // klein: "max width is 2048"
const STEP = 16; // model o'lchamni 16 ga karrali qilib yaxlitlaydi (1090×100 → 1088×96)
const MAX_RATIO = 20; // Telegram rasm uchun tomonlar nisbati ≤ 20
const RATIO_AREA = 1024 * 1024; // faqat nisbat berilsa (3:5, 16:9) — ~1 megapiksel
const BASE_NEURONS = 57.6; // schnell 1024×1024 = 1 "rasm ulushi"

const round16 = (v) => Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.round(v / STEP) * STEP));

/**
 * AI yozgan o'lchamni tahlil qiladi: "1090x100", "1920×1080", "3:5", "16/9", "3x5".
 * Ikkala son kichik (≤ 50) bo'lsa — bu nisbat, aks holda piksel.
 * @returns {{ width, height, requested, scaled } | null}
 */
function parseSize(raw) {
  const m = String(raw || '').replace(/,/g, '.').match(/(\d+(?:\.\d+)?)\s*(?:x|×|х|\*|:|\/|by)\s*(\d+(?:\.\d+)?)/i);
  if (!m) return null;
  let w = Number(m[1]);
  let h = Number(m[2]);
  if (!(w > 0 && h > 0)) return null;
  const requested = `${m[1]}×${m[2]}`;
  let scaled = false;
  if (w <= 50 && h <= 50) {
    // nisbat: maydoni ~1 MP bo'lgan o'lcham
    const ratio = w / h;
    w = Math.sqrt(RATIO_AREA * ratio);
    h = w / ratio;
  }
  // Telegram cheklovi: nisbat ≤ 20 (kichik tomonni kattalashtiramiz)
  if (w / h > MAX_RATIO) { h = w / MAX_RATIO; scaled = true; }
  if (h / w > MAX_RATIO) { w = h / MAX_RATIO; scaled = true; }
  // 2048 dan katta — proporsiyani saqlab kichraytiramiz
  const k = Math.min(1, MAX_SIDE / Math.max(w, h));
  if (k < 1) { w *= k; h *= k; scaled = true; }
  let width = round16(w);
  let height = round16(h);
  // yaxlitlashdan keyin ham nisbat ≤ 20 bo'lsin (kichik tomonni 16 ga oshiramiz)
  while (width / height > MAX_RATIO) height += STEP;
  while (height / width > MAX_RATIO) width += STEP;
  return { width, height, requested, scaled };
}

// Taxminiy narx (neuron) va kunlik limitdagi "ulush" (1 = oddiy 1024×1024 rasm)
function neuronCost(size) {
  if (!size) return BASE_NEURONS;
  return 26.05 * Math.ceil(size.width / 512) * Math.ceil(size.height / 512);
}
const costUnits = (size) => Math.max(1, Math.round(neuronCost(size) / BASE_NEURONS));

function createImageGen({ accountId, token } = {}) {
  const enabled = Boolean(accountId && token);

  /**
   * @param {string} prompt inglizcha tavsif
   * @param {{width:number,height:number}|null} size so'ralgan o'lcham (null — 1024×1024)
   * @returns {Promise<Buffer>} JPEG rasm. Tarmoq/5xx xatosida bir marta qayta uriniladi
   */
  async function generate(prompt, size = null) {
    try {
      return await generateOnce(prompt, size);
    } catch (error) {
      const transient = !error.status || error.status >= 500;
      if (!transient || error.limit || error.refused) throw error;
      await new Promise((r) => setTimeout(r, 800));
      return generateOnce(prompt, size);
    }
  }

  async function generateOnce(prompt, size) {
    if (!enabled) throw Object.assign(new Error('Rasm yaratish sozlanmagan'), { status: 503 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const text = String(prompt).slice(0, 2000);
    let model = MODEL;
    let init;
    if (size) {
      // FLUX.2 klein — multipart forma (prompt, width, height)
      model = SIZED_MODEL;
      const form = new FormData();
      form.append('prompt', text);
      form.append('width', String(size.width));
      form.append('height', String(size.height));
      init = { body: form, headers: { Authorization: `Bearer ${token}` } };
    } else {
      init = { body: JSON.stringify({ prompt: text, steps: 4 }), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
    }
    try {
      const res = await fetch(`${API_BASE}/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`, {
        method: 'POST',
        ...init,
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`Cloudflare token/Account ID noto‘g‘ri (HTTP ${res.status})`), { status: res.status, auth: true });
      }
      if (!res.ok || !data?.result?.image) {
        const message = data?.errors?.[0]?.message || `Cloudflare HTTP ${res.status}`;
        // 429 yoki "neurons" — kunlik bepul limit tugadi; NSFW — model rad etdi
        const limit = res.status === 429 || /daily|neuron|quota|capacity|allocation/i.test(message);
        const refused = /nsfw|safety|flagged|inappropriate/i.test(message);
        throw Object.assign(new Error(message), { status: res.status, limit, refused });
      }
      return Buffer.from(data.result.image, 'base64');
    } finally {
      clearTimeout(timer);
    }
  }

  return { enabled, generate, model: MODEL, sizedModel: SIZED_MODEL };
}

module.exports = { createImageGen, parseSize, costUnits, neuronCost };
