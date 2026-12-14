/**
 * A PONTE entre o WhatsApp (pelo CRM) e os roteiros do Typebot.
 *
 *   - O robô de abordagem começa o roteiro (`iniciarRoteiro`) e manda as falas
 *     pelo mesmo caminho do Inbox (`sendMessageHandler`), em nome de quem ligou o
 *     robô.
 *   - Cada resposta da pessoa numa conversa com sessão ativa continua o roteiro
 *     (`responderNoRoteiro`) — quem chama é o handler de `message.received`.
 *   - O texto e a lógica (perguntas, ganchos, link) vivem no Typebot; aqui só
 *     transporte, relógio e aviso. Nada de IA no caminho: "1", "sim" e "não" são
 *     lidos por regra no próprio roteiro.
 *
 * Configuração em `organizations.settings.typebot`. `admin` é service role:
 * toda consulta filtra `organization_id`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import { logger } from "@/lib/logger";
import { openSharedContactConversation } from "@/lib/messaging/open-shared-contact-conversation";
import {
  comecarRoteiro,
  continuarRoteiro,
  SessaoDoRoteiroSumiu,
  type FalaDoRoteiro,
  type RespostaDoRoteiro,
} from "./cliente";

export const ORIGEM_DO_ROTEIRO = "typebot";
export const ORIGEM_DO_ALERTA = "typebot_alerta";

export interface ConfigDoTypebot {
  ativo: boolean;
  /** Endereço público do Typebot que conversa (o "viewer"). */
  viewer_url: string;
  /** Roteiro (id público no Typebot) que o robô de abordagem usa. */
  roteiro_abordagem: string | null;
  /** Em nome de quem as falas saem (usuário do CRM). */
  ator_user_id: string | null;
  /** WhatsApp pessoal que recebe os avisos (só dígitos, com 55). */
  alerta_telefone: string | null;
  /** Segredo do endereço que recebe os eventos do roteiro. */
  segredo: string | null;
  /** Etapa do funil para quem recebeu o link. */
  etapa_link: string | null;
  lembrete_texto: string;
  lembrete_horas: number;
  encerrar_horas: number;
  /** Minutos sem retorno depois da resposta do lead até avisar. */
  alerta_minutos: number;
}

export const CONFIG_PADRAO: ConfigDoTypebot = {
  ativo: false,
  viewer_url: "",
  roteiro_abordagem: null,
  ator_user_id: null,
  alerta_telefone: null,
  segredo: null,
  etapa_link: null,
  lembrete_texto: "Oi, {{nome}}! Conseguiu ver minha mensagem? É rapidinho 🙂",
  lembrete_horas: 24,
  encerrar_horas: 72,
  alerta_minutos: 3,
};

export async function lerConfigDoTypebot(admin: SupabaseClient, org: string): Promise<ConfigDoTypebot> {
  const { data } = await admin.from("organizations").select("settings").eq("id", org).maybeSingle();
  const settings = ((data as { settings?: Record<string, unknown> } | null)?.settings ?? {}) as Record<string, unknown>;
  const bruto = (settings.typebot ?? {}) as Partial<ConfigDoTypebot>;
  const robo = (settings.grupos_abordagem_auto ?? {}) as { ator_user_id?: string | null };
  return { ...CONFIG_PADRAO, ator_user_id: robo.ator_user_id ?? null, ...bruto };
}

export interface SessaoDoRoteiro {
  id: string;
  organization_id: string;
  conversation_id: string;
  contact_id: string;
  roteiro: string;
  session_id: string | null;
  status: "ativa" | "pausada" | "encerrada";
  aguardando_desde: string | null;
  respondeu_em: string | null;
  lembretes: number;
  alertado_em: string | null;
  criado_em: string;
}

const COLUNAS =
  "id, organization_id, conversation_id, contact_id, roteiro, session_id, status, aguardando_desde, respondeu_em, lembretes, alertado_em, criado_em";

export async function sessaoAtivaDaConversa(
  admin: SupabaseClient,
  org: string,
  conversationId: string,
): Promise<SessaoDoRoteiro | null> {
  const { data, error } = await admin
    .from("typebot_sessoes")
    .select(COLUNAS)
    .eq("organization_id", org)
    .eq("conversation_id", conversationId)
    .eq("status", "ativa")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as SessaoDoRoteiro | null) ?? null;
}

export async function atualizarSessao(
  admin: SupabaseClient,
  sessao: Pick<SessaoDoRoteiro, "id" | "organization_id">,
  patch: Partial<SessaoDoRoteiro> & { motivo?: string | null },
): Promise<void> {
  const { error } = await admin
    .from("typebot_sessoes")
    .update({ ...patch, atualizado_em: new Date().toISOString() })
    .eq("id", sessao.id)
    .eq("organization_id", sessao.organization_id);
  if (error) throw new Error(error.message);
}

function ctxDoEnvio(org: string, cfg: ConfigDoTypebot, requestId: string): HandlerCtx {
  if (!cfg.ator_user_id) throw new Error("typebot_sem_ator");
  return { organization_id: org, actor: { type: "user", id: cfg.ator_user_id }, requestId };
}

