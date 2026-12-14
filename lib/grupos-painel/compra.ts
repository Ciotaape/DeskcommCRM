/**
 * Venda paga que chega da Kiwify → o CRM para de vender para quem já comprou.
 *
 *   1. acha a pessoa: pelo telefone do pedido (venda de produtor) ou pelo
 *      contato que o CRM pôs no link (`&sck={{contact.id}}`) — na venda de
 *      afiliado a Kiwify não manda nome nem telefone, só o rastreio;
 *   2. cancela o follow-up dela que ainda ia falar (questionário, lembrete,
 *      retomada): quem comprou não recebe mais pergunta nem link;
 *   3. move o negócio aberto dela para a etapa de ganho do funil ("Fechou").
 *
 * O robô da abordagem e o painel de grupos já leem a venda pela chave do
 * telefone (`clientesConhecidos`): quando a pessoa vem pelo link, a rota grava a
 * venda com o telefone do contato e eles passam a enxergá-la sem mudar nada.
 *
 * Idempotente, porque a Kiwify reenvia: o evento do enrollment entra ANTES, com
 * chave `compra:<pedido>:<enrollment>`, e o cancelamento casa só com status
 * ainda vivo; o negócio que já está fechado não é tocado.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { moveLeadHandler } from "@/app/api/v1/leads/_handler";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import type { EnrollmentPatch } from "@/lib/followup/engine";
import type { EnrollmentStatus } from "@/lib/followup/node-handlers";
import { chaveDeTelefone } from "./telefone";

/** A linha de timeline que este produtor grava (lida em `eventos-legiveis.ts`). */
export const EVENTO_DA_COMPRA = "cancelled_by_purchase";

/** O motivo curto que a fila mostra ao operador. */
export const MOTIVO_DA_COMPRA = "Comprou na Kiwify";

/**
 * Tudo o que ainda tinha o que dizer. Diferente da saída de etapa, aqui as
 * pausas também morrem: a pausa (de gente ou de atendimento) segurava um toque
 * de VENDA, e a venda aconteceu — retomá-la depois mandaria pergunta e link a
 * quem já pagou. `coletando` (roteiro de atendimento, conduzido pelo turno)
 * fica de fora: não é cadência de venda.
 */
export const STATUS_QUE_A_COMPRA_ENCERRA: readonly EnrollmentStatus[] = [
  "active",
  "waiting_reply",
  "dormente",
  "paused_manual",
  "paused_handoff",
];

export interface ContatoDoComprador {
  id: string;
  name: string | null;
  phone_number: string | null;
}

export interface CompraDb {
  /** Contatos vivos (não fundidos) cujo telefone tem esta chave. */
  contatosPeloTelefone(org: string, chave: string): Promise<ContatoDoComprador[]>;
  /** O contato do link, se for desta organização e não tiver sido fundido. */
  contatoPeloId(org: string, id: string): Promise<ContatoDoComprador | null>;
  inscricoesVivas(org: string, contatoIds: readonly string[]): Promise<Array<{ id: string; current_node_id: string }>>;
  /** `inserted:false` = a chave idempotente já existia (reenvio): não reaplicar. */
  insereEventoDoEnrollment(evento: {
    organization_id: string;
    enrollment_id: string;
    node_id: string;
    event_type: string;
    payload: Record<string, unknown>;
    idempotency_key: string;
  }): Promise<{ inserted: boolean }>;
  /** UPDATE com guarda de status — `false` quando já não estava vivo (caminho normal). */
  cancelaInscricao(id: string, org: string, patch: EnrollmentPatch): Promise<boolean>;
  negociosAbertos(org: string, contatoIds: readonly string[]): Promise<Array<{ id: string; pipeline_id: string; stage_id: string }>>;
  /** A etapa de ganho do funil (a primeira, pela posição); `null` quando o funil não tem. */
  etapaDeGanho(org: string, pipelineId: string): Promise<string | null>;
  moverNegocio(org: string, leadId: string, stageId: string, pedido: string): Promise<void>;
}

