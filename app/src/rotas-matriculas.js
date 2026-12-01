'use strict';

/**
 * app/src/rotas-matriculas.js — davileles/teamrausch
 *
 * Endpoints do cadastro interno e da grade fixa. Tudo aqui é de administrador:
 * hoje nenhum dos alunos importados tem telefone, então ninguém entra no app
 * por esta base — ela é operada por você, pela tela.
 *
 * Montado em `rotas-agenda.js` sob /agenda-api/matriculas, reaproveitando os
 * middlewares de sessão que já existem lá.
 */

const express = require('express');
const store = require('./matriculas-store');
const grade = require('./grade');
const config = require('./config');
const agenda = require('./agenda');
const checkins = require('./checkins-store');
const alunosLogin = require('./agenda-store');
const aniversario = require('./aniversario');
const telefone = require('./telefone');
const frequencia = require('./frequencia');
const presencas = require('./presencas');
const alertas = require('./alertas-frequencia');
const mensagens = require('./mensagens-store');
const poller = require('./poller-portal');
const gatilhos = require('./gatilhos-mensagens');
const retencao = require('./retencao');
const historicoWellhub = require('./historico-wellhub');

module.exports = function criarRotas({ exigirLogin, exigirAdmin }) {
  const rotas = express.Router();
  rotas.use(exigirLogin, exigirAdmin);

  const hoje = () => agenda.hoje(config.ler().estudio.fuso);

  /**
   * Casa a matrícula com a ficha de login pelos 8 dígitos finais do telefone.
   * O mesmo número aparece ora com DDI, ora sem o nono dígito; exigir igualdade
   * literal deixaria as duas fichas separadas por causa de um '55'.
   */
  function fichaDeLogin(m) {
    const meu = String(m.telefone || '').replace(/\D/g, '');
    if (meu.length < 8) return null;
    return alunosLogin.listarAlunos().find((a) => {
      const dele = String(a.telefone || '').replace(/\D/g, '');
      return dele.length >= 8 && dele.slice(-8) === meu.slice(-8);
    }) || null;
  }

  /**
   * O nascimento agora se cadastra aqui, mas o app do aluno também pergunta a
   * data no primeiro acesso e a mostra em "Meus dados". Manter os dois lados
   * iguais evita o aluno ver uma data e você ver outra.
   *
   * A matrícula manda: se ela tem data, a ficha de login recebe. Só quando a
   * matrícula está vazia é que o caminho se inverte — assim o que o aluno já
   * preencheu no app não se perde ao aparecer nesta tela.
   */
  function sincronizarNascimento(m) {
    const login = fichaDeLogin(m);
    if (!login) return;
    if (m.aniversario && login.aniversario !== m.aniversario) {
      alunosLogin.salvarAluno(login.telefone, { aniversario: m.aniversario });
    } else if (!m.aniversario && login.aniversario) {
      store.atualizar(m.id, { aniversario: login.aniversario });
    }
  }

  /** Alunos com acesso ao app e nenhuma matrícula — ver detalhe em /acessos. */
  function acessosSoltos() {
    const matriculados = new Set(store.listar()
      .map((m) => telefone.normalizar(m.telefone))
      .filter(Boolean));
    return alunosLogin.listarAlunos()
      .filter((a) => !matriculados.has(a.telefone))
      .map((a) => ({
        telefone: a.telefone,
        telefoneFormatado: telefone.mostrar(a.telefone),
        nome: a.nome || null,
        bloqueado: Boolean(a.bloqueado),
        admin: config.ehAdmin(a.telefone),
        aniversarioFormatado: aniversario.mostrar(a.aniversario),
        criadoEm: a.criadoEm || null,
        ultimoAcesso: a.ultimoAcesso || null,
      }))
      .sort((x, y) => String(x.nome || '~').localeCompare(String(y.nome || '~'), 'pt-BR'));
  }

  /**
   * Estado do acesso ao app, que antes vivia na aba Alunos. Vem junto da ficha
   * porque é sempre a mesma pessoa: separar as duas telas obrigava a procurar o
   * aluno duas vezes, e o telefone editado num lado não chegava ao outro.
   */
  function acesso(m) {
    const login = fichaDeLogin(m);
    if (!login) return null;
    return {
      telefone: login.telefone,
      telefoneFormatado: telefone.mostrar(login.telefone),
      nome: login.nome || null,
      bloqueado: Boolean(login.bloqueado),
      admin: config.ehAdmin(login.telefone),
      criadoEm: login.criadoEm || null,
      // Carimbo do último login. A ficha existir já prova que a pessoa entrou
      // — ela só nasce no `/entrar` —, mas a tela precisa dizer QUANDO foi para
      // separar quem usa o app de quem abriu uma vez e nunca mais.
      ultimoAcesso: login.ultimoAcesso || null,
    };
  }

  function ficha(m) {
    const a = acesso(m);
    return {
      ...m,
      diasSemana: grade.diasPorSemana(m),
      // Dias com mais de um horário — só as fichas antigas, de antes de a grade
      // passar a aceitar um horário por dia. A tela marca para serem resolvidas.
      gradeConflito: grade.conflitosDeGrade(m.grade),
      // Quem treina na conta desta ficha — a tela usa para avisar antes de
      // desvincular o Wellhub e deixar os dependentes sem cota.
      dependentes: store.dependentesDe(m.id).map((d) => ({ id: d.id, nome: d.nome })),
      // A ficha mostra quantos check-ins caem nela hoje: é o retorno visual de
      // que o vínculo com o Wellhub pegou.
      checkinsNaFicha: checkins.quantosDaMatricula(m.id),
      precisaRevisar: Boolean((m.revisar || []).length),
      aniversarioFormatado: aniversario.mostrar(m.aniversario),
      temLogin: Boolean(a),
      acesso: a,
    };
  }

  /**
   * Espelha na ficha de login o que mudou na matrícula.
   *
   * Trocar o telefone é o caso delicado: ele é a CHAVE do cadastro de login, e
   * gravar o número novo sem mover a ficha criaria um segundo cadastro, deixando
   * os agendamentos e o histórico presos ao antigo. `trocarTelefone` move tudo
   * junto e derruba a sessão aberta — o aluno entra de novo com o número novo.
   *
   * @param anterior  a matrícula como estava ANTES do PUT
   */
  function espelharNoLogin(m, anterior) {
    const antes = telefone.normalizar(anterior && anterior.telefone);
    const agora = telefone.normalizar(m.telefone);

    if (antes && agora && antes !== agora && alunosLogin.aluno(antes)) {
      if (config.ehAdmin(antes)) {
        return { ok: false, motivo: 'Este número é de administrador. '
          + 'Ajuste a lista em Configurações antes de trocar.' };
      }
      let r;
      if (alunosLogin.aluno(agora)) {
        // O número novo já tem login: normalmente é a própria pessoa, que
        // entrou no app com o celular que usa de fato. Só junta se nenhuma
        // OUTRA matrícula ativa estiver nesse número — aí seria outra pessoa.
        const dono = store.listar().find((x) => x.ativo && x.id !== m.id
          && telefone.normalizar(x.telefone) === agora);
        if (dono) {
          return { ok: false, motivo: `Este telefone já é da ficha ativa de ${dono.nome}. `
            + 'Se for a mesma pessoa, mescle as duas fichas; senão, corrija o número dela antes.' };
        }
        r = alunosLogin.juntarTelefone(antes, agora);
      } else {
        r = alunosLogin.trocarTelefone(antes, agora);
      }
      if (!r.ok) return { ok: false, motivo: r.motivo };
    }

    const login = fichaDeLogin(m);
    if (!login) return { ok: true };

    // O nome que o aluno vê no app é o da ficha de login. Deixá-lo para trás
    // faria a tela dele mostrar o apelido da planilha depois do Wellhub já ter
    // corrigido o nome aqui.
    const campos = {};
    if (m.nome && login.nome !== m.nome) campos.nome = m.nome;
    if (m.aniversario && login.aniversario !== m.aniversario) campos.aniversario = m.aniversario;
    if (Object.keys(campos).length) alunosLogin.salvarAluno(login.telefone, campos);
    return { ok: true };
  }

  /* ------------------------------ cadastro ------------------------------- */

  rotas.get('/', (req, res) => {
    const busca = String(req.query.busca || '').trim().toLocaleLowerCase('pt-BR');
    const situacao = String(req.query.situacao || 'ativos');   // ativos | inativos | todos
    const vinculo = String(req.query.vinculo || '');

    let lista = store.listar();
    if (situacao === 'ativos') lista = lista.filter((m) => m.ativo);
    else if (situacao === 'inativos') lista = lista.filter((m) => !m.ativo);
    if (vinculo) lista = lista.filter((m) => m.vinculo === vinculo);
    if (req.query.revisar === '1') lista = lista.filter((m) => (m.revisar || []).length);
    if (req.query.experimental === '1') lista = lista.filter((m) => m.experimental);
    if (req.query.semTelefone === '1') lista = lista.filter((m) => !m.telefone);
    if (req.query.acesso === 'suspensos') {
      lista = lista.filter((m) => (acesso(m) || {}).bloqueado);
    } else if (req.query.acesso === 'sem') {
      lista = lista.filter((m) => !acesso(m));
    } else if (req.query.acesso === 'com') {
      lista = lista.filter((m) => acesso(m));
    }
    if (busca) {
      lista = lista.filter((m) =>
        String(m.nome).toLocaleLowerCase('pt-BR').includes(busca) ||
        String(m.telefone || '').includes(busca));
    }

    // Puxa para a matrícula o que já existe na ficha de login. Roda na listagem
    // porque é a primeira tela que se abre — quem tinha data no app aparece
    // aqui já com ela, sem passo de importação.
    lista.forEach(sincronizarNascimento);

    const todas = store.listar().filter((m) => m.ativo);
    const acessos = todas.map(acesso);
    res.json({
      resumo: {
        ...store.resumo(),
        comAcesso: acessos.filter(Boolean).length,
        // Quem tem telefone e nenhuma ficha de acesso: pode entrar e nunca
        // entrou. Sem telefone fica de fora — ali o que falta é o cadastro,
        // não o login, e a tela já avisa isso no cartão.
        nuncaEntraram: todas.filter((m, i) => m.telefone && !acessos[i]).length,
        suspensos: acessos.filter((a) => a && a.bloqueado).length,
        acessosSoltos: acessosSoltos().length,
      },
      matriculas: lista.map(ficha),
    });
  });

  /* ----------------------------- frequência ------------------------------ *
   * Estas rotas vêm ANTES de '/:id' de propósito: '/frequencia' e '/checkins'
   * têm um segmento só e seriam capturadas pelo parâmetro, devolvendo
   * "Matrícula não encontrada" para um caminho que existe.
   * ---------------------------------------------------------------------- */

  /** Panorama: quem está em dia e quem deve treino na janela. */
  rotas.get('/frequencia', (req, res) => {
    const dias = Number(req.query.dias) > 0 ? Number(req.query.dias) : alertas.JANELA_DIAS;
    // Sem `vinculo` na querystring avalia só Wellhub, que é quem faz check-in e
    // quem se cobra. `vinculo=todos` existe para consulta: o mensalista entra
    // com a conta de check-in (quase sempre zero), não com a presença do totem.
    const vinculo = req.query.vinculo === 'todos' ? null : (req.query.vinculo || 'wellhub');
    const painel = alertas.montarPainel({ dias, vinculo, ate: req.query.ate || undefined });

    const filtro = String(req.query.situacao || '');
    const alunos = filtro === 'devendo'
      ? frequencia.devedores(painel)
      : (filtro ? painel.alunos.filter((a) => a.situacao === filtro) : painel.alunos);

    res.json({
      ...painel,
      alunos,
      checkins: checkins.resumo(),
      aviso: alertas.situacao(),
    });
  });

  /**
   * Dia a dia do mês: previsto pela grade x realizado no portal.
   *
   * Vive ao lado de '/frequencia' e antes de '/:id' pelo mesmo motivo das
   * vizinhas — um caminho de dois segmentos que começa por 'frequencia' não
   * corre risco aqui, mas manter o bloco junto evita que alguém mova a rota
   * para depois do parâmetro sem perceber.
   *
   * `?mes=AAAA-MM` volta no calendário; sem ele, o mês corrente.
   */
  rotas.get('/frequencia/mes', (req, res) => {
    const mes = String(req.query.mes || '');
    if (mes && !/^\d{4}-\d{2}$/.test(mes)) {
      return res.status(400).json({ erro: 'Mês inválido. Use AAAA-MM.' });
    }
    const base = mes ? `${mes}-01` : hoje();
    const de = frequencia.inicioDoMes(base);
    const ate = frequencia.fimDoMes(base);
    res.json(frequencia.panoramaDoMes({
      matriculas: store.listar(),
      excecoes: store.excecoes({ de, ate }),
      // Limite folgado de propósito: um mês inteiro do estúdio cabe sobrando, e
      // cortar aqui apagaria dias do gráfico sem aviso nenhum.
      checkins: checkins.listar({ de, ate, limite: 20000 }),
    // Base inteira: a entrada do aluno é o primeiro check-in de sempre (mesma
    // regra do Mês a mês).
    datasPorMatricula: checkins.mapaPorMatricula(),
      mes: de.slice(0, 7),
      precos: config.ler().financeiro || {},
      // Da base inteira, não só do mês: quem ainda não treinou em setembro
      // precisa ser precificado pelo que marcou em agosto.
      produtos: checkins.produtoPorMatricula(),
    }));
  });

  /**
   * Check-ins Wellhub mês a mês, por aluno: quem fica devendo sempre e quem
   * deve de forma pontual. `?meses=N` (1–13, padrão 6) conta para trás a
   * partir do mês corrente. Leitura pura — ver `historico-wellhub.js`.
   */
  rotas.get('/frequencia/historico', (req, res) => {
    res.json(historicoWellhub.montar({ meses: req.query.meses }));
  });

  /** Pré-visualiza o aviso diário; ?enviar=1 dispara na hora. */
  rotas.post('/frequencia/aviso', async (req, res) => {
    try {
      const r = await alertas.rodar({
        avisar: req.query.enviar === '1' || req.body.enviar === true,
        mesmoSemDevedores: true,
        dias: Number(req.body.dias) || undefined,
      });
      res.json(r);
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });

  /** Cobra um aluno pelo WhatsApp. Texto livre opcional. */
  rotas.post('/frequencia/cobrar', async (req, res) => {
    const r = await alertas.cobrar(String(req.body.matriculaId || ''), req.body.texto);
    if (!r.ok) return res.status(400).json({ erro: r.motivo, texto: r.texto || null });
    res.json(r);
  });

  /* ------------------------------ retenção -------------------------------- *
   * Antes de '/:id' pelo mesmo motivo da frequência. Presença aqui é check-in
   * OU totem — é pergunta de gestão de vaga, não de cobrança.
   * ---------------------------------------------------------------------- */

  /** Quem tem horário fixo e não está vindo — vaga ocupada sem uso. */
  rotas.get('/retencao/vagas', (req, res) => {
    try { res.json(retencao.ocupacaoReal({ dias: Number(req.query.dias) || undefined })); }
    catch (e) { res.status(500).json({ erro: e.message }); }
  });

  /** Experimentais: quem virou aluno, quem segue em aberto, quem se perdeu. */
  rotas.get('/retencao/experimentais', (req, res) => {
    try { res.json(retencao.experimentais({ dias: Number(req.query.dias) || 0 })); }
    catch (e) { res.status(500).json({ erro: e.message }); }
  });

  /* ------------------------------ check-ins ------------------------------ */

  rotas.get('/checkins', (req, res) => {
    res.json({
      resumo: checkins.resumo(),
      checkins: checkins.listar({
        de: req.query.de || undefined,
        ate: req.query.ate || undefined,
        matriculaId: req.query.matriculaId || undefined,
        semVinculo: req.query.semVinculo === '1',
        limite: Number(req.query.limite || 200),
      }),
    });
  });

  /** Puxa a lista de validados do portal agora, sem esperar o ciclo de 15 min. */
  rotas.post('/checkins/sincronizar', async (_req, res) => {
    try {
      const rel = await poller.rodarUmaVez({ origem: 'manual', avisar: false });
      res.json({
        ok: !rel.erro,
        erro: rel.erro,
        validados: rel.validados,
        registrados: rel.registrados,
        resumo: checkins.resumo(),
      });
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });

  /**
   * Liga um check-in órfão a um aluno — e o Wellhub ID junto, para o futuro.
   *
   * `comoTitular: true` marca a conta como sendo de outra pessoa: o nome do
   * check-in vira o titular da ficha e o nome do aluno não é sobrescrito.
   */
  rotas.post('/checkins/:id/vincular', (req, res) => {
    const r = checkins.vincular(req.params.id, String(req.body.matriculaId || ''),
      { comoTitular: Boolean(req.body.comoTitular) });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.json(r);
  });

  /**
   * Cria a ficha na hora, a partir do próprio check-in, e já vincula.
   *
   * Nem todo órfão é erro de nome: às vezes é gente nova, que ainda não existe
   * na base. Sem isto seria preciso sair da aba Frequência, abrir Alunos, criar
   * a ficha, copiar o Wellhub ID na mão e voltar — quatro passos para o caso
   * mais comum de aluno novo entrando pelo Wellhub.
   *
   * Entra como vínculo Wellhub e sem grade: a grade se define depois, na ficha,
   * quando os horários do aluno estiverem combinados.
   */
  rotas.post('/checkins/:id/criar-aluno', (req, res) => {
    const c = checkins.porId(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Check-in não encontrado.' });
    if (c.matriculaId) return res.status(400).json({ erro: 'Este check-in já está vinculado.' });

    // O nome do portal vai preenchido na tela; se você corrigiu lá, vale o seu.
    const nome = String(req.body.nome || c.nome || '').trim();
    if (!nome) return res.status(400).json({ erro: 'Informe o nome do aluno.' });

    // O Wellhub ID pode já estar em outra ficha (nome diferente, mesma pessoa).
    // Criar a segunda deixaria os treinos do mesmo aluno com dois donos.
    const dono = c.gympassId ? store.porGympassId(c.gympassId) : null;
    if (dono) {
      return res.status(409).json({
        erro: `Este Wellhub ID já é da ficha de ${dono.nome}. Use "Vincular a…".`,
      });
    }

    const r = store.criar({
      nome,
      vinculo: req.body.vinculo || 'wellhub',
      gympassId: c.gympassId || undefined,
      // Quem aparece aqui quase sempre é aula experimental: treinou, ainda não
      // combinou horário. A tela manda o valor da caixinha; sem ela, entra
      // marcado, que é o caso comum.
      experimental: req.body.experimental === undefined ? true : Boolean(req.body.experimental),
      grade: [],
    });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });

    const v = checkins.vincular(c.id, r.matricula.id);
    if (!v.ok) return res.status(400).json({ erro: v.motivo });

    if (r.matricula.experimental) gatilhos.cadastro();

    res.status(201).json({
      ok: true,
      matricula: ficha(store.porId(r.matricula.id)),
      nome: r.matricula.nome,
      arrastados: v.arrastados,
    });
  });

  /**
   * Tira da lista de órfãos quem fez check-in sem ficha e não tem cadastro a
   * vincular (gente de passagem). Não apaga nada: os check-ins continuam na
   * base. Se a pessoa voltar a treinar, reaparece sozinha.
   */
  rotas.post('/checkins/:id/dispensar', (req, res) => {
    const r = checkins.dispensarOrfao(req.params.id);
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.json(r);
  });

  /** Desfaz a dispensa: a pessoa volta para a lista de pendências. */
  rotas.post('/checkins/:id/restaurar', (req, res) => {
    const r = checkins.restaurarOrfao(req.params.id);
    if (!r.ok) return res.status(404).json({ erro: r.motivo });
    res.json(r);
  });

  rotas.post('/checkins/:id/desvincular', (req, res) => {
    const r = checkins.desvincular(req.params.id);
    if (!r.ok) return res.status(404).json({ erro: r.motivo });
    res.json(r);
  });

  /** Aplica em todas as fichas o nome que o Wellhub usa hoje. */
  /**
   * Pessoas vistas no portal, com a ficha em que estão hoje. É o que popula a
   * lista de vínculo dentro do cadastro do aluno.
   */
  rotas.get('/checkins/pessoas', (_req, res) => {
    res.json({ pessoas: checkins.pessoas() });
  });

  rotas.post('/checkins/aplicar-nomes', (_req, res) => {
    res.json(checkins.aplicarNomesDoPortal());
  });

  /** Reprocessa os órfãos depois de cadastrar ou corrigir alunos. */
  rotas.post('/checkins/revincular', (_req, res) => {
    res.json(checkins.revincularOrfaos());
  });

  rotas.get('/:id', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    sincronizarNascimento(m);
    const dias = alertas.JANELA_DIAS;
    const ate = hoje();
    // Do dia 1º: `frequencia.avaliar` trunca a janela no mês e ainda calcula o
    // acumulado do ciclo, que precisa das exceções do mês inteiro.
    const de = frequencia.inicioDoMes(ate);
    res.json({
      ...ficha(m),
      proximas: grade.proximasDaMatricula(
        m, store.excecoes({ matriculaId: m.id }), { de: ate, dias: 21 }),
      frequencia: (() => {
        // Conta compartilhada: a ficha precisa mostrar a fatia dela, e não a
        // lista inteira do titular nem uma meta que a conta não entrega.
        const fatia = frequencia
          .dividirContas(store.listar(), presencas.mapaPorMatricula()).get(m.id);
        return frequencia.avaliar(
          m, fatia ? fatia.datas : presencas.datasDaMatricula(m.id),
          store.excecoes({ matriculaId: m.id, de, ate }),
          fatia ? { dias, ate, metaMes: fatia.meta, conta: fatia.conta } : { dias, ate });
      })(),
      checkins: checkins.listar({ matriculaId: m.id, limite: 60 }),
      creditos: agenda.creditosDe(m),
    });
  });

  rotas.post('/', (req, res) => {
    const r = store.criar(req.body || {});
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    sincronizarNascimento(r.matricula);
    // Boas-vindas do experimental: sai assim que houver aula e telefone.
    if (r.matricula.experimental) gatilhos.cadastro();
    res.status(201).json(ficha(r.matricula));
  });

  rotas.put('/:id', (req, res) => {
    // Cópia do estado anterior: depois do `atualizar` o objeto já é o novo, e o
    // telefone antigo — a chave da ficha de login — teria se perdido.
    const antes = { ...(store.porId(req.params.id) || {}) };

    const r = store.atualizar(req.params.id, req.body || {});
    if (!r.ok) return res.status(400).json({ erro: r.motivo });

    const espelho = espelharNoLogin(r.matricula, antes);
    if (!espelho.ok) {
      // Desfaz o telefone na matrícula: deixá-lo mudado aqui e parado lá é o
      // pior dos mundos — as duas fichas apontariam para números diferentes.
      store.atualizar(req.params.id, { telefone: antes.telefone || '' });
      return res.status(409).json({ erro: espelho.motivo });
    }

    sincronizarNascimento(r.matricula);
    // Marcou experimental ou preencheu o telefone agora: a boas-vindas não
    // precisa esperar a varredura de 5 min. Virou aluno (saiu do
    // experimental): as instruções do app também saem na mesma passada.
    if (r.matricula.experimental || (antes.experimental && !r.matricula.experimental)) {
      gatilhos.cadastro();
    }
    res.json(ficha(r.matricula));
  });

  /* ------------------------- acesso ao app ------------------------------- */
  /* Era a aba Alunos. Vive na matrícula porque é a mesma pessoa: o cadastro de
     login guarda telefone, suspensão e sessão; a matrícula guarda quem treina.
     Um aluno sem telefone simplesmente não tem este bloco. */

  /** Suspende ou reativa o acesso ao app. */
  /* --------------------- vínculo Wellhub pela ficha ----------------------- *
   * Ligar a base ao portal a partir do cadastro, e não só a partir de um
   * check-in órfão. Vale para o aluno que existe nos dois lados desde sempre e
   * nunca casou por nome, e para desfazer vínculo errado: o ID sai da ficha
   * antiga e todos os check-ins dele vêm junto, sem passar pela aba Frequência.
   * ---------------------------------------------------------------------- */

  /** Liga um Wellhub ID a esta ficha e traz todos os check-ins dele junto. */
  rotas.post('/:id/wellhub', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });

    const gympassId = String(req.body.gympassId || '').trim();
    if (!gympassId) return res.status(400).json({ erro: 'Informe o Wellhub ID.' });

    // Tirar o ID de quem estava com ele antes: sem isto `definirGympassId`
    // recusa, e a ficha errada continuaria recebendo os check-ins seguintes.
    const dono = store.porGympassId(gympassId);
    const tomadoDe = dono && dono.id !== m.id ? dono.nome : null;
    if (dono && dono.id !== m.id) store.definirGympassId(dono.id, null);

    const r = store.definirGympassId(m.id, gympassId);
    if (!r.ok) return res.status(400).json({ erro: r.motivo });

    const movidos = checkins.reatribuir(gympassId, m.id);
    // Conta de outra pessoa continua valendo: o nome do portal fica travado
    // como titular, e não vira o nome do aluno.
    if (req.body.comoTitular && req.body.nomePortal) {
      store.definirTitular(m.id, String(req.body.nomePortal));
    } else {
      // Vínculo feito: o nome do portal passa a valer, mesmo que a ficha já
      // tivesse nome. É o mesmo que acontece quando o check-in casa sozinho —
      // só que aqui o casamento foi na mão, e sem isto a ficha ficaria com a
      // grafia da planilha enquanto a fila do Wellhub mostra outra.
      const ultimo = checkins.ultimoDaMatricula(m.id);
      const nomePortal = String(req.body.nomePortal || (ultimo && ultimo.nome) || '').trim();
      if (nomePortal) {
        const troca = store.renomearDoWellhub(m.id, nomePortal);
        if (troca.ok === false) {
          console.warn(`[matriculas] nome do portal não aplicado em ${m.id}: ${troca.motivo}`);
        }
      }
    }
    res.json({
      ok: true, matricula: ficha(store.porId(m.id)),
      gympassId, tomadoDe, movidos: movidos.movidos, total: movidos.total,
      checkinsNaFicha: checkins.quantosDaMatricula(m.id),
    });
  });

  /** Liga esta ficha à conta de outro aluno — ou desfaz, com `titularId` vazio. */
  rotas.post('/:id/conta-compartilhada', (req, res) => {
    const r = store.definirContaDe(req.params.id, req.body.titularId || '');
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.json({ ok: true, matricula: ficha(r.matricula), titular: r.titular ? r.titular.nome : null });
  });

  /** Desfaz o vínculo: o ID sai da ficha e os check-ins voltam a ser órfãos. */
  rotas.delete('/:id/wellhub', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    const presos = store.dependentesDe(m.id);
    if (presos.length) {
      return res.status(400).json({ erro: 'Esta conta é compartilhada com '
        + `${presos.map((x) => x.nome).join(', ')}. Desfaça o compartilhamento antes.` });
    }
    const gympassId = m.gympassId || null;
    // `soltar=0` tira só o ID da ficha e deixa o histórico onde está — útil
    // quando o aluno trocou de conta no Wellhub e o passado continua sendo dele.
    const soltar = req.query.soltar !== '0';
    const r = gympassId && soltar ? checkins.reatribuir(gympassId, null) : { movidos: 0 };
    store.definirGympassId(m.id, null);
    res.json({
      ok: true, matricula: ficha(store.porId(m.id)),
      gympassId, soltos: r.movidos,
      checkinsNaFicha: checkins.quantosDaMatricula(m.id),
    });
  });

  /* ----------------------- fichas duplicadas ----------------------------- */

  /**
   * Candidatas a serem a mesma pessoa desta ficha, mais a base inteira para a
   * tela montar a lista. Duas chamadas viraram uma porque o select precisa das
   * duas coisas ao mesmo tempo: a sugestão em cima e o resto em ordem.
   */
  rotas.get('/:id/duplicadas', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });

    const resumir = (x) => ({
      id: x.id,
      nome: x.nome,
      ativo: Boolean(x.ativo),
      telefone: x.telefone || null,
      gympassId: x.gympassId || null,
      grade: (x.grade || []).length,
      checkins: checkins.quantosDaMatricula(x.id),
      criadoEm: x.criadoEm || null,
    });

    // Procura pelos vários nomes da ficha: o aluno digitou um no app, o portal
    // manda outro e a planilha trazia um terceiro.
    const vistas = new Set();
    const sugeridas = [];
    for (const nome of [m.nome, m.nomeWellhub, m.nomeOriginal, m.planilhaNome].filter(Boolean)) {
      for (const cand of store.possiveisDuplicadas(nome, m.id)) {
        if (vistas.has(cand.id)) continue;
        vistas.add(cand.id);
        sugeridas.push(resumir(cand));
      }
    }

    res.json({
      sugeridas,
      todas: store.listar().filter((x) => x.id !== m.id).map(resumir),
    });
  });

  /**
   * Junta duas fichas do mesmo aluno. `de` é a duplicada, que some.
   *
   * A ordem importa: a mesclagem acontece primeiro e é ela que decide o nome
   * final; só depois os check-ins e o histórico de mensagens são movidos, já
   * carimbados com o nome certo.
   */
  rotas.post('/:id/mesclar', (req, res) => {
    const fica = store.porId(req.params.id);
    if (!fica) return res.status(404).json({ erro: 'Matrícula não encontrada.' });

    const sai = store.porId(String(req.body.de || '').trim());
    if (!sai) return res.status(404).json({ erro: 'Ficha duplicada não encontrada.' });
    const nomeSaiu = sai.nome;

    const r = store.mesclar(fica.id, sai.id, { nome: req.body.nome });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });

    const mov = checkins.moverMatricula(sai.id, fica.id);
    mensagens.moverMatricula(sai.id, fica.id, r.matricula.nome);

    // O aluno vê no app o nome da ficha de login. Mesclar costuma trocar o nome
    // e trazer o telefone da outra ficha — sem espelhar, a tela dele continua
    // mostrando o cadastro antigo.
    espelharNoLogin(r.matricula, r.matricula);

    res.json({
      ok: true,
      matricula: ficha(store.porId(fica.id)),
      removida: nomeSaiu,
      checkinsMovidos: (mov && mov.movidos) || 0,
      excecoesMovidas: r.excecoesMovidas,
      trazidos: r.trazidos,
    });
  });

  rotas.post('/:id/acesso', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    const login = fichaDeLogin(m);
    if (!login) return res.status(400).json({ erro: 'Este aluno não tem acesso ao app.' });

    if (req.body.bloqueado === undefined) {
      return res.status(400).json({ erro: 'Informe bloqueado=true ou false.' });
    }
    const bloqueado = Boolean(req.body.bloqueado);
    if (bloqueado && config.ehAdmin(login.telefone)) {
      return res.status(400).json({
        erro: 'Este número é de administrador. Remova da lista em Configurações antes de suspender.',
      });
    }
    alunosLogin.salvarAluno(login.telefone, { bloqueado });
    res.json(ficha(store.porId(m.id)));
  });

  /**
   * Apaga o cadastro de login. A matrícula continua: o aluno segue na grade,
   * só perde o acesso ao app — que é diferente de sair do estúdio.
   */
  rotas.delete('/:id/acesso', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    const login = fichaDeLogin(m);
    if (!login) return res.status(400).json({ erro: 'Este aluno não tem acesso ao app.' });
    if (config.ehAdmin(login.telefone)) {
      return res.status(400).json({ erro: 'Remova da lista de administradores primeiro.' });
    }
    alunosLogin.removerAluno(login.telefone);
    res.json(ficha(store.porId(m.id)));
  });

  /* --------------------- acessos sem matrícula --------------------------- */
  /* Quem entrou no app e não está na base do estúdio. Antes eram só mais uma
     linha na aba Alunos; sem uma tela para eles, ninguém mais conseguiria
     suspender ou apagar esses cadastros. */

  rotas.get('/acessos/soltos', (_req, res) => {
    res.json({ acessos: acessosSoltos() });
  });

  /** Cria a matrícula a partir de um cadastro de login já existente. */
  rotas.post('/acessos/:telefone/matricular', (req, res) => {
    const tel = telefone.normalizar(req.params.telefone);
    if (!tel) return res.status(400).json({ erro: 'Telefone inválido.' });
    const login = alunosLogin.aluno(tel);
    if (!login) return res.status(404).json({ erro: 'Cadastro de acesso não encontrado.' });

    const r = store.criar({
      nome: String(req.body.nome || login.nome || '').trim(),
      telefone: tel,
      aniversario: login.aniversario || undefined,
      vinculo: req.body.vinculo || 'mensalista',
      grade: [],
    });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.status(201).json(ficha(r.matricula));
  });

  rotas.post('/acessos/:telefone/suspender', (req, res) => {
    const tel = telefone.normalizar(req.params.telefone);
    if (!tel || !alunosLogin.aluno(tel)) {
      return res.status(404).json({ erro: 'Cadastro de acesso não encontrado.' });
    }
    const bloqueado = req.body.bloqueado === undefined ? true : Boolean(req.body.bloqueado);
    if (bloqueado && config.ehAdmin(tel)) {
      return res.status(400).json({ erro: 'Este número é de administrador.' });
    }
    alunosLogin.salvarAluno(tel, { bloqueado });
    res.json({ ok: true, acessos: acessosSoltos() });
  });

  rotas.delete('/acessos/:telefone', (req, res) => {
    const tel = telefone.normalizar(req.params.telefone);
    if (!tel || !alunosLogin.aluno(tel)) {
      return res.status(404).json({ erro: 'Cadastro de acesso não encontrado.' });
    }
    if (config.ehAdmin(tel)) {
      return res.status(400).json({ erro: 'Remova da lista de administradores primeiro.' });
    }
    alunosLogin.removerAluno(tel);
    res.json({ ok: true, acessos: acessosSoltos() });
  });

  /**
   * DELETE só inativa. Ficha não se apaga (nov/2026): apagar deixava os
   * check-ins presos a um id inexistente e eles sumiam da contagem do aluno.
   * Cadastro em dobro se resolve com /:id/mesclar, que leva os check-ins.
   */
  rotas.delete('/:id', (req, res) => {
    if (req.query.remover === '1') {
      return res.status(400).json({ erro: 'Ficha não se exclui. Inative, ou use "Ficha duplicada" para juntar com a outra.' });
    }
    const r = store.inativar(req.params.id);
    if (!r.ok) return res.status(404).json({ erro: r.motivo });
    res.json({ ok: true, removida: false });
  });

  /* -------------------------------- grade -------------------------------- */

  /** Agenda projetada de um dia: quem tem aula, em que horário. */
  rotas.get('/grade/dia', (req, res) => {
    const data = String(req.query.data || hoje());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) {
      return res.status(400).json({ erro: 'Data inválida.' });
    }
    const matriculas = store.listar();
    const excecoes = store.excecoes({ de: data, ate: data });
    res.json({
      data,
      porExtenso: agenda.porExtenso(data),
      diaDaSemana: grade.diaDaSemana(data),
      hoje: hoje(),
      horarios: grade.agendaPorHorario(matriculas, data, excecoes),
      total: grade.agendaDoDia(matriculas, data, excecoes).length,
    });
  });

  /**
   * Mapa de lotação da semana — para enxergar os horários cheios de uma vez.
   *
   * `naAgenda` diz se aquele horário da grade também existe na aba Agendar.
   * Sem isso, um horário como 06:40 ficaria invisível: os alunos têm aula, mas
   * a agenda nunca o oferece e a lotação dele não aparece em lugar nenhum.
   */
  rotas.get('/grade/ocupacao', (_req, res) => {
    const c = config.ler();
    const capacidadePadrao = Number(c.agenda.capacidadePadrao) || 0;
    const slots = grade.ocupacaoSemanal(store.listar()).map((s) => {
      const doDia = c.agenda.horarios[agenda.DIAS[s.dia]] || [];
      const naAgenda = doDia.find((x) => x.hora === s.hora) || null;
      return {
        ...s,
        naAgenda: Boolean(naAgenda),
        capacidade: naAgenda ? (Number(naAgenda.capacidade) || capacidadePadrao) : null,
      };
    });
    // Presença de cada aluno nas últimas semanas: a lista da turma marca quem
    // segura a vaga sem vir. Falhar aqui não pode derrubar o mapa de lotação.
    let presenca = null;
    try { presenca = retencao.porFicha(); } catch (e) { console.error('[retencao]', e.message); }
    res.json({ slots, foraDaAgenda: slots.filter((s) => !s.naAgenda).length, presenca });
  });

  /* ------------------------------ exceções ------------------------------- */

  rotas.get('/excecoes/lista', (req, res) => {
    res.json(store.excecoes({
      de: req.query.de || hoje(),
      ate: req.query.ate || undefined,
      matriculaId: req.query.matriculaId || undefined,
    }));
  });

  /**
   * Desmarcar uma aula da grade ou encaixar uma extra num dia específico.
   *
   * `gerouCredito` só é lido em 'cancelou'; omitido, o crédito sai do prazo de
   * antecedência configurado. `reposicaoDe` só é lido em 'extra' e gasta o
   * crédito informado — sem ele, o encaixe é cortesia e não mexe no saldo.
   */
  rotas.post('/excecoes', (req, res) => {
    const tipo = String(req.body.tipo || '');
    const data = String(req.body.data || '');
    const hora = req.body.hora ? String(req.body.hora) : null;
    const r = store.registrarExcecao({
      matriculaId: String(req.body.matriculaId || ''),
      data,
      tipo,
      hora,
      motivo: req.body.motivo,
      gerouCredito: tipo === 'cancelou'
        ? (req.body.gerouCredito === undefined
          ? agenda.geraCredito(data, hora || '23:59')
          : req.body.gerouCredito === true)
        : undefined,
      reposicaoDe: req.body.reposicaoDe ? String(req.body.reposicaoDe) : null,
    });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.status(201).json(r.excecao);
  });

  /* ------------------------- créditos de reposição ------------------------ */

  /* --------------------------- histórico do aluno -------------------------- */

  /**
   * Linha do tempo de um aluno: check-ins do Wellhub e confirmações do totem,
   * dia a dia. Só consulta — a cobrança continua lendo apenas o check-in.
   *
   * `?de=AAAA-MM-DD&ate=AAAA-MM-DD` recortam; sem eles vem tudo o que está
   * guardado (check-in: CHECKINS_RETENCAO_DIAS; totem: 180 dias).
   *
   * Conta compartilhada: o check-in cai na ficha do titular, então a ficha do
   * dependente mostra só o totem e avisa de quem é a conta.
   */
  rotas.get('/:id/historico', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    const dataOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : undefined);
    const de = dataOk(req.query.de);
    const ate = dataOk(req.query.ate);

    const dias = new Map();
    const dia = (data) => {
      if (!dias.has(data)) dias.set(data, { data, checkins: [], totem: [] });
      return dias.get(data);
    };
    for (const c of checkins.listar({ matriculaId: m.id, de, ate, limite: 20000 })) {
      dia(c.data).checkins.push({ hora: c.hora || null, produto: c.produto || null, origem: c.origem || null });
    }
    for (const p of presencas.daMatricula(m.id, { de, ate })) {
      const { data, ...resto } = p;
      dia(data).totem.push(resto);
    }
    for (const d of dias.values()) {
      d.checkins.sort((a, b) => String(a.hora).localeCompare(String(b.hora)));
    }

    const lista = [...dias.values()].sort((a, b) => b.data.localeCompare(a.data));
    const titular = m.contaDe ? store.porId(m.contaDe) : null;
    res.json({
      matriculaId: m.id,
      nome: m.nome,
      vinculo: m.vinculo || 'mensalista',
      contaDe: titular ? { id: titular.id, nome: titular.nome } : null,
      retencaoTotemDias: 180,
      dias: lista,
      totais: {
        checkins: lista.reduce((s, d) => s + d.checkins.length, 0),
        diasTotem: lista.filter((d) => d.totem.length).length,
        diasTotemSemCheckin: lista.filter((d) => d.totem.length && !d.checkins.length).length,
        diasCheckinSemTotem: lista.filter((d) => d.checkins.length && !d.totem.length).length,
      },
    });
  });

  /** Saldo e extrato de uma matrícula. */
  rotas.get('/:id/creditos', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    res.json(agenda.creditosDe(m));
  });

  /** Quem tem crédito para repor — a fila que a recepção precisa resolver. */
  rotas.get('/creditos/pendentes', (_req, res) => {
    const lista = [];
    for (const m of store.listar()) {
      if (!m.ativo) continue;
      const { saldo, creditos } = agenda.creditosDe(m);
      if (!saldo) continue;
      lista.push({
        id: m.id,
        nome: m.nome,
        telefone: m.telefone || null,
        vinculo: m.vinculo || null,
        saldo,
        creditos: creditos.filter((c) => c.situacao === 'disponivel'),
      });
    }
    lista.sort((a, b) => b.saldo - a.saldo || a.nome.localeCompare(b.nome, 'pt-BR'));
    res.json({ total: lista.length, alunos: lista });
  });

  /** Ligar ou desligar o crédito de uma aula desmarcada, caso a caso. */
  rotas.post('/excecoes/:id/credito', (req, res) => {
    const r = store.definirCredito(
      req.params.id, req.body.gerouCredito === true, req.body.motivo);
    if (!r.ok) return res.status(400).json({ erro: r.motivo });
    res.json(r.excecao);
  });

  /**
   * Ausência avisada de um aluno — viagem, cirurgia, semana de prova.
   *
   * Desmarca todas as aulas da grade dele no intervalo e credita cada uma. É o
   * caminho do caso individual: quem decide é você, e o motivo fica escrito na
   * exceção, que é de onde a recepção vai ler depois.
   */
  rotas.post('/:id/ausencia', (req, res) => {
    const m = store.porId(req.params.id);
    if (!m) return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    const de = String(req.body.de || '');
    const ate = String(req.body.ate || de);
    const motivo = String(req.body.motivo || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate)) {
      return res.status(400).json({ erro: 'Informe o período da ausência.' });
    }
    if (ate < de) return res.status(400).json({ erro: 'O fim do período vem antes do início.' });
    if (!motivo) return res.status(400).json({ erro: 'Escreva o motivo da ausência.' });

    // Uma ausência longa some da tela se virar cem créditos; o teto existe para
    // a digitação errada de data, não para limitar a viagem de ninguém.
    const dias = Math.round((Date.parse(`${ate}T12:00:00Z`) - Date.parse(`${de}T12:00:00Z`)) / 86400000);
    if (dias > 120) return res.status(400).json({ erro: 'Período longo demais — confira as datas.' });

    const alvos = [];
    const excecoes = store.excecoes({ matriculaId: m.id, de, ate });
    for (let i = 0; i <= dias; i++) {
      const data = grade.somarDias(de, i);
      for (const aula of grade.agendaDoDia([m], data, excecoes)) {
        if (aula.origem !== 'fixo') continue;
        alvos.push({ matriculaId: m.id, hora: aula.hora, data });
      }
    }
    if (!alvos.length) {
      return res.status(400).json({ erro: 'O aluno não tem aula nesse período.' });
    }

    let creditados = 0;
    for (const alvo of alvos) {
      const r = store.creditarEmLote([alvo], { data: alvo.data, motivo });
      creditados += r.ok ? r.creditados : 0;
    }
    res.json({ ok: true, creditados, saldo: agenda.creditosDe(m).saldo });
  });

  /* --------------------------- estúdio fechado ---------------------------- */

  /** Quem perde aula se o estúdio não abrir nesse dia. */
  rotas.get('/creditos/dia-fechado', (req, res) => {
    const data = String(req.query.data || hoje());
    res.json({ data, alunos: aulasDoDiaParaCreditar(data) });
  });

  /**
   * O estúdio não abriu. Desmarca a grade do dia inteiro e credita todo mundo.
   *
   * `bloquear` também tranca a data na agenda, para ninguém marcar em cima.
   * Vínculo Wellhub fica de fora por padrão: quem paga por check-in não pagou
   * pela aula que não aconteceu, então não há nada a repor.
   */
  rotas.post('/creditos/dia-fechado', (req, res) => {
    const data = String(req.body.data || '');
    const motivo = String(req.body.motivo || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ erro: 'Data inválida.' });
    if (!motivo) return res.status(400).json({ erro: 'Escreva o motivo (o aluno vai ler).' });

    const alvos = aulasDoDiaParaCreditar(data, { incluirWellhub: req.body.incluirWellhub === true });
    if (!alvos.length) return res.status(400).json({ erro: 'Ninguém tem aula nesse dia.' });

    const r = store.creditarEmLote(alvos, { data, motivo });
    if (!r.ok) return res.status(400).json({ erro: r.motivo });

    let bloqueada = false;
    if (req.body.bloquear !== false) {
      const c = config.ler();
      const lista = c.agenda.datasBloqueadas || [];
      if (!lista.includes(data)) {
        config.gravar({ agenda: { datasBloqueadas: [...lista, data].sort() } });
      }
      bloqueada = true;
    }
    res.json({ ...r, data, bloqueada });
  });

  /** Projeção da grade de um dia, pronta para virar crédito. */
  function aulasDoDiaParaCreditar(data, { incluirWellhub = false } = {}) {
    const excecoes = store.excecoes({ de: data, ate: data });
    return grade.agendaDoDia(store.listar(), data, excecoes)
      .filter((a) => a.origem === 'fixo')
      .filter((a) => incluirWellhub || a.vinculo !== 'wellhub')
      .map((a) => ({
        matriculaId: a.matriculaId, nome: a.nome, hora: a.hora, vinculo: a.vinculo || null,
      }));
  }

  rotas.delete('/excecoes/:id', (req, res) => {
    const r = store.apagarExcecao(req.params.id);
    if (!r.ok) return res.status(404).json({ erro: r.motivo });
    res.json({ ok: true });
  });

  /* ---------------------------- manutenção ------------------------------- */

  rotas.post('/importar', (req, res) => {
    const corpo = req.body || {};
    const lista = Array.isArray(corpo) ? corpo : corpo.matriculas;
    const r = store.importar(lista, { substituir: corpo.substituir === true });
    if (!r.ok) return res.status(409).json({ erro: r.motivo });
    res.json(r);
  });

  rotas.get('/estado/backup', (_req, res) => {
    res.json({ ...store.backup.situacao(), resumo: store.resumo() });
  });

  return rotas;
};
