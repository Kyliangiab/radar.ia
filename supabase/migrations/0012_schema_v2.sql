-- ═══════════════════════════════════════════════════════════════════════════
-- 0012 · SCHÉMA v2 (ADR-0004) — refonte en UNE passe.
--
-- Remplace le schéma mono-user J0 par le moteur SaaS : workspaces + taxonomie
-- sectorielle + REGISTRE DE SOURCES UNIFIÉ + stories. La clé du fix #8 :
-- `article_sources` (n:n, FK uuid) devient la SEULE voie article→source ;
-- la colonne texte `articles.source` DISPARAÎT (plus de matching par nom).
--
-- ⚠️ DESTRUCTIF : droppe les tables v1. Conçu pour `supabase db reset` (local)
--    puis `db push` (prod) SUIVI d'une ré-ingestion complète (corpus
--    régénérable, embeddings reconstruits, zéro user réel — ADR-0004).
--
-- Transactionnalité : tout ce fichier est du DDL ordinaire, exécuté dans la
-- transaction de migration Supabase (atomique : si ça casse, la prod reste en
-- v1). L'index HNSW est créé en DERNIER, sur une table `article_embeddings`
-- VIDE (l'ingestion est postérieure) → build instantané, aucun verrou, pas
-- besoin de CONCURRENTLY. (Un futur rebuild SUR DONNÉES devrait, lui, utiliser
-- CREATE INDEX CONCURRENTLY hors transaction — pas le cas ici.)
-- ═══════════════════════════════════════════════════════════════════════════

create extension if not exists vector;      -- déjà là (0001), défensif

-- ── DROP v1 (ordre indifférent grâce à CASCADE ; on rebuild tout ensuite) ────
drop function if exists match_articles(vector, int, text, float);
drop table if exists article_reads       cascade;
drop table if exists saved               cascade;
drop table if exists user_source_prefs   cascade;
drop table if exists user_sources        cascade;
drop table if exists daily_topic_volume  cascade;
drop table if exists article_embeddings  cascade;
drop table if exists articles            cascade;
drop table if exists sources             cascade;

-- ══ TENANCY ═════════════════════════════════════════════════════════════════
create table workspaces (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  slug       text not null unique,
  kind       text not null default 'personal',  -- school|class|company|personal
  plan       text not null default 'free',       -- free|pro|school
  created_at timestamptz not null default now()
);

create table memberships (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  role         text not null default 'member',   -- owner|teacher|member
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

-- ══ TAXONOMIE PAR SECTEUR (remplace category tech|biz|data|ux global) ═══════
create table sectors (
  id          text primary key,                  -- 'tech','biz','data','ux'…
  name        text not null,
  description text
);

create table sector_topics (
  id        uuid primary key default gen_random_uuid(),
  sector_id text not null references sectors(id) on delete cascade,
  key       text not null,
  label     text not null,
  unique (sector_id, key)
);

-- ══ SOURCES — REGISTRE UNIFIÉ (curatées ET perso) ══════════════════════════
-- Absorbe les ex-tables `sources` (curatées) + `user_sources` (perso) +
-- `user_source_prefs` (pause : passe au niveau workspace, cf. workspace_sources).
create table sources (
  id                 uuid primary key default gen_random_uuid(),
  kind               text not null,   -- rss|hn|devto|youtube|reddit|github|scrape|email|producthunt|newsapi
  name               text not null,
  url                text,
  homepage           text,
  sector_id          text references sectors(id),
  owner_workspace_id uuid references workspaces(id) on delete cascade,  -- NULL = source publique curatée
  status             text not null default 'active',  -- active|error|paused
  last_fetch_at      timestamptz,
  last_fetch_count   int,             -- articles récents renvoyés à la dernière collecte (NULL = jamais collectée)
  last_error         text,            -- NULL si la dernière collecte a réussi
  error_count        int  not null default 0,
  created_at         timestamptz not null default now()
);
-- Unicité (workspace, url) : une même URL n'est ajoutée qu'une fois par
-- workspace (curatées = owner NULL → clé ('', url)).
create unique index sources_owner_url_idx
  on sources (coalesce(owner_workspace_id::text, ''), url);

-- Packs curatés : quelles sources composent un secteur « prêt à l'emploi ».
create table sector_pack_sources (
  sector_id text not null references sectors(id) on delete cascade,
  source_id uuid not null references sources(id) on delete cascade,
  primary key (sector_id, source_id)
);

-- Abonnement/pause d'une source AU NIVEAU WORKSPACE (remplace user_source_prefs).
-- « Retirer une source » = supprimer la ligne ; « mettre en pause » = paused=true.
create table workspace_sources (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  source_id    uuid not null references sources(id) on delete cascade,
  added_by     uuid references auth.users(id),
  paused       boolean not null default false,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, source_id)
);

-- ══ CORPUS (partagé, non scoppé par RLS — scope par workspace dans l'API) ═══
create table stories (
  id            uuid primary key default gen_random_uuid(),
  sector_id     text references sectors(id),
  topic_id      uuid references sector_topics(id),
  title         text,
  centroid      vector(768),
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  article_count int not null default 1,
  source_count  int not null default 1,          -- ⟵ remplace `heat` (signal de pertinence)
  entities      text[] not null default '{}',
  synthesis     text,
  key_points    jsonb,
  divergences   jsonb,   -- [{point, versions:[{source, claim}]}]
  angles        jsonb,   -- [{source, angle}]
  synth_at      timestamptz,
  synth_count   int not null default 0
);
create index stories_sector_seen_idx on stories (sector_id, last_seen_at desc);

create table articles (
  id             uuid primary key default gen_random_uuid(),
  url            text not null,                  -- URL brute
  url_canonical  text not null unique,           -- ⟵ LA clé de dédoublonnage (T4)
  title          text not null,
  author         text,
  published_at   timestamptz not null default now(),
  snippet        text,
  image          text,
  lang           text,
  -- Signal de pertinence SECONDAIRE, conservé du v1 (HN/Dev.to les fournissent).
  -- Tant que le clustering est OFF (foundation-first), toutes les stories sont à
  -- source_count=1 : ces upvotes donnent le seul signal du tri « Pour toi » en
  -- attendant la calibration. Quand source_count prendra le relais, ils restent
  -- un signal d'appoint. Nullable (une source sans votes → RSS = null).
  points         int,
  comments       int,
  tags           text[],
  sector_id      text references sectors(id),
  topic_id       uuid references sector_topics(id),
  summary        text,
  key_points     jsonb,
  pullquote      text,
  why_it_matters text,
  entities       text[] not null default '{}',   -- requis pour le clustering (ADR-0003)
  enrich_status  text not null default 'pending',-- pending|ok|failed (ADR-0005)
  enrich_attempts int not null default 0,
  story_id       uuid references stories(id),
  enriched_at    timestamptz,
  created_at     timestamptz not null default now(),
  fetched_at     timestamptz not null default now()
  -- NB : AUCUNE colonne `source` ici. Le lien article→source passe
  --      EXCLUSIVEMENT par `article_sources` ci-dessous (fin du matching par nom).
);
create index articles_story_idx     on articles (story_id);
create index articles_published_idx on articles (published_at desc);
create index articles_sector_idx    on articles (sector_id);
create index articles_status_idx    on articles (enrich_status);

-- ⟵ LA table qui remplace `articles.source` (n:n : un article peut être servi
--    par plusieurs sources — nécessaire pour source_count des stories).
create table article_sources (
  article_id uuid not null references articles(id) on delete cascade,
  source_id  uuid not null references sources(id)  on delete cascade,
  primary key (article_id, source_id)
);
create index article_sources_source_idx on article_sources (source_id);

create table article_embeddings (
  article_id uuid primary key references articles(id) on delete cascade,
  embedding  vector(768) not null
);

-- ══ ENGAGEMENT (niveau STORY) — cibles du harnais de préservation D2 ════════
-- Créées MÊME vides : le harnais de migration favoris/lu (futurs vrais users)
-- réinsère ici, par story_id résolu depuis url_canonical.
create table story_reads (
  user_id      uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  story_id     uuid not null references stories(id) on delete cascade,
  read_at      timestamptz not null default now(),
  primary key (user_id, story_id)
);
create index story_reads_user_idx on story_reads (user_id, read_at desc);

create table saved (
  user_id      uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  story_id     uuid not null references stories(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, story_id)
);
create index saved_user_idx on saved (user_id, created_at desc);

-- ══ QUIZ (structure posée, alimentée en J2) ════════════════════════════════
create table story_questions (
  id           uuid primary key default gen_random_uuid(),
  story_id     uuid not null references stories(id) on delete cascade,
  question     text not null,
  choices      jsonb not null,          -- ["A","B","C","D"]
  answer_index int not null,
  difficulty   text not null default 'normal',
  generated_at timestamptz not null default now()
);
create table quiz_attempts (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  started_at   timestamptz not null default now(),
  completed_at timestamptz,
  score int, total int
);
create table quiz_answers (
  attempt_id   uuid not null references quiz_attempts(id) on delete cascade,
  question_id  uuid not null references story_questions(id) on delete cascade,
  chosen_index int not null,
  correct      boolean not null,
  primary key (attempt_id, question_id)
);

-- ══ OBSERVABILITÉ ══════════════════════════════════════════════════════════
create table ingest_runs (
  id                 uuid primary key default gen_random_uuid(),
  started_at         timestamptz not null default now(),
  ended_at           timestamptz,
  status             text not null default 'running',  -- running|ok|failed
  sources_ok int, sources_failed int,
  articles_collected int, articles_new int,
  enriched_ok int, enriched_pending int, enriched_failed int,
  rate_limit_429     int,
  stories_new int, stories_merged int,
  llm_tokens_in bigint, llm_tokens_out bigint,
  error              text
);

-- PK (day, sector_id) : en foundation le snapshot est par SECTEUR (topic_id
-- nullable, non renseigné). Postgres force NOT NULL sur les colonnes de PK →
-- topic_id ne peut PAS être dans la PK tant qu'il est optionnel. Quand la
-- granularité par topic arrivera, passer à un index unique (day, sector_id,
-- coalesce(topic_id, …)).
create table daily_volume (
  day       date not null,
  sector_id text not null references sectors(id),
  topic_id  uuid references sector_topics(id),
  count     int not null default 0,
  primary key (day, sector_id)
);

-- ══ RLS ════════════════════════════════════════════════════════════════════
-- Principe (ADR-0004 / 02-schema-v2 §RLS) : RLS activée PARTOUT. Policies
-- owner UNIQUEMENT sur les tables utilisateur ; le corpus partagé et les
-- tables sources/workspaces n'ont AUCUNE policy → accès via l'API service_role
-- seulement (les lectures client directes migrent vers des routes, Axe B).
alter table workspaces          enable row level security;
alter table memberships         enable row level security;
alter table sectors             enable row level security;
alter table sector_topics       enable row level security;
alter table sources             enable row level security;
alter table sector_pack_sources enable row level security;
alter table workspace_sources   enable row level security;
alter table stories             enable row level security;
alter table articles            enable row level security;
alter table article_sources     enable row level security;
alter table article_embeddings  enable row level security;
alter table story_reads         enable row level security;
alter table saved               enable row level security;
alter table story_questions     enable row level security;
alter table quiz_attempts       enable row level security;
alter table quiz_answers        enable row level security;
alter table ingest_runs         enable row level security;
alter table daily_volume        enable row level security;

-- Tables utilisateur : owner full access. En ÉCRITURE (`with check`), on exige
-- AUSSI que l'utilisateur soit membre du `workspace_id` qu'il écrit : sinon un
-- élève pourrait attribuer ses lectures/tentatives au workspace d'une classe
-- dont il n'est pas membre (pollution du dashboard prof, J2). La sous-requête
-- lit `memberships` avec les droits de l'appelant → grant select + policy
-- « read own » ci-dessous (ses propres rattachements suffisent).
create policy "story_reads: owner"   on story_reads   for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and exists (
    select 1 from memberships m
    where m.workspace_id = story_reads.workspace_id and m.user_id = auth.uid()));
create policy "saved: owner"         on saved         for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and exists (
    select 1 from memberships m
    where m.workspace_id = saved.workspace_id and m.user_id = auth.uid()));