export interface Comprador {
  contatos: ContatoDoComprador[];
  /** Por onde a pessoa foi achada — vai para a auditoria. */
  por: "telefone" | "link" | "telefone+link" | null;
}

/**
 * Quem comprou. O link é o sinal mais preciso (foi ESTE contato que recebeu o
 * link); o telefone do pedido completa quando a Kiwify o manda.
 */
export async function identificarComprador(
  db: CompraDb,
  org: string,
  e: { telefoneChave: string | null; contatoDoLink: string | null },
): Promise<Comprador> {
  const porId = new Map<string, ContatoDoComprador>();
  let peloLink = false;
  let peloTelefone = false;
  if (e.contatoDoLink) {
    const c = await db.contatoPeloId(org, e.contatoDoLink);
    if (c) {
      porId.set(c.id, c);
      peloLink = true;
    }
  }
  if (e.telefoneChave) {
    for (const c of await db.contatosPeloTelefone(org, e.telefoneChave)) {
      if (!porId.has(c.id)) porId.set(c.id, c);
      peloTelefone = true;
    }
  }
  const por = peloTelefone && peloLink ? "telefone+link" : peloLink ? "link" : peloTelefone ? "telefone" : null;
  return { contatos: [...porId.values()], por };
}

export interface ResumoDaCompra {
  canceladas: number;
  ja_encerradas: number;
  negocios_fechados: number;
  sem_etapa_de_ganho: number;
  falhas: string[];
}

