/**
 * POST /api/v1/webhooks/kiwify/[segredo] — a Kiwify avisa venda aprovada,
 * reembolso, chargeback e renovação.
 *
 * Quem é a organização: o SEGREDO DO CAMINHO (gerado no painel), nunca o corpo.
 * Se a organização cadastrou o token da Kiwify, a assinatura (`?signature=`,
 * HMAC-SHA1 do corpo cru com o token) também é conferida.
 *
 * Responde 200 para evento que não é venda: a Kiwify reenvia o que receber
 * erro, e um evento que nós ignoramos de propósito não é erro.
 *
 * Venda PAGA com comprador conhecido (telefone do pedido ou contato do link,
 * `&sck={{contact.id}}`) encerra o follow-up de venda da pessoa e fecha o
 * negócio dela — `lib/grupos-painel/compra.ts`. Falha nesse passo não desfaz a
 * venda gravada: vai para o log e para a auditoria.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  aplicarCompra,
  createSupabaseCompraDb,
  identificarComprador,
  type Comprador,
  type ResumoDaCompra,
} from "@/lib/grupos-painel/compra";
import { contatoDoRastreio, eventoDeTesteDaKiwify, statusQueFica, vendaDoWebhook, type StatusDaVenda } from "@/lib/grupos-painel/kiwify";
import { gravarVendas } from "@/lib/grupos-painel/servico";
import { chaveDeTelefone, somenteDigitos } from "@/lib/grupos-painel/telefone";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

function assinaturaConfere(corpoCru: string, token: string, recebida: string | null): boolean {
  if (!recebida) return false;
  const esperada = createHmac("sha1", token).update(corpoCru).digest("hex");
  const a = Buffer.from(esperada, "utf8");
  const b = Buffer.from(recebida.trim().toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ segredo: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const { segredo } = await ctx.params;
  if (!/^[0-9a-f]{32,128}$/.test(segredo)) return fail("not_found", "não encontrado", 404, { requestId });

  const admin = createAdminClient();
  const { data: fonte } = await admin
    .from("vendas_externas_fontes")
    .select("organization_id, token_assinatura")
    .eq("segredo_caminho", segredo)
    .eq("plataforma", "kiwify")
    .maybeSingle();
  if (!fonte) return fail("not_found", "não encontrado", 404, { requestId });

  const corpoCru = await req.text();
  if (fonte.token_assinatura) {
    const assinatura = req.nextUrl.searchParams.get("signature");
    if (!assinaturaConfere(corpoCru, fonte.token_assinatura as string, assinatura)) {
      logger.warn("kiwify: assinatura não confere", { requestId });
      return fail("unauthorized", "assinatura inválida", 401, { requestId });
    }
  }

  let corpo: unknown;
  try {
    corpo = JSON.parse(corpoCru);
  } catch {
    return fail("validation_error", "JSON inválido", 400, { requestId });
  }
  const org = fonte.organization_id as string;
  // O "Testar Webhook" da Kiwify manda um pedido fictício: a chegada fica
  // registrada (prova de que a ligação funciona), mas não vira venda.
  if (eventoDeTesteDaKiwify(corpo)) {
    void audit({
      action: "grupos_painel.venda_recebida",
      organizationId: org,
      resourceType: "vendas_externas",
      requestId,
      metadata: { teste: true },
    });
    return ok({ recebido: true, teste: true }, { requestId });
  }

  const venda = vendaDoWebhook(corpo);
  if (!venda) return ok({ ignorado: true }, { requestId });

  const db = createSupabaseCompraDb(admin);
  let comprador: Comprador = { contatos: [], por: null };
  try {
    comprador = await identificarComprador(db, org, {
      telefoneChave: venda.telefone_chave,
      contatoDoLink: contatoDoRastreio(corpo),
    });
  } catch (err) {
    logger.warn("kiwify: comprador não identificado", { requestId, causa: err instanceof Error ? err.message : String(err) });
  }
  // Venda de afiliado chega sem telefone: o do contato do link entra no lugar.
  // É a chave do telefone que o robô da abordagem e o painel de grupos leem.
  const doLink = comprador.contatos[0];
  if (!venda.telefone_chave && doLink?.phone_number) {
    venda.cliente_telefone = somenteDigitos(doLink.phone_number);
    venda.telefone_chave = chaveDeTelefone(doLink.phone_number);
    venda.cliente_nome ??= doLink.name;
  }

  try {
    // Reenvio atrasado não rebaixa a venda ("Pix gerado" depois de "Compra aprovada").
    const { data: atual } = await admin
      .from("vendas_externas")
      .select("status")
      .eq("organization_id", org)
      .eq("plataforma", "kiwify")
      .eq("id_externo", venda.id_externo)
      .maybeSingle();
    venda.status = statusQueFica((atual?.status as StatusDaVenda | undefined) ?? null, venda.status);
    await gravarVendas(admin, org, [{ ...venda, payload: corpo }]);
  } catch (err) {
    logger.error("kiwify: falha ao gravar a venda", { requestId, causa: err instanceof Error ? err.message : String(err) });
    return fail("internal_error", "falha ao gravar", 500, { requestId });
  }

  let compra: ResumoDaCompra | null = null;
  if (venda.status === "paga" && comprador.contatos.length > 0) {
    try {
      compra = await aplicarCompra({ db, clock: () => new Date() }, org, {
        pedido: venda.id_externo,
        contatoIds: comprador.contatos.map((c) => c.id),
      });
      if (compra.falhas.length > 0) logger.warn("kiwify: compra aplicada com falhas", { requestId, falhas: compra.falhas });
    } catch (err) {
      logger.error("kiwify: falha ao aplicar a compra", { requestId, causa: err instanceof Error ? err.message : String(err) });
    }
  }
  void audit({
    action: "grupos_painel.venda_recebida",
    organizationId: org,
    resourceType: "vendas_externas",
    requestId,
    metadata: {
      id_externo: venda.id_externo,
      status: venda.status,
      codigo_grupo: venda.codigo_grupo,
      comprador_por: comprador.por,
      contatos: comprador.contatos.map((c) => c.id),
      ...(compra ? { compra } : {}),
    },
  });
  return ok({ recebido: true }, { requestId });
}
