#!/usr/bin/env node
// Servidor MCP local do PilotoCRM: deixa a IA do usuário (Claude, Codex…) usar a extensão.
// A IA liga este programa (stdio, JSON-RPC por linha). Ele abre uma porta só neste computador
// (127.0.0.1:47811) e a aba do WhatsApp Web busca os pedidos ali (long poll) e devolve o resultado.
// Nada passa por servidor de fora. O código de pareamento impede que outro site ou programa use a porta.
// Sem dependências: só Node 18+.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";

const PORTA = Number(process.env.PILOTOCRM_PORTA) || 47811;
const VERSAO = "1.1.0";
const PASTA = path.join(os.homedir(), ".pilotocrm");

// código de pareamento: criado na primeira vez e guardado, para não precisar parear de novo
function lerCodigo() {
  const arq = path.join(PASTA, "codigo");
  try {
    return fs.readFileSync(arq, "utf8").trim();
  } catch {
    const letras = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const novo = [...crypto.randomBytes(8)].map((b) => letras[b % 32]).join("");
    fs.mkdirSync(PASTA, { recursive: true });
    fs.writeFileSync(arq, novo, { mode: 0o600 });
    return novo;
  }
}
const CODIGO = lerCodigo();

// "node pilotocrm-mcp.mjs codigo" só mostra o código de pareamento
if (process.argv[2] === "codigo") {
  console.log(CODIGO);
  process.exit(0);
}

// ---- ferramentas que a IA enxerga (quem executa é a aba do WhatsApp Web) ----
const numeros = { type: "array", items: { type: "string" }, description: "Telefones com DDI e DDD, só dígitos. Ex: 5511999998888" };
const FERRAMENTAS = [
  { name: "status", description: "Mostra se o WhatsApp Web está conectado, o número conectado, se a fila de envios está pausada e quantas mensagens faltam enviar. Use antes de qualquer outra coisa.", inputSchema: { type: "object", properties: {} } },
  { name: "listar_cadastros", description: "Lista o que já está cadastrado na extensão para enviar: mensagens, imagens e vídeos, áudios, documentos, sequências e fluxos, com id e nome.", inputSchema: { type: "object", properties: {} } },
  {
    name: "enviar",
    description:
      "Põe um envio na fila da extensão: um texto novo OU um item cadastrado (veja listar_cadastros) para um ou mais números, agora ou numa data. A fila respeita o intervalo entre mensagens e o limite diário configurados. Para mais de 5 números, o usuário precisa confirmar na tela do WhatsApp Web. No texto valem as variáveis {primeiro_nome}, {nome}, {saudacao} e variações {Oi|Olá}.",
    inputSchema: {
      type: "object",
      properties: {
        numeros,
        destinos: {
          type: "array",
          description: "Use no lugar de numeros quando cada contato tem nome ou mensagem própria. Quem vier com texto recebe esse texto; quem vier sem recebe o texto ou cadastro geral. Vira um envio só, com intervalo e limite diário.",
          items: { type: "object", properties: { numero: { type: "string" }, nome: { type: "string" }, texto: { type: "string" } }, required: ["numero"] },
        },
        rotulo: { type: "string", description: "Nome curto do envio, para aparecer na fila e no relatório." },
        texto: { type: "string", description: "Texto a enviar (use isto OU cadastro)." },
        cadastro: { type: "object", description: "Item cadastrado a enviar.", properties: { tipo: { type: "string", enum: ["mensagem", "imagem", "audio", "documento", "campanha", "fluxo"] }, id: { type: "string" } }, required: ["tipo", "id"] },
        quando: { type: "string", description: "Data e hora para enviar, ISO 8601 com fuso (ex: 2026-11-25T09:00:00-03:00). Sem isto, envia agora." },
      },
    },
  },
  { name: "listar_envios", description: "Lista os envios mais recentes da fila com quantas mensagens foram enviadas, faltam, falharam ou foram canceladas.", inputSchema: { type: "object", properties: {} } },
  { name: "cancelar_envio", description: "Cancela o que falta de um envio (o id vem de listar_envios). O que já saiu continua no relatório.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "crm_listar", description: "Lista o CRM (quadro de clientes): as etapas e, em cada uma, os clientes com número, etiquetas e notas.", inputSchema: { type: "object", properties: {} } },
  {
    name: "crm_mover",
    description: "Põe um cliente numa etapa do CRM (cria o cliente se ainda não está no quadro) e, se pedir, dá uma etiqueta a ele. A etapa e a etiqueta são pelo nome.",
    inputSchema: { type: "object", properties: { numero: { type: "string" }, nome: { type: "string" }, etapa: { type: "string" }, etiqueta: { type: "string" } }, required: ["numero"] },
  },
  {
    name: "criar_lembrete",
    description: "Cria um lembrete ou tarefa na extensão, opcionalmente ligado a um contato. Ele aparece no WhatsApp Web na hora marcada.",
    inputSchema: { type: "object", properties: { texto: { type: "string" }, quando: { type: "string", description: "ISO 8601 com fuso. Sem isto, fica sem hora." }, numero: { type: "string" }, nome: { type: "string" } }, required: ["texto"] },
  },
  {
    name: "exportar_conversas",
    description:
      "Baixa para o computador o histórico de conversas (grupos ou pessoas) cujo nome contém a busca: um conversa.txt por conversa e, se pedir, os anexos dos tipos escolhidos. Grava direto no disco, numa pasta por conversa; você recebe só o resumo (onde ficou, quantas mensagens e arquivos). Não marca nada como lido. Pode demorar em grupos grandes.",
    inputSchema: {
      type: "object",
      properties: {
        busca: { type: "string", description: "Parte do nome da conversa ou do grupo (sem diferenciar acento nem maiúscula). Todas as conversas que casarem são baixadas, até 20." },
        tipos: { type: "array", items: { type: "string", enum: ["documento", "imagem", "video", "audio", "figurinha"] }, description: "Anexos a baixar. Sem isto, só o texto." },
        desde: { type: "string", description: "Só mensagens desta data em diante (ISO 8601). Sem isto, o histórico inteiro." },
        pasta: { type: "string", description: "Pasta onde salvar. Padrão: Downloads/PilotoCRM na pasta do usuário." },
        max_mb: { type: "number", description: "Pula anexos maiores que isto (padrão 25, máximo 40)." },
      },
      required: ["busca"],
    },
  },
];

// ---- ponte com a aba do WhatsApp Web ----
const fila = []; // pedidos esperando a aba buscar
const esperando = new Map(); // id -> { ok, falha, timer }
const ouvintes = []; // long polls abertos (uma aba do WhatsApp Web cada)
let vistoEm = 0;

const responderJson = (res, status, corpo) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(corpo === undefined ? "" : JSON.stringify(corpo));
};
function entregar() {
  while (ouvintes.length && fila.length) responderJson(ouvintes.shift(), 200, fila.shift());
}
const soltar = (res) => {
  const i = ouvintes.indexOf(res);
  if (i >= 0) ouvintes.splice(i, 1);
  return i >= 0;
};

