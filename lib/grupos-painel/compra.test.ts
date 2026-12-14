import { describe, expect, it } from "vitest";

import type { EnrollmentPatch } from "@/lib/followup/engine";
import {
  EVENTO_DA_COMPRA,
  MOTIVO_DA_COMPRA,
  aplicarCompra,
  identificarComprador,
  type CompraDb,
  type ContatoDoComprador,
} from "./compra";

const ORG = "org-1";
const AGORA = new Date("2026-12-14T14:00:00Z");

interface Inscricao {
  id: string;
  contato: string;
  status: string;
  no: string;
}
interface Negocio {
  id: string;
  contato: string;
  pipeline_id: string;
  stage_id: string;
  status: "open" | "won" | "lost";
}

function banco(o: {
  contatos?: Array<ContatoDoComprador & { org?: string }>;
  inscricoes?: Inscricao[];
  negocios?: Negocio[];
  ganhoPorFunil?: Record<string, string | null>;
  moverFalha?: boolean;
}) {
  const contatos = o.contatos ?? [];
  const inscricoes = o.inscricoes ?? [];
  const negocios = o.negocios ?? [];
  const eventos: Array<{ enrollment_id: string; event_type: string; idempotency_key: string; node_id: string }> = [];
  const patches: Array<{ id: string; patch: EnrollmentPatch }> = [];
  const movidos: Array<{ leadId: string; stageId: string; pedido: string }> = [];
  const vivos = ["active", "waiting_reply", "dormente", "paused_manual", "paused_handoff"];
  const db: CompraDb = {
    async contatosPeloTelefone(org, chave) {
      return contatos.filter((c) => (c.org ?? ORG) === org && c.phone_number?.replace(/\D/g, "") === chave);
    },
    async contatoPeloId(org, id) {
      return contatos.find((c) => (c.org ?? ORG) === org && c.id === id) ?? null;
    },
    async inscricoesVivas(_org, ids) {
      return inscricoes.filter((i) => ids.includes(i.contato) && vivos.includes(i.status)).map((i) => ({ id: i.id, current_node_id: i.no }));
    },
    async insereEventoDoEnrollment(e) {
      if (eventos.some((x) => x.idempotency_key === e.idempotency_key)) return { inserted: false };
      eventos.push(e);
      return { inserted: true };
    },
    async cancelaInscricao(id, _org, patch) {
      const i = inscricoes.find((x) => x.id === id);
      if (!i || !vivos.includes(i.status)) return false;
      i.status = patch.status ?? i.status;
      patches.push({ id, patch });
      return true;
    },
    async negociosAbertos(_org, ids) {
      return negocios.filter((n) => ids.includes(n.contato) && n.status === "open");
    },
    async etapaDeGanho(_org, pipelineId) {
      return o.ganhoPorFunil?.[pipelineId] ?? null;
    },
    async moverNegocio(_org, leadId, stageId, pedido) {
      if (o.moverFalha) throw new Error("won_reason_required");
      const n = negocios.find((x) => x.id === leadId)!;
      n.stage_id = stageId;
      n.status = "won";
      movidos.push({ leadId, stageId, pedido });
    },
  };
  return { db, eventos, patches, movidos, inscricoes, negocios };
}

const deps = (db: CompraDb) => ({ db, clock: () => AGORA });

describe("identificarComprador", () => {
  const ana = { id: "c-ana", name: "Ana", phone_number: "+558291234567" };

  it("venda de afiliado: acha a pessoa pelo contato do link", async () => {
    const { db } = banco({ contatos: [ana] });
    const r = await identificarComprador(db, ORG, { telefoneChave: null, contatoDoLink: "c-ana" });
    expect(r.por).toBe("link");
    expect(r.contatos.map((c) => c.id)).toEqual(["c-ana"]);
  });

  it("venda de produtor: acha pelo telefone do pedido", async () => {
    const { db } = banco({ contatos: [ana] });
    const r = await identificarComprador(db, ORG, { telefoneChave: "558291234567", contatoDoLink: null });
    expect(r.por).toBe("telefone");
    expect(r.contatos.map((c) => c.id)).toEqual(["c-ana"]);
  });

  it("link e telefone da mesma pessoa não duplicam o contato", async () => {
    const { db } = banco({ contatos: [ana] });
    const r = await identificarComprador(db, ORG, { telefoneChave: "558291234567", contatoDoLink: "c-ana" });
    expect(r.por).toBe("telefone+link");
    expect(r.contatos).toHaveLength(1);
  });

  it("contato do link de OUTRA organização não identifica ninguém", async () => {
    const { db } = banco({ contatos: [{ ...ana, org: "org-2" }] });
    const r = await identificarComprador(db, ORG, { telefoneChave: null, contatoDoLink: "c-ana" });
    expect(r.por).toBeNull();
    expect(r.contatos).toEqual([]);
  });
});

