/**
 * O cliente da API de conversa do Typebot (o "viewer"): começa uma sessão e
 * continua com a resposta da pessoa. Devolve as falas já no formato do
 * WhatsApp — texto com *negrito* e _itálico_, e mídia por URL.
 *
 * Sem estado e sem banco: quem guarda a sessão é `sessoes.ts`.
 */

export type FalaDoRoteiro =
  | { tipo: "texto"; texto: string }
  | { tipo: "video" | "imagem" | "audio"; url: string };

export interface RespostaDoRoteiro {
  /** Id da sessão no Typebot; só vem no começo. */
  sessionId: string | null;
  falas: FalaDoRoteiro[];
  /** `true` quando o roteiro parou num campo de resposta (espera a pessoa). */
  esperaResposta: boolean;
}

export class SessaoDoRoteiroSumiu extends Error {
  constructor() {
    super("sessao_do_roteiro_nao_existe");
  }
}

export class FalhaNoRoteiro extends Error {
  constructor(
    public readonly status: number,
    detalhe: string,
  ) {
    super(`typebot ${status}: ${detalhe.slice(0, 200)}`);
  }
}

type Fetch = typeof fetch;

/**
 * O Markdown do Typebot vira o do WhatsApp: `**negrito**` → `*negrito*`,
 * `__itálico__` → `_itálico_`, e os escapes (`\*`, `\_`, `\-`…) caem — quem
 * escreve o roteiro já escreve no jeito do WhatsApp.
 */
export function markdownParaWhatsapp(md: string): string {
  return md
    .replace(/\*\*(.+?)\*\*/gs, "*$1*")
    .replace(/__(.+?)__/gs, "_$1_")
    .replace(/\\([\\`*_{}[\]()#+\-.!~>|])/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface MensagemCrua {
  type?: string;
  content?: { type?: string; markdown?: string; url?: string } | null;
}

export function falasDaResposta(mensagens: unknown): FalaDoRoteiro[] {
  const falas: FalaDoRoteiro[] = [];
  for (const m of (Array.isArray(mensagens) ? mensagens : []) as MensagemCrua[]) {
    const c = m.content ?? {};
    if (m.type === "text" && typeof c.markdown === "string") {
      const texto = markdownParaWhatsapp(c.markdown);
      if (texto) falas.push({ tipo: "texto", texto });
    } else if ((m.type === "video" || m.type === "image" || m.type === "audio") && typeof c.url === "string" && c.url) {
      falas.push({ tipo: m.type === "image" ? "imagem" : m.type, url: c.url });
    }
  }
  return falas;
}

async function chamar(f: Fetch, url: string, corpo: unknown): Promise<Record<string, unknown>> {
  const r = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(20_000),
  });
  const texto = await r.text();
  if (r.status === 404 && /session/i.test(texto)) throw new SessaoDoRoteiroSumiu();
  if (!r.ok) throw new FalhaNoRoteiro(r.status, texto);
  try {
    return JSON.parse(texto) as Record<string, unknown>;
  } catch {
    throw new FalhaNoRoteiro(r.status, "resposta não é JSON");
  }
}

function resposta(j: Record<string, unknown>): RespostaDoRoteiro {
  return {
    sessionId: typeof j.sessionId === "string" ? j.sessionId : null,
    falas: falasDaResposta(j.messages),
    esperaResposta: !!j.input,
  };
}

export async function comecarRoteiro(
  e: { viewerUrl: string; roteiro: string; variaveis: Record<string, string> },
  f: Fetch = fetch,
): Promise<RespostaDoRoteiro> {
  const base = e.viewerUrl.replace(/\/+$/, "");
  const j = await chamar(f, `${base}/api/v1/typebots/${encodeURIComponent(e.roteiro)}/startChat`, {
    prefilledVariables: e.variaveis,
    textBubbleContentFormat: "markdown",
  });
  return resposta(j);
}

export async function continuarRoteiro(
  e: { viewerUrl: string; sessionId: string; texto: string },
  f: Fetch = fetch,
): Promise<RespostaDoRoteiro> {
  const base = e.viewerUrl.replace(/\/+$/, "");
  const j = await chamar(f, `${base}/api/v1/sessions/${encodeURIComponent(e.sessionId)}/continueChat`, {
    message: { type: "text", text: e.texto },
    textBubbleContentFormat: "markdown",
  });
  return resposta(j);
}
