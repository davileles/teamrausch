'use strict';

/**
 * app/src/presencas-pendentes.js — davileles/teamrausch
 *
 * Lança presenças que ficaram para trás, a partir de uma lista guardada no
 * repositório privado de dados.
 *
 * POR QUE EXISTE
 *   O totem ficou sem internet de 09 a 18/12/2026. O tablet guardou os toques,
 *   mas o pacote que ele leva para trabalhar offline só tem 7 dias de agenda:
 *   passado isso, na sincronização o servidor conferiu cada toque contra uma
 *   grade que o tablet já não tinha e recusou "Fora do horário agendado". A
 *   pessoa estava lá, tocou no tablet, e ficou sem presença — sem conquista,
 *   sem meta, sem mural.
 *
 *   As presenças moram em `/data/agenda.json`, no volume do Railway. Ninguém
 *   de fora alcança esse arquivo, então quem grava é o próprio servidor: ele
 *   lê `teamrausch/presencas-a-lancar.json` no repositório de dados (o mesmo
 *   de `backup-github.js`) e lança o que ainda não lançou.
 *
 * FORMATO DA LISTA
 *   { "itens": [ { "id": "único", "telefone": "dígitos",
 *                  "em": "ISO 8601 do toque", "motivo": "opcional" } ] }
 *
 * EM QUE AULA ENTRA
 *   Na do estúdio em que a pessoa chegou, pela grade do dia: a que começa em
 *   até 15 minutos depois do toque (quem chega 06h46 veio para a das 7h); senão
 *   a começada mais recente (08h22 é a das 8h); senão a próxima do dia; sem
 *   aula nenhuma, a hora cheia do relógio.
 *
 * COMO ENTRA
 *   Origem `admin`, `liberadoPor: 'sistema'` — igual à confirmação pela Lista
 *   do dia: conta no mural, nas conquistas e na meta, fica fora da
 *   pontualidade e pode ser desfeita pela Lista do dia se algo sair errado.
 *   Quem já tem qualquer presença naquele dia é pulado: a lista do tablet pode
 *   ter toques que, afinal, entraram por outro caminho.
 *
 * UMA VEZ SÓ
 *   O que já foi tratado fica anotado em `/data/presencas-lancadas.json`, por
 *   id. Quem não tem cadastro no app ainda não é anotado: tenta de novo na
 *   passada seguinte, caso o cadastro apareça.
 */

const fs = require('fs');
const path = require('path');

const config = require('./config');
const agenda = require('./agenda');
const agendaStore = require('./agenda-store');
const matriculas = require('./matriculas-store');
const remoto = require('./backup-github').criar('teamrausch/presencas-a-lancar.json', 'presenças a lançar');

const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ARQUIVO = path.join(DIR, 'presencas-lancadas.json');

const PRIMEIRA_MS = 30 * 1000;
const INTERVALO_MS = 30 * 60 * 1000;
const ANTECEDENCIA_MIN = 15;

let rodando = false;
let ultimaPassada = null;
let ultimoResumo = null;
let ultimoErro = null;

function log(...a) { console.log(new Date().toISOString(), '[presencas-pendentes]', ...a); }

const final8 = (t) => String(t || '').replace(/\D/g, '').slice(-8);

function ler() {
  try {
    if (fs.existsSync(ARQUIVO)) {
      const d = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8'));
      return { feitos: (d && d.feitos) || {} };
    }
  } catch (erro) {
    log('não consegui ler o estado, começando vazio:', erro.message);
  }
  return { feitos: {} };
}

