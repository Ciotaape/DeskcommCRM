/**
 * O consumidor do event_log que move os roteiros do Typebot:
 *
 *   - `message.received` numa conversa com sessão ATIVA → a resposta continua o
 *     roteiro. Mídia sem texto entra como "[áudio]"/"[imagem]": o roteiro trata
 *     como resposta fora do padrão (segue em frente onde a pergunta só qualifica).
 *   - `message.sent` feito por GENTE (Inbox ou celular) numa conversa com sessão
 *     ativa → o roteiro PAUSA. Quem assumiu a conversa não pode ter o robô
 *     perguntando por cima.
 *
 * Falha ao falar com o Typebot devolve `error`: o vigia vê a resposta sem
 * retorno e avisa no WhatsApp.
 */
import type { EventHandler, EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  ORIGEM_DO_ALERTA,
  ORIGEM_DO_ROTEIRO,
  atualizarSessao,
  lerConfigDoTypebot,
  responderNoRoteiro,
  sessaoAtivaDaConversa,
  type SessaoDoRoteiro,
} from "./conversa";

export const TYPEBOT_RESPOSTA_KEY = "typebot.resposta";

/** Origens de envio automático: nunca são "gente assumindo". */
export const ORIGENS_AUTOMATICAS = new Set([
  ORIGEM_DO_ROTEIRO,
  ORIGEM_DO_ALERTA,
  "grupos_abordagem",
  "followup",
  "campaign",
  "agent",
  "ai",
]);

function texto(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

const r = (consumer_key: string, status: HandlerResult["status"], detail?: string): HandlerResult => ({
  consumer_key,
  status,
  detail,
});

/** O que vai para o roteiro quando a mensagem não tem texto. */
export function textoDaMensagem(m: { body: string | null; type: string | null }): string {
  const corpo = texto(m.body);
  if (corpo) return corpo.trim();
  switch (m.type) {
    case "audio":
    case "ptt":
    case "voice":
      return "[áudio]";
    case "image":
      return "[imagem]";
    case "video":
      return "[vídeo]";
    case "sticker":
      return "[figurinha]";
    default:
      return "[mensagem]";
  }
}

async function aoReceber(row: EventRow): Promise<HandlerResult> {
  const K = TYPEBOT_RESPOSTA_KEY;
  const conversationId = texto(row.payload?.conversation_id);
  if (!conversationId) return r(K, "skipped", "sem_conversa");
  const admin = createAdminClient();
  const sessao = await sessaoAtivaDaConversa(admin, row.organization_id, conversationId);
  if (!sessao) return r(K, "skipped", "sem_roteiro");
  if (await humanoAssumiu(admin, sessao)) {
    await atualizarSessao(admin, sessao, { status: "pausada", motivo: "humano_assumiu" });
    return r(K, "ok", "pausado_humano");
  }

  const messageId = texto(row.payload?.message_id);
  let corpo = texto(row.payload?.body_preview);
  let tipo: string | null = null;
  if (messageId) {
    const { data } = await admin
      .from("messages")
      .select("body, type")
      .eq("organization_id", row.organization_id)
      .eq("id", messageId)
      .maybeSingle();
    const m = data as { body: string | null; type: string | null } | null;
    if (m) {
      corpo = m.body;
      tipo = m.type;
    }
  }
  const cfg = await lerConfigDoTypebot(admin, row.organization_id);
  try {
    const desfecho = await responderNoRoteiro(admin, cfg, sessao, {
      texto: textoDaMensagem({ body: corpo, type: tipo }),
      requestId: row.id,
    });
    return r(K, "ok", desfecho);
  } catch (err) {
    const detalhe = err instanceof Error ? err.message : String(err);
    logger.error("typebot: resposta não seguiu o roteiro", { organizationId: row.organization_id, conversationId, detalhe });
    return r(K, "error", detalhe);
  }
}

/**
 * Alguém da equipe escreveu na conversa (Inbox ou celular) depois da última fala
 * do roteiro? Então a conversa é dela: o roteiro pausa e não responde por cima.
 * (`message.sent` nasce `done` no event_log — não há handler de saída; por isso a
 * pergunta é feita aqui, na hora de responder, e pelo vigia.)
 */
export async function humanoAssumiu(
  admin: ReturnType<typeof createAdminClient>,
  sessao: Pick<SessaoDoRoteiro, "organization_id" | "conversation_id" | "aguardando_desde" | "criado_em">,
): Promise<boolean> {
  const desde = sessao.aguardando_desde ?? sessao.criado_em;
  const { data } = await admin
    .from("messages")
    .select("metadata")
    .eq("organization_id", sessao.organization_id)
    .eq("conversation_id", sessao.conversation_id)
    .eq("direction", "outbound")
    .gt("created_at", desde)
    .limit(50);
  return ((data ?? []) as Array<{ metadata: Record<string, unknown> | null }>).some((m) => {
    const origem = texto(m.metadata?.source);
    return !origem || !ORIGENS_AUTOMATICAS.has(origem);
  });
}

export const typebotRespostaHandler: EventHandler = {
  key: TYPEBOT_RESPOSTA_KEY,
  // Sai mensagem para fora: com a organização parada, nada se envia.
  naOrgParada: "pula",
  events: ["message.received"],
  handle: aoReceber,
};

