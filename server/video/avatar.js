// Avatar IA: cambia a la persona que habla en un vídeo por un avatar (una o varias fotos/imágenes), conservando
// sus gestos, movimientos, encuadre y lo que dice. Se hace en la nube con fal.ai (de pago por uso, con tu clave):
//  · H3 Max Recast (minimax/h3-max/recast): el más realista; mantiene el sonido original. Trozos de 5-30 s (máx. 15 s por plano).
//  · Wan 2.2 Animate Replace (fal-ai/wan/v2.2-14b/animate/replace): más económico, admite avatares de dibujo. fal lo retira el 4-ene-2027.
// El vídeo se parte en trozos, cada trozo se procesa (con reintentos y sin volver a pagar lo ya hecho), se unen y se
// pone siempre la voz original del vídeo (así el resultado dice exactamente lo mismo, sincronizado).
import fs from 'node:fs';
import path from 'node:path';
import { getProject, updateProject, WORK_DIR } from '../db.js';
import { ffmpeg, probe } from './ffmpeg.js';
import { requireKey } from '../settings.js';
import { register, enqueue } from '../jobs.js';
import { saveFile, inputPath, toLocal, removeFile } from '../storage.js';
import { download } from '../ai/media.js';

export const AVATAR_ENGINES = {
  recast: { id: 'minimax/h3-max/recast', label: 'H3 Max Recast (realista, mantiene tu voz)', chunk: 14, min: 5,
    res: { '768P': 0.085, '1080P': 0.17 }, tokensPerSec: 0.15, multi: true },
  wan: { id: 'fal-ai/wan/v2.2-14b/animate/replace', label: 'Wan 2.2 Animate (económico, también dibujos · fal lo retira el 4-ene-2027)', chunk: 30, min: 1,
    res: { '480p': 0.04, '580p': 0.06, '720p': 0.08 }, tokensPerSec: 0, multi: false, until: '2027-01-04' },
  // Google Flow no tiene API: la app prepara los trozos y la instrucción, tú los generas en Flow y subes el resultado
  flow: { id: null, label: 'Google Flow (gratis, manual · con los créditos gratis sale ~1 trozo al día)', chunk: 8, min: 2, res: { 'Flow': 0 }, multi: false, manual: true },
};
export const FLOW_URL = 'https://labs.google/fx/tools/flow';
export const FLOW_PROMPT = 'Replace the person in this video with the character from the reference image. Keep exactly the same body movements, gestures, head motion, facial expressions and lip movements, the same camera framing, timing and background. Do not change the length of the video. Keep the original audio.';
/** Coste aproximado en dólares (según las tarifas publicadas por fal; puede cambiar). */
export function estimateCost(engine, resolution, seconds, fps = 30) {
  const e = AVATAR_ENGINES[engine]; if (!e) return null;
  if (e.manual) return 0;
  const rate = e.res[resolution] ?? Object.values(e.res)[0];
  if (engine === 'wan') return +(seconds * fps / 16 * rate).toFixed(2); // fal cobra por fotogramas: 16 fotogramas = 1 «segundo»
  const chunks = Math.ceil(seconds / e.chunk);
  return +(Math.max(5 * chunks, seconds) * rate + Math.max(0, seconds * 6750 - 4096 * chunks) / 1000 * 0.022).toFixed(2);
}

// ---------- fal.ai (REST, sin SDK) ----------
const FAL_KEY = () => requireKey('fal_key', 'usar Avatar IA (fal.ai)');
const REST = process.env.FAL_REST_URL ? [process.env.FAL_REST_URL] : ['https://rest.fal.ai', 'https://rest.alpha.fal.ai'];
const QUEUE = () => process.env.FAL_QUEUE_URL || 'https://queue.fal.run'; // (variables solo para pruebas)
async function falJSON(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { authorization: 'Key ' + await FAL_KEY(), 'content-type': 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeoutMs || 60000) });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  if (!r.ok) {
    const msg = j?.detail ? (typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail)) : j?.error || t.slice(0, 300);
    throw Object.assign(new Error(`fal.ai (${r.status}): ${msg}`), { status: r.status });
  }
  return j;
}
/** Sube un archivo del equipo al almacenamiento de fal y devuelve su URL pública (necesaria para que fal lo lea). */
async function falUpload(file, contentType) {
  let last;
  for (const base of REST) {
    try {
      const ini = await falJSON(`${base}/storage/upload/initiate?storage_type=fal-cdn-v3`, { method: 'POST', body: JSON.stringify({ content_type: contentType, file_name: path.basename(file) }) });
      const put = await fetch(ini.upload_url, { method: 'PUT', body: fs.readFileSync(file), headers: { 'content-type': contentType }, signal: AbortSignal.timeout(600000) });
      if (!put.ok) throw new Error(`fal.ai: no se pudo subir el archivo (${put.status})`);
      return ini.file_url;
    } catch (e) { last = e; if (e.status === 401 || e.status === 403) throw new Error('Tu clave de fal.ai no es válida o no tiene permiso (Ajustes → fal.ai API key).'); }
  }
  throw last;
}
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };

