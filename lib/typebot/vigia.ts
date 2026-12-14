/**
 * O VIGIA dos roteiros (cron por minuto). Quatro perguntas, para cada
 * organização com o Typebot ligado:
 *
 *   1. Algum lead respondeu e ficou sem retorno? → aviso no WhatsApp pessoal,
 *      com o nome e o link da conversa. Um aviso por resposta.
 *   2. Alguém está calado há `lembrete_horas`? → um lembrete (só de dia).
 *   3. Calado há `encerrar_horas`? → a sessão encerra.
 *   4. O número caiu (FAILED/STOPPED)? → reinicia a sessão do WhatsApp (no máximo
 *      a cada 10 min) e avisa (no máximo a cada hora).
 *
 * Puro de decisão (`decidir*`) + I/O em `rodarVigia`, para o teste exercitar a
 * regra sem banco.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { getWahaClient } from "@/lib/waha/client";
import { humanoAssumiu } from "./handler";
import {
  alertar,
  atualizarSessao,
  falar,
  linkDaConversa,
  primeiroNome,
  type ConfigDoTypebot,
  type SessaoDoRoteiro,
} from "./conversa";

const MIN = 60_000;
const HORA = 60 * MIN;
/** Maceió: UTC−3 o ano inteiro. */
const FUSO_MIN = -180;

export function horaLocal(agora: Date): number {
  return new Date(agora.getTime() + FUSO_MIN * MIN).getUTCHours();
}

const ms = (iso: string | null): number | null => (iso ? new Date(iso).getTime() : null);

/** A pessoa falou depois da última fala do roteiro? */
export function respostaPendente(s: Pick<SessaoDoRoteiro, "respondeu_em" | "aguardando_desde">): boolean {
  const resp = ms(s.respondeu_em);
  if (resp === null) return false;
  const fala = ms(s.aguardando_desde);
  return fala === null || resp > fala;
}

export type DecisaoDaSessao = "avisar" | "lembrar" | "encerrar" | "nada";

export function decidirSessao(
  s: Pick<SessaoDoRoteiro, "respondeu_em" | "aguardando_desde" | "lembretes" | "alertado_em">,
  cfg: Pick<ConfigDoTypebot, "alerta_minutos" | "lembrete_horas" | "encerrar_horas">,
  agora: Date,
): DecisaoDaSessao {
  const t = agora.getTime();
  if (respostaPendente(s)) {
    const resp = ms(s.respondeu_em)!;
    const jaAvisou = ms(s.alertado_em);
    if (t - resp >= cfg.alerta_minutos * MIN && (jaAvisou === null || jaAvisou < resp)) return "avisar";
    return "nada";
  }
  const fala = ms(s.aguardando_desde);
  if (fala === null) return "nada";
  if (t - fala >= cfg.encerrar_horas * HORA) return "encerrar";
  const hora = horaLocal(agora);
  if (s.lembretes === 0 && t - fala >= cfg.lembrete_horas * HORA && hora >= 9 && hora < 20) return "lembrar";
  return "nada";
}

interface CanalLido {
  id: string;
  status: string | null;
  waha_session_name: string | null;
  updated_at: string | null;
  metadata: Record<string, unknown> | null;
}

export type DecisaoDoCanal = { reiniciar: boolean; avisar: boolean };

export function decidirCanal(c: CanalLido, agora: Date): DecisaoDoCanal {
  const caido = c.status === "FAILED" || c.status === "STOPPED";
  if (!caido || !c.waha_session_name) return { reiniciar: false, avisar: false };
  const t = agora.getTime();
  const desde = ms(c.updated_at) ?? 0;
  if (t - desde < 3 * MIN) return { reiniciar: false, avisar: false };
  const reiniciou = ms((c.metadata?.vigia_reiniciou_em as string | undefined) ?? null);
  const avisou = ms((c.metadata?.vigia_avisou_em as string | undefined) ?? null);
  return {
    reiniciar: reiniciou === null || t - reiniciou >= 10 * MIN,
    avisar: avisou === null || t - avisou >= HORA,
  };
}

export interface ResumoDoVigia {
  avisos: number;
  lembretes: number;
  encerradas: number;
  canais_reiniciados: number;
}