describe("aplicarCompra", () => {
  it("cancela o follow-up de venda da pessoa e fecha o negócio no ganho do funil", async () => {
    const b = banco({
      inscricoes: [
        { id: "e1", contato: "c-ana", status: "waiting_reply", no: "aceite" },
        { id: "e2", contato: "c-ana", status: "paused_manual", no: "p3" },
        { id: "e3", contato: "c-ana", status: "completed", no: "fim" },
        { id: "e4", contato: "c-bia", status: "active", no: "p1" },
      ],
      negocios: [{ id: "l1", contato: "c-ana", pipeline_id: "funil", stage_id: "proposta", status: "open" }],
      ganhoPorFunil: { funil: "fechou" },
    });
    const r = await aplicarCompra(deps(b.db), ORG, { pedido: "pedido-1", contatoIds: ["c-ana"] });

    expect(r).toMatchObject({ canceladas: 2, ja_encerradas: 0, negocios_fechados: 1, sem_etapa_de_ganho: 0, falhas: [] });
    expect(b.eventos.map((e) => [e.enrollment_id, e.event_type, e.idempotency_key, e.node_id])).toEqual([
      ["e1", EVENTO_DA_COMPRA, "compra:pedido-1:e1", "aceite"],
      ["e2", EVENTO_DA_COMPRA, "compra:pedido-1:e2", "p3"],
    ]);
    expect(b.patches[0]?.patch).toMatchObject({
      status: "cancelled",
      cancel_reason: MOTIVO_DA_COMPRA,
      next_eval_at: null,
      completed_at: AGORA.toISOString(),
    });
    expect(b.movidos).toEqual([{ leadId: "l1", stageId: "fechou", pedido: "pedido-1" }]);
    // A outra pessoa não é tocada.
    expect(b.inscricoes.find((i) => i.id === "e4")?.status).toBe("active");
  });

  it("reenvio da mesma venda não faz nada de novo", async () => {
    const b = banco({
      inscricoes: [{ id: "e1", contato: "c-ana", status: "waiting_reply", no: "aceite" }],
      negocios: [{ id: "l1", contato: "c-ana", pipeline_id: "funil", stage_id: "proposta", status: "open" }],
      ganhoPorFunil: { funil: "fechou" },
    });
    await aplicarCompra(deps(b.db), ORG, { pedido: "pedido-1", contatoIds: ["c-ana"] });
    const segunda = await aplicarCompra(deps(b.db), ORG, { pedido: "pedido-1", contatoIds: ["c-ana"] });
    expect(segunda).toMatchObject({ canceladas: 0, negocios_fechados: 0, falhas: [] });
    expect(b.eventos).toHaveLength(1);
    expect(b.movidos).toHaveLength(1);
  });

  it("funil sem etapa de ganho é contado, e falha ao mover não derruba o resto", async () => {
    const semGanho = banco({
      negocios: [{ id: "l1", contato: "c-ana", pipeline_id: "funil", stage_id: "x", status: "open" }],
    });
    expect(await aplicarCompra(deps(semGanho.db), ORG, { pedido: "p", contatoIds: ["c-ana"] })).toMatchObject({
      sem_etapa_de_ganho: 1,
      negocios_fechados: 0,
    });

    const falha = banco({
      inscricoes: [{ id: "e1", contato: "c-ana", status: "active", no: "p1" }],
      negocios: [{ id: "l1", contato: "c-ana", pipeline_id: "funil", stage_id: "x", status: "open" }],
      ganhoPorFunil: { funil: "fechou" },
      moverFalha: true,
    });
    const r = await aplicarCompra(deps(falha.db), ORG, { pedido: "p", contatoIds: ["c-ana"] });
    expect(r.canceladas).toBe(1);
    expect(r.falhas).toEqual(["negocio l1: won_reason_required"]);
  });

  it("sem comprador identificado não consulta nada", async () => {
    const b = banco({ inscricoes: [{ id: "e1", contato: "c-ana", status: "active", no: "p1" }] });
    const r = await aplicarCompra(deps(b.db), ORG, { pedido: "p", contatoIds: [] });
    expect(r.canceladas).toBe(0);
    expect(b.eventos).toEqual([]);
  });
});