/** Aplica a venda PAGA aos contatos do comprador. Falha de um passo não para os outros. */
export async function aplicarCompra(
  deps: { db: CompraDb; clock: () => Date },
  org: string,
  e: { pedido: string; contatoIds: readonly string[] },
): Promise<ResumoDaCompra> {
  const { db, clock } = deps;
  const resumo: ResumoDaCompra = { canceladas: 0, ja_encerradas: 0, negocios_fechados: 0, sem_etapa_de_ganho: 0, falhas: [] };
  if (e.contatoIds.length === 0) return resumo;

  // 1. Follow-up primeiro: o negócio que anda para "Fechou" pode armar um fluxo
  //    de pós-venda naquela etapa, e esse não pode morrer aqui.
  for (const inscricao of await db.inscricoesVivas(org, e.contatoIds)) {
    try {
      const { inserted } = await db.insereEventoDoEnrollment({
        organization_id: org,
        enrollment_id: inscricao.id,
        node_id: inscricao.current_node_id,
        event_type: EVENTO_DA_COMPRA,
        payload: { pedido: e.pedido, plataforma: "kiwify" },
        idempotency_key: `compra:${e.pedido}:${inscricao.id}`,
      });
      if (!inserted) {
        resumo.ja_encerradas += 1;
        continue;
      }
      const agora = clock().toISOString();
      const cancelou = await db.cancelaInscricao(inscricao.id, org, {
        status: "cancelled",
        cancel_reason: MOTIVO_DA_COMPRA,
        next_eval_at: null,
        claimed_until: null,
        completed_at: agora,
        updated_at: agora,
      });
      if (cancelou) resumo.canceladas += 1;
      else resumo.ja_encerradas += 1;
    } catch (err) {
      resumo.falhas.push(`inscricao ${inscricao.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. O negócio aberto vai para o ganho do PRÓPRIO funil (troca de funil é recusada).
  const ganhoPorFunil = new Map<string, string | null>();
  for (const negocio of await db.negociosAbertos(org, e.contatoIds)) {
    try {
      if (!ganhoPorFunil.has(negocio.pipeline_id)) {
        ganhoPorFunil.set(negocio.pipeline_id, await db.etapaDeGanho(org, negocio.pipeline_id));
      }
      const ganho = ganhoPorFunil.get(negocio.pipeline_id) ?? null;
      if (!ganho) {
        resumo.sem_etapa_de_ganho += 1;
        continue;
      }
      if (negocio.stage_id === ganho) continue;
      await db.moverNegocio(org, negocio.id, ganho, e.pedido);
      resumo.negocios_fechados += 1;
    } catch (err) {
      resumo.falhas.push(`negocio ${negocio.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return resumo;
}

/** `+5582991234567` e `+558291234567` têm a mesma chave: o 9º dígito não separa ninguém. */
function padraoDoTelefone(chave: string): string {
  if (chave.startsWith("55") && chave.length === 12) return `+55${chave.slice(2, 4)}%${chave.slice(-8)}`;
  return `+${chave}`;
}

export function createSupabaseCompraDb(admin: SupabaseClient): CompraDb {
  return {
    async contatosPeloTelefone(org, chave) {
      const { data, error } = await admin
        .from("contacts")
        .select("id, name, phone_number")
        .eq("organization_id", org)
        .is("is_merged_into", null)
        .like("phone_number", padraoDoTelefone(chave))
        .limit(20);
      if (error) throw new Error(error.message);
      // O LIKE com `%` no meio aceita sobra: a chave decide.
      return ((data ?? []) as ContatoDoComprador[]).filter((c) => chaveDeTelefone(c.phone_number) === chave);
    },

    async contatoPeloId(org, id) {
      const { data, error } = await admin
        .from("contacts")
        .select("id, name, phone_number")
        .eq("organization_id", org)
        .eq("id", id)
        .is("is_merged_into", null)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return (data as ContatoDoComprador | null) ?? null;
    },

    async inscricoesVivas(org, contatoIds) {
      const { data, error } = await admin
        .from("followup_enrollments")
        .select("id, current_node_id")
        .eq("organization_id", org)
        .in("contact_id", [...contatoIds])
        .in("status", [...STATUS_QUE_A_COMPRA_ENCERRA]);
      if (error) throw new Error(error.message);
      return (data ?? []) as Array<{ id: string; current_node_id: string }>;
    },

    async insereEventoDoEnrollment(evento) {
      const { error } = await admin.from("followup_enrollment_events").insert(evento);
      if (error) {
        // 23505 é o índice de idempotência: reenvio da mesma venda, caminho normal.
        if (error.code === "23505") return { inserted: false };
        throw new Error(error.message);
      }
      return { inserted: true };
    },

    async cancelaInscricao(id, org, patch) {
      const { data, error } = await admin
        .from("followup_enrollments")
        .update(patch)
        .eq("id", id)
        .eq("organization_id", org)
        .in("status", [...STATUS_QUE_A_COMPRA_ENCERRA])
        .select("id");
      if (error) throw new Error(error.message);
      return (data ?? []).length > 0;
    },

    async negociosAbertos(org, contatoIds) {
      const { data, error } = await admin
        .from("crm_leads")
        .select("id, pipeline_id, stage_id")
        .eq("organization_id", org)
        .in("contact_id", [...contatoIds])
        .eq("status", "open");
      if (error) throw new Error(error.message);
      return (data ?? []) as Array<{ id: string; pipeline_id: string; stage_id: string }>;
    },

    async etapaDeGanho(org, pipelineId) {
      const { data, error } = await admin
        .from("crm_stages")
        .select("id")
        .eq("organization_id", org)
        .eq("pipeline_id", pipelineId)
        .eq("is_won", true)
        .eq("is_archived", false)
        .order("position", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return (data as { id: string } | null)?.id ?? null;
    },

    async moverNegocio(org, leadId, stageId, pedido) {
      // Mesmo escritor de etapa do board, da IA e do nó `move_lead` do fluxo.
      // Não há ator de sistema: a variante não-pessoa é `webhook_source`, e o
      // id diz de onde veio na timeline e na auditoria.
      const ctx: HandlerCtx = {
        organization_id: org,
        actor: { type: "webhook_source", id: `kiwify:${pedido}` },
        requestId: `kiwify:${pedido}`,
      };
      await moveLeadHandler(admin, ctx, leadId, { to_stage_id: stageId });
    },
  };
}