create policy "quiz_attempts: owner" on quiz_attempts for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and exists (
    select 1 from memberships m
    where m.workspace_id = quiz_attempts.workspace_id and m.user_id = auth.uid()));
-- quiz_answers : rattaché à une tentative de l'utilisateur.
create policy "quiz_answers: owner"  on quiz_answers  for all
  using (exists (select 1 from quiz_attempts qa
                 where qa.id = attempt_id and qa.user_id = auth.uid()))
  with check (exists (select 1 from quiz_attempts qa
                 where qa.id = attempt_id and qa.user_id = auth.uid()));
-- memberships : chacun lit SES rattachements (pour résoudre son workspace).
create policy "memberships: read own" on memberships for select
  using (auth.uid() = user_id);

-- ══ RPC recherche sémantique — v2 (uuid, source via jointure, DISTINCT story) ═
-- `filter_sector` remplace `filter_category`. `source` = un nom représentatif
-- via article_sources. DISTINCT ON (story_id) : une story n'apparaît qu'une
-- fois (le sur-échantillonnage match_count×5 se fait côté route, ADR-0003).
-- `filter_source_ids` : périmètre des sources abonnées/non-pausées du workspace
-- (résolu côté route, comme le feed). NULL = pas de filtre. Le masquage d'une
-- source en pause vaut donc PARTOUT (feed ET recherche), par jointure d'ids —
-- jamais par nom (leçon #8).
create function match_articles(
  query_embedding   vector(768),
  match_count       int    default 12,
  filter_sector     text   default null,
  filter_source_ids uuid[] default null,
  match_threshold   float  default 0.0
)
returns table (
  id uuid, story_id uuid, source text, source_count int,
  title text, url text, author text, published_at timestamptz,
  sector_id text, snippet text, image text,
  summary text, why_it_matters text, similarity float
)
language sql stable
as $$
  select * from (
    select distinct on (a.story_id)
      a.id, a.story_id,
      (select s.name from article_sources xs
         join sources s on s.id = xs.source_id
        where xs.article_id = a.id
        order by s.name limit 1)              as source,
      coalesce(st.source_count, 1)            as source_count,
      a.title, a.url, a.author, a.published_at, a.sector_id,
      a.snippet, a.image, a.summary, a.why_it_matters,
      1 - (e.embedding <=> query_embedding)   as similarity
    from article_embeddings e
    join articles a on a.id = e.article_id
    left join stories st on st.id = a.story_id
    where (filter_sector is null or a.sector_id = filter_sector)
      and (filter_source_ids is null or exists (
            select 1 from article_sources xs
            where xs.article_id = a.id and xs.source_id = any(filter_source_ids)))
      -- Gate ADR-0005 aussi en recherche : un article repassé `pending` peut
      -- garder un embedding (ingestion interrompue) → jamais servi sans résumé.
      and a.enrich_status = 'ok'
      and 1 - (e.embedding <=> query_embedding) >= match_threshold
    order by a.story_id, similarity desc
  ) q
  order by q.similarity desc
  limit match_count;
$$;

-- ══ RPC provisionnement du workspace perso — ATOMIQUE et IDEMPOTENTE ═══════
-- Remplace 3 appels JS séparés (workspace → membership → abonnements) qui,
-- en cas d'échec partiel, laissaient un workspace orphelin (slug pris, sans
-- membership) → chaque appel suivant re-tentait l'insert, tombait sur le slug
-- unique et levait : compte bloqué en 500. Ici tout est dans UNE transaction
-- (la fonction), et chaque insert est `on conflict` :
--  · course au 1er login (feed + sources en parallèle) : le 2e insert du
--    workspace attend le verrou de l'index unique `slug`, puis prend la branche
--    `do update` et récupère le MÊME id → aucun des deux appels n'échoue.
--  · abonnement par défaut = toutes les curatées actives (foundation-first).
-- Appelée UNIQUEMENT par les routes serveur (service_role) : execute révoqué
-- pour les autres rôles (cf. GRANTS) — sinon n'importe qui pourrait
-- provisionner un workspace au nom d'un autre uid.
create function ensure_personal_workspace(p_user_id uuid)
returns uuid
language plpgsql
as $$
declare
  ws uuid;
