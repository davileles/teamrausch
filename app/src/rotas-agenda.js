'use strict';

const express = require('express');
const crypto = require('crypto');
const config = require('./config');
const store = require('./agenda-store');
const agenda = require('./agenda');
const matriculas = require('./matriculas-store');
const grade = require('./grade');
const { enviarCodigo } = require('./mensageiro');
// Só pelos destinatários e pelo canal de e-mail: o aviso de primeiro acesso
// reaproveita a mesma lista dos avisos do Wellhub em vez de abrir uma segunda.
const poller = require('./poller-portal');
const historicoAulas = require('./historico-aulas');
const conquistas = require('./conquistas-mensagens');
const metaMensal = require('./meta-mensal-mensagens');
const boasVindasExperimental = require('./boas-vindas-experimental');
const funcionalAviso = require('./funcional-aviso');
const boasVindasApp = require('./boas-vindas-app');
const dispositivos = require('./dispositivos');

const rotas = express.Router();

/* --------------------------- telefone ------------------------------------ */

/** Aceita (31) 98888-7777, 31988887777, +55 31 98888-7777 → 5531988887777 */
// Formato do telefone e lista de administradores vêm de módulos compartilhados:
// a tela de matrículas faz a mesma checagem desde que absorveu a aba Alunos.
const telefoneUtil = require('./telefone');
const normalizarTelefone = telefoneUtil.normalizar;
const mostrarTelefone = telefoneUtil.mostrar;
const ehAdmin = config.ehAdmin;

/* ------------------------- senha do administrador ------------------------- */

/**
 * Guardamos scrypt com sal aleatório, nunca a senha em texto. Se o config.json
 * vazar (backup, log, alguém com acesso ao volume), o que sai dali não serve
 * para entrar.
 */
function criarSenha(texto) {
  const sal = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(texto), sal, 64).toString('hex');
  return { sal, hash, criadaEm: new Date().toISOString() };
}

function senhaConfere(texto, guardada) {
  if (!guardada || !guardada.sal || !guardada.hash) return false;
  const tentativa = crypto.scryptSync(String(texto || ''), guardada.sal, 64);
  const esperado = Buffer.from(guardada.hash, 'hex');
  if (tentativa.length !== esperado.length) return false;
  return crypto.timingSafeEqual(tentativa, esperado);
}

/** O administrador entra por senha quando existe uma senha definida. */
function usaSenha(telefone) {
  return ehAdmin(telefone) && Boolean(config.ler().acesso.senhaAdmin);
}

// Freio contra tentativa em série. Fica em memória: reiniciar o serviço zera,
// o que é aceitável porque reiniciar não é algo que um atacante controla.
const falhas = new Map();
const MAX_FALHAS = 5;
const CASTIGO_MS = 10 * 60000;

function bloqueado(telefone) {
  const f = falhas.get(telefone);
  if (!f) return 0;
  if (Date.now() > f.ate) { falhas.delete(telefone); return 0; }
  return f.contagem >= MAX_FALHAS ? Math.ceil((f.ate - Date.now()) / 60000) : 0;
}

function registrarFalha(telefone) {
  const f = falhas.get(telefone) || { contagem: 0, ate: 0 };
  f.contagem += 1;
  f.ate = Date.now() + CASTIGO_MS;
  falhas.set(telefone, f);
}

/**
 * Canal 'aberto' = entra só com o telefone, sem código.
 *
 * Serve para rodar os primeiros testes antes de existir um número de WhatsApp
 * para o estúdio. Quem souber o telefone de alguém entra como essa pessoa, e
 * por isso ADMINISTRADOR NUNCA entra sem código, mesmo com o canal aberto:
 * senão qualquer aluno digitaria o telefone do dono e cairia direto nas
 * configurações e na lista de todos os alunos. O código do administrador sai
 * pelo canal normal — em modo de teste, no log do servidor.
 */
/**
 * Conta de revisão das lojas (App Store / Google Play). O revisor não recebe
 * o código no WhatsApp, então o telefone de REVISAO_TELEFONE entra com o
 * código fixo REVISAO_CODIGO (≥ 6 dígitos), sem envio, mesmo sem cadastro, e
 * não precisa escolher grade (não vira aluno de turma). Sem as duas env (ou
 * código curto), fica desligada. Tirar as env depois da aprovação.
 * Devolve o código fixo quando o telefone é o da revisão; senão, null.
 */
function codigoDaRevisao(telefone) {
  const tel = normalizarTelefone(process.env.REVISAO_TELEFONE || '');
  const codigo = String(process.env.REVISAO_CODIGO || '').trim();
  if (!tel || !/^\d{6,}$/.test(codigo) || !telefone) return null;
  return tel === telefone ? codigo : null;
}

function entraSemCodigo(telefone) {
  return config.ler().acesso.canalDoCodigo === 'aberto' && !ehAdmin(telefone);
}

/* --------------------------- aniversário --------------------------------- */
// A validação mora em `aniversario.js`: a matrícula guarda o mesmo campo e as
// duas telas precisam concordar sobre o que é uma data válida.

const aniversario = require('./aniversario');
const normalizarAniversario = aniversario.normalizar;
const mostrarAniversario = aniversario.mostrar;

/* --------------------- primeiro acesso do telefone ------------------------ */

/**
 * Primeiro acesso = este telefone nunca entrou no app, mesmo que a ficha já
 * exista aqui.
 *
 * `ultimoAcesso` só é escrito no login, então a ausência dele é a marca segura
 * de quem veio da importação e nunca abriu o app. Essa gente costuma ter nome
 * pela metade ("Ana", "Ana P.") e nenhum aniversário; pedir os dois campos na
 * primeira entrada é o que fecha esses buracos sozinho, sem alguém ter que
 * caçar aluno por aluno na planilha.
 */
function primeiroAcesso(cadastrado) {
  return !cadastrado || !cadastrado.ultimoAcesso;
}

/** Nome completo = pelo menos duas palavras de duas letras ou mais. */
function nomeCompleto(texto) {
  return String(texto || '').trim().split(/\s+/).filter((p) => p.length >= 2).length >= 2;
}

/**
 * Nome que o Wellhub já conhece para este telefone, para a tela de entrada
 * abrir preenchida em vez de em branco.
 *
 * Só vale quando o portal realmente identificou a ficha — `gympassId` gravado
 * ou algum nome que veio de um check-in (`nomeWellhub`). Nesses casos o nome
 * saiu do cadastro que a pessoa mesma fez no Wellhub, com nome e sobrenome
 * escritos direito; é melhor palpite do que a digitação apressada de quem está
 * entrando pela primeira vez, e a pessoa só precisa conferir.
 *
 * Ficha que existe só porque veio da planilha não entra: ali o nome pode ser
 * apelido ou abreviação, e sugerir isso seria empurrar o erro para dentro do
 * cadastro definitivo.
 *
 * Continua sendo sugestão — o campo permanece editável e o servidor exige nome
 * completo do mesmo jeito em `/auth/entrar`.
 */
function nomeDoWellhub(telefone) {
  const m = matriculas.porTelefone(telefone);
  if (!m) return null;
  if (!m.gympassId && !m.nomeWellhub) return null;
  const nome = String(m.nome || '').trim();
  return nomeCompleto(nome) ? nome : null;
}

/* --------------------- grade semanal do primeiro acesso ------------------- */

/**
 * Horários abertos em cada dia da semana, no formato que a tela de entrada
 * consome. Sai da configuração do estúdio (Configurações → Horários da
 * semana), então abrir ou fechar um horário lá muda o que o aluno pode
 * escolher aqui, sem passar por código.
 */
function horariosDaSemana() {
  const c = config.ler();
  return config.DIAS.map((chave, dia) => ({
    dia,
    nome: grade.NOME_DIA[dia],
    horas: [...new Set((c.agenda.horarios[chave] || []).map((h) => String(h.hora)))]
      .sort((a, b) => a.localeCompare(b)),
  })).filter((d) => d.horas.length);
}

/**
 * A grade semanal precisa passar pelas mãos deste telefone.
 *
 * Dois casos, e o segundo é o que justifica a tela existir mesmo para quem já
 * tem horário montado:
 *
 *   1. Não há grade nenhuma — nem ficha, ou ficha que veio da importação sem
 *      horário. Ninguém sabe em que turma a pessoa treina.
 *   2. Há grade, mas este telefone nunca abriu o app. O horário foi digitado
 *      por outra pessoa, a partir de uma planilha que envelheceu. Mostrar o que
 *      está gravado e pedir confirmação é a única hora em que o dono do número
 *      olha para aquilo — depois disso ninguém mais confere.
 *
 * Duas exceções: administrador, que entra para gerir e não para treinar, e
 * estúdio sem nenhum horário cadastrado — aí não há o que escolher, e travar a
 * entrada de todo mundo seria pior do que deixar a grade para depois.
 */
function precisaDeGrade(cadastrado, telefone, experimental) {
  if (ehAdmin(telefone)) return false;
  if (codigoDaRevisao(telefone)) return false;
  // Visitante em aula experimental (tablet da entrada): ainda não tem rotina,
  // a grade só é pedida quando voltar como aluno.
  if (experimental) return false;
  if (!horariosDaSemana().length) return false;
  if (primeiroAcesso(cadastrado)) return true;
  const m = matriculas.porTelefone(telefone);
  return !(m && (m.grade || []).length);
}

/**
 * A grade que já está gravada, para a tela abrir marcada em vez de em branco.
 *
 * Horário que saiu da configuração desde que a ficha foi montada não pode ser
 * pré-selecionado — a lista de opções não o tem mais. O dia continua marcado
 * e cai no primeiro horário aberto, que é justamente o caso em que a
 * confirmação do aluno vale mais.
 */
function gradeGravada(telefone) {
  const m = matriculas.porTelefone(telefone);
  if (!m) return [];
  const abertos = new Map(horariosDaSemana().map((d) => [d.dia, d.horas]));
  return (m.grade || [])
    .filter((s) => abertos.has(s.dia))
    .map((s) => ({
      dia: s.dia,
      hora: abertos.get(s.dia).includes(s.hora) ? s.hora : abertos.get(s.dia)[0],
    }));
}

/**
 * Confere a grade escolhida contra os horários que o estúdio abriu.
 *
 * Um horário por dia, como no resto do sistema (ver `grade.conflitosDeGrade`):
 * a grade é o compromisso de rotina, e dois horários no mesmo dia sempre
 * significaram "ou um, ou outro", nunca duas aulas.
 */
function validarGrade(bruta) {
  if (!Array.isArray(bruta) || !bruta.length) {
    return { ok: false, motivo: 'Escolha pelo menos um dia e horário da sua semana.' };
  }
  const abertos = new Map(horariosDaSemana().map((d) => [d.dia, d.horas]));
  const porDia = new Map();

  for (const s of bruta) {
    const dia = Number(s && s.dia);
    const hora = String((s && s.hora) || '').trim();
    if (!abertos.has(dia)) {
      return { ok: false, motivo: 'Dia da semana sem horário aberto no estúdio.' };
    }
    if (!abertos.get(dia).includes(hora)) {
      return {
        ok: false,
        motivo: `${grade.NOME_DIA[dia]}: escolha um dos horários abertos.`,
      };
    }
    if (porDia.has(dia) && porDia.get(dia) !== hora) {
      return {
        ok: false,
        motivo: `${grade.NOME_DIA[dia]}: um horário só por dia da semana.`,
      };
    }
    porDia.set(dia, hora);
  }

  const limpa = [...porDia.entries()]
    .map(([dia, hora]) => ({ dia, hora }))
    .sort((a, b) => a.dia - b.dia);
  return { ok: true, grade: limpa };
}

