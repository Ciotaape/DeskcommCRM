/**
 * Os eventos que o ROTEIRO manda ao CRM (bloco de requisição HTTP no Typebot):
 *
 *   - `link_enviado` → o card vai para a etapa do link, ganha a etiqueta
 *     `questionario-respondido`, e chega o aviso 🔥 no WhatsApp.
 *   - `duvida`       → a pessoa escreveu algo fora do roteiro: aviso ❓ com o
 *     texto dela e o link da conversa.
 *   - `humano`       → pediu para falar com alguém: o roteiro pausa e chega aviso.
 *   - `recusou`      → só a etiqueta `recusou-questionario`.
 *
 * Quem chama é `app/api/v1/webhooks/typebot/[segredo]`; o segredo do caminho
 * resolve a organização (nunca o corpo).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { moveLeadHandler } from "@/app/api/v1/leads/_handler";
import { logger } from "@/lib/logger";
import { alertar, atualizarSessao, linkDaConversa, type ConfigDoTypebot } from "./conversa";

export const EVENTOS_DO_ROTEIRO = ["link_enviado", "duvida", "humano", "recusou"] as const;
export type EventoDoRoteiro = (typeof EVENTOS_DO_ROTEIRO)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function etiquetar(admin: SupabaseClient, org: string, leadId: string, tags: string[], tag: string): Promise<void> {
  if (tags.includes(tag)) return;
  await admin.from("crm_leads").update({ tags: [...tags, tag] }).eq("id", leadId).eq("organization_id", org);
}

export async function aplicarEvento(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  e: { evento: EventoDoRoteiro; contato: string; texto: string | null; requestId: string },
): Promise<string> {
  if (!UUID.test(e.contato)) return "contato_invalido";
  const { data: contato } = await admin
    .from("contacts")
    .select("id, name, display_name")
    .eq("organization_id", org)
    .eq("id", e.contato)
    .maybeSingle();
  if (!contato) return "contato_nao_encontrado";
  const c = contato as { id: string; name: string | null; display_name: string | null };
  const nome = c.display_name || c.name || "Um lead";

  const { data: sessaoLida } = await admin
    .from("typebot_sessoes")
    .select("id, organization_id, conversation_id, status")
    .eq("organization_id", org)
    .eq("contact_id", c.id)
    .order("criado_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  const sessao = sessaoLida as { id: string; organization_id: string; conversation_id: string; status: string } | null;
  const link = sessao ? linkDaConversa(sessao.conversation_id) : "";

  const { data: lead } = await admin
    .from("crm_leads")
    .select("id, pipeline_id, stage_id, tags")
    .eq("organization_id", org)
    .eq("contact_id", c.id)
    .eq("status", "open")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const negocio = lead as { id: string; pipeline_id: string; stage_id: string; tags: string[] | null } | null;

  switch (e.evento) {
    case "link_enviado": {
      if (negocio) {
        await etiquetar(admin, org, negocio.id, negocio.tags ?? [], "questionario-respondido");
        if (cfg.etapa_link && negocio.stage_id !== cfg.etapa_link) {
          try {
            await moveLeadHandler(
              admin,
              { organization_id: org, actor: { type: "webhook_source", id: "typebot" }, requestId: e.requestId },
              negocio.id,
              { to_stage_id: cfg.etapa_link },
            );
          } catch (err) {
            logger.warn("typebot: card não mudou de etapa", { organizationId: org, causa: String(err) });
          }
        }
      }
      await alertar(admin, org, cfg, `🔥 *${nome}* respondeu o questionário e recebeu o link.\n${link}`, e.requestId);
      return "ok";
    }
    case "duvida": {
      const dito = e.texto ? `\n"${e.texto.slice(0, 300)}"` : "";
      await alertar(admin, org, cfg, `❓ *${nome}* mandou algo fora do roteiro:${dito}\nVale você responder: ${link}`, e.requestId);
      return "ok";
    }
    case "humano": {
      if (sessao && sessao.status === "ativa") {
        await atualizarSessao(admin, sessao, { status: "pausada", motivo: "pediu_humano" });
      }
      await alertar(admin, org, cfg, `🙋 *${nome}* quer falar com você. O robô parou nessa conversa: ${link}`, e.requestId);
      return "ok";
    }
    case "recusou": {
      if (negocio) await etiquetar(admin, org, negocio.id, negocio.tags ?? [], "recusou-questionario");
      return "ok";
    }
  }
}
