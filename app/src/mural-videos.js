'use strict';

/**
 * app/src/mural-videos.js — davileles/teamrausch
 *
 * Vídeos dos alunos no mural da TV.
 *
 * COMO O VÍDEO CHEGA
 *   O admin escolhe o vídeo da galeria do celular. O arquivo sobe em pedaços
 *   (PARTE_MAX), porque o Cloudflare recusa corpo acima de 100 MB e um vídeo
 *   de 1 minuto do iPhone passa disso fácil. Cada pedaço diz em que byte
 *   começa (`X-Inicio`): pedaço repetido é ignorado e o envio pode ser
 *   retomado de onde parou.
 *
 * POR QUE CONVERTE
 *   Celular grava em HEVC, 4K, 60 quadros — o Chromecast antigo da TV não
 *   toca isso. O servidor converte com o ffmpeg para MP4 H.264 (cabe em
 *   1920x1080, até 30 quadros, som AAC com volume nivelado) e tira uma
 *   miniatura. Um vídeo por vez, para não disputar CPU com o resto do app.
 *
 * ONDE FICA
 *   Volume (DATA_DIR/mural-videos): `videos.json` com a lista, `<id>.mp4` e
 *   `<id>.jpg`. Não vai para o backup do GitHub (repo e tamanho).
 *
 * FOTOS (02/12/2026)
 *   O mesmo envio aceita foto (`tipo: 'foto'`). O celular já reduz a foto
 *   para JPEG antes de subir; o servidor normaliza com o ffmpeg para JPEG
 *   que cabe em 1920x1080 (`<id>.foto.jpg`) e tira a miniatura. Na TV a
 *   foto fica `segundosPorSlide` no ar.
 *
 * QUANDO APARECE NA TV
 *   Só item pronto, ligado, com a autorização do aluno marcada e dentro da
 *   data (`ate` em branco = sem fim). Cada vídeo/foto aparece uma vez por
 *   rodada do mural, espalhados entre as outras telas (tv.html).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DIR = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'mural-videos');
const INDICE = path.join(DIR, 'videos.json');
const PARTE_MAX = 20 * 1024 * 1024;           // abaixo do limite do Cloudflare com folga
const ORIGINAL_MAX = 1024 * 1024 * 1024;      // 1 GB de bruto
const FOTO_MAX = 40 * 1024 * 1024;            // foto: 40 MB de bruto
const SEGUNDOS_MAX = 90;                       // corta o que passar disso
const MAX_VIDEOS = 60;
const RE_ID = /^VID-[a-f0-9]{24}$/;
const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';

function log(...a) { console.log(new Date().toISOString(), '[mural-videos]', ...a); }

function garantirDir() { fs.mkdirSync(DIR, { recursive: true }); }

function ler() {
  try {
    const l = JSON.parse(fs.readFileSync(INDICE, 'utf8'));
    return Array.isArray(l) ? l : [];
  } catch (e) { return []; }
}

function gravar(lista) {
  garantirDir();
  const tmp = INDICE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(lista, null, 2));
  fs.renameSync(tmp, INDICE);
}

function arquivos(id) {
  return {
    bruto: path.join(DIR, `${id}.bruto`),
    mp4: path.join(DIR, `${id}.mp4`),
    jpg: path.join(DIR, `${id}.jpg`),
    foto: path.join(DIR, `${id}.foto.jpg`),
  };
}

function apagarSeExiste(arq) { try { fs.unlinkSync(arq); } catch (_) { /* já não existia */ } }

function hojeLocal() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

const texto = (x, max) => String(x == null ? '' : x).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const dataOk = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : '');

/** O que a tela do admin recebe. */
function publico(v) {
  return {
    id: v.id, tipo: v.tipo === 'foto' ? 'foto' : 'video', titulo: v.titulo, autorizou: Boolean(v.autorizou), ativo: v.ativo !== false,
    ate: v.ate || '', estado: v.estado, erro: v.erro || null, criadoEm: v.criadoEm,
    duracao: v.duracao || null, largura: v.largura || null, altura: v.altura || null,
    bytes: v.bytes || null, recebido: v.recebido || 0, tamanhoOriginal: v.tamanhoOriginal || 0,
    noAr: noAr(v, hojeLocal()),
  };
}

function noAr(v, hoje) {
  return v.estado === 'pronto' && v.ativo !== false && Boolean(v.autorizou) && (!v.ate || v.ate >= hoje);
}

function listar() { return ler().map(publico); }