/** Manda as falas na ordem, pelo caminho do Inbox. Devolve quantas saíram. */
export async function falar(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  e: { conversationId: string; falas: FalaDoRoteiro[]; requestId: string; origem?: string },
): Promise<number> {
  const ctx = ctxDoEnvio(org, cfg, e.requestId);
  const metadata = { source: e.origem ?? ORIGEM_DO_ROTEIRO };
  let n = 0;
  for (const fala of e.falas) {
    if (fala.tipo === "texto") {
      await sendMessageHandler(admin, ctx, { conversation_id: e.conversationId, type: "text", body: fala.texto, metadata });
    } else {
      const type = fala.tipo === "imagem" ? "image" : fala.tipo;
      await sendMessageHandler(admin, ctx, { conversation_id: e.conversationId, type, media_url: fala.url, metadata });
    }
    n++;
  }
  return n;
}

export function primeiroNome(nome: string | null | undefined): string {
  const limpo = (nome ?? "").replace(/[^\p{L}\s'-]/gu, " ").trim().split(/\s+/)[0] ?? "";
  if (!limpo || limpo.length < 2) return "";
  return limpo.charAt(0).toUpperCase() + limpo.slice(1).toLowerCase();
}

/** Começa o roteiro numa conversa já aberta e grava a sessão. */
export async function iniciarRoteiro(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  e: { roteiro: string; conversationId: string; contactId: string; nome: string | null; requestId: string },
): Promise<RespostaDoRoteiro> {
  const pn = primeiroNome(e.nome);
  const r = await comecarRoteiro({
    viewerUrl: cfg.viewer_url,
    roteiro: e.roteiro,
    variaveis: { nome: pn || "tudo bem", primeiro_nome: pn, contato: e.contactId },
  });
  // A sessão entra ANTES das falas: a resposta que chegar enquanto elas saem já
  // encontra onde continuar.
  const { error } = await admin.from("typebot_sessoes").insert({
    organization_id: org,
    conversation_id: e.conversationId,
    contact_id: e.contactId,
    roteiro: e.roteiro,
    session_id: r.sessionId,
    status: r.esperaResposta && r.sessionId ? "ativa" : "encerrada",
    motivo: r.esperaResposta ? null : "fim",
    aguardando_desde: new Date().toISOString(),
  });
  if (error) throw new Error(`sessão do roteiro não gravada: ${error.message}`);
  await falar(admin, org, cfg, { conversationId: e.conversationId, falas: r.falas, requestId: e.requestId });
  return r;
}

/** A pessoa respondeu: continua o roteiro e manda o que ele devolver. */
export async function responderNoRoteiro(
  admin: SupabaseClient,
  cfg: ConfigDoTypebot,
  sessao: SessaoDoRoteiro,
  e: { texto: string; requestId: string },
): Promise<"respondeu" | "encerrou" | "sumiu"> {
  await atualizarSessao(admin, sessao, { respondeu_em: new Date().toISOString() });
  if (!sessao.session_id) {
    await atualizarSessao(admin, sessao, { status: "encerrada", motivo: "sem_sessao" });
    return "sumiu";
  }
  let r: RespostaDoRoteiro;
  try {
    r = await continuarRoteiro({ viewerUrl: cfg.viewer_url, sessionId: sessao.session_id, texto: e.texto });
  } catch (err) {
    if (err instanceof SessaoDoRoteiroSumiu) {
      await atualizarSessao(admin, sessao, { status: "encerrada", motivo: "sessao_sumiu" });
      return "sumiu";
    }
    throw err;
  }
  await falar(admin, sessao.organization_id, cfg, {
    conversationId: sessao.conversation_id,
    falas: r.falas,
    requestId: e.requestId,
  });
  const agora = new Date().toISOString();
  if (!r.esperaResposta) {
    await atualizarSessao(admin, sessao, { status: "encerrada", motivo: "fim", aguardando_desde: agora });
    return "encerrou";
  }
  await atualizarSessao(admin, sessao, { aguardando_desde: agora, lembretes: 0, alertado_em: null });
  return "respondeu";
}

/**
 * Aviso no WhatsApp pessoal de quem cuida das vendas. Sem número configurado,
 * só o log registra — o aviso nunca derruba quem chamou.
 */
export async function alertar(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  texto: string,
  requestId: string,
): Promise<boolean> {
  if (!cfg.alerta_telefone) {
    logger.warn("typebot: aviso sem número configurado", { organizationId: org, texto });
    return false;
  }
  try {
    const aberta = await openSharedContactConversation(admin, org, {
      phone_number: `+${cfg.alerta_telefone.replace(/\D/g, "")}`,
      name: "Avisos do robô",
    });
    await falar(admin, org, cfg, {
      conversationId: aberta.conversation_id,
      falas: [{ tipo: "texto", texto }],
      requestId,
      origem: ORIGEM_DO_ALERTA,
    });
    return true;
  } catch (err) {
    logger.error("typebot: aviso não saiu", { organizationId: org, causa: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

export function linkDaConversa(conversationId: string): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/+$/, "");
  return `${base}/app/inbox?id=${conversationId}`;
}