/**
 * Leva a grade escolhida para a matrícula, que é a base que o estúdio lê.
 *
 * Quem já tem ficha recebe a grade nela; quem chegou sem ficha ganha uma,
 * marcada para conferência — vínculo e cobrança só o estúdio sabe, e inventar
 * isso seria pior do que deixar o campo pedindo revisão.
 *
 * Falha aqui não derruba o login: o código já foi conferido e a pessoa já é
 * dona do número. Vira aviso no log, e a grade volta a ser pedida na entrada
 * seguinte — melhor do que trancar o acesso por um homônimo na base.
 */
function aplicarGradeNaMatricula(telefone, nome, aniversario, gradeEscolhida) {
  const mesmoNome = (a, b) =>
    String(a || '').trim().toLocaleLowerCase('pt-BR')
    === String(b || '').trim().toLocaleLowerCase('pt-BR');

  const m = matriculas.porTelefone(telefone)
    || matriculas.listar().find((x) => !x.telefone && mesmoNome(x.nome, nome));

  if (m) {
    // A grade passou pelos olhos de quem treina nela — é isso que separa o
    // horário conferido do que veio digitado na planilha de importação.
    const campos = { grade: gradeEscolhida, gradeConfirmada: true };
    if (!m.telefone) campos.telefone = telefone;
    // Ficha de aula experimental existe justamente por não ter horário fixo
    // combinado. Combinado agora, a marca não descreve mais a situação.
    if (m.experimental) campos.experimental = false;
    return matriculas.atualizar(m.id, campos);
  }

  // O nome digitado aqui é o que a pessoa usa no dia a dia; a base pode ter o
  // completo, vindo da planilha ou do Wellhub. Nesse caso a ficha nasce assim
  // mesmo — adivinhar juntaria dois homônimos — mas já marcada para revisão,
  // com o nome da provável gêmea, para ser mesclada na tela em vez de virar
  // dois resultados na busca.
  const parecidas = matriculas.possiveisDuplicadas(nome);
  return matriculas.criar({
    nome,
    telefone,
    aniversario,
    vinculo: 'mensalista',
    grade: gradeEscolhida,
    gradeConfirmada: true,
    observacao: 'Ficha aberta pelo próprio aluno no primeiro acesso — conferir vínculo e cobrança.',
    revisar: parecidas.length
      ? [`Pode ser a mesma pessoa de ${parecidas.map((x) => x.nome).join(', ')}`
        + ' — confira e mescle as fichas se for.']
      : [],
  });
}

/**
 * Aula experimental pelo tablet: a pessoa está visitando, sem horário fixo.
 *
 * Ficha que já tem grade é de aluno — não vira experimental por ter tocado no
 * botão errado. Ficha sem grade recebe a marca; sem ficha, nasce uma marcada,
 * sem grade, para o estúdio conferir. Quando ela voltar e escolher horários no
 * primeiro login normal, `aplicarGradeNaMatricula` tira a marca.
 */
function aplicarExperimentalNaMatricula(telefone, nome, aniversario) {
  const mesmoNome = (a, b) =>
    String(a || '').trim().toLocaleLowerCase('pt-BR')
    === String(b || '').trim().toLocaleLowerCase('pt-BR');

  const m = matriculas.porTelefone(telefone)
    || matriculas.listar().find((x) => !x.telefone && mesmoNome(x.nome, nome));

  if (m) {
    if ((m.grade || []).length) return { ok: true, ignorado: true };
    const campos = { experimental: true };
    if (!m.telefone) campos.telefone = telefone;
    return matriculas.atualizar(m.id, campos);
  }

  const parecidas = matriculas.possiveisDuplicadas(nome);
  return matriculas.criar({
    nome,
    telefone,
    aniversario,
    vinculo: 'mensalista',
    experimental: true,
    grade: [],
    observacao: 'Aula experimental — cadastro feito no tablet da entrada. Conferir vínculo e cobrança.',
    revisar: parecidas.length
      ? [`Pode ser a mesma pessoa de ${parecidas.map((x) => x.nome).join(', ')}`
        + ' — confira e mescle as fichas se for.']
      : [],
  });
}

/* ----------------------------- sessão ------------------------------------ */

function identificar(req, _res, next) {
  const token = (req.get('Authorization') || '').replace(/^Bearer /i, '').trim();
  const s = token ? store.sessao(token) : null;
  if (s) {
    req.aluno = store.aluno(s.telefone);
    req.token = token;
    req.admin = ehAdmin(s.telefone);
  }
  next();
}

function exigirLogin(req, res, next) {
  if (!req.aluno) return res.status(401).json({ erro: 'Entre com seu telefone.' });
  if (req.aluno.bloqueado) return res.status(403).json({ erro: 'Seu acesso está suspenso. Fale com o estúdio.' });
  next();
}

function exigirAdmin(req, res, next) {
  if (!req.admin) return res.status(403).json({ erro: 'Só administradores.' });
  next();
}

rotas.use(express.json());
rotas.use(identificar);

/* ------------------------------ login ------------------------------------ */

rotas.post('/auth/codigo', async (req, res) => {
  const c = config.ler();
  const telefone = normalizarTelefone(req.body.telefone);
  if (!telefone) {
    return res.status(400).json({ erro: 'Telefone inválido. Use DDD + número, como (31) 98888-7777.' });
  }

  const cadastrado = store.aluno(telefone);
  const experimental = Boolean(req.body.experimental);
  const codigoRevisao = codigoDaRevisao(telefone);
  if (!cadastrado && !c.acesso.cadastroAberto && !codigoRevisao) {
    return res.status(403).json({ erro: 'Telefone não cadastrado. Fale com o estúdio.' });
  }
  if (cadastrado && cadastrado.bloqueado) {
    return res.status(403).json({ erro: 'Seu acesso está suspenso. Fale com o estúdio.' });
  }
  if (store.pedidosNaUltimaHora(telefone) >= Number(c.acesso.maxPedidosPorHora || 5)) {
    return res.status(429).json({ erro: 'Muitos pedidos de código. Tente daqui a pouco.' });
  }

  // Conta de revisão das lojas: código fixo, nada é enviado.
  if (codigoRevisao) {
    store.guardarCodigo(telefone, codigoRevisao, Number(c.acesso.minutosDeValidadeDoCodigo || 10));
    console.log('[acesso] pedido de código da conta de revisão das lojas');
    return res.json({
      enviado: true,
      canal: 'whatsapp',
      telefone: mostrarTelefone(telefone),
      precisaDeNome: primeiroAcesso(cadastrado) || !cadastrado.nome,
      precisaDeAniversario: primeiroAcesso(cadastrado) || !cadastrado.aniversario,
      precisaDeGrade: false,
      gradeAtual: [],
      nomeSugerido: null,
      horarios: horariosDaSemana(),
    });
  }

  // Administrador com senha definida: não há código nenhum, é senha.
  if (usaSenha(telefone)) {
    return res.json({
      enviado: true,
      canal: 'senha',
      precisaDeSenha: true,
      telefone: mostrarTelefone(telefone),
      precisaDeNome: primeiroAcesso(cadastrado) || !cadastrado.nome,
      precisaDeAniversario: primeiroAcesso(cadastrado) || !cadastrado.aniversario,
      precisaDeGrade: precisaDeGrade(cadastrado, telefone, experimental),
      gradeAtual: gradeGravada(telefone),
      nomeSugerido: nomeDoWellhub(telefone),
      horarios: horariosDaSemana(),
    });
  }

  // Canal aberto: não gera nem envia código. A tela pula direto para o cadastro.
  if (entraSemCodigo(telefone)) {
    return res.json({
      enviado: true,
      canal: 'aberto',
      semCodigo: true,
      telefone: mostrarTelefone(telefone),
      precisaDeNome: primeiroAcesso(cadastrado) || !cadastrado.nome,
      precisaDeAniversario: primeiroAcesso(cadastrado) || !cadastrado.aniversario,
      precisaDeGrade: precisaDeGrade(cadastrado, telefone, experimental),
      gradeAtual: gradeGravada(telefone),
      nomeSugerido: nomeDoWellhub(telefone),
      horarios: horariosDaSemana(),
    });
  }

  const codigo = String(crypto.randomInt(100000, 1000000));
  store.guardarCodigo(telefone, codigo, Number(c.acesso.minutosDeValidadeDoCodigo || 10));

  const envio = await enviarCodigo(telefone, codigo);
  if (!envio.ok) return res.status(502).json({ erro: envio.motivo });

  res.json({
    enviado: true,
    canal: envio.canal,
    telefone: mostrarTelefone(telefone),
    precisaDeNome: primeiroAcesso(cadastrado) || !cadastrado.nome,
    precisaDeAniversario: primeiroAcesso(cadastrado) || !cadastrado.aniversario,
    precisaDeGrade: precisaDeGrade(cadastrado, telefone, experimental),
    gradeAtual: gradeGravada(telefone),
    nomeSugerido: nomeDoWellhub(telefone),
    horarios: horariosDaSemana(),
  });
});

/**
 * Avisa o estúdio, por e-mail, quando alguém entra no app pela primeira vez.
 *
 * O cadastro aqui é auto-serviço: nome, aniversário e grade da semana chegam
 * pela mão do próprio aluno, sem ninguém do estúdio na frente. Sem aviso, a
 * única forma de descobrir que apareceu gente nova — ou que uma ficha da
 * planilha acabou de virar matrícula de verdade — era abrir a lista e comparar
 * com a memória.
 *
 * Vai para os mesmos destinatários dos avisos do Wellhub (aba Configurações,
 * bloco `avisos`). É a mesma gente que opera o estúdio, e uma segunda lista só
 * criaria mais um lugar para esquecer de atualizar.
 *
 * Fica fora do caminho da resposta de propósito: o login não espera a Resend, e
 * e-mail que não sai nunca é motivo para barrar a entrada de quem já provou ser
 * dono do número.
 */
