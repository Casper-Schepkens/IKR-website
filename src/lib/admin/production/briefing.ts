import 'server-only'
import type { Client } from '../clients/types'
import type { BriefingInput } from '../ai/tasks/schemas'
import { BRIEF_IDEA_STEP, driveFileId, BRIEF_STEP, BRIEF_TEMPLATE_ID, BRIEF_TEMPLATE_LINK, briefingNote, briefingTitle } from './briefing-core'
import { folderLink } from './ideeendoc'
import { defsFor, getClientProduction, loadData, updateStep, type ProductionRepo } from './service'

/**
 * De opdracht voor Grok Bot bij "Maak briefing": klant, draaidag (datum en uur), de link naar Milans
 * ideeëndoc (stap ideeen_uitwerken van die draaidag), de klantfiche, de freelancer(s) en de notities
 * van de stappen van die draaidag. Gooit een fout als de draaidag niet bestaat of geen datum heeft.
 */
export async function briefingInput(
  repo: ProductionRepo,
  client: Pick<Client, 'id' | 'name' | 'freelancer'> & Partial<Client>,
  cycleNo: number,
  opts: { attempt: number; freelancers: string[] },
): Promise<BriefingInput> {
  const d = await loadData(repo)
  const { defs } = defsFor(d, client.id)
  if (!defs.some((x) => x.key === BRIEF_STEP && x.phase === 'draaidag')) throw new Error(`${client.name} heeft geen stap "${BRIEF_STEP}" in de workflow.`)
  const cycle = d.cycles.find((c) => c.client_id === client.id && c.no === cycleNo)
  if (!cycle) throw new Error(`Draaidag ${cycleNo} van ${client.name} bestaat nog niet.`)
  if (!cycle.shoot_on) throw new Error(`Draaidag ${cycleNo} heeft nog geen datum: plan eerst de draaidag.`)
  const title = new Map(defs.map((x) => [x.key, x.title]))
  const position = new Map(defs.map((x) => [x.key, x.position]))
  const states = d.states.filter((s) => s.cycle_id === cycle.id)
  const idea = states.find((s) => s.step === BRIEF_IDEA_STEP)
  const production = d.productions.find((p) => p.client_id === client.id)
  // Freelancer op de klant + gekoppelde freelancers, zonder dubbels.
  const freelancers = [...new Set([client.freelancer, ...opts.freelancers].map((x) => x?.trim()).filter((x): x is string => Boolean(x)))]
  return {
    klant: { id: client.id, naam: client.name },
    draaidag: { nr: cycle.no, datum: cycle.shoot_on, uur: cycle.shoot_time ?? null },
    titel: briefingTitle(client.name, cycle.no, cycle.shoot_on, opts.attempt),
    poging: opts.attempt,
    ideeendoc: { link: idea?.link ?? null, file_id: driveFileId(idea?.link), notitie: idea?.note ?? null },
    fiche: { doel: client.content_goal ?? null, niche: client.niche ?? null, doelgroep: client.audience ?? null, beschikbaar: client.available ?? null },
    freelancers,
    productie_notitie: production?.note ?? null,
    notities: states
      .filter((s) => s.note || s.link)
      .sort((a, b) => (position.get(a.step) ?? 0) - (position.get(b.step) ?? 0))
      .map((s) => ({ stap: s.step, titel: title.get(s.step) ?? s.step, notitie: s.note, link: s.link })),
    drive_map: client.drive_folder_id ? { id: client.drive_folder_id, link: folderLink(client.drive_folder_id) } : null,
    template: { id: BRIEF_TEMPLATE_ID, link: BRIEF_TEMPLATE_LINK },
    stap: { sleutel: BRIEF_STEP, draaidag: cycle.no, huidige_link: states.find((s) => s.step === BRIEF_STEP)?.link ?? null },
  }
}

/**
 * Resultaat van Grok Bot verwerken: de link op de stap "briefing" van die draaidag en de opmerking als
 * notitie (een vorige Grok-notitie vervangen, notities van het team blijven). De stap wordt NIET
 * afgevinkt: Cédric leest na en stuurt zelf door. updateStep logt de wijziging in het wijzigingslog.
 * Verstuurt niets.
 */
export async function applyBriefing(repo: ProductionRepo, input: BriefingInput, output: { link: string; opmerking?: string | null }) {
  const client = { id: input.klant.id, name: input.klant.naam }
  const cp = await getClientProduction(repo, client)
  const current = cp.cycleSteps.find((x) => x.cycle.no === input.stap.draaidag)?.steps.find((s) => s.key === BRIEF_STEP)
  await updateStep(repo, client, BRIEF_STEP, { link: output.link, note: briefingNote(current?.note, output.opmerking) }, { cycleNo: input.stap.draaidag, by: 'grokbot' })
}
