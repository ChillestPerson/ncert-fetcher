// Vercel serverless function: sends the question prompt (and page photos) to Google Gemini
// and returns the solutions as JSON. The API key stays here on the server, never in the page.
// Needs the environment variable GEMINI_API_KEY. Optional: GEMINI_MODEL to force a model.

const API = 'https://generativelanguage.googleapis.com/v1beta';
let cachedModel = null;

async function pickModel(key) {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL;
  if (cachedModel) return cachedModel;
  try {
    const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
    const j = await r.json();
    const names = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /^gemini-[\d.]+-flash$/.test(n)); // stable "flash" models only
    names.sort((a, b) => parseFloat(b.split('-')[1]) - parseFloat(a.split('-')[1]));
    cachedModel = names[0] || 'gemini-2.5-flash';
  } catch (e) {
    cachedModel = 'gemini-2.5-flash';
  }
  return cachedModel;
}

function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (e) {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
  return null;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'no_key' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const prompt = String(body.prompt || '');
  const images = Array.isArray(body.images) ? body.images.slice(0, 6) : [];
  if (!prompt || prompt.length > 40000) return res.status(400).json({ error: 'invalid_request' });
  if (images.some(b => typeof b !== 'string' || b.length > 1500000)) return res.status(413).json({ error: 'too_large' });

  const parts = [{ text: prompt }, ...images.map(data => ({ inline_data: { mime_type: 'image/jpeg', data } }))];
  const model = await pickModel(key);

  try {
    const r = await fetch(`${API}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.3, responseMimeType: 'application/json' }
      })
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 429) return res.status(429).json({ error: 'rate_limited' });
    if (r.status === 400 && /API key/i.test(JSON.stringify(j))) return res.status(401).json({ error: 'bad_key' });
    if (r.status === 401 || r.status === 403) return res.status(401).json({ error: 'bad_key' });
    if (!r.ok) return res.status(502).json({ error: 'upstream_error', detail: j.error && j.error.message });

    const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    if (!text) return res.status(502).json({ error: 'refused' });
    const value = parseJson(text);
    if (!value) return res.status(502).json({ error: 'invalid_json' });
    return res.status(200).json(value);
  } catch (e) {
    return res.status(502).json({ error: 'upstream_error' });
  }
};