function avisarPrimeiroAcesso(telefone, aluno, aniversarioGravado, horariosEscolhidos, experimental) {
  const fuso = process.env.TZ_ESTUDIO || 'America/Sao_Paulo';
  const quem = aluno.nome || mostrarTelefone(telefone);

  const linhas = [
    `Nome: ${aluno.nome || '—'}`,
    `Telefone: ${mostrarTelefone(telefone)}`,
    `Aniversário: ${mostrarAniversario(aniversarioGravado) || '—'}`,
    '',
    'Grade da semana:',
  ];

  // A grade escolhida agora manda; quem já entrou com uma gravada não escolhe
  // de novo, e nesse caso o aviso mostra a que está valendo.
  const semana = (horariosEscolhidos && horariosEscolhidos.length)
    ? horariosEscolhidos
    : gradeGravada(telefone);
  if (semana.length) {
    for (const s of semana) linhas.push(`  • ${grade.NOME_DIA[s.dia]} às ${s.hora}`);
  } else {
    linhas.push('  (nenhum horário fixo)');
  }

  // Lido depois de a grade ter sido aplicada: é aqui que se vê se a pessoa caiu
  // numa ficha que já existia ou se abriu uma do zero, que é o caso que pede
  // conferência de vínculo e cobrança.
  const m = matriculas.porTelefone(telefone);
  linhas.push('');
  if (m) {
    linhas.push(`Matrícula: ${m.nome} (#${m.id})`);
    if (m.vinculo) linhas.push(`Vínculo: ${m.vinculo}`);
    if (m.observacao) linhas.push(`Observação: ${m.observacao}`);
  } else {
    linhas.push('Matrícula: nenhuma ficha vinculada a este telefone.');
  }
  linhas.push(`Quando: ${new Date().toLocaleString('pt-BR', { timeZone: fuso })}`);

  Promise.resolve()
    .then(() => poller.enviarEmail(
      experimental ? `🆕 Aula experimental: ${quem}` : `🆕 Primeiro acesso no app: ${quem}`,
      linhas.join('\n')))
    .catch((e) => console.warn(`[acesso] aviso de primeiro acesso não saiu: ${e.message}`));
}

rotas.post('/auth/entrar', (req, res) => {
  const c = config.ler();
  const telefone = normalizarTelefone(req.body.telefone);
  if (!telefone) return res.status(400).json({ erro: 'Telefone inválido.' });

  if (usaSenha(telefone)) {
    const minutos = bloqueado(telefone);
    if (minutos) {
      return res.status(429).json({ erro: `Senha errada vezes demais. Tente em ${minutos} min.` });
    }
    if (!senhaConfere(req.body.senha, c.acesso.senhaAdmin)) {
      registrarFalha(telefone);
      console.warn(`[acesso] senha incorreta para ${telefone}.`);
      return res.status(401).json({ erro: 'Senha incorreta.' });
    }
    falhas.delete(telefone);
  } else if (!entraSemCodigo(telefone)) {
    const conferencia = store.conferirCodigo(
      telefone, String(req.body.codigo || '').trim(), Number(c.acesso.maxTentativas || 5));
    if (!conferencia.ok) return res.status(401).json({ erro: conferencia.motivo });
  } else {
    console.warn(`[acesso] ${telefone} entrou sem código (canal aberto).`);
  }

  const nome = String(req.body.nome || '').trim();
  const existente = store.aluno(telefone);
  const primeiraVez = primeiroAcesso(existente);

  // Quem tem Wellhub tem o nome do próprio cadastro lá, completo e escrito
  // direito. Ele manda: o que a pessoa digitou aqui pode ser apelido, primeiro
  // nome só ou pressa, e deixar isso entrar faria a base divergir da fila do
  // portal já na primeira gravação.
  const doWellhub = nomeDoWellhub(telefone);

  // Primeiro acesso deste telefone: nome completo e aniversário são obrigatórios,
  // mesmo quando a ficha já existe. O que veio da importação entra como rascunho
  // — quem confirma é o dono do número, na primeira vez que entra.
  if (primeiraVez || !existente.nome) {
    if (!nome) return res.status(400).json({ erro: 'Informe seu nome completo.' });
    if (!nomeCompleto(nome)) {
      return res.status(400).json({ erro: 'Informe o nome completo: nome e sobrenome.' });
    }
  }

  let aniversario = (existente && existente.aniversario) || null;
  if (req.body.aniversario !== undefined && String(req.body.aniversario).trim()) {
    aniversario = normalizarAniversario(req.body.aniversario);
    if (!aniversario) {
      return res.status(400).json({ erro: 'Aniversário inválido. Use dia e mês, como 07/03.' });
    }
  } else if (primeiraVez) {
    // Data importada não confirmada não conta: cai no erro abaixo e a tela pede.
    aniversario = null;
  }
  if (!aniversario) {
    return res.status(400).json({ erro: 'Informe seu aniversário (dia e mês).' });
  }

  // Grade semanal padrão: os dias e horários em que a pessoa treina de rotina.
  // Sem isso ela entra no app e não existe em nenhuma lista de presença — o
  // estúdio teria de descobrir o horário dela por WhatsApp, um a um. Quem já
  // tem grade também passa por aqui na primeira entrada: a tela vem marcada e
  // o que volta é a confirmação do dono do número, não um palpite da planilha.
  const experimental = Boolean(req.body.experimental);
  let gradeEscolhida = null;
  if (precisaDeGrade(existente, telefone, experimental)) {
    const conferida = validarGrade(req.body.grade);
    if (!conferida.ok) return res.status(400).json({ erro: conferida.motivo });
    gradeEscolhida = conferida.grade;
  }

  const aluno = store.salvarAluno(telefone, {
    nome: doWellhub || nome || (existente && existente.nome) || null,
    aniversario,
    ultimoAcesso: new Date().toISOString(),
  });

  // O que o aluno acabou de confirmar volta para a matrícula, que é a base que
  // veio incompleta da planilha. Só preenche buraco: nome de uma palavra só e
  // aniversário vazio. Nome já completo na matrícula fica como está — lá o
  // estúdio pode ter ajustado a grafia de propósito.
  if (primeiraVez) {
    const m = matriculas.porTelefone(telefone);
    if (m) {
      const campos = {};
      // Ficha com Wellhub não recebe o nome digitado: lá o nome já veio do
      // portal e é ele que vale.
      if (!doWellhub && nome && !nomeCompleto(m.nome)) campos.nome = nome;
      if (!m.aniversario) campos.aniversario = aniversario;
      if (Object.keys(campos).length) {
        const r = matriculas.atualizar(m.id, campos);
        if (!r.ok) console.warn(`[acesso] não deu para completar a matrícula ${m.id}: ${r.motivo}`);
      }
    }
  }

  if (gradeEscolhida) {
    const r = aplicarGradeNaMatricula(telefone, aluno.nome, aniversario, gradeEscolhida);
    if (!r.ok) console.warn(`[acesso] grade de ${telefone} não foi gravada: ${r.motivo}`);
    // Instruções do app com a grade que acabou de ser salva: primeiro acesso,
    // aluno antigo confirmando a grade ou experimental virando aluno.
    else boasVindasApp.enviarPorTelefone(telefone);
  }

  let marcouExperimental = false;
  if (experimental) {
    const r = aplicarExperimentalNaMatricula(telefone, aluno.nome, aniversario);
    if (!r.ok) console.warn(`[acesso] aula experimental de ${telefone} não foi gravada: ${r.motivo}`);
    else marcouExperimental = !r.ignorado;
  }

  // Depois da grade: assim o aviso já sai com a matrícula no estado final.
  if (primeiraVez || marcouExperimental) {
    avisarPrimeiroAcesso(telefone, aluno, aniversario, gradeEscolhida, marcouExperimental);
  }

  const token = store.abrirSessao(telefone, Number(c.acesso.diasDeSessao || 7));
  res.json({
    token,
    diasDeSessao: Number(c.acesso.diasDeSessao || 7),
    aluno: {
      nome: aluno.nome,
      telefone: mostrarTelefone(telefone),
      aniversario: mostrarAniversario(aluno.aniversario),
      admin: ehAdmin(telefone),
    },
  });
});

rotas.post('/auth/sair', exigirLogin, (req, res) => {
  store.fecharSessao(req.token);
  res.json({ ok: true });
});

rotas.get('/auth/eu', (req, res) => {
  if (!req.aluno) return res.status(401).json({ erro: 'Sem sessão.' });
  res.json({
    aluno: {
      nome: req.aluno.nome,
      telefone: mostrarTelefone(req.aluno.telefone),
      aniversario: mostrarAniversario(req.aluno.aniversario),
      nomeDoWellhub: Boolean(nomeDoWellhub(req.aluno.telefone)),
      admin: req.admin,
    },
    config: config.publica(),
  });
});

/* ------------------- app do celular (mobile/): Face ID e push ------------------- */

// Ativa a entrada por Face ID/digital neste celular. O segredo volta só agora;
// o app guarda no cofre do sistema, protegido pela biometria.
rotas.post('/auth/dispositivo', exigirLogin, (req, res) => {
  const b = req.body || {};
  const r = dispositivos.registrar(req.aluno.telefone, { plataforma: b.plataforma, substituir: b.substituir });
  if (!r.ok) return res.status(400).json({ erro: r.erro });
  res.json({ ok: true, id: r.id, segredo: r.segredo });
});

// Troca a chave do celular (liberada pelo Face ID) por uma sessão nova.
const tentativasDispositivo = new Map(); // ip → { n, ts }
rotas.post('/auth/dispositivo/entrar', (req, res) => {
  const ip = String(req.get('cf-connecting-ip') || req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim();
  const t = tentativasDispositivo.get(ip) || { n: 0, ts: Date.now() };
  if (Date.now() - t.ts > 10 * 60 * 1000) { t.n = 0; t.ts = Date.now(); }
  t.n += 1; tentativasDispositivo.set(ip, t);
  if (t.n > 40) return res.status(429).json({ ok: false, motivo: 'tentativas' });

  const { id, segredo } = req.body || {};
  if (!id || !segredo) return res.status(400).json({ ok: false, motivo: 'dados' });
  const r = dispositivos.conferir(String(id), String(segredo));
  if (!r.ok) return res.json({ ok: false, motivo: r.motivo });
  const aluno = store.aluno(r.telefone);
  if (!aluno) return res.json({ ok: false, motivo: 'chave' });
  if (aluno.bloqueado) return res.json({ ok: false, motivo: 'bloqueado' });
  const c = config.ler();
  const token = store.abrirSessao(r.telefone, Number(c.acesso.diasDeSessao || 7));
  res.json({
    ok: true,
    token,
    aluno: {
      nome: aluno.nome,
      telefone: mostrarTelefone(r.telefone),
      admin: ehAdmin(r.telefone),
    },
  });
});

rotas.post('/auth/dispositivo/remover', exigirLogin, (req, res) => {
  dispositivos.remover(req.aluno.telefone, String((req.body || {}).id || ''));
  res.json({ ok: true });
});

// Token de notificação do celular (a Apple pode trocar: o app manda a cada abertura).
rotas.post('/auth/dispositivo/push', exigirLogin, (req, res) => {
  const r = dispositivos.guardarPush(req.aluno.telefone, req.body || {});
  if (!r.ok) return res.status(400).json({ erro: r.erro });
  res.json({ ok: true, id: r.id });
});

/*
 * Exclusão da conta pelo próprio aluno (exigência da App Store, 5.1.1(v), e do
 * Google Play). Apaga o acesso ao app (cadastro de login e sessões), os
 * celulares (Face ID e push) e as reservas futuras. A ficha de matrícula e o
 * histórico de check-ins do Wellhub ficam com o estúdio (cobrança), e o estúdio
 * recebe um e-mail para inativar/apagar a ficha se for o caso.
 */
rotas.post('/auth/excluir-conta', exigirLogin, (req, res) => {
  const telefone = req.aluno.telefone;
  if (req.admin) return res.status(400).json({ erro: 'Conta de administrador não pode ser excluída pelo app.' });
  const quem = req.aluno.nome || mostrarTelefone(telefone);
  const hoje = agenda.hoje(config.ler().estudio.fuso);
  let reservas = 0;
  for (const a of store.doAluno(telefone, hoje)) {
    if (store.cancelar(a.id, 'exclusao-de-conta')) reservas++;
  }
  const celulares = dispositivos.removerTodos(telefone);
  store.removerAluno(telefone);
  const m = matriculas.porTelefone(telefone);
  const fuso = process.env.TZ_ESTUDIO || 'America/Sao_Paulo';
  const linhas = [
    `${quem} excluiu a conta pelo app.`,
    '',
    `Telefone: ${mostrarTelefone(telefone)}`,
    `Reservas futuras canceladas: ${reservas}`,
    `Celulares desconectados: ${celulares}`,
    m ? `Matrícula: ${m.nome} (#${m.id}) — confira se é para inativar ou excluir a ficha.` : 'Matrícula: nenhuma ficha vinculada a este telefone.',
    `Quando: ${new Date().toLocaleString('pt-BR', { timeZone: fuso })}`,
  ];
  Promise.resolve()
    .then(() => poller.enviarEmail(`🗑️ Conta excluída no app: ${quem}`, linhas.join('\n')))
    .catch((e) => console.warn(`[acesso] aviso de exclusão de conta não saiu: ${e.message}`));
  console.log(`[acesso] conta excluída pelo aluno (${reservas} reserva(s), ${celulares} celular(es))`);
  res.json({ ok: true });
});

// Admin: quantos celulares têm o app e se o push está configurado no servidor.
rotas.get('/admin/app', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(dispositivos.estado());
});

