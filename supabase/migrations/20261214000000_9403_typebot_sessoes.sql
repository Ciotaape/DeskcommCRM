-- manifest: **Roteiros no Typebot: uma sessão por conversa que o robô abriu.**
-- O CRM continua sendo a ponte com o WhatsApp; o Typebot decide o texto. A linha
-- guarda o id da sessão do Typebot e os relógios que o vigia lê: quando o roteiro
-- falou por último (`aguardando_desde`) e quando a pessoa respondeu
-- (`respondeu_em`). Resposta mais nova que a fala do roteiro e parada há minutos
-- = lead sem retorno, e o vigia avisa.
create table if not exists public.typebot_sessoes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  roteiro text not null,
  session_id text,
  status text not null default 'ativa' check (status in ('ativa', 'pausada', 'encerrada')),
  motivo text,
  aguardando_desde timestamptz,
  respondeu_em timestamptz,
  lembretes integer not null default 0,
  alertado_em timestamptz,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create unique index if not exists typebot_sessoes_uma_ativa_por_conversa
  on public.typebot_sessoes (conversation_id) where status = 'ativa';
create index if not exists typebot_sessoes_vigia
  on public.typebot_sessoes (organization_id, status, aguardando_desde);
alter table public.typebot_sessoes enable row level security;
drop policy if exists tenant_isolation_typebot_sessoes_select on public.typebot_sessoes;
create policy tenant_isolation_typebot_sessoes_select on public.typebot_sessoes
  for select to authenticated using (organization_id in (select public.fn_user_org_ids()));
revoke insert, update, delete, truncate on public.typebot_sessoes from anon, authenticated;
