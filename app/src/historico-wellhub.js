'use strict';

/**
 * app/src/historico-wellhub.js — davileles/teamrausch
 *
 * CHECK-INS WELLHUB MÊS A MÊS, POR ALUNO
 *
 * A aba Frequência responde "quem está devendo agora?". Esta responde outra
 * pergunta: "quem fica devendo TODO mês?". Um aluno que fechou 10 de 12 em
 * outubro porque viajou é um caso pontual; um que fecha 7 de 12 há três meses
 * seguidos é um combinado que não está sendo cumprido — e é conversa diferente.
 *
 * COMO CADA MÊS É FECHADO
 *   O mesmo `frequencia.painel` da aba Frequência, rodado com `ate` = último
 *   dia do mês (ou hoje, no mês corrente). Assim os números são idênticos aos
 *   do fechamento: meta pela grade (teto de 12), mês de entrada proporcional,
 *   conta compartilhada repartida, check-in de experimental fora do pacote.
 *
 *   A grade usada é a que valia no fim daquele mês (`grade.gradeVigente`), para
 *   quem trocou de 2x para 3x em outubro não ser cobrado de 12 em setembro.
 *
 * QUEM ENTRA EM CADA MÊS
 *   - só Wellhub, fora de quem ainda é experimental hoje;
 *   - a partir do mês em que entrou (`alunoDesde`, ou o primeiro
 *     check-in — ver `entradaDe`) — entrou no dia 20, a meta daquele mês é proporcional;
 *   - inativo entra até o mês em que foi inativado; o mês da saída aparece,
 *     mas não conta como "ficou devendo" (ele saiu no meio do caminho);
 *   - sem grade naquele mês: não há combinado para comparar, fica de fora.
 *
 * Nada aqui grava: é leitura pura sobre `checkins.json` e `matriculas.json`.
 */

const store = require('./matriculas-store');
const grade = require('./grade');
const frequencia = require('./frequencia');
const presencas = require('./presencas');

const MESES_PADRAO = 6;
const MESES_MAX = 13;

/** 'AAAA-MM' do mês anterior/seguinte, sem passar por Date local. */
function mesVizinho(mes, passo) {
  const [a, m] = String(mes).split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 1 + passo, 1));
  return d.toISOString().slice(0, 7);
}

/**
 * Primeiro dia em que a pessoa passou a ser aluna, quando a ficha não tem
 * `alunoDesde`: o primeiro check-in.
 *
 * NÃO É A DATA DA FICHA
 *   Boa parte das fichas nasceu na importação da planilha (24/08/2026), muitas
 *   de gente que só começou a vir em outubro ou novembro. Contar desde a ficha
 *   punha essas pessoas como "0 de 12" em setembro e outubro — devendo meses
 *   em que ainda não eram alunas. Sem check-in nenhum, aí sim vale a ficha:
 *   quem tem grade e nunca veio aparece (e é caso para a aba Retenção).
 */