// Admin: manda uma notificação de teste para os próprios celulares.
rotas.post('/admin/app/teste', exigirLogin, exigirAdmin, async (req, res) => {
  const alvos = dispositivos.comPush(req.aluno.telefone).length;
  if (!alvos) return res.status(400).json({ erro: 'Seu celular ainda não ativou as notificações no app.' });
  const r = await dispositivos.notificar(req.aluno.telefone, {
    titulo: 'Team Rausch',
    corpo: 'Notificação de teste: o app está recebendo avisos do estúdio.',
    dados: { aba: 'agendar' },
  });
  res.json({ ok: r.enviados > 0, ...r });
});

/* ------------------------- vídeos do mural da TV ------------------------- */
// Ver app/src/mural-videos.js. O arquivo sobe em pedaços (limite do Cloudflare).
const muralVideos = require('./mural-videos');
function invalidarMural() { try { require('./mural-tv').invalidar(); } catch (e) { /* mural é acessório */ } }
function respostaDeErro(res, e) {
  if (e.status === 409) return res.status(409).json({ erro: e.message, recebido: e.recebido });
  if (e.status) return res.status(e.status).json({ erro: e.message });
  console.error('[mural-videos]', e.message);
  return res.status(500).json({ erro: 'Não consegui gravar o vídeo.' });
}

rotas.get('/admin/mural/videos', exigirLogin, exigirAdmin, (_req, res) => {
  res.json({ videos: muralVideos.listar(), espacoUsado: muralVideos.espacoUsado(),
    parteMax: muralVideos.PARTE_MAX, originalMax: muralVideos.ORIGINAL_MAX, segundosMax: muralVideos.SEGUNDOS_MAX });
});

rotas.post('/admin/mural/videos', exigirLogin, exigirAdmin, (req, res) => {
  try { res.status(201).json(muralVideos.iniciar(req.body || {})); } catch (e) { respostaDeErro(res, e); }
});

rotas.post('/admin/mural/videos/:id/parte', exigirLogin, exigirAdmin,
  express.raw({ type: 'application/octet-stream', limit: muralVideos.PARTE_MAX + 1024 }),
  (req, res) => {
    try { res.json(muralVideos.receberParte(req.params.id, req.get('X-Inicio'), req.body)); }
    catch (e) { respostaDeErro(res, e); }
  });

rotas.post('/admin/mural/videos/:id/concluir', exigirLogin, exigirAdmin, (req, res) => {
  try { res.json(muralVideos.concluir(req.params.id)); } catch (e) { respostaDeErro(res, e); }
});

rotas.patch('/admin/mural/videos/:id', exigirLogin, exigirAdmin, (req, res) => {
  try { const v = muralVideos.editar(req.params.id, req.body || {}); invalidarMural(); res.json(v); }
  catch (e) { respostaDeErro(res, e); }
});

rotas.delete('/admin/mural/videos/:id', exigirLogin, exigirAdmin, (req, res) => {
  try { const r = muralVideos.remover(req.params.id); invalidarMural(); res.json(r); }
  catch (e) { respostaDeErro(res, e); }
});

/* ------------------------------ perfil ----------------------------------- */

/**
 * Números para a aba Meus dados.
 *
 * CONTAMOS PRESENÇA, NÃO RESERVA
 *   Aula é dia em que a pessoa apareceu: confirmação no tablet da entrada ou
 *   check-in do Wellhub, um dia contando uma vez. Reserva não entra — quem
 *   reservou e faltou apareceria com o mesmo número de quem veio, e a
 *   conquista que dispara em cima disso viraria parabéns por aula que não
 *   aconteceu.
 *
 *   O total vem de `historico-aulas.js`, que é acumulado: os registros de
 *   presença e de check-in são expurgados por idade, e uma soma feita direto
 *   em cima deles andaria para trás sozinha.
 */
