'use strict';

const express = require('express');
const path = require('path');
const store = require('./store');
const wellhub = require('./wellhub');
const pollerPortal = require('./poller-portal');
const wellhubPortal = require('./wellhub-portal');
const checkinsStore = require('./checkins-store');
const matriculas = require('./matriculas-store');
const alertasFrequencia = require('./alertas-frequencia');
const aniversariantes = require('./aniversariantes-dia');
const relatorioDiario = require('./relatorio-diario');
const agendadorMensagens = require('./agendador-mensagens');
const conquistas = require('./conquistas-mensagens');
const metaMensal = require('./meta-mensal-mensagens');
const resumoGrupo = require('./resumo-grupo');
const boasVindasExperimental = require('./boas-vindas-experimental');
const funcionalAviso = require('./funcional-aviso');
const boasVindasApp = require('./boas-vindas-app');
const planilhaAlunos = require('./planilha-alunos');
const configApp = require('./config');
const { lerCheckin } = require('./payload-map');
const agendaStore = require('./agenda-store');
const presencas = require('./presencas');
const presencasPendentes = require('./presencas-pendentes');

const app = express();
const PORTA = process.env.PORT || 3000;
const TOKEN_PAINEL = process.env.PANEL_TOKEN || '';
const TOKEN_CATRACA = process.env.DEVICE_TOKEN || '';
const ACEITAR_SEM_ASSINATURA = String(process.env.ACEITAR_SEM_ASSINATURA || 'false') === 'true';

