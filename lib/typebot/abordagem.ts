/**
 * A abordagem do robô quando a organização usa roteiro do Typebot: abre o
 * privado pelo número do grupo da pessoa, garante o card no funil, começa o
 * roteiro (que manda a abertura) e registra a abordagem — a pessoa sai da lista.
 *
 * Diferente de `abordar` (grupos-painel): não há resposta rápida nem fluxo de
 * follow-up. O roteiro inteiro, inclusive a abertura, mora no Typebot.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { chaveDeTelefone } from "@/lib/grupos-painel/telefone";
import { garantirLeadDaConversa } from "@/lib/leads/nascimento-do-lead";
import { logger } from "@/lib/logger";
import { openSharedContactConversation } from "@/lib/messaging/open-shared-contact-conversation";
import { iniciarRoteiro, type ConfigDoTypebot } from "./conversa";

export async function abordarPeloRoteiro(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  e: { roteiro: string; telefone: string; nome: string | null; requestId: string; agora: Date },
): Promise<{ conversation_id: string; contact_id: string }> {
  const chave = chaveDeTelefone(e.telefone);
  if (!chave) throw new Error("telefone_invalido");
  if (!cfg.ator_user_id) throw new Error("typebot_sem_ator");

  const { data: ja } = await admin
    .from("grupos_abordagens")
    .select("abordado_em")
    .eq("organization_id", org)
    .eq("telefone_chave", chave)
    .maybeSingle();
  if (ja) throw new Error("ja_abordado");

  // O número que fala é o mesmo do grupo onde a pessoa está.
  const { data: membro } = await admin
    .from("grupos_painel_membros")
    .select("grupo_id, grupos_painel!inner(channel_session_id)")
    .eq("organization_id", org)
    .eq("telefone_chave", chave)
    .limit(1)
    .maybeSingle();
  const canal = (membro as { grupos_painel?: { channel_session_id?: string } } | null)?.grupos_painel?.channel_session_id;

  const aberta = await openSharedContactConversation(admin, org, {
    phone_number: `+${e.telefone.replace(/\D/g, "")}`,
    ...(e.nome ? { name: e.nome } : {}),
    ...(canal ? { channel_session_id: canal } : {}),
  });

  try {
    await garantirLeadDaConversa(admin, {
      organizationId: org,
      contactId: aberta.contact_id,
      conversationId: aberta.conversation_id,
      nomeDoContato: e.nome,
    });
  } catch (err) {
    logger.warn("typebot.abordagem: card não criado", { requestId: e.requestId, causa: String(err) });
  }

  // Registra ANTES de falar: se o envio cair no meio, a pessoa não é chamada de novo.
  await admin.from("grupos_abordagens").upsert(
    {
      organization_id: org,
      telefone_chave: chave,
      contact_id: aberta.contact_id,
      conversation_id: aberta.conversation_id,
      template_id: null,
      abordado_por: cfg.ator_user_id,
      abordado_em: e.agora.toISOString(),
    },
    { onConflict: "organization_id,telefone_chave" },
  );

  await iniciarRoteiro(admin, org, cfg, {
    roteiro: e.roteiro,
    conversationId: aberta.conversation_id,
    contactId: aberta.contact_id,
    nome: e.nome,
    requestId: e.requestId,
  });
  return { conversation_id: aberta.conversation_id, contact_id: aberta.contact_id };
}