function numerosDoAluno(telefone) {
  const c = config.ler();
  const hoje = agenda.hoje(c.estudio.fuso);
  const historico = store.historicoDoAluno(telefone);
  const futuros = historico.filter((a) => a.data >= hoje);

  // Dias distintos com presença que ainda estão na janela viva. O total geral
  // vem do acumulado; estes servem para os recortes recentes (mês, sequência,
  // horário preferido), que só fazem sentido sobre dado detalhado.
  const diasPresenca = historicoAulas.diasVivosDoTelefone(telefone);
  const passados = [];
  for (const [data, horas] of diasPresenca) {
    if (data >= hoje) continue;
    for (const hora of horas) passados.push({ data, hora });
  }
  passados.sort((x, y) => (x.data + x.hora).localeCompare(y.data + y.hora));

  const mes = hoje.slice(0, 7);
  const diasDistintos = [...new Set(passados.map((a) => a.data))];
  const noMes = diasDistintos.filter((d) => d.startsWith(mes)).length;

  // Semanas seguidas com pelo menos uma ida, contando de trás para frente a
  // partir da semana atual. Semanas é a unidade certa aqui: o estúdio não
  // abre fim de semana, então "dias seguidos" travaria em 5 por definição.
  const semanaDe = (data) => {
    const d = new Date(`${data}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - d.getUTCDay());   // volta para o domingo
    return d.toISOString().slice(0, 10);
  };
  const semanas = new Set(diasDistintos.map(semanaDe));
  let sequencia = 0;
  const cursor = new Date(`${semanaDe(hoje)}T12:00:00Z`);
  // A semana corrente só conta se já houve ida; senão a sequência não quebra
  // por ainda ser segunda de manhã.
  if (!semanas.has(cursor.toISOString().slice(0, 10))) {
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }
  while (semanas.has(cursor.toISOString().slice(0, 10))) {
    sequencia += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }

  // Horário mais repetido.
  const porHora = {};
  for (const a of passados) porHora[a.hora] = (porHora[a.hora] || 0) + 1;
  const favorito = Object.entries(porHora).sort((x, y) => y[1] - x[1])[0];

  // Primeira aula: a presença mais antiga só vale até onde o registro existe,
  // e o tablet é recente. A data de início da matrícula, quando há, é a
  // verdadeira — sem ela o veterano veria "sua primeira aula foi em março".
  const ficha = matriculas.porTelefone(telefone);
  const maisAntigo = [historico[0] ? historico[0].data : null, diasDistintos.sort()[0] || null]
    .filter(Boolean).sort()[0] || null;
  const primeira = (ficha && ficha.desde) || maisAntigo;

  const total = historicoAulas.porTelefone(telefone).total;

  // Conquistas: as já alcançadas e a próxima, com quanto falta. O texto da
  // mensagem não vai para a tela do aluno — ele recebe no WhatsApp, e ver o
  // molde com {{nome}} antes estragaria a surpresa.
  const marcos = (c.conquistas || [])
    .filter((m) => Number(m.aulas) > 0)
    .map((m) => ({ aulas: Number(m.aulas), titulo: m.titulo, emoji: m.emoji }))
    .sort((x, y) => x.aulas - y.aulas);
  // A contagem recomeçou em 1º/set (historico-aulas.CONTAR_DESDE). Marco que
  // a pessoa já tinha continua dela, e a próxima é a primeira acima de tudo o
  // que ela já comemorou — a mesma régua das mensagens.
  const jaTinha = ficha ? historicoAulas.totalAntesDoCorte(ficha.id) : 0;
  const alcancadas = marcos.filter((m) => total >= m.aulas || jaTinha >= m.aulas);
  const proxima = marcos.find((m) => Math.max(total, jaTinha) < m.aulas) || null;

  return {
    conquistas: alcancadas,
    proximaConquista: proxima
      ? { ...proxima, faltam: proxima.aulas - total }
      : null,
    total,
    dias: diasDistintos.length,
    noMes,
    semanasSeguidas: sequencia,
    horarioFavorito: favorito ? favorito[0] : null,
    vezesNoFavorito: favorito ? favorito[1] : 0,
    primeiraVez: primeira,
    primeiraVezPorExtenso: primeira ? agenda.porExtenso(primeira) : null,
    proximos: futuros.length,
  };
}

rotas.get('/perfil', exigirLogin, (req, res) => {
  res.json({
    nome: req.aluno.nome,
    telefone: mostrarTelefone(req.aluno.telefone),
    aniversario: mostrarAniversario(req.aluno.aniversario),
    // A tela usa isto para travar o campo de nome: com Wellhub, quem nomeia é
    // o portal, e um campo editável que não guarda seria só frustração.
    nomeDoWellhub: Boolean(nomeDoWellhub(req.aluno.telefone)),
    desde: req.aluno.criadoEm || null,
    numeros: numerosDoAluno(req.aluno.telefone),
  });
});

/**
 * O aluno corrige o próprio nome e aniversário. O telefone fica de fora de
 * propósito: é a chave do cadastro e a credencial de entrada, então só o
 * estúdio troca, pela aba Alunos.
 */
rotas.put('/perfil', exigirLogin, (req, res) => {
  const campos = {};
  // Nome de quem tem Wellhub não se edita aqui: o portal reescreveria no
  // check-in seguinte, e a pessoa acharia que o sistema perdeu o que ela
  // salvou. Melhor não aceitar do que aceitar e desfazer sozinho.
  const doWellhub = nomeDoWellhub(req.aluno.telefone);

  if (req.body.nome !== undefined && !doWellhub) {
    const nome = String(req.body.nome).trim();
    if (!nome) return res.status(400).json({ erro: 'Informe como você quer ser chamado.' });
    if (nome.length > 60) return res.status(400).json({ erro: 'Nome muito longo.' });
    campos.nome = nome;
  }

  if (req.body.aniversario !== undefined) {
    const limpo = normalizarAniversario(req.body.aniversario);
    if (!limpo) return res.status(400).json({ erro: 'Aniversário inválido. Use dia e mês, como 07/03.' });
    campos.aniversario = limpo;
  }

  if (doWellhub && doWellhub !== req.aluno.nome) campos.nome = doWellhub;

  const aluno = store.salvarAluno(req.aluno.telefone, campos);
  res.json({
    nome: aluno.nome,
    telefone: mostrarTelefone(aluno.telefone),
    aniversario: mostrarAniversario(aluno.aniversario),
    nomeDoWellhub: Boolean(doWellhub),
    desde: aluno.criadoEm || null,
    numeros: numerosDoAluno(aluno.telefone),
  });
});

/* ----------------------------- agenda ------------------------------------ */

/* ------------------------------ avisos ----------------------------------- */

/**
 * As regras que o aluno precisa saber, escritas a partir da própria
 * configuração. Assim não existe o texto explicando uma coisa e o sistema
 * fazendo outra — mudou a regra em Negócio, o texto muda junto.
 *
 * O texto muda também conforme quem lê. Para quem tem matrícula, a agenda não
 * é um lugar onde se escolhe horário do zero: os dias dele já vêm marcados, e
 * o que ele precisa saber é como desmarcar e quando dá para encaixar outro.
 * Explicar reserva para quem nunca vai reservar só atrapalha.
 */
function regrasEmTexto(matricula) {
  const c = config.ler();
  const a = c.agenda;
  const linhas = [];
  const frequencia = matricula ? grade.diasPorSemana(matricula) : 0;

  if (matricula) {
    linhas.push('Os horários da sua matrícula já vêm marcados — não precisa reservar nada.');
  }

  const dias = Number(a.diasAntecedencia) || 0;
  const janela = dias === 0
    ? 'só para hoje'
    : dias === 1 ? 'para hoje e amanhã' : `para hoje e os próximos ${dias} dias`;

  if (matricula) {
    linhas.push(`Quer treinar num horário diferente do seu? Reserve, se houver vaga — a agenda abre ${janela}.`);
  } else {
    linhas.push(`A agenda abre ${janela}.`);
  }

  if (frequencia > 0 && a.respeitarFrequencia !== false) {
    linhas.push(`Sua matrícula é de ${frequencia}x por semana: esse é o total de dias que dá para marcar.`);
    // Os dias da grade são o combinado de rotina, não uma cerca: dá para vir
    // em outro dia, cedendo uma das aulas da mesma semana.
    if (a.permitirCancelar) {
      linhas.push('Quer vir num dia que não é o seu? Toque em "Trocar para cá" no horário ' +
        'desejado e escolha qual aula da semana sai no lugar.');
    }
  }

  const limite = Number(a.limitePorDia) || 0;
  if (limite === 1) linhas.push('É um horário por dia.');
  else if (limite > 1) linhas.push(`Dá para ficar em até ${limite} horários no mesmo dia.`);

  const fecha = Number(a.minutosAntesDeFechar) || 0;
  if (fecha > 0) linhas.push(`O horário fecha ${agenda.emTextoDeTempo(fecha)} antes de começar.`);

  if (a.permitirCancelar) {
    const canc = Number(a.minutosParaCancelar) || 0;
    const prazo = canc > 0 ? `até ${agenda.emTextoDeTempo(canc)} antes` : 'a qualquer momento antes do horário';
    linhas.push(matricula
      ? `Não vai poder ir? Toque em "Não vou" ${prazo} e seu lugar volta para a agenda.`
      : `Você pode cancelar ${prazo}.`);
  } else {
    linhas.push('Cancelamento pelo app está desligado — fale com o estúdio.');
  }

  if (!matricula && a.contarMatriculasNaLotacao !== false) {
    linhas.push('As vagas já descontam quem tem aula fixa naquele horário.');
  }

  return linhas;
}

/** O alerta vale enquanto tiver texto e não tiver passado da data limite. */
function alertaAtivo() {
  const c = config.ler();
  const texto = String(c.estudio.alerta || '').trim();
  if (!texto) return null;

  const ate = String(c.estudio.alertaAte || '').trim();
  if (ate && agenda.hoje(c.estudio.fuso) > ate) return null;

  return {
    texto,
    // Muda quando o texto muda: é assim que a tela sabe que é um aviso novo
    // e mostra o popup de novo para quem já tinha fechado o anterior.
    id: crypto.createHash('sha256').update(texto).digest('hex').slice(0, 16),
  };
}

/**
 * "Meus horários" junta o que a pessoa reservou no app com as aulas da
 * matrícula dela. Antes só a reserva aparecia — quem tem grade fixa e nunca
 * reserva via a tela dizer que não tinha horário nenhum.
 *
 * A grade não tem fim, então projetamos duas semanas: é o suficiente para a
 * pessoa conferir a própria semana sem virar uma lista infinita.
 */
function meusHorarios(telefone, hoje) {
  const c = config.ler();
  const minha = matriculas.porTelefone(telefone);
  const lista = store.doAluno(telefone, hoje).map((a) => ({
    id: a.id, data: a.data, hora: a.hora, origem: 'reserva',
  }));

  if (minha) {
    const jaTem = new Set(lista.map((a) => `${a.data}|${a.hora}`));
    for (const x of grade.proximasDaMatricula(
      minha, matriculas.excecoes({ matriculaId: minha.id, de: hoje }), { de: hoje, dias: 14 })) {
      if (jaTem.has(`${x.data}|${x.hora}`)) continue;
      lista.push({ id: null, data: x.data, hora: x.hora, origem: x.origem });
    }
  }

  // As mesmas regras que valem na aba Agendar. Sem isto esta lista mostrava um
  // botão de cancelar que o servidor ia recusar, e as duas telas discordavam
  // sobre a mesma aula.
  const minimo = Number(c.agenda.minutosParaCancelar || 0);
  const abertas = new Set(agenda.datasAbertas());

  return lista
    .sort((a, b) => (a.data + a.hora).localeCompare(b.data + b.hora))
    .map((a) => {
      const aTempo = Boolean(c.agenda.permitirCancelar) &&
        agenda.minutosAte(a.data, a.hora, c.estudio.fuso) >= minimo;
      return {
        ...a,
        porExtenso: agenda.porExtenso(a.data),
        podeLargar: aTempo,
        // Trocar acontece na aba Agendar, que só enxerga os dias abertos.
        podeTrocar: aTempo && abertas.has(a.data),
        motivoTravado: aTempo ? null : (c.agenda.permitirCancelar
          ? `Trocar ou desmarcar só até ${agenda.emTextoDeTempo(minimo)} antes.`
          : 'O estúdio não abriu cancelamento e troca pelo app.'),
      };
    });
}

rotas.get('/agenda', exigirLogin, (req, res) => {
  const hoje = agenda.hoje(config.ler().estudio.fuso);
  res.json({
    dias: agenda.montarDias(req.aluno.telefone),
    meus: meusHorarios(req.aluno.telefone, hoje),
    matricula: agenda.minhaMatricula(req.aluno.telefone, hoje),
    recado: config.ler().estudio.recado || '',
    regras: regrasEmTexto(matriculas.porTelefone(req.aluno.telefone)),
    alerta: alertaAtivo(),
  });
});

rotas.post('/agenda/reservar', exigirLogin, (req, res) => {
  const { data, hora } = req.body;
  const r = agenda.reservar(req.aluno, String(data || ''), String(hora || ''));
  if (!r.ok) return res.status(409).json({ erro: r.motivo });
  res.json({ ok: true, agendamento: r.agendamento });
});

/**
 * Cancelar aceita as duas naturezas de horário:
 *   { id }          → reserva feita no app.
 *   { data, hora }  → aula da matrícula, que vira uma exceção do dia.
 * A tela não precisa saber a diferença: manda o que tem.
 */
rotas.post('/agenda/cancelar', exigirLogin, (req, res) => {
  const id = String(req.body.id || '');
  const r = id
    ? agenda.cancelar(req.aluno, id, req.admin)
    : agenda.desmarcarFixa(req.aluno, String(req.body.data || ''), String(req.body.hora || ''));
  if (!r.ok) return res.status(409).json({ erro: r.motivo });
  res.json({ ok: true });
});

/**
 * Trocar de horário. Vai num pedido só, não em cancelar + reservar: se o
 * destino não der, a aula original continua de pé.
 */
rotas.post('/agenda/trocar', exigirLogin, (req, res) => {
  const { de, para } = req.body || {};
  const r = agenda.trocar(req.aluno, de, para);
  if (!r.ok) return res.status(409).json({ erro: r.motivo });
  res.json({ ok: true });
});

/* ----------------------- trocar horário fixo ----------------------------- */

/**
 * O aluno muda a rotina de vez (ex.: seg/qua/sex → ter/qui), pelo app.
 *
 * Vale na hora, sem aprovação, mas só a partir da PRÓXIMA SEGUNDA: a semana em
 * curso segue como estava. Quem ainda não tem horário fixo passa a ter já.
 * O estúdio recebe um e-mail com o antes e o depois — inclusive quando muda a
 * quantidade de dias, que mexe na meta do Wellhub e no combinado do mensalista.
 */
function proximaSegunda(hoje) {
  const dow = grade.diaDaSemana(hoje);
  return grade.somarDias(hoje, ((8 - dow) % 7) || 7);
}

function capacidadeDoHorario(dia, hora) {
  const c = config.ler();
  const padrao = Number(c.agenda.capacidadePadrao) || 0;
  const slot = (c.agenda.horarios[config.DIAS[dia]] || []).find((s) => String(s.hora) === hora);
  return slot ? (Number(slot.capacidade) || padrao) : padrao;
}

/**
 * Horário novo só entra se a turma ainda tem lugar para mais um aluno fixo.
 * Conta quem estará na turma na data em que a troca começa (a grade que vale
 * naquela data, já com as outras trocas agendadas), sem contar o próprio aluno.
 * Horário que o aluno já tinha não é conferido: o lugar já é dele.
 */
function horariosSemVaga(m, gradeNova, aPartirDe) {
  if (config.ler().agenda.contarMatriculasNaLotacao === false) return [];
  const jaTinha = new Set((m.grade || []).map((s) => `${s.dia}|${s.hora}`));
  const outros = matriculas.listar().filter((x) => x.ativo && x.id !== m.id);
  const cheios = [];
  for (const s of gradeNova) {
    if (jaTinha.has(`${s.dia}|${s.hora}`)) continue;
    const capacidade = capacidadeDoHorario(s.dia, s.hora);
    if (!capacidade) continue;
    const fixos = outros.filter((x) => grade.gradeVigente(x, aPartirDe)
      .some((g) => g.dia === s.dia && g.hora === s.hora)).length;
    if (fixos >= capacidade) cheios.push(s);
  }
  return cheios;
}

function textoDaGrade(g) {
  return (g || []).length ? grade.gradeEmTexto({ grade: g }) : 'sem horário fixo';
}

function dataCurtaBR(iso) {
  const [a, mes, d] = String(iso).split('-');
  return `${d}/${mes}/${a}`;
}

function avisarTrocaDeGrade(m, antes, depois, aPartirDe) {
  const nAntes = new Set((antes || []).map((s) => s.dia)).size;
  const nDepois = new Set((depois || []).map((s) => s.dia)).size;
  const linhas = [
    `${m.nome} trocou o horário fixo pelo app.`,
    '',
    `Antes: ${textoDaGrade(antes)}`,
    `Agora: ${textoDaGrade(depois)}`,
    `Vale a partir de: ${dataCurtaBR(aPartirDe)}`,
  ];
  if (nAntes !== nDepois && nAntes) {
    linhas.push('', `Atenção: a quantidade de dias mudou de ${nAntes}x para ${nDepois}x por semana.`);
    if (m.vinculo === 'wellhub') {
      const meta = (n) => Math.min(n, 3) * 4;
      linhas.push(`Meta de check-ins do Wellhub: ${meta(nAntes)} → ${meta(nDepois)} por mês.`);
    } else if (m.vinculo === 'mensalista') {
      linhas.push('Mensalista: confira se o plano e o valor da mensalidade continuam certos.');
    }
  }
  linhas.push('', `Matrícula: ${m.nome} (#${m.id})${m.vinculo ? ` · ${m.vinculo}` : ''}`);
  Promise.resolve()
    .then(() => poller.enviarEmail(`🔁 Troca de horário fixo: ${m.nome}`, linhas.join('\n')))
    .catch((e) => console.warn(`[grade] aviso de troca de horário não saiu: ${e.message}`));
}

function estadoDaGrade(m, hoje) {
  const t = m && m.trocaDeGrade;
  return {
    temMatricula: Boolean(m),
    atual: m ? (m.grade || []) : [],
    atualEmTexto: m ? textoDaGrade(m.grade) : '',
    troca: t ? {
      grade: t.grade,
      emTexto: textoDaGrade(t.grade),
      aPartirDe: t.aPartirDe,
      aPartirDeTexto: dataCurtaBR(t.aPartirDe),
    } : null,
    proximaSegunda: proximaSegunda(hoje),
    proximaSegundaTexto: dataCurtaBR(proximaSegunda(hoje)),
    horarios: horariosDaSemana(),
  };
}

rotas.get('/agenda/grade', exigirLogin, (req, res) => {
  const hoje = agenda.hoje(config.ler().estudio.fuso);
  res.json(estadoDaGrade(matriculas.porTelefone(req.aluno.telefone), hoje));
});

rotas.post('/agenda/grade', exigirLogin, (req, res) => {
  const hoje = agenda.hoje(config.ler().estudio.fuso);
  const m = matriculas.porTelefone(req.aluno.telefone);
  if (!m) return res.status(409).json({ erro: 'Não encontramos sua matrícula. Fale com o estúdio.' });

  const v = validarGrade((req.body || {}).grade);
  if (!v.ok) return res.status(400).json({ erro: v.motivo });

  const antes = (m.grade || []).map((s) => ({ dia: s.dia, hora: s.hora }));

  // Sem horário fixo ainda: não há semana para preservar, passa a valer já.
  if (!antes.length) {
    const r = matriculas.atualizar(m.id, { grade: v.grade, gradeConfirmada: true });
    if (!r.ok) return res.status(409).json({ erro: r.motivo });
    avisarTrocaDeGrade(m, antes, v.grade, hoje);
    return res.json({ ok: true, imediata: true, ...estadoDaGrade(r.matricula, hoje) });
  }

  const aPartirDe = proximaSegunda(hoje);
  const cheios = horariosSemVaga(m, v.grade, aPartirDe);
  if (cheios.length) {
    const quais = cheios.map((s) => `${grade.NOME_DIA[s.dia]} ${s.hora}`).join(', ');
    return res.status(409).json({
      erro: `Sem vaga para aluno fixo em: ${quais}. Escolha outro horário ou fale com o estúdio.`,
    });
  }

  const r = matriculas.agendarTrocaDeGrade(m.id, v.grade, aPartirDe);
  if (!r.ok) return res.status(409).json({ erro: r.motivo });
  if (!r.desfeita) avisarTrocaDeGrade(m, antes, v.grade, aPartirDe);
  res.json({ ok: true, desfeita: Boolean(r.desfeita), ...estadoDaGrade(r.matricula, hoje) });
});

rotas.post('/agenda/grade/cancelar', exigirLogin, (req, res) => {
  const hoje = agenda.hoje(config.ler().estudio.fuso);
  const m = matriculas.porTelefone(req.aluno.telefone);
  if (!m) return res.status(409).json({ erro: 'Não encontramos sua matrícula.' });
  const r = matriculas.cancelarTrocaDeGrade(m.id);
  if (!r.ok) return res.status(409).json({ erro: r.motivo });
  Promise.resolve()
    .then(() => poller.enviarEmail(`↩️ Troca de horário cancelada: ${m.nome}`,
      `${m.nome} desistiu da troca de horário fixo. Continua: ${textoDaGrade(m.grade)}.`))
    .catch(() => {});
  res.json({ ok: true, ...estadoDaGrade(r.matricula, hoje) });
});

/* --------------------------- administração ------------------------------- */

rotas.get('/admin/dia', exigirLogin, exigirAdmin, (req, res) => {
  const data = String(req.query.data || agenda.hoje(config.ler().estudio.fuso));
  res.json(agenda.listaDoDia(data, { presenca: true }));
});

/**
 * Confirmar presença pela Lista do dia.
 *
 * Para quando o totem não deu conta: manhã inteira sem internet, tablet
 * desligado, aluno que esqueceu de confirmar. O administrador marca depois,
 * olhando a lista. Fica registrado como `admin`, com quem confirmou — a
 * presença conta no mural, nas conquistas e na retenção como a do totem, mas
 * não entra na pontualidade (não houve toque para medir a chegada).
 *
 * Nada aqui mexe no Wellhub: cobrança continua sendo só o check-in.
 */
const final8 = (t) => String(t || '').replace(/\D/g, '').slice(-8);

rotas.post('/admin/presenca', exigirLogin, exigirAdmin, (req, res) => {
  const fuso = config.ler().estudio.fuso;
  const data = String(req.body.data || '');
  const hora = String(req.body.hora || '');
  const digitos = String(req.body.telefone || '').replace(/\D/g, '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !/^\d{2}:\d{2}$/.test(hora)) {
    return res.status(400).json({ erro: 'Data ou horário inválido.' });
  }
  if (digitos.length < 8) return res.status(400).json({ erro: 'Aluno sem telefone na ficha.' });
  if (data > agenda.hoje(fuso)) {
    return res.status(400).json({ erro: 'Não dá para confirmar presença em data futura.' });
  }

  // O mesmo número escrito de outro jeito (com ou sem 55) não pode virar uma
  // segunda presença no mesmo horário.
  const jaTem = store.presencasDaData(data)
    .find((p) => p.hora === hora && final8(p.telefone) === final8(digitos));
  if (jaTem) return res.json({ ok: true, repetida: true });

  // Telefone como está no cadastro do app, quando existe: é o formato que o
  // totem grava, e assim as duas origens ficam iguais.
  const doApp = store.listarAlunos().find((a) => final8(a.telefone) === final8(digitos));
  const telefone = doApp ? doApp.telefone : digitos;
  const ficha = matriculas.porTelefone(telefone);
  const nome = (ficha && ficha.nome) || (doApp && doApp.nome) || String(req.body.nome || '') || null;

  const r = store.registrarPresenca({
    telefone, nome, data, hora,
    origem: 'admin',
    liberadoPor: req.aluno.telefone,
    // Sem toque para registrar, o instante é o começo da aula.
    criadoEm: new Date(`${data}T${hora}:00-03:00`).toISOString(),
  });
  console.log(`[lista do dia] presença confirmada à mão ${data} ${hora} — ${nome || telefone}`
    + ` por ${req.aluno.nome || req.aluno.telefone}${r.repetida ? ' (repetida)' : ''}`);
  if (!r.repetida) require('./gatilhos-mensagens').aulaNova('admin');
  res.json({ ok: true, repetida: r.repetida });
});

rotas.post('/admin/presenca/desfazer', exigirLogin, exigirAdmin, (req, res) => {
  const id = String(req.body.id || '');
  const alvo = store.listarPresencas().find((p) => p.id === id);
  if (!alvo) return res.status(404).json({ erro: 'Presença não encontrada.' });
  if (alvo.origem !== 'admin') {
    return res.status(409).json({ erro: 'Só dá para desfazer presença confirmada pela lista.' });
  }
  store.removerPresenca(id);
  console.log(`[lista do dia] presença desfeita ${alvo.data} ${alvo.hora} — ${alvo.nome || alvo.telefone}`
    + ` por ${req.aluno.nome || req.aluno.telefone}`);
  res.json({ ok: true });
});

rotas.get('/admin/config', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(config.paraAdmin());
});

/**
 * Grupos de que o número do estúdio participa, para escolher o grupo dos
 * avisos sem ter de descobrir o JID na mão.
 *
 * O serviço de WhatsApp vive na rede interna do Railway e não abre no
 * navegador; esta rota é a única porta para a lista. Reaproveita o endereço e
 * o token de Configurações → Técnica: trocando `/enviar` por `/grupos` não há
 * um segundo lugar para configurar.
 */
rotas.get('/admin/whatsapp/grupos', exigirLogin, exigirAdmin, async (_req, res) => {
  const c = config.ler();
  const base = (c.envio && c.envio.url) || process.env.WHATSAPP_URL || '';
  if (!base) return res.status(400).json({ erro: 'Endereço do serviço de WhatsApp não configurado.' });

  let alvo;
  try {
    const u = new URL(base);
    u.pathname = '/grupos';
    u.search = '';
    alvo = u.toString();
  } catch (e) {
    return res.status(400).json({ erro: 'Endereço do serviço de WhatsApp inválido.' });
  }

  const token = (c.envio && c.envio.token) || process.env.WHATSAPP_TOKEN || '';
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 10000);
  try {
    const r = await fetch(alvo, {
      headers: token
        ? { authorization: /^Bearer /i.test(token) ? token : `Bearer ${token}` }
        : {},
      signal: controle.signal,
    });
    const texto = await r.text().catch(() => '');
    if (!r.ok) {
      return res.status(502).json({ erro: `O serviço de WhatsApp respondeu ${r.status}: ${texto.slice(0, 200)}` });
    }
    let dados = {};
    try { dados = JSON.parse(texto); } catch (e) { dados = {}; }
    res.json({ grupos: Array.isArray(dados.grupos) ? dados.grupos : [] });
  } catch (e) {
    res.status(502).json({ erro: `Não consegui falar com o serviço de WhatsApp: ${e.message}` });
  } finally {
    clearTimeout(timer);
  }
});

/**
 * QR de pareamento do número do estúdio, para a aba Configurações → Técnica.
 *
 * Mesma ponte da rota de grupos: o serviço de WhatsApp vive na rede interna do
 * Railway e o `/qr` de lá exige token em cabeçalho, que o navegador não manda.
 * Aqui a sessão de administrador já foi conferida, então o painel só desenha o
 * que voltar. O QR expira em segundos — a tela repete a chamada sozinha.
 */
rotas.get('/admin/whatsapp/qr', exigirLogin, exigirAdmin, async (_req, res) => {
  const c = config.ler();
  const base = (c.envio && c.envio.url) || process.env.WHATSAPP_URL || '';
  if (!base) return res.status(400).json({ erro: 'Endereço do serviço de WhatsApp não configurado.' });

  let alvo;
  try {
    const u = new URL(base);
    u.pathname = '/qr.json';
    u.search = '';
    alvo = u.toString();
  } catch (e) {
    return res.status(400).json({ erro: 'Endereço do serviço de WhatsApp inválido.' });
  }

  const token = (c.envio && c.envio.token) || process.env.WHATSAPP_TOKEN || '';
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 10000);
  try {
    const r = await fetch(alvo, {
      headers: token
        ? { authorization: /^Bearer /i.test(token) ? token : `Bearer ${token}` }
        : {},
      signal: controle.signal,
    });
    const texto = await r.text().catch(() => '');
    if (r.status === 404) {
      return res.status(502).json({
        erro: 'O serviço de WhatsApp ainda não tem /qr.json. Aguarde o deploy terminar e tente de novo.',
      });
    }
    if (!r.ok) {
      return res.status(502).json({ erro: `O serviço de WhatsApp respondeu ${r.status}: ${texto.slice(0, 200)}` });
    }
    let dados = {};
    try { dados = JSON.parse(texto); } catch (e) { dados = {}; }
    res.json({
      situacao: dados.situacao || 'desconhecida',
      numero: dados.numero || null,
      temQr: Boolean(dados.temQr),
      imagem: dados.imagem || null,
    });
  } catch (e) {
    res.status(502).json({ erro: `Não consegui falar com o serviço de WhatsApp: ${e.message}` });
  } finally {
    clearTimeout(timer);
  }
});