function espacoUsado() {
  let total = 0;
  try {
    for (const nome of fs.readdirSync(DIR)) {
      try { total += fs.statSync(path.join(DIR, nome)).size; } catch (_) { /* sumiu */ }
    }
  } catch (_) { /* pasta ainda não existe */ }
  return total;
}

/* ------------------------------- envio ---------------------------------- */

function iniciar({ titulo, autorizou, ate, tamanho, nome, tipo }) {
  const foto = tipo === 'foto';
  const n = Number(tamanho);
  if (!Number.isFinite(n) || n <= 0) throw erro400('Arquivo vazio.');
  if (foto && n > FOTO_MAX) throw erro400('Foto acima de 40 MB. Escolha outra.');
  if (n > ORIGINAL_MAX) throw erro400('Vídeo acima de 1 GB. Corte no celular antes de subir.');
  const lista = ler();
  if (lista.length >= MAX_VIDEOS) throw erro400(`Já são ${MAX_VIDEOS} vídeos e fotos. Remova algum antes de subir outro.`);
  const id = 'VID-' + crypto.randomBytes(12).toString('hex');
  const v = {
    id,
    tipo: foto ? 'foto' : 'video',
    titulo: texto(titulo, 80),
    nomeOriginal: texto(nome, 120),
    autorizou: Boolean(autorizou),
    ativo: true,
    ate: dataOk(ate),
    estado: 'recebendo',
    tamanhoOriginal: n,
    recebido: 0,
    criadoEm: new Date().toISOString(),
  };
  garantirDir();
  fs.writeFileSync(arquivos(id).bruto, Buffer.alloc(0));
  lista.unshift(v);
  gravar(lista);
  log('novo envio', v.tipo, id, Math.round(n / 1048576) + ' MB');
  return { id, parteMax: PARTE_MAX };
}

/** Grava um pedaço. Devolve quantos bytes o servidor já tem. */
function receberParte(id, inicio, buf) {
  if (!RE_ID.test(id)) throw erro404();
  const lista = ler();
  const v = lista.find((x) => x.id === id);
  if (!v) throw erro404();
  if (v.estado !== 'recebendo') return { recebido: v.tamanhoOriginal };
  const arq = arquivos(id).bruto;
  let atual = 0;
  try { atual = fs.statSync(arq).size; } catch (_) { throw erro400('Envio perdido. Comece de novo.'); }
  const ini = Number(inicio);
  if (!Number.isFinite(ini) || ini < 0) throw erro400('Pedaço sem posição.');
  if (!Buffer.isBuffer(buf) || !buf.length) throw erro400('Pedaço vazio.');
  if (ini + buf.length <= atual) return { recebido: atual };       // repetido
  if (ini !== atual) {
    const e = new Error('Pedaço fora de ordem.'); e.status = 409; e.recebido = atual; throw e;
  }
  if (atual + buf.length > v.tamanhoOriginal) throw erro400('O arquivo ficou maior que o informado.');
  fs.appendFileSync(arq, buf);
  v.recebido = atual + buf.length;
  gravar(lista);
  return { recebido: v.recebido };
}

function concluir(id) {
  if (!RE_ID.test(id)) throw erro404();
  const lista = ler();
  const v = lista.find((x) => x.id === id);
  if (!v) throw erro404();
  if (v.estado !== 'recebendo') return publico(v);
  let atual = 0;
  try { atual = fs.statSync(arquivos(id).bruto).size; } catch (_) { /* tratado abaixo */ }
  if (atual !== v.tamanhoOriginal) {
    throw erro400(`Faltam partes do arquivo (${atual} de ${v.tamanhoOriginal} bytes).`);
  }
  v.estado = 'na-fila';
  gravar(lista);
  enfileirar(id);
  return publico(v);
}

/* ------------------------------ conversão ------------------------------- */

const fila = [];
let convertendo = null;

function enfileirar(id) {
  if (!fila.includes(id) && convertendo !== id) fila.push(id);
  setImmediate(proximo);
}

