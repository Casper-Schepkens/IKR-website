import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { fakeSupabase } from '../../../../test/fake-supabase'

const db = vi.hoisted(() => ({ current: null as ReturnType<typeof import('../../../../test/fake-supabase').fakeSupabase> | null }))
vi.mock('../supabase/server', () => ({ createServiceSupabase: () => db.current }))
vi.mock('./style-profile', () => ({ styleInstructions: async () => '', saveProfile: vi.fn(), styleKeyFor: () => 'casper' }))
const notify = vi.hoisted(() => ({ notifyGrok: vi.fn() }))
vi.mock('./notify', () => notify)
vi.mock('next/server', () => ({ after: () => { throw new Error('geen request') } }))
vi.mock('../google', () => ({ isGoogleConfigured: () => false, listConnections: async () => [], createAllDayEvent: vi.fn(), deleteEvent: vi.fn() }))
const prod = vi.hoisted(() => ({ repo: null as unknown }))
vi.mock('../production/repo', async (importOriginal) => ({ ...(await importOriginal<object>()), supabaseProduction: () => prod.repo }))
vi.mock('../team/invites', () => ({ inviteAddresses: async () => ({ casper: 'c@x', cedric: 'ce@x', milan: 'm@x' }) }))

import { memoryProduction } from '../production/repo'
import { addShootDay, getClientProduction, listChanges, startProduction, updateStep } from '../production/service'
import { BRIEF_NOTE, briefingNote, briefingRef, briefingStatuses, briefingTitle, driveFileId } from '../production/briefing-core'
import { loadBriefingStatuses, queueBriefing } from './briefing'
import { completeJob, instructionsFor, openJobs } from './jobs'
import { aiEngine } from './engine'
import { HANDLERS } from './handlers'
import { BRIEFING_PROMPT } from './tasks/briefing'

const tempus = { id: 'c-tempus', name: 'Tempus', freelancer: 'Jens', content_goal: 'Sollicitanten aantrekken', niche: 'Uitzendkantoor', audience: '18-30 jaar', available: 'Kantoor in Gent', drive_folder_id: 'FOLDER_TEMPUS_123' }
const IDEA = 'https://docs.google.com/document/d/IDEA_DOC_ID_123/edit'
const DOC = 'https://docs.google.com/document/d/BRIEF_DOC_ID_456/edit'
const BY = 'cedric@iknowright.be'
let repo: ReturnType<typeof memoryProduction>

