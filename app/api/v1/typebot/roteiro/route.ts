/**
 * POST /api/v1/typebot/roteiro — começa um roteiro do Typebot com UMA pessoa,
 * à mão: o teste com o número de teste e a abordagem manual de um lead.
 *
 * Corpo: `{ telefone, nome?, roteiro? }`. Sem `roteiro`, vale o da abordagem
 * (`settings.typebot.roteiro_abordagem`). Se a conversa já tem roteiro ativo,
 * ele encerra e o novo começa do zero. Só `admin`.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";
import { openSharedContactConversation } from "@/lib/messaging/open-shared-contact-conversation";
import { createAdminClient } from "@/lib/supabase/admin";
import { atualizarSessao, iniciarRoteiro, lerConfigDoTypebot, sessaoAtivaDaConversa } from "@/lib/typebot/conversa";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const corpoSchema = z.object({
  telefone: z.string().trim().min(8).max(30),
  nome: z.string().trim().min(1).max(200).nullish(),
  roteiro: z.string().trim().min(1).max(100).nullish(),
});

export async function POST(req: NextRequest): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "typebot" });
  if (!authz.ok) return authz.response;
  const corpo = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) return fail("validation_error", "dados inválidos", 400, { requestId });

  const admin = createAdminClient();
  const org = authz.org.orgId;
  const cfg = await lerConfigDoTypebot(admin, org);
  const roteiro = corpo.data.roteiro ?? cfg.roteiro_abordagem;
  if (!roteiro || !cfg.viewer_url) return fail("validation_error", "Typebot não configurado", 422, { requestId });
  const ator = cfg.ator_user_id ?? authz.user.id;

  try {
    const aberta = await openSharedContactConversation(admin, org, {
      phone_number: `+${corpo.data.telefone.replace(/\D/g, "")}`,
      ...(corpo.data.nome ? { name: corpo.data.nome } : {}),
    });
    const antiga = await sessaoAtivaDaConversa(admin, org, aberta.conversation_id);
    if (antiga) await atualizarSessao(admin, antiga, { status: "encerrada", motivo: "recomecou" });
    await iniciarRoteiro(admin, org, { ...cfg, ator_user_id: ator }, {
      roteiro,
      conversationId: aberta.conversation_id,
      contactId: aberta.contact_id,
      nome: corpo.data.nome ?? null,
      requestId,
    });
    void audit({
      action: "typebot.roteiro_iniciado",
      organizationId: org,
      actorUserId: authz.user.id,
      resourceType: "conversations",
      resourceId: aberta.conversation_id,
      requestId,
      metadata: { roteiro },
    });
    return ok({ conversation_id: aberta.conversation_id, contact_id: aberta.contact_id }, { requestId });
  } catch (err) {
    const causa = err instanceof Error ? err.message : String(err);
    logger.error("typebot: roteiro manual não começou", { requestId, causa });
    return fail("internal_error", `Não foi possível começar o roteiro: ${causa}`, 500, { requestId });
  }
}