begin
  select m.workspace_id into ws
  from memberships m
  where m.user_id = p_user_id
  order by m.created_at
  limit 1;
  if ws is not null then
    return ws;
  end if;

  insert into workspaces (name, slug, kind)
  values ('Mon espace', 'perso-' || p_user_id::text, 'personal')
  on conflict (slug) do update set slug = excluded.slug  -- no-op : renvoie l'id existant
  returning id into ws;

  insert into memberships (workspace_id, user_id, role)
  values (ws, p_user_id, 'owner')
  on conflict do nothing;

  insert into workspace_sources (workspace_id, source_id, added_by)
  select ws, s.id, p_user_id
  from sources s
  where s.owner_workspace_id is null and s.status = 'active'
  on conflict do nothing;

  return ws;
end;
$$;

-- ══ SEED — 4 secteurs = les 4 domaines J0 (D1 : structure sectorielle, contenu
--    inchangé tant que les packs ne sont pas curés) + sources curatées. ══════
insert into sectors (id, name, description) values
  ('tech', 'Tech',          'Technologie, hardware, ingénierie logicielle'),
  ('biz',  'Business',      'Business de la tech, startups, carrière'),
  ('data', 'Data & IA',     'Données, machine learning, intelligence artificielle'),
  ('ux',   'UX & Design',   'Expérience utilisateur, design, solutions numériques')