// ---------- Paso 1: preparar (trozos y subir avatares) ----------
register('avatar.start', async ({ id }) => {
  const p = await getProject(id);
  const o = p.data.options || {};
  const e = AVATAR_ENGINES[o.engine] || AVATAR_ENGINES.recast;
  await updateProject(id, { status: 'processing', error: null, progress: 'Preparando el vídeo…', percent: 3 });
  // Reintento: los trozos ya hechos (y pagados) se conservan; se sigue por el primero que falte
  if (p.data.avatar?.manual) { // Google Flow: si ya están todos los resultados, se unen; si no, se sigue esperando
    if (p.data.avatar.chunks.every(c => c.ref)) return enqueue('avatar.join', { id });
    return updateProject(id, { progress: `Esperando tus resultados de Google Flow (${p.data.avatar.chunks.filter(c => c.ref).length} de ${p.data.avatar.chunks.length})` });
  }
  if (p.data.avatar?.chunks?.length && p.data.avatar.images?.length) {
    const next = p.data.avatar.chunks.findIndex(c => !c.ref);
    return enqueue(next < 0 ? 'avatar.join' : 'avatar.chunk', { id, i: Math.max(0, next) });
  }
  const info = await probe(inputPath(p.source));
  if (!info.hasVideo) throw new Error('El archivo no tiene imagen. (400)');
  const dur = info.duration;
  if (dur < e.min) throw new Error(`El vídeo debe durar al menos ${e.min} s con este motor.`);
  if (dur > 15 * 60) throw new Error('Por ahora, vídeos de hasta 15 minutos.');
  // trozos iguales que no pasan del máximo (en Recast, cada plano debe durar ≤ 15 s)
  const n = Math.max(1, Math.ceil(dur / e.chunk)), len = dur / n;
  const chunks = [...Array(n).keys()].map(i => ({ ss: +(i * len).toFixed(3), dur: +Math.min(len, dur - i * len).toFixed(3) }));
  // Google Flow: se cortan los trozos y se espera a que subas lo que genera Flow
  if (e.manual) {
    for (const [i, c] of chunks.entries()) {
      await updateProject(id, { progress: `Preparando los trozos para Google Flow (${i + 1} de ${chunks.length})…`, percent: 5 });
      const part = path.join(WORK_DIR, `avf_${id}_${i}.mp4`);
      await ffmpeg(['-ss', String(c.ss), '-t', String(c.dur), '-i', inputPath(p.source), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', part]);
      c.part = await saveFile(part, `trozo_${String(i + 1).padStart(2, '0')}_de_${chunks.length}.mp4`);
      fs.rmSync(part, { force: true });
    }
    await updateProject(id, { duration: dur, status: 'processing', percent: 10, progress: `Esperando tus resultados de Google Flow (0 de ${chunks.length})`,
      data: { ...p.data, avatar: { chunks, images: o.images || [], fps: info.fps || 30, w: info.width, h: info.height, manual: true } } });
    return;
  }
  // avatares: se suben una vez
  const imgs = [];
  for (const ref of (o.images || []).slice(0, e.multi ? 6 : 1)) {
    const local = await toLocal(ref, path.join(WORK_DIR, `av_${id}_${imgs.length}${path.extname(ref) || '.png'}`));
    imgs.push(await falUpload(local, MIME[path.extname(local).toLowerCase()] || 'image/png'));
  }
  if (!imgs.length) throw new Error('Sube al menos una imagen del avatar.');
  await updateProject(id, { duration: dur, data: { ...p.data, avatar: { chunks, images: imgs, fps: info.fps || 30, w: info.width, h: info.height, done: [] } } });
  await enqueue('avatar.chunk', { id, i: 0 });
}, (p, msg) => updateProject(p.id, { status: 'error', error: msg, progress: null }));

// ---------- Paso 2: un trozo (subir, encargar a fal y esperar) ----------
register('avatar.chunk', async ({ id, i }, ctx) => {
  const p = await getProject(id);
  const o = p.data.options || {}, A = p.data.avatar;
  const e = AVATAR_ENGINES[o.engine] || AVATAR_ENGINES.recast;
  const c = A.chunks[i];
  const pct = k => Math.round(8 + 85 * (i + k) / A.chunks.length);
  const save = async patch => { const f = await getProject(id); f.data.avatar.chunks[i] = { ...f.data.avatar.chunks[i], ...patch }; await updateProject(id, { data: f.data }); Object.assign(c, patch); };
  if (!c.ref) {
    // a) encargar (una sola vez: si se reintenta, se sigue esperando el mismo encargo y no se paga dos veces)
    if (!c.status_url) {
      await updateProject(id, { progress: `Avatar IA · trozo ${i + 1} de ${A.chunks.length}: subiendo…`, percent: pct(0) });
      const part = path.join(WORK_DIR, `av_${id}_c${i}.mp4`);
      try {
        await ffmpeg(['-ss', String(c.ss), '-t', String(c.dur), '-i', inputPath(p.source), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', part]);
        const video_url = await falUpload(part, 'video/mp4');
        const input = o.engine === 'wan'
          ? { video_url, image_url: A.images[0], resolution: e.res[o.resolution] != null ? o.resolution : '480p', video_quality: 'high' }
          : { video_url, reference_image_urls: A.images, resolution: e.res[o.resolution] != null ? o.resolution : '768P', ...(o.prompt ? { prompt: String(o.prompt).slice(0, 800) } : {}), ...(o.realism ? { enhance_realism: true } : {}) };
        const sub = await falJSON(`${QUEUE()}/${e.id}`, { method: 'POST', body: JSON.stringify(input) });
        await save({ request_id: sub.request_id, status_url: sub.status_url, response_url: sub.response_url });
      } finally { fs.rmSync(part, { force: true }); }
    }
    // b) esperar el resultado (si se acaba el tiempo de esta ejecución, se sigue en otra)
    for (;;) {
      const st = await falJSON(c.status_url + (c.status_url.includes('?') ? '&' : '?') + 'logs=0').catch(err => ({ status: 'RETRY', err }));
      if (st.status === 'COMPLETED') break;
      if (st.error || st.status === 'FAILED' || st.status === 'ERROR') { await save({ status_url: null }); throw new Error('fal.ai no pudo procesar el trozo ' + (i + 1) + ': ' + String(st.error || st.status).slice(0, 300)); }
      await updateProject(id, { progress: `Avatar IA · trozo ${i + 1} de ${A.chunks.length}: ${st.status === 'IN_QUEUE' ? `en cola en fal.ai${st.queue_position != null ? ` (posición ${st.queue_position})` : ''}` : 'la IA está generando el avatar…'}`, percent: pct(0.4) }).catch(() => {});
      if (ctx.remaining() < 40000) { await enqueue('avatar.chunk', { id, i }); return; }
      await new Promise(r => setTimeout(r, 8000));
    }
    const res = await falJSON(c.response_url);
    const url = res?.video?.url;
    if (!url) throw new Error('fal.ai no devolvió el vídeo del trozo ' + (i + 1) + '.');
    const local = path.join(WORK_DIR, `av_${id}_r${i}.mp4`);
    await download(url, local);
    const ref = await saveFile(local, `avatar_${id}_${i}.mp4`);
    fs.rmSync(local, { force: true });
    await save({ ref });
  }
  if (i + 1 < A.chunks.length) await enqueue('avatar.chunk', { id, i: i + 1 });
  else await enqueue('avatar.join', { id });
}, (p, msg) => updateProject(p.id, { status: 'error', error: msg, progress: null }));

// ---------- Paso 3: unir los trozos y poner la voz original ----------
register('avatar.join', async ({ id }) => {
  const p = await getProject(id);
  const A = p.data.avatar;
  await updateProject(id, { progress: 'Uniendo los trozos y poniendo tu voz original…', percent: 95 });
  const dir = path.join(WORK_DIR, `avj_${id}_${Date.now()}`); fs.mkdirSync(dir, { recursive: true });
  try {
    const files = [];
    for (const [i, c] of A.chunks.entries()) files.push(await toLocal(c.ref, path.join(dir, `${i}.mp4`)));
    const first = await probe(files[0]);
    // el resultado tiene el mismo tamaño que tu vídeo original (si un trozo viene en otro formato, se encaja sin deformarlo)
    const W = Math.round((A.w || first.width || 720) / 2) * 2, H = Math.round((A.h || first.height || 1280) / 2) * 2;
    // cada trozo se ajusta a su duración original (así la imagen y la voz siguen sincronizadas aunque la IA devuelva algún fotograma de más o de menos)
    const vf = files.map((_, i) => `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=1,trim=duration=${A.chunks[i].dur}[v${i}]`).join(';')
      + ';' + files.map((_, i) => `[v${i}]`).join('') + `concat=n=${files.length}:v=1:a=0[v]`;
    const src = inputPath(p.source), out = path.join(dir, 'avatar.mp4');
    const hasA = (await probe(src)).hasAudio;
    await ffmpeg([...files.flatMap(f => ['-i', f]), ...(hasA ? ['-i', src] : []), '-filter_complex', vf, '-map', '[v]', ...(hasA ? ['-map', `${files.length}:a:0`] : []),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...(hasA ? ['-c:a', 'aac', '-b:a', '192k'] : []), '-shortest', '-movflags', '+faststart', out]);
    const info = await probe(out);
    const ref = await saveFile(out, `avatar_${id}.mp4`);
    await removeFile(p.output);
    for (const c of A.chunks) { if (c.ref !== c.part) await removeFile(c.ref).catch(() => {}); await removeFile(c.part).catch(() => {}); }
    await updateProject(id, { status: 'ready', ready_at: new Date().toISOString(), output: ref, duration: info.duration, progress: 'Avatar listo', percent: 100,
      data: { ...p.data, avatar: { ...A, chunks: A.chunks.map(c => ({ ss: c.ss, dur: c.dur })) } } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, (p, msg) => updateProject(p.id, { status: 'error', error: msg, progress: null }));
