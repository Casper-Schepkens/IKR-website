-- Knop "Maak briefing" in Productie: nieuw AI-taaktype `briefing`. Grok Bot maakt de briefing als
-- Google Doc in Klanten/{klant}/briefings en het dashboard zet de link bij de stap "briefing" van die
-- draaidag (niet afgevinkt: Cédric leest na en stuurt zelf door).
-- Eén open taak per draaidag: ref = 'briefing:<client_id>:<nr>:<poging>' met de bestaande unieke
-- index ai_jobs_ref_key (type, ref); "Opnieuw maken" is een nieuwe poging (nieuwe ref).
alter table public.ai_jobs drop constraint if exists ai_jobs_type_check;
alter table public.ai_jobs add constraint ai_jobs_type_check
  check (type in ('inbox_reply', 'na_verzending', 'call_verwerken', 'mail_rewrite', 'chat', 'werkplek', 'contract_afleiden', 'weekly_sops', 'style_profile', 'ideeendoc', 'briefing'));