function entradaDe(m, datas) {
  if (datas.length) return datas[0];
  const ficha = String(m.criadoEm || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(ficha) ? ficha : null;
}

/**
 * FALTAR UM CHECK-IN NÃO É "FICAR DEVENDO"
 *   Quem fecha 11 de 12 teve uma semana atrapalhada; quem fecha 7 de 12 não
 *   cumpriu o combinado. Conta como devendo o mês em que faltaram 2 ou mais,
 *   ou 1 que pesa (de uma meta de 4, por exemplo — 1x por semana).
 */
function deveuNoMes(r) {
  return r.faltou >= 2 || (r.faltou >= 1 && r.faltou / r.meta >= 0.2);
}

/**
 * Cor do mês:
 *   cumpriu   — fez a meta (ou mais);
 *   quase     — faltou 1 check-in, sem peso (não conta como devendo);
 *   deveu     — ficou devendo de verdade (`deveuNoMes`);
 *   saiu      — inativado no mês: não se julga;
 *   andamento — mês corrente, ainda aberto: mostra o ritmo, não conta —
 *               salvo quando já não fecha (vira `deveu` antecipado).
 */
function corDoMes(r, emAndamento) {
  if (r.saiuNoMes) return 'saiu';
  // MÊS CORRENTE QUE JÁ NÃO FECHA É DÍVIDA, NÃO "ANDAMENTO"
  //   Faltam 5 check-ins e sobra 1 dia: não há o que esperar. O mês entra na
  //   conta já agora (`antecipado`), em vez de só no dia 1º.
  if (emAndamento && r.risco === 'impossivel' && deveuNoMes(r)) {
    r.antecipado = true;
    return 'deveu';
  }
  if (emAndamento) return 'andamento';
  if (r.faltou <= 0) return 'cumpriu';
  return deveuNoMes(r) ? 'deveu' : 'quase';
}

function montar({ meses = MESES_PADRAO, hoje } = {}) {
  const n = Math.min(Math.max(Number(meses) || MESES_PADRAO, 1), MESES_MAX);
  const dia = hoje || frequencia.hojeLocal();
  const mesAtual = dia.slice(0, 7);

  const matriculas = store.listar();
  const mapaDatas = presencas.mapaPorMatricula();

  // O primeiro mês com check-in na base: antes dele não há o que mostrar.
  let primeiroMes = mesAtual;
  for (const datas of mapaDatas.values()) {
    if (datas && datas.length) {
      const d = [...datas].sort()[0].slice(0, 7);
      if (d < primeiroMes) primeiroMes = d;
    }
  }

  const listaMeses = [];
  for (let mes = mesAtual; listaMeses.length < n && mes >= primeiroMes; mes = mesVizinho(mes, -1)) {
    listaMeses.unshift(mes);
  }

  const wellhub = matriculas.filter((m) => m.vinculo === 'wellhub' && !m.experimental);
  const porAluno = new Map();

  for (const mes of listaMeses) {
    const de = `${mes}-01`;
    const fim = frequencia.fimDoMes(de);
    // O mês corrente fica aberto até virar — no dia 30 ainda cabe check-in.
    const emAndamento = mes === mesAtual;
    const ate = mes === mesAtual ? dia : fim;

    // Cópia de cada ficha como ela era naquele mês. Quem não vale no mês fica
    // fora da lista — e, sem ele, também fora da divisão de conta, como seria.
    const doMes = [];
    const extras = new Map();
    for (const m of wellhub) {
      const datas = [...(mapaDatas.get(m.id) || [])].sort();
      const desde = String(m.alunoDesde || '').slice(0, 10);
      if (desde && desde > fim) continue;               // ainda era experimental

      const entrada = desde || entradaDe(m, datas);
      if (entrada && entrada > fim) continue;           // ainda não existia

      const inativo = !m.ativo;
      const inativadoEm = String(m.inativadoEm || '').slice(0, 10);
      if (inativo) {
        if (inativadoEm && inativadoEm < de) continue;
        // Inativo sem data de saída: vale até o último mês em que treinou.
        if (!inativadoEm && (!datas.length || datas[datas.length - 1] < de)) continue;
      }

      const gradeDoMes = grade.gradeVigente(m, ate);
      if (!gradeDoMes.length) continue;                 // sem combinado no mês

      const copia = { ...m, ativo: true, grade: gradeDoMes };
      delete copia.trocaDeGrade;
      // Entrou no meio do mês sem `alunoDesde`: a meta vira proporcional pela
      // mesma regra do mês de entrada.
      if (!desde && entrada && entrada > de && entrada <= fim) copia.alunoDesde = entrada;
      doMes.push(copia);
      extras.set(m.id, {
        saiuNoMes: Boolean(inativo && inativadoEm && inativadoEm >= de && inativadoEm <= fim),
      });
    }
    if (!doMes.length) continue;

    const painel = frequencia.painel(doMes, mapaDatas, store.excecoes({ de, ate }),
      { dias: 7, ate, vinculo: 'wellhub' });

    for (const a of painel.alunos) {
      if (!a.mes || !a.mes.meta) continue;
      const original = matriculas.find((m) => m.id === a.matriculaId) || {};
      if (!porAluno.has(a.matriculaId)) {
        porAluno.set(a.matriculaId, {
          id: a.matriculaId,
          nome: original.nome || a.nome,
          telefone: original.telefone || null,
          ativo: Boolean(original.ativo),
          meses: {},
        });
      }
      const r = {
        meta: a.mes.meta,
        feito: a.mes.realizado,
        excedente: a.mes.excedente,
        faltou: a.mes.faltam,
        proporcional: Boolean(a.mes.proporcional),
        desde: a.mes.proporcional ? a.mes.inicioPacote : null,
        conta: a.mes.conta ? a.mes.conta.titular : null,
        porSemana: a.mes.porSemanaCobravel,
        ...extras.get(a.matriculaId),
      };
      if (emAndamento) {
        r.diasRestantes = a.mes.diasRestantes;
        r.devido = a.mes.devido;
        r.atrasoNoRitmo = a.mes.atrasoNoRitmo;
        r.risco = a.mes.risco;
      }
      r.cor = corDoMes(r, emAndamento);
      porAluno.get(a.matriculaId).meses[mes] = r;
    }
  }

  // RESUMO DO ALUNO: só meses fechados entram na conta — mais o mês corrente
  // que já não tem como fechar. O corrente que ainda pode virar fica fora, e o
  // da saída não diz nada sobre o combinado.
  const alunos = [...porAluno.values()].map((al) => {
    const fechados = Object.entries(al.meses)
      .filter(([, r]) => r.cor !== 'andamento' && r.cor !== 'saiu');
    const devendo = fechados.filter(([, r]) => r.cor === 'deveu');
    const meta = fechados.reduce((s, [, r]) => s + r.meta, 0);
    const feito = fechados.reduce((s, [, r]) => s + r.feito, 0);
    // Os três últimos fechados: dois deles devendo já é padrão, não acaso.
    const ultimos = fechados.slice(-3);
    const devendoRecentes = ultimos.filter(([, r]) => r.cor === 'deveu').length;

    let perfil;
    if (!fechados.length) perfil = 'novo';
    else if (!devendo.length) perfil = 'cumpre';
    else if (devendo.length >= 2 && (devendoRecentes >= 2 || devendo.length * 2 >= fechados.length)) {
      perfil = 'recorrente';
    } else perfil = 'pontual';

    // Vezes por semana do mês mais recente: o inativo já não tem grade hoje.
    const ultimoMes = Object.values(al.meses).pop();
    return {
      ...al,
      porSemana: ultimoMes ? ultimoMes.porSemana : 0,
      mesesFechados: fechados.length,
      mesesDevendo: devendo.length,
      checkinsFaltaram: devendo.reduce((s, [, r]) => s + r.faltou, 0),
      cumprimento: meta ? Math.round((feito / meta) * 100) : null,
      perfil,
    };
  });

  const ORDEM_PERFIL = { recorrente: 0, pontual: 1, novo: 2, cumpre: 3 };
  alunos.sort((a, b) =>
    (ORDEM_PERFIL[a.perfil] - ORDEM_PERFIL[b.perfil]) ||
    (b.mesesDevendo - a.mesesDevendo) ||
    (b.checkinsFaltaram - a.checkinsFaltaram) ||
    String(a.nome).localeCompare(String(b.nome), 'pt-BR'));

  const conta = (p) => alunos.filter((a) => a.perfil === p).length;

  // CHECK-INS PERDIDOS NO MÊS, E DE QUEM
  //   Soma do que faltou para cada aluno bater a meta (inclusive o "faltou 1",
  //   que não marca o aluno como devedor mas é check-in que o estúdio não
  //   recebe), repartida pelo perfil do aluno: dos 50 perdidos, quantos são de
  //   quem deve sempre. Excedente de um não cobre a falta de outro — o repasse
  //   é por pessoa, com teto.
  //   Mês corrente: `perdidos` é só o que já não volta (faltam mais check-ins
  //   que dias corridos restantes); o resto aparece como `emAberto`.
  //   Mês de saída ("saiu") fica fora: a meta cheia não vale para quem saiu.
  const porMes = listaMeses.map((mes) => {
    const linha = {
      mes, aberto: mes === mesAtual, alunos: 0, meta: 0, feito: 0, perdidos: 0, emAberto: 0,
      porPerfil: { recorrente: 0, pontual: 0, outros: 0 },
      alunosPerdendo: { recorrente: 0, pontual: 0, outros: 0 },
    };
    for (const al of alunos) {
      const x = al.meses[mes];
      if (!x || x.cor === 'saiu') continue;
      linha.alunos += 1;
      linha.meta += x.meta;
      linha.feito += x.feito;
      let perdeu = x.faltou;
      if (linha.aberto) {
        perdeu = Math.max(x.faltou - (x.diasRestantes || 0), 0);
        linha.emAberto += x.faltou - perdeu;
      }
      if (!perdeu) continue;
      const grupo = al.perfil === 'recorrente' || al.perfil === 'pontual' ? al.perfil : 'outros';
      linha.perdidos += perdeu;
      linha.porPerfil[grupo] += perdeu;
      linha.alunosPerdendo[grupo] += 1;
    }
    return linha;
  }).filter((l) => l.alunos);

  return {
    hoje: dia,
    meses: listaMeses,
    mesAtualAberto: listaMeses.includes(mesAtual),
    resumo: {
      alunos: alunos.length,
      recorrentes: conta('recorrente'),
      pontuais: conta('pontual'),
      cumprem: conta('cumpre'),
      novos: conta('novo'),
    },
    porMes,
    alunos,
  };
}

module.exports = { montar, MESES_PADRAO, MESES_MAX };