rotas.put('/admin/config', exigirLogin, exigirAdmin, (req, res) => {
  const novo = req.body || {};

  if (novo.administradores) {
    const limpos = novo.administradores
      .map(normalizarTelefone)
      .filter(Boolean);
    if (!limpos.length) {
      return res.status(400).json({ erro: 'Deixe pelo menos um administrador válido.' });
    }
    if (!limpos.includes(req.aluno.telefone)) {
      return res.status(400).json({ erro: 'Você não pode se remover da lista de administradores.' });
    }
    novo.administradores = [...new Set(limpos)];
  }

  // A senha nunca chega pronta do navegador; só o texto novo, em campo próprio.
  if (novo.acesso) delete novo.acesso.senhaAdmin;

  if (novo.novaSenhaAdmin !== undefined) {
    const texto = String(novo.novaSenhaAdmin);
    if (texto === '') {
      novo.acesso = { ...(novo.acesso || {}), senhaAdmin: null };
      console.warn('[acesso] senha de administrador removida; volta a valer o código.');
    } else if (texto.length < 6) {
      return res.status(400).json({ erro: 'A senha precisa ter pelo menos 6 caracteres.' });
    } else {
      novo.acesso = { ...(novo.acesso || {}), senhaAdmin: criarSenha(texto) };
    }
  }
  delete novo.novaSenhaAdmin;

  if (novo.conquistas !== undefined) {
    if (!Array.isArray(novo.conquistas)) {
      return res.status(400).json({ erro: 'Lista de conquistas inválida.' });
    }
    const limpas = [];
    for (const m of novo.conquistas) {
      const aulas = Number(m.aulas);
      const titulo = String(m.titulo || '').trim();
      if (!Number.isInteger(aulas) || aulas < 1 || aulas > 100000) {
        return res.status(400).json({ erro: `Número de aulas inválido: ${m.aulas}` });
      }
      if (!titulo) return res.status(400).json({ erro: `Dê um nome à conquista de ${aulas} aulas.` });
      // O texto vai inteiro para o WhatsApp, com quebras de linha. String
      // vazia é resposta válida: significa "use o modelo geral".
      const mensagem = String(m.mensagem === undefined ? '' : m.mensagem).slice(0, 900);
      limpas.push({
        aulas, titulo: titulo.slice(0, 40),
        emoji: String(m.emoji || '').trim().slice(0, 4),
        mensagem,
      });
    }
    // Sem repetir a mesma quantidade: duas conquistas no mesmo número
    // apareceriam juntas e ninguém entenderia por quê.
    const vistos = new Set();
    for (const m of limpas) {
      if (vistos.has(m.aulas)) {
        return res.status(400).json({ erro: `Há duas conquistas com ${m.aulas} aulas.` });
      }
      vistos.add(m.aulas);
    }
    novo.conquistas = limpas.sort((x, y) => x.aulas - y.aulas);
  }

  /**
   * FREQUÊNCIA E ENVIO AUTOMÁTICO
   *
   * Os módulos que leem estes valores já têm queda para o padrão quando o
   * número não presta, então lixo aqui não derruba nada. A validação existe
   * pelo outro motivo: com queda silenciosa, digitar 0 na pausa entre envios
   * salvaria sem erro e continuaria enviando de 8 em 8 segundos — e a próxima
   * pergunta seria por que a configuração não funciona.
   */
  function faixa(valor, min, max, nome) {
    const n = Number(valor);
    if (!Number.isFinite(n) || n < min || n > max) {
      return `${nome} precisa ser um número entre ${min} e ${max}.`;
    }
    return null;
  }

  if (novo.frequencia !== undefined) {
    const f = novo.frequencia || {};
    const erros = [
      f.ausenteDias !== undefined && faixa(f.ausenteDias, 1, 365, 'Sumido a partir de'),
      f.janelaDias !== undefined && faixa(f.janelaDias, 1, 90, 'Janela da frequência'),
    ].filter(Boolean);
    if (erros.length) return res.status(400).json({ erro: erros[0] });

    if (f.alertaHora !== undefined && !/^\d{2}:\d{2}$/.test(String(f.alertaHora))) {
      return res.status(400).json({ erro: 'Hora do aviso inválida. Use HH:MM.' });
    }
    if (f.alertaDias !== undefined) {
      if (!Array.isArray(f.alertaDias)) {
        return res.status(400).json({ erro: 'Dias do aviso inválidos.' });
      }
      const limpos = [...new Set(f.alertaDias.map(Number)
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
      // Lista vazia não é erro: é "voltar ao padrão". Gravar vazio faria o
      // aviso nunca sair, e a tela não teria como explicar o silêncio.
      novo.frequencia.alertaDias = limpos.length ? limpos : [1, 2, 3, 4, 5];
    }
    if (f.textoCobranca !== undefined) {
      novo.frequencia.textoCobranca = String(f.textoCobranca).slice(0, 1200);
    }
    // `confirmacaoAtiva` não existe mais: a presença do totem é gestão e nunca
    // entra na cobrança. Se uma tela antiga ainda mandar o campo, ele é
    // descartado aqui em vez de voltar a ser gravado.
    if (novo.frequencia) delete novo.frequencia.confirmacaoAtiva;
    if (f.alertaAtivo !== undefined) novo.frequencia.alertaAtivo = Boolean(f.alertaAtivo);
  }

  if (novo.metaMensalAviso !== undefined) {
    const mm = novo.metaMensalAviso || {};
    if (mm.hora !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(mm.hora))) {
      return res.status(400).json({ erro: 'Horário do agradecimento da meta inválido. Use HH:MM.' });
    }
    if (mm.ativo !== undefined) mm.ativo = Boolean(mm.ativo);
    if (mm.avisarGrupo !== undefined) mm.avisarGrupo = Boolean(mm.avisarGrupo);
    // String vazia é válida: significa "use o texto padrão".
    if (mm.mensagem !== undefined) mm.mensagem = String(mm.mensagem).slice(0, 900);
    novo.metaMensalAviso = mm;
  }

  if (novo.boasVindasApp !== undefined) {
    const bv = novo.boasVindasApp || {};
    const hora = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (bv.inicio !== undefined && !hora.test(String(bv.inicio))) {
      return res.status(400).json({ erro: 'Início da janela das instruções do app inválido. Use HH:MM.' });
    }
    if (bv.fim !== undefined && !hora.test(String(bv.fim))) {
      return res.status(400).json({ erro: 'Fim da janela das instruções do app inválido. Use HH:MM.' });
    }
    if (bv.inicio !== undefined && bv.fim !== undefined && String(bv.inicio) >= String(bv.fim)) {
      return res.status(400).json({ erro: 'A janela das instruções do app precisa começar antes de terminar.' });
    }
    if (bv.diasMaximos !== undefined) {
      const erro = faixa(bv.diasMaximos, 1, 60, 'Prazo das instruções do app');
      if (erro) return res.status(400).json({ erro });
      bv.diasMaximos = Math.round(Number(bv.diasMaximos));
    }
    if (bv.ativo !== undefined) bv.ativo = Boolean(bv.ativo);
    if (bv.link !== undefined) bv.link = String(bv.link).trim().slice(0, 200);
    if (bv.mensagem !== undefined) bv.mensagem = String(bv.mensagem).slice(0, 1500);
    novo.boasVindasApp = bv;
  }

  if (novo.experimentalAviso !== undefined) {
    const ex = novo.experimentalAviso || {};
    const hora = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (ex.inicio !== undefined && !hora.test(String(ex.inicio))) {
      return res.status(400).json({ erro: 'Início da janela das boas-vindas inválido. Use HH:MM.' });
    }
    if (ex.fim !== undefined && !hora.test(String(ex.fim))) {
      return res.status(400).json({ erro: 'Fim da janela das boas-vindas inválido. Use HH:MM.' });
    }
    if (ex.inicio !== undefined && ex.fim !== undefined && String(ex.inicio) >= String(ex.fim)) {
      return res.status(400).json({ erro: 'A janela das boas-vindas precisa começar antes de terminar.' });
    }
    if (ex.diasMaximos !== undefined) {
      const erro = faixa(ex.diasMaximos, 1, 60, 'Prazo das boas-vindas');
      if (erro) return res.status(400).json({ erro });
      ex.diasMaximos = Math.round(Number(ex.diasMaximos));
    }
    if (ex.ativo !== undefined) ex.ativo = Boolean(ex.ativo);
    if (ex.avisarGrupo !== undefined) ex.avisarGrupo = Boolean(ex.avisarGrupo);
    if (ex.mensagem !== undefined) ex.mensagem = String(ex.mensagem).slice(0, 900);
    novo.experimentalAviso = ex;
  }

  if (novo.funcionalAviso !== undefined) {
    const fu = novo.funcionalAviso || {};
    const hora = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (fu.inicio !== undefined && !hora.test(String(fu.inicio))) {
      return res.status(400).json({ erro: 'Início da janela do pedido de Crosstraining inválido. Use HH:MM.' });
    }
    if (fu.fim !== undefined && !hora.test(String(fu.fim))) {
      return res.status(400).json({ erro: 'Fim da janela do pedido de Crosstraining inválido. Use HH:MM.' });
    }
    if (fu.inicio !== undefined && fu.fim !== undefined && String(fu.inicio) >= String(fu.fim)) {
      return res.status(400).json({ erro: 'A janela do pedido de Crosstraining precisa começar antes de terminar.' });
    }
    if (fu.ativo !== undefined) fu.ativo = Boolean(fu.ativo);
    if (fu.mensagem !== undefined) fu.mensagem = String(fu.mensagem).slice(0, 1200);
    novo.funcionalAviso = fu;
  }

  // Janela do tablet da entrada. Zero dos dois lados é uma janela fechada: a
  // confirmação passaria a ser recusada sempre, e o tablet viraria uma tela que
  // só sabe dizer não. O teto de 240 é o que impede a aula das 6h aceitar
  // confirmação de quem chegou para a das 18h.
  if (novo.totem !== undefined) {
    const t = novo.totem || {};
    const erros = [
      t.minutosAntes !== undefined && faixa(t.minutosAntes, 0, 240, 'Tolerância antes da aula'),
      t.minutosDepois !== undefined && faixa(t.minutosDepois, 0, 240, 'Tolerância depois da aula'),
    ].filter(Boolean);
    if (erros.length) return res.status(400).json({ erro: erros[0] });
    if (Number(t.minutosAntes) === 0 && Number(t.minutosDepois) === 0) {
      return res.status(400).json({
        erro: 'Uma das duas tolerâncias do totem precisa ser maior que zero.',
      });
    }
  }

  // Mural da TV. Datas em branco valem como "sem limite" daquele lado; aviso
  // sem texto é descartado em vez de virar um slide vazio na parede.
  if (novo.mural !== undefined) {
    const mu = novo.mural || {};
    const erro = mu.segundosPorSlide !== undefined && faixa(mu.segundosPorSlide, 5, 120, 'Tempo de cada tela');
    if (erro) return res.status(400).json({ erro });
    if (mu.ativo !== undefined) mu.ativo = Boolean(mu.ativo);
    for (const k of ['ranking', 'rankingSequencia', 'rankingEvolucao', 'rankingMadrugadores',
      'rankingTurmas', 'rankingVeteranos', 'rankingPontuais', 'rankingPalavra', 'rankingNovatos']) {
      if (mu[k] === undefined) continue;
      const r = Number(mu[k]);
      if (![0, 5, 10].includes(r)) return res.status(400).json({ erro: 'Rankings da TV: use 0, 5 ou 10.' });
      mu[k] = r;
    }
    if (mu.rankingPresenca !== undefined) mu.rankingPresenca = Number(mu.rankingPresenca) ? 1 : 0;
    if (mu.videoACada !== undefined) {
      const erroV = faixa(mu.videoACada, 1, 20, 'Vídeo a cada quantas telas');
      if (erroV) return res.status(400).json({ erro: erroV });
      mu.videoACada = Number(mu.videoACada);
    }
    delete mu.rankingSexta;
    if (mu.horaMadrugadores !== undefined) {
      const h = String(mu.horaMadrugadores || '').trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(h)) {
        return res.status(400).json({ erro: 'Horário dos madrugadores inválido: use HH:MM.' });
      }
      mu.horaMadrugadores = h;
    }
    if (mu.castAppId !== undefined) {
      const id = String(mu.castAppId || '').trim().toUpperCase();
      if (id && !/^[0-9A-F]{8}$/.test(id)) {
        return res.status(400).json({ erro: 'ID do receptor Cast inválido: são 8 letras/números, como A1B2C3D4.' });
      }
      mu.castAppId = id;
    }
    if (mu.avisos !== undefined) {
      if (!Array.isArray(mu.avisos)) return res.status(400).json({ erro: 'Lista de avisos da TV inválida.' });
      const data = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : '');
      const limpos = [];
      for (const a of mu.avisos) {
        const texto = String((a && a.texto) || '').trim().slice(0, 280);
        if (!texto) continue;
        const de = data(a.de); const ate = data(a.ate);
        if (de && ate && ate < de) {
          return res.status(400).json({ erro: `O aviso "${texto.slice(0, 30)}…" termina antes de começar.` });
        }
        limpos.push({ texto, de, ate });
      }
      mu.avisos = limpos;
    }
    novo.mural = mu;
  }

  if (novo.mensagens !== undefined) {
    const m = novo.mensagens || {};
    const erros = [
      m.pausaSegundos !== undefined && faixa(m.pausaSegundos, 1, 120, 'Pausa entre alunos'),
      m.toleranciaMin !== undefined && faixa(m.toleranciaMin, 0, 4320, 'Tolerância do programado'),
      m.avisoMaxLinhas !== undefined && faixa(m.avisoMaxLinhas, 1, 200, 'Nomes no aviso ao grupo'),
    ].filter(Boolean);
    if (erros.length) return res.status(400).json({ erro: erros[0] });
    if (m.agendadorAtivo !== undefined) novo.mensagens.agendadorAtivo = Boolean(m.agendadorAtivo);
  }

  // Avisos de check-in: listas de e-mail e de telefone, com repetidos removidos.
  if (novo.avisos !== undefined) {
    const a = novo.avisos || {};

    if (a.emails !== undefined) {
      if (!Array.isArray(a.emails)) {
        return res.status(400).json({ erro: 'Lista de e-mails inválida.' });
      }
      const limpos = [];
      for (const bruto of a.emails) {
        const email = String(bruto || '').trim().toLowerCase();
        if (!email) continue;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          return res.status(400).json({ erro: `E-mail inválido: ${email}` });
        }
        limpos.push(email.slice(0, 120));
      }
      a.emails = [...new Set(limpos)];
    }

    if (a.telefones !== undefined) {
      if (!Array.isArray(a.telefones)) {
        return res.status(400).json({ erro: 'Lista de telefones inválida.' });
      }
      const limpos = [];
      for (const bruto of a.telefones) {
        if (!String(bruto || '').trim()) continue;
        const tel = normalizarTelefone(bruto);
        if (!tel) {
          return res.status(400).json({ erro: `Telefone inválido: ${bruto}. Use DDD + 9 dígitos.` });
        }
        limpos.push(tel);
      }
      a.telefones = [...new Set(limpos)];
    }

    // Grupos do WhatsApp (o "grupo do operador"). Guardamos o JID inteiro:
    // é o que o serviço de WhatsApp usa como endereço.
    if (a.grupos !== undefined) {
      if (!Array.isArray(a.grupos)) {
        return res.status(400).json({ erro: 'Lista de grupos inválida.' });
      }
      const limpos = [];
      for (const bruto of a.grupos) {
        const jid = String(bruto || '').trim();
        if (!jid) continue;
        if (!/^\d{5,}@g\.us$/.test(jid)) {
          return res.status(400).json({ erro: `Grupo inválido: ${jid}. Use o ID terminado em @g.us.` });
        }
        limpos.push(jid);
      }
      a.grupos = [...new Set(limpos)];
    }

    if (a.checkinConfirmado !== undefined) a.checkinConfirmado = Boolean(a.checkinConfirmado);
    novo.avisos = a;
  }

  if (novo.acesso && novo.acesso.canalDoCodigo !== undefined) {
    const canais = ['log', 'whatsapp', 'sms', 'aberto'];
    if (!canais.includes(novo.acesso.canalDoCodigo)) {
      return res.status(400).json({ erro: 'Canal do código inválido.' });
    }
  }

  if (novo.agenda && novo.agenda.horarios) {
    for (const dia of Object.keys(novo.agenda.horarios)) {
      if (!agenda.DIAS.includes(dia)) return res.status(400).json({ erro: `Dia inválido: ${dia}` });
      for (const slot of novo.agenda.horarios[dia]) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(slot.hora || '')) {
          return res.status(400).json({ erro: `Horário inválido em ${dia}: ${slot.hora}` });
        }
      }
    }
  }

  config.gravar(novo);
  // Aviso novo ou apagado tem de aparecer na TV na próxima volta, não daqui a
  // um minuto. Carregado aqui para não amarrar os módulos no boot.
  try { require('./mural-tv').invalidar(); } catch (e) { /* mural é acessório */ }
  res.json(config.paraAdmin());
});