function salvar(estado) {
  fs.mkdirSync(DIR, { recursive: true });
  const temp = `${ARQUIVO}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(estado, null, 2));
  fs.renameSync(temp, ARQUIVO);
}

const emMinutos = (hora) => {
  const [h, m] = String(hora).split(':').map(Number);
  return h * 60 + m;
};

/**
 * Aula do estúdio em que um toque caiu.
 *
 * @param {Array<string|{hora:string}>} horas  grade do dia ("HH:MM")
 * @param {number} minutosLocais               minutos desde a meia-noite local do toque
 * @returns {string} "HH:MM"
 */
function horaDoToque(horas, minutosLocais) {
  const slots = (horas || [])
    .map((h) => (typeof h === 'string' ? h : h && h.hora))
    .filter((h) => /^\d{2}:\d{2}$/.test(String(h || '')))
    .map((hora) => ({ hora, faltam: emMinutos(hora) - minutosLocais }));

  const logo = slots.filter((s) => s.faltam >= 0 && s.faltam <= ANTECEDENCIA_MIN)
    .sort((a, b) => a.faltam - b.faltam);
  if (logo.length) return logo[0].hora;

  const comecadas = slots.filter((s) => s.faltam < 0).sort((a, b) => b.faltam - a.faltam);
  if (comecadas.length) return comecadas[0].hora;

  const proximas = slots.filter((s) => s.faltam > 0).sort((a, b) => a.faltam - b.faltam);
  if (proximas.length) return proximas[0].hora;

  const h = Math.floor(minutosLocais / 60);
  return `${String(h).padStart(2, '0')}:00`;
}

/** Data local ("AAAA-MM-DD") e minutos locais do instante, no fuso do estúdio. */
function localDoToque(ms, fuso) {
  const data = new Intl.DateTimeFormat('en-CA', {
    timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
  const hhmm = new Intl.DateTimeFormat('pt-BR', {
    timeZone: fuso, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
  const [h, m] = hhmm.split(':').map(Number);
  return { data, minutos: (h % 24) * 60 + m, hhmm: `${String(h % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
}

function marcar(estado, id, campos) {
  estado.feitos[id] = { quando: new Date().toISOString(), ...campos };
  salvar(estado);
}

/**
 * Uma passada. `opcoes.itens` substitui a lista do GitHub (testes).
 */
async function rodar(opcoes = {}) {
  if (rodando) return { ocupado: true };
  rodando = true;
  const resumo = { lancadas: 0, jaTinham: 0, semCadastro: 0, invalidos: 0, repetidas: 0, erros: 0 };
  try {
    let itens = opcoes.itens;
    if (!itens) {
      const conteudo = await remoto.baixar();
      itens = conteudo && Array.isArray(conteudo.itens) ? conteudo.itens : [];
    }
    if (!itens.length) return resumo;

    const estado = ler();
    const fuso = config.ler().estudio.fuso;

    for (const item of itens) {
      const id = item && item.id ? String(item.id) : '';
      if (id && estado.feitos[id]) continue;
      try {
        const digitos = String((item && item.telefone) || '').replace(/\D/g, '');
        const ms = Date.parse(item && item.em);
        if (!id || digitos.length < 8 || !Number.isFinite(ms) || ms > Date.now()) {
          log('item inválido, ignorado:', JSON.stringify(item));
          resumo.invalidos++;
          if (id) marcar(estado, id, { data: null, hora: null, resultado: 'invalido' });
          continue;
        }

        const doApp = agendaStore.listarAlunos().find((a) => final8(a.telefone) === final8(digitos));
        if (!doApp) {
          log(`sem cadastro no app para o item ${id} (final ${digitos.slice(-4)}) — tento de novo depois`);
          resumo.semCadastro++;
          continue;
        }

        const local = localDoToque(ms, fuso);
        const data = local.data;

        const jaTem = agendaStore.presencasDaData(data)
          .some((p) => final8(p.telefone) === final8(doApp.telefone));
        if (jaTem) {
          resumo.jaTinham++;
          marcar(estado, id, { data, hora: null, resultado: 'ja-tinha' });
          continue;
        }

        const grade = (agenda.listaDoDia(data).horarios || []).map((h) => h.hora);
        const hora = horaDoToque(grade, local.minutos);
        const ficha = matriculas.porTelefone(doApp.telefone);
        const nome = (ficha && ficha.nome) || doApp.nome || null;

        const r = agendaStore.registrarPresenca({
          telefone: doApp.telefone, nome, data, hora,
          origem: 'admin',
          liberadoPor: 'sistema',
          criadoEm: new Date(ms).toISOString(),
          offline: true,
        });
        if (r.repetida) {
          resumo.repetidas++;
          marcar(estado, id, { data, hora, resultado: 'repetida' });
        } else {
          resumo.lancadas++;
          marcar(estado, id, { data, hora, resultado: 'lancada' });
          log(`lançada ${data} ${hora} — ${nome || doApp.telefone} (toque ${local.hhmm})`);
        }
      } catch (erro) {
        resumo.erros++;
        log(`falha no item ${id || '(sem id)'}:`, erro.message);
      }
    }

    if (resumo.lancadas) {
      require('./gatilhos-mensagens').aulaNova('admin');
      log(`${resumo.lancadas} lançada(s), ${resumo.jaTinham} já tinham presença, ${resumo.semCadastro} sem cadastro`);
    }
    ultimoErro = null;
    return resumo;
  } catch (erro) {
    ultimoErro = erro.message;
    log('passada falhou:', erro.message);
    return { ...resumo, erro: erro.message };
  } finally {
    ultimaPassada = new Date().toISOString();
    ultimoResumo = resumo;
    rodando = false;
  }
}

function agendar() {
  const passada = () => rodar().catch((e) => log('erro:', e.message));
  const t = setTimeout(passada, PRIMEIRA_MS);
  t.unref?.();
  const i = setInterval(passada, INTERVALO_MS);
  i.unref?.();
}

function situacao() {
  return {
    ligado: remoto.ligado,
    rodando,
    ultimaPassada,
    ultimoResumo,
    ultimoErro,
    lancados: Object.keys(ler().feitos).length,
  };
}

module.exports = { rodar, agendar, situacao, horaDoToque, localDoToque };
