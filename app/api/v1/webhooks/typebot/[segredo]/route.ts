/**
 * POST /api/v1/webhooks/typebot/:segredo — eventos que o roteiro do Typebot
 * manda ao CRM (link enviado, dúvida, pediu humano, recusou).
 *
 * O segredo do caminho (`organizations.settings.typebot.segredo`) resolve a
 * organização; o corpo só diz o evento e o contato. Responde 200 para evento
 * desconhecido (o Typebot não precisa saber), 404 para segredo errado.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { lerConfigDoTypebot } from "@/lib/typebot/conversa";
import { EVENTOS_DO_ROTEIRO, aplicarEvento } from "@/lib/typebot/eventos";

export const dynamic = "force-dynamic";

const corpoSchema = z.object({
  evento: z.string().min(1).max(40),
  contato: z.string().min(1).max(64),
  texto: z.string().max(2000).nullish(),
});

function iguais(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ segredo: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const { segredo } = await ctx.params;
  if (!segredo || segredo.length < 24) return fail("not_found", "não encontrado", 404, { requestId });

  const admin = createAdminClient();
  const { data: orgs } = await admin
    .from("organizations")
    .select("id, settings")
    .not("settings->typebot->>segredo", "is", null);
  const org = ((orgs ?? []) as Array<{ id: string; settings: { typebot?: { segredo?: string } } | null }>).find((o) => {
    const s = o.settings?.typebot?.segredo;
    return typeof s === "string" && iguais(s, segredo);
  });
  if (!org) return fail("not_found", "não encontrado", 404, { requestId });

  const parsed = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail("invalid_body", "corpo inválido", 422, { requestId });
  const { evento, contato, texto } = parsed.data;
  if (!(EVENTOS_DO_ROTEIRO as readonly string[]).includes(evento)) return ok({ ignorado: true }, { requestId });

  const cfg = await lerConfigDoTypebot(admin, org.id);
  try {
    const desfecho = await aplicarEvento(admin, org.id, cfg, {
      evento: evento as (typeof EVENTOS_DO_ROTEIRO)[number],
      contato: contato.trim().toLowerCase(),
      texto: texto ?? null,
      requestId,
    });
    void audit({
      action: "typebot.evento_do_roteiro",
      organizationId: org.id,
      resourceType: "contacts",
      resourceId: null,
      requestId,
      metadata: { evento, desfecho, contato },
    });
    return ok({ recebido: true, desfecho }, { requestId });
  } catch (err) {
    logger.error("typebot: evento do roteiro falhou", { requestId, evento, causa: err instanceof Error ? err.message : String(err) });
    return fail("internal_error", "falha ao aplicar o evento", 500, { requestId });
  }
}