/* A gestão do cadastro de login — nome, telefone, suspensão e remoção — mudou
   para a ficha da matrícula, em `rotas-matriculas.js`. A aba Alunos deixou de
   existir e as rotas /admin/alunos foram embora junto: mantê-las de pé sem tela
   seria código sem dono, e a mesma edição em dois caminhos diferentes é como se
   perde a sincronia entre a matrícula e a ficha de acesso. */

rotas.get('/admin/backup', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(store.backup.situacao());
});

/* ---------------------------- conquistas --------------------------------- */

rotas.get('/admin/conquistas/situacao', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(conquistas.situacao());
});

/**
 * Pré-visualização: quem receberia parabéns agora e com que texto. Não envia
 * nada e não anota nada — dá para conferir a lista antes de confiar no
 * automático.
 */
rotas.get('/admin/conquistas/previa', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    const r = await conquistas.rodar({ avisar: false });
    res.json(r);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/** Disparo manual, para não depender do horário ao testar. */
rotas.post('/admin/conquistas/rodar', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    const r = await conquistas.rodar({});
    res.json(r);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/* ---------------------------- meta do mês -------------------------------- */

rotas.get('/admin/meta-mensal/situacao', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(metaMensal.situacao());
});

/** Quem receberia o agradecimento agora e com que texto. Não envia nem anota. */
rotas.get('/admin/meta-mensal/previa', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await metaMensal.rodar({ avisar: false }));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/** Disparo manual, para não depender do horário ao testar. */
rotas.post('/admin/meta-mensal/rodar', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await metaMensal.rodar({}));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/* ------------------------ boas-vindas ao app ------------------------------ */

rotas.get('/admin/boas-vindas-app/situacao', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(boasVindasApp.situacao());
});