function rodar(args, limiteMs) {
  return new Promise((resolve, reject) => {
    let saida = '';
    let p;
    try { p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return reject(e); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} }, limiteMs);
    p.stderr.on('data', (d) => { saida = (saida + d.toString()).slice(-6000); });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolve(saida);
      else reject(new Error(`ffmpeg saiu com ${code}: ${saida.split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    });
  });
}

function atualizar(id, mudanca) {
  const lista = ler();
  const v = lista.find((x) => x.id === id);
  if (!v) return null;
  Object.assign(v, mudanca);
  gravar(lista);
  return v;
}

/** Duração e tamanho saem do próprio log do ffmpeg (não precisa de ffprobe). */
function medir(log) {
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(log);
  const linhas = log.split('\n').filter((l) => /Stream #\d+:\d+.*Video:/.test(l));
  const ultima = linhas[linhas.length - 1] || '';
  const r = /, (\d{2,5})x(\d{2,5})/.exec(ultima);
  return {
    duracao: d ? Math.round(Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) : null,
    largura: r ? Number(r[1]) : null,
    altura: r ? Number(r[2]) : null,
  };
}

/** Foto: JPEG que cabe em 1920x1080 + miniatura. */
async function converterFoto(id) {
  const a = arquivos(id);
  const tmp = a.foto + '.tmp.jpg';
  atualizar(id, { estado: 'convertendo', erro: null });
  log('convertendo foto', id);
  const saida = await rodar([
    '-hide_banner', '-y', '-i', a.bruto, '-frames:v', '1',
    '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-q:v', '3', '-f', 'image2', tmp,
  ], 2 * 60 * 1000);
  fs.renameSync(tmp, a.foto);
  await rodar(['-hide_banner', '-y', '-i', a.foto, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', a.jpg], 60 * 1000)
    .catch((e) => log('miniatura falhou', id, e.message));
  const m = medir(saida);
  let bytes = null;
  try { bytes = fs.statSync(a.foto).size; } catch (_) { /* conferido abaixo */ }
  if (!bytes) throw new Error('A conversão não gerou arquivo.');
  apagarSeExiste(a.bruto);
  atualizar(id, { estado: 'pronto', bytes, largura: m.largura, altura: m.altura, duracao: null,
    convertidoEm: new Date().toISOString() });
  try { require('./mural-tv').invalidar(); } catch (_) { /* mural é acessório */ }
  log('foto pronta', id, `${m.largura}x${m.altura}`, Math.round(bytes / 1024) + ' KB');
}

async function converter(id) {
  const v0 = ler().find((x) => x.id === id);
  if (v0 && v0.tipo === 'foto') return converterFoto(id);
  const a = arquivos(id);
  const tmp = a.mp4 + '.tmp.mp4';
  atualizar(id, { estado: 'convertendo', erro: null });
  log('convertendo', id);
  const inicio = Date.now();
  const saida = await rodar([
    '-hide_banner', '-y', '-i', a.bruto,
    '-t', String(SEGUNDOS_MAX),
    '-map', '0:v:0', '-map', '0:a:0?',
    // Cabe em 1920x1080 sem esticar; lados pares (exigência do H.264).
    '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
    '-fpsmax', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-profile:v', 'high', '-level:v', '4.1',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-movflags', '+faststart',
    tmp,
  ], 15 * 60 * 1000);
  fs.renameSync(tmp, a.mp4);
  await rodar(['-hide_banner', '-y', '-ss', '1', '-i', a.mp4, '-frames:v', '1',
    '-vf', 'scale=480:-2', '-q:v', '4', a.jpg], 60 * 1000).catch(() =>
    rodar(['-hide_banner', '-y', '-i', a.mp4, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', a.jpg], 60 * 1000)
  ).catch((e) => log('miniatura falhou', id, e.message));
  // A saída é a última "Stream ... Video:" do log: já com o tamanho convertido.
  const m = medir(saida);
  let bytes = null;
  try { bytes = fs.statSync(a.mp4).size; } catch (_) { /* conferido abaixo */ }
  if (!bytes) throw new Error('A conversão não gerou arquivo.');
  apagarSeExiste(a.bruto);
  atualizar(id, { estado: 'pronto', bytes, ...m, convertidoEm: new Date().toISOString() });
  try { require('./mural-tv').invalidar(); } catch (_) { /* mural é acessório */ }
  log('pronto', id, `${m.largura}x${m.altura}`, `${m.duracao}s`, Math.round(bytes / 1048576 * 10) / 10 + ' MB',
    `em ${Math.round((Date.now() - inicio) / 1000)}s`);
}

async function proximo() {
  if (convertendo || !fila.length) return;
  convertendo = fila.shift();
  const id = convertendo;
  try {
    if (!ler().some((v) => v.id === id)) return;   // removido enquanto esperava
    await converter(id);
  } catch (e) {
    log('falhou', id, e.message);
    apagarSeExiste(arquivos(id).mp4 + '.tmp.mp4');
    apagarSeExiste(arquivos(id).foto + '.tmp.jpg');
    const ehFoto = (ler().find((x) => x.id === id) || {}).tipo === 'foto';
    const amigavel = /ENOENT/.test(e.message) && /spawn/.test(e.message)
      ? 'O conversor de vídeo (ffmpeg) não está instalado no servidor.'
      : (ehFoto ? 'Não consegui ler esta foto. Tente outra (JPEG ou PNG).'
        : 'Não consegui converter este vídeo. Tente outro arquivo ou grave de novo.');
    atualizar(id, { estado: 'erro', erro: amigavel, erroTecnico: e.message.slice(0, 500) });
  } finally {
    convertendo = null;
    setImmediate(proximo);
  }
}

/* ------------------------------ edição ---------------------------------- */

function editar(id, campos) {
  if (!RE_ID.test(id)) throw erro404();
  const mudanca = {};
  if (campos.titulo !== undefined) mudanca.titulo = texto(campos.titulo, 80);
  if (campos.autorizou !== undefined) mudanca.autorizou = Boolean(campos.autorizou);
  if (campos.ativo !== undefined) mudanca.ativo = Boolean(campos.ativo);
  if (campos.ate !== undefined) mudanca.ate = dataOk(campos.ate);
  const v = atualizar(id, mudanca);
  if (!v) throw erro404();
  return publico(v);
}

function remover(id) {
  if (!RE_ID.test(id)) throw erro404();
  const lista = ler();
  const i = lista.findIndex((x) => x.id === id);
  if (i < 0) throw erro404();
  lista.splice(i, 1);
  gravar(lista);
  const a = arquivos(id);
  for (const arq of [a.bruto, a.mp4, a.jpg, a.foto, a.mp4 + '.tmp.mp4', a.foto + '.tmp.jpg']) apagarSeExiste(arq);
  log('removido', id);
  return { ok: true };
}

/** Caminho do arquivo para a rota pública (TV e prévia do admin). */
function caminhoDe(id, tipo) {
  if (!RE_ID.test(id)) return null;
  const v = ler().find((x) => x.id === id);
  if (!v || v.estado !== 'pronto') return null;
  const a = arquivos(id);
  const arq = tipo === 'jpg' ? a.jpg : tipo === 'foto.jpg' ? a.foto : a.mp4;
  return fs.existsSync(arq) ? arq : null;
}

/** O que a TV recebe no feed: só vídeos/fotos no ar, sem dado pessoal além do título. */
function paraTv() {
  const hoje = hojeLocal();
  return ler().filter((v) => noAr(v, hoje)).map((v) => ({
    id: v.id,
    tipo: v.tipo === 'foto' ? 'foto' : 'video',
    titulo: v.titulo || '',
    url: v.tipo === 'foto' ? `/tv-api/videos/${v.id}.foto.jpg` : `/tv-api/videos/${v.id}.mp4`,
    duracao: v.duracao || null,
    largura: v.largura || null,
    altura: v.altura || null,
  }));
}

/* ------------------------------ arranque -------------------------------- */

/** No boot: retoma conversão interrompida por deploy; envio parado há 1 dia some. */
function retomar() {
  const lista = ler();
  let mudou = false;
  const limite = Date.now() - 24 * 3600 * 1000;
  for (let i = lista.length - 1; i >= 0; i--) {
    const v = lista[i];
    const a = arquivos(v.id);
    if (v.estado === 'na-fila' || v.estado === 'convertendo') {
      if (fs.existsSync(a.bruto)) { v.estado = 'na-fila'; fila.push(v.id); }
      else { v.estado = 'erro'; v.erro = 'O arquivo original se perdeu. Suba de novo.'; }
      mudou = true;
    } else if (v.estado === 'recebendo' && Date.parse(v.criadoEm) < limite) {
      apagarSeExiste(a.bruto);
      lista.splice(i, 1);
      mudou = true;
    }
  }
  if (mudou) gravar(lista);
  if (fila.length) { log('retomando', fila.length, 'conversão(ões)'); setImmediate(proximo); }
}

function erro400(msg) { const e = new Error(msg); e.status = 400; return e; }
function erro404() { const e = new Error('Vídeo ou foto não encontrado.'); e.status = 404; return e; }

try { retomar(); } catch (e) { log('falha ao retomar:', e.message); }

module.exports = {
  PARTE_MAX, ORIGINAL_MAX, FOTO_MAX, SEGUNDOS_MAX,
  listar, espacoUsado, iniciar, receberParte, concluir, editar, remover, caminhoDe, paraTv,
};