const servidor = http.createServer((req, res) => {
  // só este computador; Host conferido contra DNS rebinding; o código vai num cabeçalho próprio, que obriga
  // o navegador a pedir licença (preflight) a um site qualquer, e essa licença nunca é dada
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? "") || req.headers["x-pilotocrm-codigo"] !== CODIGO) return responderJson(res, 401, { erro: "codigo" });
  vistoEm = Date.now();
  if (req.method === "GET" && req.url === "/proximo") {
    ouvintes.push(res);
    const t = setTimeout(() => soltar(res) && responderJson(res, 204), 25000);
    res.on("close", () => (clearTimeout(t), soltar(res)));
    return entregar();
  }
  if (req.method === "POST" && req.url === "/resposta") {
    let corpo = "";
    req.on("data", (c) => (corpo += c));
    req.on("end", () => {
      try {
        const r = JSON.parse(corpo);
        const p = esperando.get(r.id);
        if (p) {
          esperando.delete(r.id);
          clearTimeout(p.timer);
          r.erro ? p.falha(new Error(r.erro)) : p.ok(r.resultado);
        }
      } catch {}
      responderJson(res, 204);
    });
    return;
  }
  responderJson(res, 404, { erro: "rota" });
});
let portaErro = null;
servidor.on("error", (e) => (portaErro = e.code === "EADDRINUSE" ? `A porta ${PORTA} já está em uso: outra IA já está ligada ao PilotoCRM neste computador. Feche a outra e tente de novo.` : String(e)));
servidor.listen(PORTA, "127.0.0.1");

const naoConectada = () =>
  `A extensão PilotoCRM não está conectada. Peça ao usuário para: 1) abrir o WhatsApp Web no Chrome com a extensão; 2) no painel da extensão, abrir "Conectar ao Claude ou Codex" (em Ferramentas), colar o código de pareamento ${CODIGO} e clicar em Salvar. Depois tente de novo.`;