on conflict (id) do nothing;

-- Sources curatées (owner_workspace_id NULL). ph/newsapi seedées `paused`
-- (ADR-0006 : CGU non commerciales — présentes mais pas réactivées).
-- CTE : on insère puis on peuple sector_pack_sources depuis leur sector_id.
with ins as (
  insert into sources (kind, name, url, homepage, sector_id, status) values
    -- Pas de collecteur HN (Algolia = item J1) → seed en 'paused' : non collecté,
    -- non compté comme curatée active, jusqu'à la réintégration.
    ('hn',          'Hacker News',       null,                                                              'https://news.ycombinator.com', 'tech', 'paused'),
    ('devto',       'Dev.to',            null,                                                              'https://dev.to',               'tech', 'active'),
    ('rss',         'TechCrunch',        'https://techcrunch.com/feed/',                                    'https://techcrunch.com',       'biz',  'active'),
    ('rss',         'TechCrunch AI',     'https://techcrunch.com/category/artificial-intelligence/feed/',   'https://techcrunch.com',       'data', 'active'),
    ('rss',         'The Verge',         'https://www.theverge.com/rss/index.xml',                          'https://www.theverge.com',     'tech', 'active'),
    ('rss',         'VentureBeat',       'https://venturebeat.com/feed/',                                   'https://venturebeat.com',      'data', 'active'),
    ('rss',         'Smashing Magazine', 'https://www.smashingmagazine.com/feed/',                          'https://www.smashingmagazine.com', 'ux', 'active'),
    ('rss',         'Le Monde Pixels',   'https://www.lemonde.fr/pixels/rss_full.xml',                      'https://www.lemonde.fr',       'tech', 'active'),
    ('rss',         'Le Monde IA',       'https://www.lemonde.fr/intelligence-artificielle/rss_full.xml',   'https://www.lemonde.fr',       'data', 'active'),
    ('producthunt', 'Product Hunt',      null,                                                              'https://www.producthunt.com',  'tech', 'paused'),
    ('newsapi',     'NewsAPI',           null,                                                              'https://newsapi.org',          'tech', 'paused')
  returning id, sector_id, status
)
insert into sector_pack_sources (sector_id, source_id)
select sector_id, id from ins
where sector_id is not null and status = 'active';