/** Quem receberia pela varredura agora e com que texto. Não envia nem anota. */
rotas.get('/admin/boas-vindas-app/previa', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await boasVindasApp.rodar({ avisar: false }));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/* ----------------------- boas-vindas do experimental ---------------------- */

rotas.get('/admin/experimental/situacao', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(boasVindasExperimental.situacao());
});

/** Quem receberia a boas-vindas agora e com que texto. Não envia nem anota. */
rotas.get('/admin/experimental/previa', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await boasVindasExperimental.rodar({ avisar: false }));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/** Disparo manual, ignorando a janela de horário. */
rotas.post('/admin/experimental/rodar', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await boasVindasExperimental.rodar({ ignorarJanela: true }));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/* ------------------- pedido de check-in como Crosstraining ---------------- */

rotas.get('/admin/funcional/situacao', exigirLogin, exigirAdmin, (_req, res) => {
  res.json(funcionalAviso.situacao());
});

/** Quem receberia o pedido agora (check-ins de hoje/ontem) e com que texto. Não envia nem anota. */
rotas.get('/admin/funcional/previa', exigirLogin, exigirAdmin, async (_req, res) => {
  try {
    res.json(await funcionalAviso.rodar({ avisar: false }));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

/* --------------------- cadastro interno e grade fixa ---------------------- */
// Base própria, com chave por id em vez de telefone: veio da planilha do
// estúdio e a maioria dos alunos ainda não tem número cadastrado. Montada aqui
// para reaproveitar a sessão e a checagem de administrador desta rota.
rotas.use('/matriculas', require('./rotas-matriculas')({ exigirLogin, exigirAdmin }));

/* ---------------------------- mensagens --------------------------------- */
// Modelos, disparo para o aluno e histórico do que já saiu. Montado aqui pelo
// mesmo motivo das matrículas: a sessão e a checagem de administrador já
// existem nesta rota.
rotas.use('/mensagens', require('./rotas-mensagens')({ exigirLogin, exigirAdmin }));

module.exports = {
  rotas, normalizarTelefone, mostrarTelefone, ehAdmin,
  normalizarAniversario, mostrarAniversario,
};