function pedir(ferramenta, args) {
  if (portaErro) return Promise.reject(new Error(portaErro));
  // a aba busca de novo a cada 25 s no máximo; sem sinal há 40 s, ninguém está ouvindo
  if (Date.now() - vistoEm > 40000) return Promise.reject(new Error(naoConectada()));
  return new Promise((ok, falha) => {
    const id = crypto.randomUUID();
    // envio para muitos espera o usuário confirmar na tela: prazo maior
    // ler o histórico inteiro de um grupo grande ou baixar um vídeo também demora
    const prazo = { enviar: 180000, exportar_lista: 600000, exportar_midia: 150000 }[ferramenta] ?? 30000;
    const timer = setTimeout(() => (esperando.delete(id), falha(new Error("A aba do WhatsApp Web não respondeu a tempo."))), prazo);
    esperando.set(id, { ok, falha, timer });
    fila.push({ id, ferramenta, args });
    entregar();
  });
}

// ---- exportar conversas: a aba manda o texto e cada anexo; aqui grava no disco e devolve só o resumo à IA ----
// Os nomes vêm do WhatsApp (de qualquer pessoa): sem caminho, sem caractere proibido no Windows.
const nomeSeguro = (s) => {
  const n = String(s ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "").trim().slice(0, 120) || "sem nome";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n) ? "_" + n : n;
};
const livre = (dir, nome) => {
  const ext = path.extname(nome);
  let alvo = path.join(dir, nome);
  for (let i = 2; fs.existsSync(alvo); i++) alvo = path.join(dir, `${path.basename(nome, ext)} (${i})${ext}`);
  return alvo;
};
async function exportarConversas(a) {
  const pasta = path.resolve(a.pasta || path.join(os.homedir(), "Downloads", "PilotoCRM"));
  const limite = Math.min(Number(a.max_mb) || 25, 40) * 1e6; // a mensagem entre a aba e o service worker tem teto
  const { chats } = await pedir("exportar_lista", { busca: a.busca, tipos: a.tipos ?? [], desde: a.desde });
  const conversas = [];
  for (const c of chats) {
    const dir = livre(pasta, nomeSeguro(c.nome)); // dois grupos com o mesmo nome não se sobrescrevem
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "conversa.txt"), c.texto, "utf8");
    let salvos = 0;
    const naoBaixados = [];
    for (const m of c.midias) {
      if (m.tamanho > limite) {
        naoBaixados.push(`${m.nome} (${Math.round(m.tamanho / 1e6)} MB, acima do limite)`);
        continue;
      }
      try {
        const url = await pedir("exportar_midia", { id: m.id });
        fs.writeFileSync(livre(dir, nomeSeguro(m.nome)), Buffer.from(String(url).slice(String(url).indexOf(",") + 1), "base64"));
        salvos++;
      } catch (e) {
        naoBaixados.push(`${m.nome} (${e.message})`);
      }
    }
    conversas.push({ conversa: c.nome, pasta: dir, mensagens: c.mensagens, anexosSalvos: salvos, naoBaixados });
  }
  return { pasta, conversas };
}

// ---- MCP por stdio (JSON-RPC 2.0, uma mensagem por linha) ----
const responder = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
async function tratar(m) {
  const { id, method, params } = m;
  if (id === undefined) return; // notificação (ex: notifications/initialized)
  if (method === "initialize")
    return responder({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pilotocrm", version: VERSAO } } });
  if (method === "ping") return responder({ id, result: {} });
  if (method === "tools/list") return responder({ id, result: { tools: FERRAMENTAS } });
  if (method === "tools/call") {
    if (!FERRAMENTAS.some((f) => f.name === params?.name)) return responder({ id, error: { code: -32602, message: "ferramenta desconhecida: " + params?.name } });
    try {
      const r = params.name === "exportar_conversas" ? await exportarConversas(params.arguments ?? {}) : await pedir(params.name, params.arguments ?? {});
      return responder({ id, result: { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] } });
    } catch (e) {
      return responder({ id, result: { content: [{ type: "text", text: e.message }], isError: true } });
    }
  }
  responder({ id, error: { code: -32601, message: "método desconhecido: " + method } });
}
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  if (!l.trim()) return;
  let m;
  try {
    m = JSON.parse(l);
  } catch {
    return;
  }
  tratar(m);
});
process.stdin.on("end", () => process.exit(0));