-- ══ INDEX HNSW — EN DERNIER, sur table VIDE (build instantané, transactionnel).
-- (Rebuild futur SUR DONNÉES → CREATE INDEX CONCURRENTLY hors transaction.)
create index article_embeddings_idx
  on article_embeddings using hnsw (embedding vector_cosine_ops);

-- ══ GRANTS (least-privilege, T9 / ADR-0004) ════════════════════════════════
-- Le corpus et les tables sensibles ne sont accessibles QUE par service_role
-- (routes API serveur, bypasse RLS). Le client browser (authenticated) ne
-- touche EN DIRECT que l'engagement (saved, story_reads), borné par RLS owner.
-- anon (non connecté) : AUCUNE table publique. `on all tables` couvre bien
-- toutes les tables ci-dessus (elles existent, même transaction).
--
-- ⚠️ Supabase accorde PAR DÉFAUT `all` à anon/authenticated sur toute nouvelle
-- table de `public` (default privileges du rôle postgres). Les `grant` ciblés
-- ci-dessous ne restreignent donc RIEN sans un `revoke` préalable : on part
-- de zéro, puis on rouvre le strict nécessaire. La RLS reste la 2e barrière.
revoke all on all tables in schema public from anon, authenticated;
-- Et pour les FUTURES migrations : plus d'exposition implicite des nouvelles
-- tables (chaque migration devra grant explicitement ce qu'elle ouvre).
alter default privileges in schema public revoke all on tables from anon, authenticated;

grant usage on schema public to anon, authenticated, service_role;

-- service_role = rôle des routes serveur : accès plein (RLS bypassée).
grant all on all tables    in schema public to service_role;
grant all on all functions in schema public to service_role;

-- authenticated : STRICTEMENT l'engagement écrit en direct (lib/saved.ts,
-- lib/reads.ts), sous policies RLS owner + membership. Rien d'autre.
grant select, insert, delete on public.saved       to authenticated; -- select · enregistrer · retirer
grant select, insert, update on public.story_reads to authenticated; -- select · upsert (insert|update)
-- Lecture de SES memberships (policy « read own ») : requise par le `with check`
-- des policies ci-dessus, évalué avec les droits de l'appelant.
grant select on public.memberships to authenticated;
-- (Quiz : quiz_attempts / quiz_answers ne sont PAS ouverts. En J2, le score
--  devra être calculé côté serveur — un insert client direct permettrait de
--  forger `score`.)
-- anon : aucun grant de table sur `public` (l'app exige une session).

-- Fonctions : EXECUTE est accordé à PUBLIC par défaut en Postgres → on le
-- retire sur nos RPC (service_role uniquement, via les routes serveur).
-- (On ne touche PAS aux fonctions de l'extension vector : ses fonctions de type
--  doivent rester exécutables par tous.)
revoke execute on function match_articles(vector, int, text, uuid[], float) from public, anon, authenticated;
revoke execute on function ensure_personal_workspace(uuid)                  from public, anon, authenticated;
grant  execute on function match_articles(vector, int, text, uuid[], float) to service_role;
grant  execute on function ensure_personal_workspace(uuid)                  to service_role;

-- Recharge le cache de schéma PostgREST. No-op en local (db reset redémarre le
-- stack) ; assurance en PROD (db push ne redémarre pas l'API → sans ça, un cache
-- périmé peut ignorer les nouvelles tables/grants).
notify pgrst, 'reload schema';
