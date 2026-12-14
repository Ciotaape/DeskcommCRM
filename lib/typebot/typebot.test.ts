import { describe, expect, it } from "vitest";

import { falasDaResposta, markdownParaWhatsapp } from "./cliente";
import { primeiroNome } from "./conversa";
import { textoDaMensagem } from "./handler";
import { decidirCanal, decidirSessao, respostaPendente } from "./vigia";

const cfg = { alerta_minutos: 3, lembrete_horas: 24, encerrar_horas: 72 };
// 15:00 em Maceió
const AGORA = new Date("2026-12-14T18:00:00Z");
const antes = (min: number) => new Date(AGORA.getTime() - min * 60_000).toISOString();

describe("cliente do Typebot", () => {
  it("converte o Markdown para o do WhatsApp", () => {
    expect(markdownParaWhatsapp("**1. Hoje** você \\*vende\\* __muito__\n\n\n\nfim")).toBe("*1. Hoje* você *vende* _muito_\n\nfim");
  });
  it("lê texto e mídia, ignora o resto", () => {
    const falas = falasDaResposta([
      { type: "text", content: { type: "markdown", markdown: "Oi **Ana**" } },
      { type: "video", content: { url: "https://x/v.mp4" } },
      { type: "embed", content: { url: "https://x" } },
      { type: "text", content: { type: "markdown", markdown: "   " } },
    ]);
    expect(falas).toEqual([
      { tipo: "texto", texto: "Oi *Ana*" },
      { tipo: "video", url: "https://x/v.mp4" },
    ]);
  });
});

describe("ponte", () => {
  it("primeiro nome limpo", () => {
    expect(primeiroNome("GK DANILO 🔥")).toBe("Gk");
    expect(primeiroNome("ana paula")).toBe("Ana");
    expect(primeiroNome("~ .")).toBe("");
    expect(primeiroNome(null)).toBe("");
  });
  it("mensagem sem texto vira marcador", () => {
    expect(textoDaMensagem({ body: " 2 ", type: "text" })).toBe("2");
    expect(textoDaMensagem({ body: null, type: "ptt" })).toBe("[áudio]");
    expect(textoDaMensagem({ body: null, type: "image" })).toBe("[imagem]");
  });
});

describe("vigia", () => {
  const base = { lembretes: 0, alertado_em: null };
  it("resposta depois da fala do roteiro está pendente", () => {
    expect(respostaPendente({ respondeu_em: antes(1), aguardando_desde: antes(2) })).toBe(true);
    expect(respostaPendente({ respondeu_em: antes(2), aguardando_desde: antes(1) })).toBe(false);
    expect(respostaPendente({ respondeu_em: null, aguardando_desde: antes(1) })).toBe(false);
  });
  it("avisa uma vez quando o lead fica sem retorno", () => {
    expect(decidirSessao({ ...base, respondeu_em: antes(1), aguardando_desde: antes(10) }, cfg, AGORA)).toBe("nada");
    expect(decidirSessao({ ...base, respondeu_em: antes(4), aguardando_desde: antes(10) }, cfg, AGORA)).toBe("avisar");
    expect(
      decidirSessao({ ...base, respondeu_em: antes(4), aguardando_desde: antes(10), alertado_em: antes(1) }, cfg, AGORA),
    ).toBe("nada");
  });
  it("lembra de dia depois de 24h e encerra depois de 72h", () => {
    expect(decidirSessao({ ...base, respondeu_em: null, aguardando_desde: antes(25 * 60) }, cfg, AGORA)).toBe("lembrar");
    expect(decidirSessao({ ...base, lembretes: 1, respondeu_em: null, aguardando_desde: antes(25 * 60) }, cfg, AGORA)).toBe(
      "nada",
    );
    expect(decidirSessao({ ...base, respondeu_em: null, aguardando_desde: antes(73 * 60) }, cfg, AGORA)).toBe("encerrar");
    const madrugada = new Date("2026-12-15T06:00:00Z"); // 03:00 em Maceió
    expect(decidirSessao({ ...base, respondeu_em: null, aguardando_desde: "2026-12-14T04:00:00Z" }, cfg, madrugada)).toBe(
      "nada",
    );
  });
  it("número caído: reinicia a cada 10 min e avisa a cada hora", () => {
    const c = { id: "c", status: "FAILED", waha_session_name: "s", updated_at: antes(5), metadata: {} };
    expect(decidirCanal(c, AGORA)).toEqual({ reiniciar: true, avisar: true });
    expect(decidirCanal({ ...c, updated_at: antes(1) }, AGORA)).toEqual({ reiniciar: false, avisar: false });
    expect(decidirCanal({ ...c, metadata: { vigia_reiniciou_em: antes(5), vigia_avisou_em: antes(30) } }, AGORA)).toEqual({
      reiniciar: false,
      avisar: false,
    });
    expect(decidirCanal({ ...c, status: "WORKING" }, AGORA)).toEqual({ reiniciar: false, avisar: false });
  });
});