// App Android/iOS (pasta mobile/): as telas rodam empacotadas dentro do app,
// na origem capacitor://localhost (iPhone) ou https://localhost (Android), e
// chamam /agenda-api aqui. Só essas origens são liberadas, e só nessa rota. A
// sessão vai no cabeçalho Authorization (sem cookie), então não há credencial
// de navegador em jogo.
const ORIGENS_APP = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost', 'ionic://localhost']);
app.use('/agenda-api', (req, res, next) => {
  const origem = req.headers.origin;
  if (origem && ORIGENS_APP.has(origem)) {
    res.setHeader('Access-Control-Allow-Origin', origem);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Anexo-Nome, X-Anexo-Tipo, X-Inicio');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

app.use(express.json({
  limit: '256kb',
  verify: (req, _res, buf) => { req.corpoBruto = buf; },
}));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Agendamento de horários: login por telefone, reserva e configurações
app.use('/agenda-api', require('./rotas-agenda').rotas);

// Tablet da entrada: confirmação de presença e cadastro, sem login
app.use('/totem-api', require('./rotas-totem').rotas);

// Mural da TV do estúdio (Chromecast) — leitura aberta, só primeiro nome
app.use('/tv-api', require('./rotas-tv').rotas);

function log(...args) { console.log(new Date().toISOString(), ...args); }

/* ---------------------------------------------------------------------------
   Webhook do Wellhub — chega sozinho, assim que o aluno faz check-in no app
--------------------------------------------------------------------------- */
app.post('/wellhub/webhook/checkin', (req, res) => {
  const assinatura = req.get('X-Gympass-Signature');
  const conferencia = wellhub.assinaturaConfere(req.corpoBruto || Buffer.from(''), assinatura);

  if (!conferencia.valida && !ACEITAR_SEM_ASSINATURA) {
    log('[webhook] assinatura recusada:', conferencia.motivo);
    return res.status(401).json({ erro: 'Assinatura inválida.' });
  }
  if (!conferencia.valida) log('[webhook] ATENÇÃO: aceito sem conferir assinatura —', conferencia.motivo);

  let checkin;
  try {
    checkin = lerCheckin(req.body);
  } catch (erro) {
    log('[webhook] payload ilegível:', erro.message);
    return res.status(400).json({ erro: 'Payload fora do formato esperado.' });
  }

  if (!checkin.gympassId) {
    log('[webhook] payload sem Wellhub ID:', JSON.stringify(req.body).slice(0, 400));
    return res.status(400).json({ erro: 'Payload sem Wellhub ID.' });
  }

  const salvo = store.salvarCheckin(checkin);
  log('[webhook] check-in recebido:', salvo.gympassId, salvo.nome || '');

  // Responde rápido: o Wellhub tem timeout e reenvia em caso de demora.
  res.status(200).json({ recebido: true });

  if (String(process.env.VALIDAR_AUTOMATICO || 'false') === 'true') {
    validar(salvo, 'automatico').catch((e) => log('[auto] falhou:', e.message));
  }
});

/* ---------------------------------------------------------------------------
   Núcleo da validação — usado pelo painel, pela catraca e pelo modo automático
--------------------------------------------------------------------------- */
async function validar(checkin, origem) {
  if (store.situacao(checkin) === 'validado') {
    return { ok: true, jaValidado: true, motivo: 'Este check-in já estava validado.' };
  }
  if (store.situacao(checkin) === 'expirado') {
    store.marcar(checkin.id, 'recusado', { origem, motivo: 'Janela de validade encerrada.' });
    return { ok: false, motivo: 'Janela de validade encerrada. Peça um novo check-in no app.' };
  }

  const r = await wellhub.validarAcesso(checkin.gympassId, checkin.gymId || wellhub.GYM_ID);

  // Falha de rede não vira recusa: o check-in continua aguardando para nova tentativa.
  if (!r.ok && r.rede) {
    log('[validar] rede falhou para', checkin.gympassId);
    return { ok: false, tentarDeNovo: true, motivo: r.motivo };
  }

  store.marcar(checkin.id, r.ok ? 'validado' : 'recusado', { origem, motivo: r.motivo });

  // O histórico de frequência não pode depender só do poller do portal: quando
  // a API oficial estiver liberada, o check-in chega por aqui e precisa contar
  // do mesmo jeito. `checkins-store` deduplica por aluno e dia, então os dois
  // caminhos podem registrar o mesmo treino sem duplicar.
  if (r.ok) {
    try {
      checkinsStore.registrar({
        gympassId: checkin.gympassId,
        nome: [checkin.nome, checkin.sobrenome].filter(Boolean).join(' ') || null,
        produto: checkin.produto || null,
        criadoEm: checkin.criadoEm || new Date().toISOString(),
      }, origem === 'catraca' ? 'catraca' : 'webhook');
    } catch (e) {
      log('[validar] não consegui gravar no histórico:', e.message);
    }
  }

  log('[validar]', checkin.gympassId, r.ok ? 'LIBERADO' : `NEGADO (${r.motivo})`, `via ${origem}`);
  return { ok: r.ok, motivo: r.motivo, simulado: r.simulado };
}

/* ---------------------------------------------------------------------------
   API do painel da recepção
--------------------------------------------------------------------------- */
function exigirPainel(req, res, next) {
  if (!TOKEN_PAINEL) return next(); // sem token configurado, acesso liberado
  if (req.get('X-Panel-Token') === TOKEN_PAINEL) return next();
  return res.status(401).json({ erro: 'Token do painel inválido.' });
}

const painel = express.Router();
painel.use(exigirPainel);

painel.get('/resumo', (_req, res) => {
  res.json({ ...store.resumo(), simulacao: wellhub.SIMULAR });
});

painel.get('/checkins', (req, res) => {
  res.json(store.listarCheckins({
    situacao: req.query.situacao,
    busca: req.query.busca,
    limite: Number(req.query.limite || 100),
  }));
});

painel.post('/checkins/:id/validar', async (req, res) => {
  const alvo = store.listarCheckins({ situacao: 'todos', limite: 5000 })
    .find((c) => c.id === req.params.id);
  if (!alvo) return res.status(404).json({ erro: 'Check-in não encontrado.' });
  res.json(await validar(alvo, 'recepcao'));
});

/** Recepção digita o Wellhub ID direto (aluno esqueceu de mostrar a tela). */
painel.post('/validar-por-id', async (req, res) => {
  const gympassId = String(req.body.gympassId || '').trim();
  if (!gympassId) return res.status(400).json({ erro: 'Informe o Wellhub ID.' });

  const ativo = store.checkinAtivo(gympassId);
  if (!ativo) {
    return res.status(404).json({
      ok: false,
      motivo: 'Nenhum check-in ativo. O aluno precisa fazer o check-in no app do Wellhub.',
    });
  }
  res.json(await validar(ativo, 'recepcao'));
});

painel.get('/alunos', (_req, res) => res.json(store.listarAlunos()));

/** Vincula QR/PIN ao aluno, aqui e no Wellhub. */
painel.put('/alunos/:gympassId/codigo', async (req, res) => {
  const { gympassId } = req.params;
  const codigo = String(req.body.codigo || '').trim();
  const resposta = await wellhub.gravarCodigo(gympassId, codigo, codigo ? 'POST' : 'DELETE');
  store.definirCodigo(gympassId, codigo || null);
  res.json({ ok: resposta.ok, status: resposta.status, codigo: codigo || null });
});

app.use('/api', painel);

/* ---------------------------------------------------------------------------
   Catraca / totem — recebe o código lido e devolve abrir: true | false
--------------------------------------------------------------------------- */
app.post('/acesso', async (req, res) => {
  if (TOKEN_CATRACA && req.get('X-Device-Token') !== TOKEN_CATRACA) {
    return res.status(401).json({ abrir: false, mensagem: 'Dispositivo não autorizado.' });
  }

  const entrada = String(req.body.codigo || req.body.gympassId || '').trim();
  if (!entrada) return res.status(400).json({ abrir: false, mensagem: 'Nenhum código recebido.' });

  const aluno = store.alunoPorCodigo(entrada);
  const gympassId = aluno ? aluno.gympassId : entrada;
  const ativo = store.checkinAtivo(gympassId);

  if (!ativo) {
    return res.json({
      abrir: false,
      mensagem: 'Sem check-in ativo. Abra o app do Wellhub e faça o check-in.',
    });
  }

  const r = await validar(ativo, 'catraca');
  res.json({
    abrir: r.ok,
    nome: [ativo.nome, ativo.sobrenome].filter(Boolean).join(' ') || null,
    mensagem: r.ok ? 'Acesso liberado.' : r.motivo,
  });
});

/* ---------------------------------------------------------------------------
   Utilitários
--------------------------------------------------------------------------- */
/* Token do painel aceito na querystring (?token=) ou no cabeçalho X-Panel-Token.
   A querystring existe para você conseguir abrir isto do celular, sem ferramenta. */
function tokenPainelConfere(req) {
  const esperado = process.env.PANEL_TOKEN || '';
  if (!esperado) return true; // sem token configurado, acesso liberado
  return req.query.token === esperado || req.get('X-Panel-Token') === esperado;
}

/* ---------------------------------------------------------------------------
   CONFERÊNCIA DA PRESENÇA DO TOTEM

   A presença do tablet é gestão: aparece na Lista do dia e nunca entra na
   cobrança, que é só check-in do Wellhub (ver `presencas.js`).

   Isto é o panorama de uso: quanto por dia, quanto casa com uma ficha e
   quanto não casa. Presença que não casa com matrícula não aparece com nome
   certo na Lista do dia nem entra no cruzamento com o Wellhub — o telefone
   digitado no tablet não bate com nenhum cadastro.

   Protegido por PANEL_TOKEN, GET, para abrir do celular.
--------------------------------------------------------------------------- */
app.get('/presencas/resumo', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 365);
  const ate = checkinsStore.hojeLocal();
  const de = new Date(Date.parse(ate + 'T00:00:00Z') - ((dias - 1) * 86400000))
    .toISOString().slice(0, 10);

  const lista = agendaStore.listarPresencas({ de, ate });
  const porDia = {};
  const semFicha = [];
  const comFicha = new Set();
  const cache = new Map();

  for (const p of lista) {
    porDia[p.data] = (porDia[p.data] || 0) + 1;
    if (!cache.has(p.telefone)) {
      const m = matriculas.porTelefone(p.telefone);
      cache.set(p.telefone, m || null);
    }
    const m = cache.get(p.telefone);
    if (m) comFicha.add(m.id);
    else semFicha.push({ data: p.data, hora: p.hora, nome: p.nome || null, telefone: p.telefone });
  }

  // Adesão ao tablet entre os mensalistas: quantos já confirmaram alguma vez.
  const mensalistas = matriculas.listar().filter((m) => m.ativo && m.vinculo === 'mensalista');
  const mensalistasComPresenca = mensalistas.filter((m) => comFicha.has(m.id)).length;

  res.json({
    ok: true,
    janela: { de, ate, dias },
    uso: presencas.situacao(),
    total: lista.length,
    alunosDistintos: comFicha.size,
    semFicha: semFicha.length,
    mensalistas: {
      ativos: mensalistas.length,
      comAlgumaPresenca: mensalistasComPresenca,
      semNenhuma: mensalistas.length - mensalistasComPresenca,
    },
    porDia: Object.fromEntries(Object.entries(porDia).sort()),
    exemplosSemFicha: semFicha.slice(0, 20),
  });
});

/* Dispara um e-mail (e WhatsApp, se houver) de teste. Protegido por PANEL_TOKEN. */
app.get('/wellhub/teste-aviso', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await pollerPortal.testarAviso();
    res.json(r);
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* Reimporta `teamrausch/checkins-historico.json` (repo privado) para dentro do
   histórico de check-ins. Roda sozinho no boot; isto é para rodar de novo depois
   de atualizar o arquivo com um relatório novo do portal, sem esperar deploy.
   Seguro repetir: a chave `gympassId|data` deduplica. Protegido por PANEL_TOKEN. */
app.all('/wellhub/checkins/importar-historico', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    res.json(await checkinsStore.importarHistorico());
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* Reaplica os telefones de `teamrausch/telefones.json` (repo privado) nas
   matrículas que ainda estão sem telefone. Nunca sobrescreve o que já foi
   preenchido na ficha. Roda sozinho no boot; isto é para rodar de novo depois
   de atualizar o arquivo, sem esperar deploy. Protegido por PANEL_TOKEN. */
app.get('/matriculas/telefones/aplicar', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    res.json(await matriculas.complementarTelefones());
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* Resolve as grades antigas que ficaram com dois horários no mesmo dia: fica o
   mais cedo do dia. Mostra o que faria; só mexe com `?aplicar=1`. Protegido por
   PANEL_TOKEN. Vale a pena rodar seco antes e conferir a lista. */
app.all('/matriculas/grade/reduzir', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const aplicar = String(req.query.aplicar || req.body?.aplicar || '') === '1';
  try {
    res.json(matriculas.reduzirGradesEmConflito({ seco: !aplicar }));
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* Passada automática de `teamrausch/wellhub-ids.json`: 60 s depois de subir e
   a cada 60 min (agendada no app.listen). Quem edita o arquivo no repositório
   não precisa de deploy nem de chamar o endpoint. Loga só quando aplica algo
   (ou quando o próprio store loga recusas). `religarSempre` na primeira
   passada: o boot de matriculas-store (aplica IDs) e o de checkins-store
   (religa órfãos) são cadeias assíncronas independentes, sem ordem garantida
   entre elas — um ID aplicado no boot pode ter chegado depois da varredura de
   órfãos do boot. */
async function reaplicarWellhubIds({ religarSempre = false } = {}) {
  try {
    const r = await matriculas.complementarWellhubIds({ silencioso: true });
    if (r && r.aplicados && r.aplicados.length) {
      const religados = checkinsStore.revincularOrfaos();
      console.log('[wellhub-ids] ' + r.aplicados.length + ' ID(s) novo(s) aplicado(s), '
        + religados.ligados + ' check-in(s) religado(s).');
      require('./gatilhos-mensagens').aulaNova('wellhub');
    } else if (religarSempre) {
      const religados = checkinsStore.revincularOrfaos();
      if (religados.ligados > 0) {
        console.log('[wellhub-ids] ' + religados.ligados + ' check-in(s) órfão(s) religado(s) após o boot.');
      }
    }
  } catch (e) {
    console.error('[wellhub-ids] reaplicação falhou:', e.message);
  }
}

/* Reaplica `teamrausch/wellhub-ids.json` (repo privado) nas fichas que ainda
   estão sem Wellhub ID. Nunca sobrescreve vínculo existente. Roda sozinho no
   boot e a cada 60 min (reaplicarWellhubIds); isto é para rodar na hora depois
   de acrescentar IDs ao arquivo. Protegido por PANEL_TOKEN. */
app.all('/matriculas/wellhub/aplicar', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await matriculas.complementarWellhubIds();
    // Órfão do mesmo ID passa a ter dono: sem esta passada, o histórico só
    // ligaria no próximo check-in da pessoa.
    const religados = checkinsStore.revincularOrfaos();
    res.json({ ...r, religados });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* ---------------------------------------------------------------------------
   Poller do portal Wellhub — estado, chave liga/desliga e ciclo sob demanda
   Tudo protegido por PANEL_TOKEN. Aceita GET para abrir direto do navegador.
--------------------------------------------------------------------------- */

/** Como está agora: modo, intervalo e relatório do último ciclo. */
app.all('/wellhub/poller', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  res.json({ ok: true, ...pollerPortal.situacao() });
});

/** Liga/desliga a confirmação automática. ?auto=true | ?auto=false */
app.all('/wellhub/poller/auto', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const bruto = req.query.auto !== undefined ? req.query.auto : (req.body || {}).auto;
  if (bruto === undefined) {
    return res.status(400).json({ ok: false, erro: 'Informe auto=true ou auto=false.' });
  }
  const ligado = bruto === true || String(bruto).toLowerCase() === 'true';
  log('[poller] auto-confirmar →', ligado);
  res.json({ ok: true, ...pollerPortal.definirAuto(ligado, 'endpoint') });
});

/**
 * Troca o refresh_token do portal sem redeploy.
 *   GET  → página com o formulário (não mostra nada sensível).
 *   POST {refresh_token} + X-Panel-Token → testa no Keycloak e, dando certo,
 *        grava no volume e passa a ser o token em uso.
 * O token vai no corpo, nunca na URL, para não ficar em log nem no histórico.
 */
app.get('/wellhub/poller/sessao', (_req, res) => {
  res.type('html').send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sessão do portal Wellhub</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#111}
label{display:block;margin:16px 0 6px;font-weight:600}input,textarea{width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #bbb;border-radius:8px}
textarea{height:160px;font-family:monospace;font-size:12px}button{margin-top:16px;padding:12px 24px;font:inherit;font-weight:600;border:0;border-radius:8px;background:#111;color:#fff;cursor:pointer}
pre{background:#f3f3f3;padding:12px;border-radius:8px;white-space:pre-wrap}</style></head><body>
<h2>Sessão do portal Wellhub</h2>
<p>Cole o <b>refresh_token</b> novo do portal. Ele é testado na hora e passa a valer sem redeploy.</p>
<label for="p">PANEL_TOKEN</label><input id="p" type="password" autocomplete="off">
<label for="r">refresh_token</label><textarea id="r" spellcheck="false"></textarea>
<button id="b">Salvar e testar</button><pre id="s" hidden></pre>
<script>
document.getElementById('b').onclick = async () => {
  const s = document.getElementById('s'); s.hidden = false; s.textContent = 'Testando…';
  try {
    const r = await fetch(location.pathname, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Panel-Token': document.getElementById('p').value.trim() },
      body: JSON.stringify({ refresh_token: document.getElementById('r').value.trim() }) });
    const d = await r.json();
    s.textContent = d.ok
      ? '✅ Sessão renovada. Vence em ' + (d.sessao.expiraEm ? new Date(d.sessao.expiraEm).toLocaleString('pt-BR') : '—')
        + '\\n\\nCiclo de teste: ' + (d.ciclo && d.ciclo.erro ? '⚠️ ' + d.ciclo.erro : 'ok, ' + ((d.ciclo && d.ciclo.pendentes.length) || 0) + ' na fila')
      : '❌ ' + d.erro;
    if (d.ok) document.getElementById('r').value = '';
  } catch (e) { s.textContent = '❌ ' + e.message; }
};
</script></body></html>`);
});

app.post('/wellhub/poller/sessao', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'PANEL_TOKEN inválido.' });
  }
  const token = String((req.body || {}).refresh_token || '').trim();
  if (token.split('.').length !== 3) {
    return res.status(400).json({ ok: false, erro: 'Isso não parece um refresh_token (esperado um JWT com dois pontos).' });
  }
  try {
    await wellhubPortal.renovarSessao(token);
  } catch (e) {
    return res.status(400).json({ ok: false, erro: 'O Wellhub recusou o token: ' + e.message });
  }
  log('[poller] refresh_token do portal trocado via /wellhub/poller/sessao');
  // Roda um ciclo já com a sessão nova, sem e-mail, para provar que a fila responde.
  let ciclo = null;
  try { ciclo = await pollerPortal.rodarUmaVez({ origem: 'manual', avisar: false }); } catch (e) { ciclo = { erro: e.message, pendentes: [] }; }
  res.json({ ok: true, sessao: wellhubPortal.situacaoSessao(), ciclo });
});

/** Roda um ciclo agora, sem esperar os 15 min. ?avisar=false suprime o e-mail. */
app.all('/wellhub/poller/rodar', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const querAvisar = String(req.query.avisar || 'true').toLowerCase() !== 'false';
  try {
    const rel = await pollerPortal.rodarUmaVez({ origem: 'manual', avisar: querAvisar });
    res.json({ ok: !rel.erro, relatorio: rel });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* ---------------------------------------------------------------------------
   Cadastro de alunos por planilha do Google

   A leitura acontece sozinha uma vez por dia (PLANILHA_ALUNOS_HORA). Estas
   rotas existem para conferir o estado e para forçar uma leitura sem esperar,
   quando alguém acabou de cadastrar um aluno e quer ver a ficha na hora.
--------------------------------------------------------------------------- */

/** Estado do agendador e o resultado da última leitura. */
app.all('/alunos/planilha', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  res.json({ ok: true, ...planilhaAlunos.situacao() });
});

/**
 * Lê a planilha agora. Só cadastra quem ainda não tem ficha; quem já existe
 * entra em `ignoradas` e nada é reescrito. `?seco=1` mostra o que aconteceria
 * sem gravar — é como se confere um link novo antes de soltá-lo na base.
 */
app.all('/alunos/planilha/sincronizar', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const seco = ['1', 'true', 'sim'].includes(String(req.query.seco || '').toLowerCase());
  try {
    const r = await planilhaAlunos.rodar({ origem: 'manual', seco });
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/**
 * Sonda o serviço de WhatsApp pela rede privada, sem enviar mensagem nenhuma.
 * Existe porque "fetch failed" no envio não distingue nome de serviço errado
 * de porta errada, e o hostname interno só aparece no painel do Railway.
 *
 *   /wellhub/whatsapp/sondar?token=...&host=whatsapp&porta=8080
 *
 * Restrito à rede interna do Railway de propósito: este endpoint não serve
 * para buscar endereço arbitrário.
 */
app.all('/wellhub/whatsapp/sondar', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const q = { ...(req.body || {}), ...req.query };
  const bruto = String(q.host || 'whatsapp').trim().toLowerCase();
  const porta = Number(q.porta || 8080);
  const caminho = String(q.caminho || '/status');

  if (!/^[a-z0-9][a-z0-9-]*(\.railway\.internal)?$/.test(bruto)) {
    return res.status(400).json({ ok: false, erro: 'Host inválido. Use só o nome do serviço.' });
  }
  if (!Number.isInteger(porta) || porta < 1 || porta > 65535) {
    return res.status(400).json({ ok: false, erro: 'Porta inválida.' });
  }
  if (!/^\/[a-z0-9/_-]*$/.test(caminho)) {
    return res.status(400).json({ ok: false, erro: 'Caminho inválido.' });
  }

  const host = bruto.endsWith('.railway.internal') ? bruto : `${bruto}.railway.internal`;
  const alvo = `http://${host}:${porta}${caminho}`;

  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 8000);
  try {
    const r = await fetch(alvo, { signal: controle.signal });
    const corpo = (await r.text().catch(() => '')).slice(0, 300);
    res.json({ ok: r.ok, alvo, status: r.status, corpo });
  } catch (e) {
    res.json({ ok: false, alvo, erro: pollerPortal.motivoDeRede(e) });
  } finally {
    clearTimeout(timer);
  }
});

/* ---------------------------------------------------------------------------
   Frequência — panorama e aviso, abríveis do celular com ?token=PANEL_TOKEN
--------------------------------------------------------------------------- */

/** Quem está devendo treino na janela. ?dias=7 &todos=1 mostra a base inteira. */
app.all('/wellhub/frequencia', (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const painel = alertasFrequencia.montarPainel({
      dias: Number(req.query.dias) || undefined,
      vinculo: req.query.vinculo === 'todos' ? null : undefined,
    });
    const so = String(req.query.so || 'devendo');
    res.json({
      ok: true,
      janela: painel.janela,
      resumo: painel.resumo,
      checkins: checkinsStore.resumo(),
      alunos: so === 'todos' ? painel.alunos : painel.alunos.filter(
        (a) => a.situacao === 'atrasado' || a.situacao === 'critico'),
    });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/** Dispara o aviso de frequência agora. ?enviar=1 manda; sem isso, só mostra. */
app.all('/wellhub/frequencia/aviso', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await alertasFrequencia.rodar({
      avisar: String(req.query.enviar || '') === '1',
      mesmoSemDevedores: true,
    });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/**
 * Aniversariantes de hoje, do jeito que a operação recebe às 5h30.
 * ?enviar=1 manda para o grupo; sem isso é só pré-visualização.
 * ?data=YYYY-MM-DD confere outro dia sem esperar ele chegar.
 */
app.all('/wellhub/aniversariantes', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await aniversariantes.rodar({
      data: req.query.data || undefined,
      avisar: String(req.query.enviar || '') === '1',
      mesmoSemNinguem: true,
    });
    res.json({ ok: true, ...r, agendador: aniversariantes.situacao() });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/**
 * Fechamento do dia anterior, do jeito que a operação recebe de manhã.
 * ?enviar=1 manda para o grupo; sem isso é só pré-visualização.
 * ?data=YYYY-MM-DD refaz o relatório de outro dia — inclusive de meses
 * anteriores, porque o panorama segue o mês da data pedida e não o de hoje.
 */
app.all('/wellhub/relatorio', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  const data = String(req.query.data || '');
  if (data && !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    return res.status(400).json({ ok: false, erro: 'Data inválida. Use AAAA-MM-DD.' });
  }
  try {
    const r = await relatorioDiario.rodar({
      data: data || undefined,
      avisar: String(req.query.enviar || '') === '1',
    });
    res.json({ ok: true, ...r, agendador: relatorioDiario.situacao() });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

/* ---------------------------------------------------------------------------
   WhatsApp — pareamento do número pela rede privada

   O serviço de WhatsApp não tem domínio público de propósito: quem fala com
   ele é este app, pela rede interna do Railway. Mas o pareamento precisa de um
   QR na tela, e o `/qr` de lá só aceita token em cabeçalho — coisa que o
   navegador não manda. Estas rotas fazem a ponte: abra
   `/whatsapp/qr?token=SEU_PANEL_TOKEN` no celular e leia o código.

   O QR do WhatsApp expira em segundos, então a página recarrega sozinha
   enquanto o número não estiver conectado.
--------------------------------------------------------------------------- */
function baseDoWhatsApp() {
  const c = configApp.ler();
  const bruta = String((c.envio && c.envio.url) || process.env.WHATSAPP_URL || '').trim();
  if (!bruta) return null;
  // O endereço configurado aponta para o endpoint de envio; o QR mora na raiz.
  return bruta.replace(/\/+$/, '').replace(/\/(enviar|qr|status)$/i, '');
}

function tokenDoWhatsApp() {
  const c = configApp.ler();
  return String((c.envio && c.envio.token) || process.env.WHATSAPP_TOKEN || '').trim();
}

async function buscarNoWhatsApp(caminho) {
  const base = baseDoWhatsApp();
  if (!base) {
    const e = new Error('Endereço do serviço de WhatsApp não configurado. Preencha Configurações → Técnica ou WHATSAPP_URL.');
    e.semEndereco = true;
    throw e;
  }
  const cabecalhos = {};
  const t = tokenDoWhatsApp();
  if (t) cabecalhos.Authorization = /^Bearer /i.test(t) ? t : `Bearer ${t}`;

  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 10000);
  try {
    const r = await fetch(`${base}${caminho}`, { headers: cabecalhos, signal: controle.signal });
    return {
      status: r.status,
      corpo: await r.text(),
      tipo: r.headers.get('content-type') || '',
      alvo: `${base}${caminho}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

app.get('/whatsapp/qr', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await buscarNoWhatsApp('/qr');
    if (r.tipo.includes('json')) return res.status(r.status).type('json').send(r.corpo);

    let html = r.corpo;
    const jaConectado = /ligado ao n[úu]mero/i.test(html);
    if (!jaConectado && html.includes('</head>')) {
      html = html.replace('</head>', '<meta http-equiv="refresh" content="12"></head>');
    }
    res.status(r.status).type('html').send(html);
  } catch (e) {
    res.status(e.semEndereco ? 400 : 502)
      .json({ ok: false, erro: e.semEndereco ? e.message : pollerPortal.motivoDeRede(e) });
  }
});

/* Situação da conexão em JSON: útil para conferir sem abrir a página do QR. */
app.get('/whatsapp/status', async (req, res) => {
  if (!tokenPainelConfere(req)) {
    return res.status(401).json({ ok: false, erro: 'Token inválido. Use ?token=SEU_PANEL_TOKEN' });
  }
  try {
    const r = await buscarNoWhatsApp('/status');
    let dados = null;
    try { dados = JSON.parse(r.corpo); } catch { dados = { corpo: r.corpo.slice(0, 300) }; }
    res.status(r.status).json({ ok: r.status < 400, alvo: r.alvo, ...dados });
  } catch (e) {
    res.status(e.semEndereco ? 400 : 502)
      .json({ ok: false, erro: e.semEndereco ? e.message : pollerPortal.motivoDeRede(e) });
  }
});

app.get('/saude', (_req, res) => {
  res.json({
    ok: true,
    simulacao: wellhub.SIMULAR,
    gymId: wellhub.GYM_ID || null,
    credencial: Boolean(process.env.WELLHUB_API_KEY),
    segredoWebhook: Boolean(process.env.WELLHUB_WEBHOOK_SECRET),
  });
});

/** Injeta um check-in falso para testar tudo antes das credenciais chegarem. */
app.post('/dev/checkin-falso', (req, res) => {
  if (!wellhub.SIMULAR) return res.status(403).json({ erro: 'Disponível apenas com SIMULAR=true.' });
  const salvo = store.salvarCheckin(lerCheckin({
    gympass_id: req.body.gympassId || String(Math.floor(Math.random() * 9e7) + 1e7),
    gym_id: wellhub.GYM_ID || 'GYM-TESTE',
    user: {
      name: req.body.nome || 'Aluno',
      last_name: req.body.sobrenome || 'de Teste',
      email: 'teste@exemplo.com',
    },
    product: 'Plano Silver',
    created_at: new Date().toISOString(),
  }));
  res.json(salvo);
});

app.use((erro, _req, res, _next) => {
  log('[erro]', erro.message);
  res.status(500).json({ erro: 'Falha interna. Confira os logs do serviço.' });
});

app.listen(PORTA, () => {
  log(`Serviço no ar na porta ${PORTA}${wellhub.SIMULAR ? ' — MODO SIMULAÇÃO' : ''}`);
  pollerPortal.iniciar(); // poller do portal Wellhub (só roda se POLLER_PORTAL_ATIVO=true)
  alertasFrequencia.iniciar(); // aviso diário de quem está devendo treino
  planilhaAlunos.iniciar(); // cadastro de alunos pela planilha do Google
  agendadorMensagens.iniciar(); // modelos programados e recorrentes
  aniversariantes.iniciar(); // lista dos aniversariantes do dia para a operação
  relatorioDiario.iniciar(); // fechamento do dia anterior para o grupo do operador
  conquistas.iniciar(); // parabéns automático quando o aluno bate um marco de aulas
  metaMensal.iniciar(); // agradecimento quando o aluno Wellhub fecha a meta de check-ins do mês
  resumoGrupo.iniciar(); // resumo das conquistas e metas para o grupo do operador, às 14h e 21h
  boasVindasExperimental.iniciar(); // obrigado pela aula experimental, uma vez por aluno
  boasVindasApp.iniciar(); // instruções do app para quem passa a ter grade fixa
  funcionalAviso.iniciar(); // pede Crosstraining a quem marca Funcional a partir da 2ª vez
  presencasPendentes.agendar(); // lança presenças pendentes da lista no repo de dados (totem offline)
  // wellhub-ids.json do repo de dados: 60 s após subir e a cada 60 min
  setTimeout(() => reaplicarWellhubIds({ religarSempre: true }), 60 * 1000).unref?.();
  setInterval(() => reaplicarWellhubIds(), 60 * 60 * 1000).unref?.();
});