export async function rodarVigia(
  admin: SupabaseClient,
  org: string,
  cfg: ConfigDoTypebot,
  agora: Date,
  requestId: string,
): Promise<ResumoDoVigia> {
  const resumo: ResumoDoVigia = { avisos: 0, lembretes: 0, encerradas: 0, canais_reiniciados: 0 };

  const { data, error } = await admin
    .from("typebot_sessoes")
    .select(
      "id, organization_id, conversation_id, contact_id, roteiro, session_id, status, aguardando_desde, respondeu_em, lembretes, alertado_em, criado_em, contacts(name, display_name)",
    )
    .eq("organization_id", org)
    .eq("status", "ativa")
    .limit(500);
  if (error) throw new Error(error.message);

  for (const linha of (data ?? []) as unknown as Array<SessaoDoRoteiro & { contacts: { name: string | null; display_name: string | null } | null }>) {
    const ct = (Array.isArray(linha.contacts) ? linha.contacts[0] : linha.contacts) as
      | { name: string | null; display_name: string | null }
      | null
      | undefined;
    const nome = ct?.display_name || ct?.name || "Um lead";
    const decisao = decidirSessao(linha, cfg, agora);
    try {
      if (decisao === "avisar") {
        const minutos = Math.round((agora.getTime() - new Date(linha.respondeu_em!).getTime()) / MIN);
        await alertar(
          admin,
          org,
          cfg,
          `⚠️ *${nome}* respondeu há ${minutos} min e o robô não seguiu.\nResponde ele por aqui: ${linkDaConversa(linha.conversation_id)}`,
          requestId,
        );
        await atualizarSessao(admin, linha, { alertado_em: agora.toISOString() });
        resumo.avisos++;
      } else if (decisao === "lembrar") {
        if (await humanoAssumiu(admin, linha)) {
          await atualizarSessao(admin, linha, { status: "pausada", motivo: "humano_assumiu" });
          continue;
        }
        const texto = cfg.lembrete_texto.replace(/\{\{\s*nome\s*\}\}/g, primeiroNome(nome) || "tudo bem");
        await falar(admin, org, cfg, {
          conversationId: linha.conversation_id,
          falas: [{ tipo: "texto", texto }],
          requestId,
        });
        await atualizarSessao(admin, linha, { lembretes: 1 });
        resumo.lembretes++;
      } else if (decisao === "encerrar") {
        await atualizarSessao(admin, linha, { status: "encerrada", motivo: "sem_resposta" });
        resumo.encerradas++;
      }
    } catch (err) {
      logger.error("typebot.vigia: passo falhou", {
        organizationId: org,
        sessao: linha.id,
        decisao,
        causa: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // O número. Sem ele, nada sai — nem o aviso por WhatsApp; por isso o
  // reinício vem antes e o aviso fica para quando ele voltar.
  const { data: canais } = await admin
    .from("channel_sessions")
    .select("id, status, waha_session_name, updated_at, metadata")
    .eq("organization_id", org)
    .is("archived_at", null);
  const waha = getWahaClient();
  for (const c of (canais ?? []) as CanalLido[]) {
    const d = decidirCanal(c, agora);
    if (!d.reiniciar && !d.avisar) continue;
    const metadata = { ...(c.metadata ?? {}) };
    if (d.reiniciar && waha && c.waha_session_name) {
      try {
        await waha.stopSession(c.waha_session_name).catch(() => undefined);
        await waha.startSession(c.waha_session_name);
        resumo.canais_reiniciados++;
      } catch (err) {
        logger.error("typebot.vigia: reinício do número falhou", {
          organizationId: org,
          canal: c.id,
          causa: err instanceof Error ? err.message : String(err),
        });
      }
      metadata.vigia_reiniciou_em = agora.toISOString();
    }
    if (d.avisar) {
      await alertar(
        admin,
        org,
        cfg,
        `🚨 O número do CRM caiu (${c.status}). Já tentei religar sozinho. Se continuar fora, abra Conexões no CRM e leia o QR code.`,
        requestId,
      );
      metadata.vigia_avisou_em = agora.toISOString();
    }
    await admin.from("channel_sessions").update({ metadata }).eq("id", c.id).eq("organization_id", org);
  }
  return resumo;
}