beforeEach(() => {
  ;(globalThis as { __ikrProdStore?: unknown }).__ikrProdStore = undefined
  repo = memoryProduction()
  prod.repo = repo
  db.current = fakeSupabase({ ai_jobs: [], bot_actions: [] }, { defaults: { ai_jobs: { status: 'pending', output: null, error: null } }, unique: { ai_jobs: [['type', 'ref']] } })
  process.env.IKR_AI_ENGINE = 'grokbot'
  process.env.GROK_WEBHOOK_URL = 'https://grok.example/hook'
  process.env.GROK_WEBHOOK_SECRET = 'geheim'
  notify.notifyGrok.mockReset().mockResolvedValue(true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

async function setup({ idea = true, date = '2026-12-24' as string | null } = {}) {
  await startProduction(repo, tempus, '2026-09-01', 'test')
  await addShootDay(repo, tempus, date, date ? '09:30' : null, 'test')
  if (idea) await updateStep(repo, tempus, 'ideeen_uitwerken', { link: IDEA, note: 'Klaar voor Cédric' }, { cycleNo: 1, by: 'test' })
  await updateStep(repo, tempus, 'greenlight', { note: 'Klant vraagt kostuums' }, { cycleNo: 1, by: 'test' })
}
const make = () => queueBriefing(repo, tempus, 1, { by: BY, freelancers: ['Jens', 'Lotte'] })

describe('pure logica', () => {
  it('titel met dag en datum, versie vanaf poging 2', () => {
    expect(briefingTitle('Tempus', 3, '2026-12-24')).toBe('Briefing Tempus – draaidag 3 (donderdag 24-12-2026)')
    expect(briefingTitle('Tempus', 3, '2026-12-24', 2)).toBe('Briefing Tempus – draaidag 3 (donderdag 24-12-2026) (versie 2)')
  })
  it('Drive-id uit een link', () => {
    expect(driveFileId(IDEA)).toBe('IDEA_DOC_ID_123')
    expect(driveFileId('https://drive.google.com/open?id=ABCDEFGHIJK')).toBe('ABCDEFGHIJK')
    expect(driveFileId('https://example.com')).toBeNull()
  })
  it('notitie: vorige Grok-notitie vervangen, notitie van het team blijft', () => {
    const first = briefingNote('Locatie: kantoor', 'Einduur ontbreekt')
    expect(first).toBe(`Locatie: kantoor\n${BRIEF_NOTE} (nalezen en zelf doorsturen): Einduur ontbreekt`)
    expect(briefingNote(first, null)).toBe(`Locatie: kantoor\n${BRIEF_NOTE} (nalezen en zelf doorsturen)`)
  })
  it('status: open poging gaat voor, anders de laatste; weggeklikt telt niet', () => {
    const j = (n: number, status: string, at: string, output: Record<string, unknown> | null = null) => ({ id: `j${n}`, ref: briefingRef('c', 1, n), status, output, error: status === 'error' ? 'stuk' : null, created_at: at })
    expect(briefingStatuses([j(1, 'done', '2026-12-01', { link: DOC }), j(2, 'pending', '2026-12-02')])).toEqual({ 'c:1': { state: 'busy', job_id: 'j2' } })
    expect(briefingStatuses([j(1, 'done', '2026-12-01', { link: DOC }), j(2, 'dismissed', '2026-12-02')])).toEqual({ 'c:1': { state: 'done', job_id: 'j1', link: DOC, opmerking: null } })
    expect(briefingStatuses([j(1, 'done', '2026-12-01', { link: DOC }), j(2, 'error', '2026-12-02')])).toEqual({ 'c:1': { state: 'error', job_id: 'j2', error: 'stuk' } })
  })
})

describe('knop "Maak briefing": AI-taak briefing', () => {
  it('maakt één taak met volledige opdracht en stuurt de bestaande webhook', async () => {
    await setup()
    const res = await make()
    expect(res.nieuw).toBe(true)
    const jobs = db.current!.tables.ai_jobs
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ type: 'briefing', ref: briefingRef(tempus.id, 1, 1), status: 'pending', created_by: BY })
    expect(jobs[0].input).toMatchObject({
      klant: { naam: 'Tempus' },
      draaidag: { nr: 1, datum: '2026-12-24', uur: '09:30' },
      titel: 'Briefing Tempus – draaidag 1 (donderdag 24-12-2026)',
      ideeendoc: { link: IDEA, file_id: 'IDEA_DOC_ID_123', notitie: 'Klaar voor Cédric' },
      fiche: { doel: 'Sollicitanten aantrekken', beschikbaar: 'Kantoor in Gent' },
      freelancers: ['Jens', 'Lotte'],
      drive_map: { id: 'FOLDER_TEMPUS_123' },
      template: { id: '1DBre2RrDKubKagQDmkpgkFj9xjqoB_JW2-F_w4LC_Is' },
      stap: { sleutel: 'briefing', draaidag: 1 },
    })
    await vi.waitFor(() => expect(notify.notifyGrok).toHaveBeenCalledWith([jobs[0].id]))
  })

  it('ai_taken_open geeft type, instructies (de prompt), opdracht en resultaat_vorm', async () => {
    await setup()
    await make()
    const [job] = await openJobs()
    expect(job.type).toBe('briefing')
    const h = HANDLERS[job.type]
    expect(await instructionsFor(job)).toContain(BRIEFING_PROMPT)
    const opdracht = h.prompt(job.input)
    for (const t of ['Klant: Tempus', 'Draaidag: 1, op 2026-12-24 09:30', IDEA, 'IDEA_DOC_ID_123', 'Jens, Lotte', 'Kantoor in Gent', 'Klant vraagt kostuums', 'FOLDER_TEMPUS_123', '1DBre2RrDKubKagQDmkpgkFj9xjqoB_JW2-F_w4LC_Is'])
      expect(opdracht).toContain(t)
    expect(Object.keys((z.toJSONSchema(h.schema) as { properties: object }).properties)).toEqual(['doc_id', 'link', 'opmerking'])
  })

  it('zonder link naar het ideeëndoc staat dat expliciet in de opdracht', async () => {
    await setup({ idea: false })
    await make()
    const [job] = await openJobs()
    expect(HANDLERS.briefing.prompt(job.input)).toMatch(/GEEN LINK.*Zoek het ideeëndoc zelf in de Drive-map/)
  })

  it('geen tweede taak zolang er een open is; daarna een nieuwe poging met versie in de titel', async () => {
    await setup()
    const first = await make()
    const again = await make()
    expect(again).toEqual({ job_id: first.job_id, nieuw: false })
    expect(db.current!.tables.ai_jobs).toHaveLength(1)
    await completeJob(first.job_id, { doc_id: 'BRIEF_DOC_ID_456', link: DOC }, 'grokbot')
    const second = await make()
    expect(second.nieuw).toBe(true)
    const jobs = db.current!.tables.ai_jobs
    expect(jobs.map((j) => j.ref)).toEqual([briefingRef(tempus.id, 1, 1), briefingRef(tempus.id, 1, 2)])
    expect((jobs[1].input as { titel: string }).titel).toContain('(versie 2)')
    expect(await loadBriefingStatuses()).toEqual({ [`${tempus.id}:1`]: { state: 'busy', job_id: second.job_id } })
  })

  it('weigert zonder draaidagdatum', async () => {
    await setup({ date: null })
    await expect(make()).rejects.toThrow(/geen datum/)
    expect(db.current!.tables.ai_jobs).toHaveLength(0)
  })

  it('resultaat: link en opmerking bij de stap briefing van die draaidag, niet afgevinkt, gelogd', async () => {
    await setup()
    await updateStep(repo, tempus, 'briefing', { note: 'Locatie: kantoor' }, { cycleNo: 1, by: 'test' })
    const { job_id } = await make()
    const before = await getClientProduction(repo, tempus)
    await completeJob(job_id, { doc_id: 'BRIEF_DOC_ID_456', link: DOC, opmerking: 'Einduur ontbreekt' }, 'grokbot')

    const cp = await getClientProduction(repo, tempus)
    const step = cp.cycleSteps[0].steps.find((s) => s.key === 'briefing')!
    expect(step).toMatchObject({ link: DOC, done: false, note: `Locatie: kantoor\n${BRIEF_NOTE} (nalezen en zelf doorsturen): Einduur ontbreekt` })
    const strip = (c: typeof cp) => c.cycleSteps.map((x) => x.steps.filter((s) => s.key !== 'briefing').map((s) => [s.key, s.link, s.note, s.done]))
    expect(strip(cp)).toEqual(strip(before))
    expect((await listChanges(repo, { clientId: tempus.id, limit: 1 }))[0]).toMatchObject({ by: 'grokbot', summary: expect.stringContaining('Briefing in de groep') })
    expect(await loadBriefingStatuses()).toEqual({ [`${tempus.id}:1`]: { state: 'done', job_id, link: DOC, opmerking: 'Einduur ontbreekt' } })
  })

  it('ai_taak_klaarzetten valideert de resultaat_vorm', async () => {
    await setup()
    const { job_id } = await make()
    await expect(completeJob(job_id, { doc_id: 'BRIEF_DOC_ID_456', link: 'https://example.com/x' }, 'grokbot')).rejects.toThrow(/vorm/)
    await expect(completeJob(job_id, { link: DOC }, 'grokbot')).rejects.toThrow(/vorm/)
    expect(db.current!.tables.ai_jobs[0].status).toBe('pending')
  })

  it('Grok Bot onbereikbaar: de taak krijgt een fout (knop toont "Opnieuw maken")', async () => {
    notify.notifyGrok.mockResolvedValue('webhook 500')
    await setup()
    await make()
    await vi.waitFor(() => expect(db.current!.tables.ai_jobs[0].status).toBe('error'))
    expect(Object.values(await loadBriefingStatuses())[0]).toMatchObject({ state: 'error' })
  })

  it('briefing loopt altijd via Grok Bot, ook met engine api', () => {
    process.env.IKR_AI_ENGINE = 'api'
    expect(aiEngine('briefing')).toBe('grokbot')
  })
})
