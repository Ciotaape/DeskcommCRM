/**
 * O CRON DO VIGIA DOS ROTEIROS (Typebot). Roda por minuto: lead que respondeu
 * e ficou sem retorno vira aviso no WhatsApp; quem está calado recebe um
 * lembrete e, depois, a sessão encerra; número caído é religado e avisado.
 * Audita só quando fez alguma coisa.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { logger } from "@/lib/logger";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";
import { createAdminClient } from "@/lib/supabase/admin";
import { lerConfigDoTypebot } from "@/lib/typebot/conversa";
import { rodarVigia, type ResumoDoVigia } from "@/lib/typebot/vigia";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  const admin = createAdminClient();
  const { data: orgs, error } = await admin.from("organizations").select("id").eq("settings->typebot->>ativo", "true");
  if (error) return fail("internal_error", "Erro ao ler as organizações.", 500, { requestId });
  const paradas = new Set(await idsDeOrgsParadas(admin));
  const resumo: Record<string, ResumoDoVigia | string> = {};
  for (const { id } of (orgs ?? []) as Array<{ id: string }>) {
    if (paradas.has(id)) continue;
    try {
      const cfg = await lerConfigDoTypebot(admin, id);
      const r = await rodarVigia(admin, id, cfg, new Date(), requestId);
      resumo[id] = r;
      if (r.avisos + r.lembretes + r.encerradas + r.canais_reiniciados > 0) {
        void audit({
          action: "typebot.vigia",
          organizationId: id,
          actorUserId: null,
          resourceType: "typebot_sessoes",
          requestId,
          metadata: { ...r },
        });
      }
    } catch (err) {
      const causa = err instanceof Error ? err.message : String(err);
      logger.error("typebot.vigia: rodada falhou", { requestId, organizationId: id, causa });
      resumo[id] = `erro: ${causa}`;
    }
  }
  return ok(resumo, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
