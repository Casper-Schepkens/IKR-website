import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// bot_actions: vang de logregels op in plaats van naar Supabase te schrijven.
const logs: { tool: string; ok: boolean; error: string | null }[] = []
vi.mock('../supabase/server', () => ({
  createServiceSupabase: () => ({
    from: () => ({ insert: async (row: { tool: string; ok: boolean; error: string | null }) => (logs.push(row), { error: null }) }),
  }),
  createServerSupabase: vi.fn(),
}))
// Gmail: elke verzendpoging zou hier zichtbaar worden. De tests eisen dat dit nooit gebeurt.
const gmail = vi.hoisted(() => ({ sendMail: vi.fn(), sendReply: vi.fn(), getThread: vi.fn(), recentThreads: vi.fn(), threadsWith: vi.fn() }))
vi.mock('../gmail', () => gmail)

import { buildMcpServer } from './server'
import { memoryLeads } from '../sales/repo'
import { memoryWeekly } from '../weekly/repo'
import { memoryClients } from '../clients/repo'
import { memoryFreelancers } from '../freelancers/repo'
import { memorySops } from '../sops/repo'
import { memoryProduction } from '../production/repo'
import { memoryCalls } from '../calls/repo'
import { memoryDrafts, type MailDraft } from '../sales/drafts'
import { memoryChat, type ChatMessage } from '../chat/repo'
import type { AdminSession } from '../session'

let store: MailDraft[]
let chatStore: ChatMessage[]
let session: AdminSession
let client: Client
let leadId: string

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
  const text = res.content[0]?.text ?? ''
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { isError: Boolean(res.isError), text, json: json as Record<string, unknown> | null }
}

beforeEach(async () => {
  logs.length = 0
  vi.clearAllMocks()
  ;(globalThis as { __ikrLeads?: unknown }).__ikrLeads = []
  ;(globalThis as { __ikrProdStore?: unknown }).__ikrProdStore = undefined
  ;(globalThis as { __ikrClients?: unknown }).__ikrClients = []
  ;(globalThis as { __ikrFreelancers?: unknown }).__ikrFreelancers = []
  ;(globalThis as { __ikrWeekly?: unknown }).__ikrWeekly = undefined
  ;(globalThis as { __ikrWhatsapp?: unknown }).__ikrWhatsapp = undefined
  store = []
  chatStore = []
  session = {
    user: { id: 'grokbot', email: 'casper@iknowright.be', name: 'Grokbot' },
    mode: 'demo',
    leads: memoryLeads(),
    weekly: memoryWeekly(),
    clients: memoryClients(),
    freelancers: memoryFreelancers(),
    sops: memorySops(),
    production: memoryProduction(),
    calls: memoryCalls(),
    drafts: memoryDrafts(store),
    chat: memoryChat(chatStore),
  }
  leadId = (await session.leads.create({ name: 'Jan Peeters', company: 'Bakkerij Peeters', email: 'jan@peeters.be', phone: null, source: 'cold_mail' })).id
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildMcpServer(session).connect(a)
  client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(b)
})

describe('mailconcepten via MCP', () => {
  it('biedt de drie concept-tools aan en geen enkele tool die verstuurt', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['mail_concept_aanmaken', 'mail_concept_bijwerken', 'mail_concept_verwijderen']))
    expect(names.filter((n) => /versturen|verzenden|send/i.test(n))).toEqual([])
  })

  it('mail_concept_aanmaken bewaart een concept, geeft het id terug en verstuurt niets', async () => {
    const r = await call('mail_concept_aanmaken', {
      lead_id: leadId,
      to: 'Jan@Peeters.be',
      cc: ['collega@peeters.be'],
      subject: 'Even kennismaken',
      body: '<p>Hey Jan</p>',
    })
    expect(r.isError).toBe(false)
    expect(r.json?.concept_id).toEqual(store[0].id)
    expect(store).toHaveLength(1)
    expect(store[0]).toMatchObject({
      status: 'concept',
      to_email: 'jan@peeters.be',
      cc: ['collega@peeters.be'],
      from_email: 'casper@iknowright.be',
      is_html: true,
      created_by: 'grokbot',
    })
    expect(gmail.sendMail).not.toHaveBeenCalled()
    expect(gmail.sendReply).not.toHaveBeenCalled()
    expect(logs).toEqual([expect.objectContaining({ tool: 'mail_concept_aanmaken', ok: true })])
  })

  it('bewaart de context die de bot meegeeft en laat die aanpassen', async () => {
    const r = await call('mail_concept_aanmaken', {
      lead_id: leadId,
      to: 'jan@peeters.be',
      subject: 'Opvolging',
      body: 'Hey Jan',
      context: 'Jan had in oktober interesse maar wou wachten tot na de feestdagen.',
    })
    expect(r.isError).toBe(false)
    expect(r.json?.context).toBe('Jan had in oktober interesse maar wou wachten tot na de feestdagen.')
    await call('mail_concept_bijwerken', { concept_id: r.json!.concept_id, context: 'Nieuwe context' })
    expect(store[0].context).toBe('Nieuwe context')
    expect((await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'x', body: 'x', context: 'a'.repeat(4001) })).isError).toBe(true)
  })

  it('verstuurt concepten altijd vanaf casper@ (contact@ kan niet meer)', async () => {
    const r = await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'Hoi', body: 'Gewone tekst', van: 'contact@iknowright.be', formaat: 'text', thread_id: '18c2f1a9b0d3e4f5', in_reply_to: '<abc@mail>' })
    expect(r.isError).toBe(false)
    expect(store[0]).toMatchObject({ from_email: 'casper@iknowright.be', is_html: false, thread_id: '18c2f1a9b0d3e4f5', in_reply_to: '<abc@mail>', original_body: 'Gewone tekst' })
  })

  it('weigert een ongeldig e-mailadres en logt de fout', async () => {
    const r = await call('mail_concept_aanmaken', { lead_id: leadId, to: 'geen-adres', subject: 'Hoi', body: 'Tekst' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/geen geldig e-mailadres/)
    expect(store).toHaveLength(0)
    expect(logs).toEqual([expect.objectContaining({ tool: 'mail_concept_aanmaken', ok: false })])
  })

  it('weigert een ongeldig cc-adres', async () => {
    const r = await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', cc: ['ok@x.be', 'fout'], subject: 'Hoi', body: 'Tekst' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/cc\[1\]/)
  })

  it('weigert een lead die niet bestaat', async () => {
    const r = await call('mail_concept_aanmaken', { lead_id: '00000000-0000-4000-8000-000000000000', to: 'jan@peeters.be', subject: 'Hoi', body: 'Tekst' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/Geen lead/)
    expect(store).toHaveLength(0)
  })

  it('weigert een leeg onderwerp of lege tekst', async () => {
    expect((await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: '  ', body: 'x' })).isError).toBe(true)
    expect((await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'x', body: '' })).isError).toBe(true)
  })

  it('mail_concept_bijwerken past enkel de meegegeven velden aan', async () => {
    const id = (await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'Oud', body: 'Tekst' })).json!.concept_id as string
    const r = await call('mail_concept_bijwerken', { concept_id: id, subject: 'Nieuw' })
    expect(r.isError).toBe(false)
    expect(store[0]).toMatchObject({ subject: 'Nieuw', body: 'Tekst', status: 'concept' })
    expect(gmail.sendMail).not.toHaveBeenCalled()
  })

  it('mail_concept_bijwerken en _verwijderen weigeren een verstuurd concept', async () => {
    const id = (await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'Hoi', body: 'Tekst' })).json!.concept_id as string
    await session.drafts.markSent(id, 'casper@iknowright.be')
    const upd = await call('mail_concept_bijwerken', { concept_id: id, subject: 'Toch anders' })
    const del = await call('mail_concept_verwijderen', { concept_id: id })
    expect(upd.isError).toBe(true)
    expect(del.isError).toBe(true)
    expect(store[0]).toMatchObject({ subject: 'Hoi', status: 'verstuurd' })
    expect(logs.filter((l) => !l.ok).map((l) => l.tool)).toEqual(['mail_concept_bijwerken', 'mail_concept_verwijderen'])
  })

  it('mail_concept_verwijderen verwijdert een concept', async () => {
    const id = (await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'Hoi', body: 'Tekst' })).json!.concept_id as string
    const r = await call('mail_concept_verwijderen', { concept_id: id })
    expect(r.isError).toBe(false)
    expect(store).toHaveLength(0)
  })

  it('weigert een ongeldig concept_id', async () => {
    const r = await call('mail_concept_bijwerken', { concept_id: 'abc', subject: 'x' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/geen geldig id/)
  })
})

const CASPER = '11111111-1111-4111-8111-111111111111'
const CEDRIC = '22222222-2222-4222-8222-222222222222'

describe('chat met Grok Bot via MCP', () => {
  beforeEach(async () => {
    await session.chat.add({ user_id: CASPER, role: 'user', text: 'Welke leads moet ik opvolgen?', page: '/admin/sales' })
    await session.chat.add({ user_id: CEDRIC, role: 'user', text: 'Wat staat er op de weekly?', page: '/admin/weekly' })
  })

  it('ai_chat_geschiedenis geeft enkel de chat van die gebruiker', async () => {
    const r = await call('ai_chat_geschiedenis', { user_id: CASPER })
    expect(r.isError).toBe(false)
    const msgs = r.json as unknown as { tekst: string; pagina: string }[]
    expect(msgs.map((m) => m.tekst)).toEqual(['Welke leads moet ik opvolgen?'])
    expect(msgs[0].pagina).toBe('/admin/sales')
  })

  it('ai_chat_antwoorden zet het antwoord in de chat van die gebruiker en logt het', async () => {
    const r = await call('ai_chat_antwoorden', { user_id: CASPER, tekst: 'Je moet Lotte en Jan opvolgen.' })
    expect(r.isError).toBe(false)
    expect(chatStore.filter((m) => m.user_id === CASPER).map((m) => m.role)).toEqual(['user', 'bot'])
    expect(chatStore.filter((m) => m.user_id === CEDRIC)).toHaveLength(1)
    expect(logs).toEqual([expect.objectContaining({ tool: 'ai_chat_antwoorden', ok: true })])
    expect(gmail.sendMail).not.toHaveBeenCalled()
  })

  it('weigert een onbekende gebruiker of een leeg antwoord', async () => {
    expect((await call('ai_chat_antwoorden', { user_id: '33333333-3333-4333-8333-333333333333', tekst: 'Hoi' })).isError).toBe(true)
    expect((await call('ai_chat_antwoorden', { user_id: CASPER, tekst: '   ' })).isError).toBe(true)
    expect((await call('ai_chat_antwoorden', { user_id: 'geen-id', tekst: 'Hoi' })).isError).toBe(true)
    expect(chatStore.filter((m) => m.role === 'bot')).toHaveLength(0)
  })

  it('mail_concepten_lijst geeft open concepten met lead, thread en tekst', async () => {
    await call('mail_concept_aanmaken', { lead_id: leadId, to: 'jan@peeters.be', subject: 'Hoi', body: 'Tekst', thread_id: '18c2f1a9b0d3e4f6' })
    const r = await call('mail_concepten_lijst', {})
    const list = r.json as unknown as { lead: string; thread_id: string; body: string; concept_id: string }[]
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ lead: 'Jan Peeters', thread_id: '18c2f1a9b0d3e4f6', body: 'Tekst' })
  })
})

describe('wachten op antwoord via MCP', () => {
  it('geeft lead_id, naam, context, laatste mail en dagen (langst wachtend eerst), alleen lezen', async () => {
    const { seedDemoWaiting } = await import('../sales/waiting')
    await seedDemoWaiting(session)
    const tool = (await client.listTools()).tools.find((t) => t.name === 'wachten_op_antwoord_lijst')
    expect(tool?.annotations?.readOnlyHint).toBe(true)
    const r = await call('wachten_op_antwoord_lijst', {})
    expect(r.isError).toBe(false)
    const leads = (r.json as { leads: { lead_id: string; naam: string; context: string; dagen: number; laatste_mail: { van: string } }[] }).leads
    expect(leads.map((l) => l.naam)).toEqual(['Bakkerij Peeters', 'Fietsen De Smet', 'Studio Claes'])
    expect(leads.map((l) => l.dagen)).toEqual([9, 5, 2])
    expect(leads[0]).toMatchObject({ context: 'Lead · Prijsvoorstel opvolgen', laatste_mail: { van: 'casper@iknowright.be' } })
    expect(leads.every((l) => typeof l.lead_id === 'string')).toBe(true)
    expect(gmail.sendMail).not.toHaveBeenCalled()
    expect(gmail.sendReply).not.toHaveBeenCalled()
    expect(logs).toEqual([]) // leestool: geen bot_actions-rij
  })
})

describe('klanten via MCP', () => {
  it('aanmaken, lijst, bijwerken op naam, verwijderen', async () => {
    ;(globalThis as { __ikrClients?: unknown }).__ikrClients = undefined
    session.clients = memoryClients()
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildMcpServer(session).connect(a)
    client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(b)
    expect((await call('klant_aanmaken', { naam: 'Tempus', freelancer: 'Jonas', contract_tot: '2027-10-31' })).isError).toBe(false)
    await call('klant_bijwerken', { klant: 'tempus', freelancer: 'Sara' })
    const list = (await call('klanten_lijst', {})).json as unknown as { naam: string; freelancer: string; contract_tot: string }[]
    expect(list).toMatchObject([{ naam: 'Tempus', freelancer: 'Sara', contract_tot: '2027-10-31' }])
    expect((await call('klant_aanmaken', { naam: 'tempus' })).isError).toBe(true) // dubbel
    await call('klant_verwijderen', { klant: 'Tempus' })
    expect((await call('klanten_lijst', {})).json).toEqual([])
  })
})

describe('prikbord via MCP', () => {
  it('Grok Bot zet een kaartje klaar (document herkend, @voor), lijst en verwijderen; verstuurt niets', async () => {
    const r = await call('prikbord_toevoegen', { titel: 'Content-kalender november', link: 'https://docs.google.com/spreadsheets/d/abc', voor: 'cedric' })
    expect(r.isError).toBe(false)
    expect(r.json).toMatchObject({ soort: 'document', voor: 'cedric', door: 'Grok Bot', vastgepind: false })
    const list = (await call('prikbord_lijst', {})).json as unknown as { pin_id: string }[]
    expect(list).toHaveLength(1)
    await call('prikbord_bijwerken', { pin_id: list[0].pin_id, vastgepind: true })
    expect(((await call('prikbord_lijst', {})).json as unknown as { vastgepind: boolean }[])[0].vastgepind).toBe(true)
    await call('prikbord_verwijderen', { pin_id: list[0].pin_id })
    expect((await call('prikbord_lijst', {})).json).toEqual([])
    expect(logs.map((l) => l.tool)).toEqual(['prikbord_toevoegen', 'prikbord_bijwerken', 'prikbord_verwijderen'])
    expect(gmail.sendMail).not.toHaveBeenCalled()
  })
  it('weigert een onveilige link', async () => {
    const r = await call('prikbord_toevoegen', { titel: 'x', link: 'javascript:alert(1)' })
    expect(r.isError).toBe(true)
  })
})

describe('klanten: onbepaalde duur via MCP', () => {
  it('Tempus op onbepaalde duur en terug naar een datum; andere klanten ongewijzigd; gelogd', async () => {
    ;(globalThis as { __ikrClients?: unknown }).__ikrClients = undefined
    session.clients = memoryClients()
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildMcpServer(session).connect(a)
    client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(b)
    await call('klant_aanmaken', { naam: 'Tempus', freelancer: 'Celia' })
    await call('klant_aanmaken', { naam: 'Chez Albert', freelancer: 'Senna', contract_tot: '2026-11-30' })
    logs.length = 0

    await call('klant_bijwerken', { klant: 'tempus', contract_tot: 'onbepaald' })
    let list = (await call('klanten_lijst', {})).json as unknown as { naam: string; contract_tot: string | null; contract_onbepaald: boolean; dagen_over: number | null; freelancer: string }[]
    expect(list.find((c) => c.naam === 'Tempus')).toMatchObject({ contract_tot: null, contract_onbepaald: true, dagen_over: null, freelancer: 'Celia' })
    expect(list.find((c) => c.naam === 'Chez Albert')).toMatchObject({ contract_tot: '2026-11-30', contract_onbepaald: false })
    expect(typeof list.find((c) => c.naam === 'Chez Albert')!.dagen_over).toBe('number')

    // Ander veld aanpassen laat onbepaalde duur staan.
    await call('klant_bijwerken', { klant: 'Tempus', freelancer: 'Milan' })
    list = (await call('klanten_lijst', {})).json as unknown as typeof list
    expect(list.find((c) => c.naam === 'Tempus')).toMatchObject({ contract_onbepaald: true, freelancer: 'Milan' })

    // Aparte parameter en terug naar een datum.
    await call('klant_bijwerken', { klant: 'Tempus', contract_tot: '2027-10-31' })
    list = (await call('klanten_lijst', {})).json as unknown as typeof list
    expect(list.find((c) => c.naam === 'Tempus')).toMatchObject({ contract_tot: '2027-10-31', contract_onbepaald: false })
    await call('klant_bijwerken', { klant: 'Tempus', onbepaald: true })
    list = (await call('klanten_lijst', {})).json as unknown as typeof list
    expect(list.find((c) => c.naam === 'Tempus')).toMatchObject({ contract_tot: null, contract_onbepaald: true })

    expect((await call('klant_bijwerken', { klant: 'Tempus', contract_tot: '2027-01-01', onbepaald: true })).isError).toBe(true)
    expect(logs.map((l) => [l.tool, l.ok])).toEqual([
      ['klant_bijwerken', true],
      ['klant_bijwerken', true],
      ['klant_bijwerken', true],
      ['klant_bijwerken', true],
      ['klant_bijwerken', false],
    ])
  })
})

describe('freelancers via MCP', () => {
  it('aanmaken, lijst met filters, bijwerken (velden leegmaken, klanten koppelen), verwijderen; schrijven gelogd', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name)
    for (const t of ['freelancers_lijst', 'freelancer_aanmaken', 'freelancer_bijwerken', 'freelancer_verwijderen']) expect(names).toContain(t)
    const tempus = await session.clients.create({ name: 'Tempus', freelancer: null, contract_end: null, contract_indefinite: true }, 'test')

    // Enkel de naam is verplicht; de rest blijft leeg (geen verzonnen waarden).
    const made = (await call('freelancer_aanmaken', { naam: 'Voorbeeld Filmer' })).json as Record<string, unknown>
    expect(made).toMatchObject({ naam: 'Voorbeeld Filmer', email: null, telefoon: null, score: null, link: null, gekoppelde_klanten: [] })
    expect((await call('freelancer_aanmaken', { naam: 'Voorbeeld Editor', score: 'groen', klanten: ['tempus'], link: 'vimeo.com/voorbeeld', email: 'Editor@Voorbeeld.be' })).isError).toBe(false)
    expect((await call('freelancer_aanmaken', { naam: '' })).isError).toBe(true)
    expect((await call('freelancer_aanmaken', { naam: 'X', link: 'javascript:alert(1)' })).isError).toBe(true)

    let list = (await call('freelancers_lijst', {})).json as unknown as Record<string, unknown>[]
    expect(list.map((f) => f.naam)).toEqual(['Voorbeeld Editor', 'Voorbeeld Filmer'])
    expect(list[0]).toMatchObject({ email: 'editor@voorbeeld.be', score: 'groen', link: 'https://vimeo.com/voorbeeld', gekoppelde_klanten: [{ klant_id: tempus.id, naam: 'Tempus' }] })
    expect(((await call('freelancers_lijst', { score: 'groen' })).json as unknown as unknown[]).length).toBe(1)
    expect(((await call('freelancers_lijst', { score: 'geen' })).json as unknown as unknown[]).length).toBe(1)
    expect(((await call('freelancers_lijst', { klant: 'Tempus' })).json as unknown as unknown[]).length).toBe(1)
    expect(((await call('freelancers_lijst', { zoek: 'filmer' })).json as unknown as unknown[]).length).toBe(1)

    // Alle velden optioneel; lege tekst maakt leeg; klanten [] koppelt los.
    expect((await call('freelancer_bijwerken', { freelancer: 'editor', score: 'zekerheid', telefoon: '+32 470 00 00 00', bron_opmerking: 'Via Milan' })).isError).toBe(false)
    expect((await call('freelancer_bijwerken', { freelancer: 'editor@voorbeeld.be', email: '', klanten: [] })).isError).toBe(false)
    expect((await call('freelancer_bijwerken', { freelancer: 'Voorbeeld' })).isError).toBe(true) // dubbelzinnig
    expect((await call('freelancer_bijwerken', { freelancer: 'Voorbeeld Editor' })).isError).toBe(true) // niets om aan te passen
    list = (await call('freelancers_lijst', { zoek: 'editor' })).json as unknown as Record<string, unknown>[]
    expect(list[0]).toMatchObject({ score: 'zekerheid', telefoon: '+32 470 00 00 00', bron_opmerking: 'Via Milan', email: null, gekoppelde_klanten: [] })

    expect((await call('freelancer_verwijderen', { freelancer: 'Voorbeeld Filmer' })).isError).toBe(false)
    expect(((await call('freelancers_lijst', {})).json as unknown as unknown[]).length).toBe(1)
    expect(logs.filter((l) => l.tool.startsWith('freelancer')).map((l) => [l.tool, l.ok])).toEqual([
      ['freelancer_aanmaken', true],
      ['freelancer_aanmaken', true],
      ['freelancer_aanmaken', false],
      ['freelancer_aanmaken', false],
      ['freelancer_bijwerken', true],
      ['freelancer_bijwerken', true],
      ['freelancer_bijwerken', false],
      ['freelancer_bijwerken', false],
      ['freelancer_verwijderen', true],
    ])
  })
})

describe('calls via MCP', () => {
  it('registreren (zonder agenda), lijst, no-show met concept, cijfers; alles gelogd, niets verstuurd', async () => {
    ;(globalThis as { __ikrCalls?: unknown }).__ikrCalls = undefined
    session.calls = memoryCalls()
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildMcpServer(session).connect(a)
    client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(b)
    logs.length = 0
    const r = await call('call_registreren', { lead: 'jan@peeters.be', soort: 'sales', datum: '2026-11-10', uur: '14:00', meet_link: 'https://meet.google.com/abc-defg-hij' })
    expect(r.json).toMatchObject({ soort: 'sales', status: 'gepland', bron: 'grokbot', lead_uitgenodigd: false, lead: { naam: 'Jan Peeters' } })
    const list = (await call('calls_lijst', {})).json as unknown as { call_id: string; sales_ppt_url: string; sales_ppt_eigen: boolean }[]
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ sales_ppt_eigen: false, heeft_context: false })
    const id0 = list[0].call_id
    await call('call_context_bijwerken', { call_id: id0, tekst: '# Jan\n- wil 4 video’s', modus: 'vervangen' })
    await call('call_context_bijwerken', { call_id: id0, tekst: '[Offerte](https://docs.google.com/x)', modus: 'toevoegen' })
    expect((await call('call_context_lezen', { call_id: id0 })).json).toMatchObject({ tekst: '# Jan\n- wil 4 video’s\n\n[Offerte](https://docs.google.com/x)', door: 'grokbot' })
    expect(((await call('calls_lijst', {})).json as unknown as { heeft_context: boolean; notitie: string | null }[])[0]).toMatchObject({ heeft_context: true, notitie: null })
    expect((await call('call_sales_ppt_zetten', { call: list[0].call_id, url: 'https://docs.google.com/presentation/d/eigen' })).isError).toBe(false)
    expect(((await call('calls_lijst', {})).json as unknown as typeof list)[0]).toMatchObject({ sales_ppt_url: 'https://docs.google.com/presentation/d/eigen', sales_ppt_eigen: true })
    expect((await call('call_sales_ppt_zetten', { call: list[0].call_id, url: 'http://onveilig' })).isError).toBe(true)
    await call('call_sales_ppt_zetten', { call: list[0].call_id, url: '' })
    expect(((await call('calls_lijst', {})).json as unknown as typeof list)[0]).toMatchObject({ sales_ppt_eigen: false })
    const done = await call('call_afronden', { call_id: list[0].call_id, resultaat: 'no_show' })
    expect(done.json).toMatchObject({ status: 'no_show' })
    expect((done.json as { concept_id: string }).concept_id).toBeTruthy()
    expect(store.find((d) => d.subject === 'Nieuw moment voor onze call?')?.status).toBe('concept')
    const cijfers = (await call('calls_cijfers', { van: '2026-11-01', tot: '2026-11-30' })).json
    expect(cijfers).toMatchObject({ sales: { no_show: 1, no_show_pct: 100 } })
    expect(logs.map((l) => l.tool)).toEqual(['call_registreren', 'call_context_bijwerken', 'call_context_bijwerken', 'call_sales_ppt_zetten', 'call_sales_ppt_zetten', 'call_sales_ppt_zetten', 'call_afronden'])
    expect(gmail.sendMail).not.toHaveBeenCalled()
    expect(gmail.sendReply).not.toHaveBeenCalled()
  })
})

describe("SOP's via MCP", () => {
  it('aanmaken als voorstel, zoeken, goedkeuren en verouderd zetten', async () => {
    ;(globalThis as { __ikrSops?: unknown }).__ikrSops = undefined
    session.sops = memorySops()
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildMcpServer(session).connect(a)
    client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(b)
    const made = await call('sop_aanmaken', { titel: 'Feedbackrondes', tekst: 'Max. 1 revisieronde inbegrepen.', categorie: 'creatief', bron: 'Weekly 19/11' })
    expect(made.json).toMatchObject({ status: 'voorstel', categorie: 'creatief' })
    expect((await call('sops_zoeken', { zoek: 'revisie' })).json).toEqual([])
    expect((await call('sops_zoeken', { zoek: 'revisie', status: 'voorstel' })).json).toHaveLength(1)
    const id = (made.json as { sop_id: string }).sop_id
    await call('sop_voorstel_beslissen', { sop_id: id, goedkeuren: true })
    expect((await call('sops_zoeken', { zoek: 'revisieronde' })).json).toMatchObject([{ titel: 'Feedbackrondes', status: 'afgesproken' }])
    expect((await call('sop_bijwerken', { sop_id: id, status: 'verouderd' })).isError).toBe(false)
    expect((await call('sops_zoeken', {})).json).toEqual([])
    expect((await call('sop_aanmaken', { titel: 'x', tekst: 'y', categorie: 'onzin' })).isError).toBe(true)
  })
})

describe('werkplek via MCP', () => {
  it('kaart klaarzetten voor Cédric met actie, lijst per teamlid, reageren en uitgevoerd', async () => {
    ;(globalThis as { __ikrWorkspace?: unknown }).__ikrWorkspace = undefined
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildMcpServer(session).connect(a)
    client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(b)
    const made = await call('werkplek_kaart_aanmaken', { voor: 'cedric', soort: 'bespreken', titel: 'Briefing Tempus is laat', tekst: 'Draaidag is over 5 dagen.', actie: 'Herinnering op het prikbord zetten' })
    expect(made.json).toMatchObject({ voor: 'Cedric' })
    const id = (made.json as { kaart_id: string }).kaart_id
    expect((await call('werkplek_lijst', { teamlid: 'milan' })).json).toEqual([])
    expect((await call('werkplek_lijst', { teamlid: 'cedric' })).json).toMatchObject([{ titel: 'Briefing Tempus is laat', actie: { status: 'voorgesteld' } }])
    await call('werkplek_reageren', { kaart_id: id, tekst: 'Ik heb het op het prikbord gezet.' })
    await call('werkplek_kaart_bijwerken', { kaart_id: id, actie_uitgevoerd: true, status: 'besproken' })
    const full = (await call('werkplek_kaart', { kaart_id: id })).json as { status: string; actie: { status: string }; berichten: { van: string }[] }
    expect(full).toMatchObject({ status: 'besproken', actie: { status: 'uitgevoerd' }, berichten: [{ van: 'Grok Bot' }] })
    expect((await call('werkplek_kaart_aanmaken', { voor: 'jan', soort: 'vraag', titel: 'x', tekst: 'y' })).isError).toBe(true)
  })
})

describe('productie via MCP (data-gedreven)', () => {
  it('sjabloon, stappen per klant, ritme, intern, wijzigingslog en terugdraaien', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'workflow_sjabloon_lezen', 'workflow_sjabloon_bijwerken', 'productie_stap_toevoegen', 'productie_stap_verwijderen', 'productie_stap_verplaatsen',
        'productie_eigenaar', 'productie_deadlineregel', 'productie_ritme', 'intern_taak_toevoegen', 'intern_taak_bijwerken', 'intern_taak_verwijderen',
        'productie_wijzigingen', 'productie_terugdraaien',
      ]),
    )
    await session.clients.create({ name: 'Chez Albert', freelancer: null, contract_end: null, contract_indefinite: true }, 'test')
    const tpl = (await call('workflow_sjabloon_lezen', {})).json as { opstart: { stap: string }[]; per_draaidag: { stap: string; deadlineregel: string }[] }
    expect(tpl.opstart[0].stap).toBe('contract')
    expect(tpl.per_draaidag.find((x) => x.stap === 'briefing')!.deadlineregel).toBe('7 dagen voor draaidag')

    expect((await call('productie_starten', { klant: 'albert', getekend: '2026-11-02' })).isError).toBe(false)
    let r = await call('productie_stap_toevoegen', { klant: 'Chez Albert', fase: 'draaidag', titel: 'Thumbnails', eigenaar: 'Milan', regel: '2 dagen na draaidag', na_stap: 'draaidag' })
    expect(r.isError).toBe(false)
    expect((r.json as { per_draaidag: { stap: string }[] }).per_draaidag.map((x) => x.stap)).toContain('thumbnails')
    expect((await call('productie_eigenaar', { klant: 'albert', stap: 'briefing', eigenaar: 'Casper' })).isError).toBe(false)
    r = await call('productie_deadlineregel', { klant: 'albert', stap: 'briefing', regel: 'eerste woensdag' })
    expect((r.json as { per_draaidag: { stap: string; deadlineregel: string; eigenaar: string }[] }).per_draaidag.find((x) => x.stap === 'briefing')).toMatchObject({ eigenaar: 'Casper', deadlineregel: 'eerste woensdag van de maand' })
    r = await call('productie_deadlineregel', { klant: 'albert', stap: 'briefing', regel: 'ooit' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/Snap de regel/)
    expect((await call('productie_stap_verplaatsen', { klant: 'albert', stap: 'thumbnails', plaats: 1 })).isError).toBe(false)
    expect((await call('productie_stap_verwijderen', { klant: 'albert', stap: 'revisie' })).isError).toBe(false)
    expect((await call('productie_ritme', { klant: 'albert', ritme: 'elke 2e zondag' })).text).toMatch(/elke tweede zondag/)

    expect((await call('intern_taak_toevoegen', { titel: 'Facturen nakijken', eigenaar: 'casper', planning: 'elke vrijdag' })).isError).toBe(false)
    const intern = (await call('intern_taak_bijwerken', { taak: 'facturen', af: true })).json as unknown as { taak: string; laatst_af: string | null }[]
    expect(intern[0]).toMatchObject({ taak: 'Facturen nakijken' })
    expect(intern[0].laatst_af).not.toBeNull()

    const log = (await call('productie_wijzigingen', { klant: 'albert' })).json as unknown as { wijziging_id: string; wat: string; wie: string }[]
    expect(log[0]).toMatchObject({ wie: 'grokbot', wat: 'Chez Albert: ritme elke tweede zondag van de maand' })
    const removal = log.find((x) => /revisie|Revisieronde/i.test(x.wat))!
    // Terugdraaien van een oudere wijziging lukt, zolang die rijen sindsdien niet meer veranderden.
    r = await call('productie_terugdraaien', { wijziging_id: removal.wijziging_id })
    expect(r.text).toMatch(/Teruggedraaid/)
    const klant = (await call('productie_klant', { klant: 'albert' })).json as { stappen_van_deze_klant: { per_draaidag: { stap: string }[] } }
    expect(klant.stappen_van_deze_klant.per_draaidag.map((x) => x.stap)).toContain('revisie')
    expect((await call('intern_taak_verwijderen', { taak: 'facturen' })).isError).toBe(false)
  })
})

describe('weekly ↔ productie', () => {
  type Item = { soort: string; klant: string | null; stap?: string; titel: string; deadline: string | null; te_laat: boolean }
  type Overzicht = { productie_tot_en_met: string; productie: Record<string, Item[]>; todos: Record<string, unknown[]>; volgende_weekly: { id: string } | null }
  it('weekly_overzicht: per persoon "productie" tot de volgende weekly + te laat; afsluiten maakt geen to-do’s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-17T09:00:00Z')) // dinsdag
    try {
      await session.clients.create({ name: 'Chez Albert', freelancer: null, contract_end: null, contract_indefinite: true }, 'test')
      await session.clients.create({ name: 'Tempus', freelancer: null, contract_end: null, contract_indefinite: true }, 'test')
      await call('productie_starten', { klant: 'albert', getekend: '2026-11-02' }) // opstartstappen tegen 9/11: te laat
      await call('productie_startpunt', { klant: 'tempus', stap: 'montage', draaidag: 1 })
      await call('productie_datum', { klant: 'tempus', soort: 'draaidag', datum: '2026-11-20', draaidag: 1 }) // montage tegen 27/11
      await call('intern_taak_toevoegen', { titel: 'Facturen nakijken', eigenaar: 'casper', planning: 'elke vrijdag' }) // 20/11
      expect((await call('weekly_inplannen', { datum: '2026-11-24', uur: '10:00', einduur: '11:00', modus: 'live' })).isError).toBe(false)

      const raw = await call('weekly_overzicht', {})
      if (!raw.json) throw new Error(raw.text)
      let o = raw.json as unknown as Overzicht
      expect(o.productie_tot_en_met).toBe('2026-11-24')
      expect(o.productie.Casper).toEqual([
        { soort: 'stap', klant: 'Chez Albert', stap: 'contract', titel: 'Getekend contract in de groep en in de Drive', draaidag: null, deadline: '2026-11-09', te_laat: true },
        expect.objectContaining({ soort: 'intern', klant: null, titel: 'Facturen nakijken', deadline: '2026-11-20', te_laat: false }),
      ])
      expect(o.productie.Cedric.map((i) => i.stap)).toEqual(expect.arrayContaining(['groep', 'kickoff_plannen']))
      // Montage (freelancer → Milan) valt pas op 27/11, na de weekly van 24/11.
      expect(o.productie.Milan.map((i) => i.stap)).toEqual(['freelancer'])

      // Afsluiten: geen to-do's uit Productie, de stappen blijven staan (nu tot de volgende weekly van 1/12).
      const weeklyId = o.volgende_weekly!.id
      expect((await call('weekly_afsluiten', { weekly_id: weeklyId, datum: '2026-12-01', uur: '10:00', einduur: '11:00', modus: 'live' })).isError).toBe(false)
      o = (await call('weekly_overzicht', {})).json as unknown as Overzicht
      expect(Object.values(o.todos).flat()).toEqual([])
      expect(o.productie_tot_en_met).toBe('2026-12-01')
      expect(o.productie.Milan.map((i) => i.stap)).toEqual(['freelancer', 'montage'])
      expect(o.productie.Casper.map((i) => i.stap ?? i.titel)).toContain('contract')

      // Afvinken in Productie: weg uit de weekly en in het productie-wijzigingslog.
      await call('productie_stap', { klant: 'albert', stap: 'contract', af: true })
      o = (await call('weekly_overzicht', {})).json as unknown as Overzicht
      expect(o.productie.Casper.map((i) => i.stap ?? i.titel)).not.toContain('contract')
      const log = (await call('productie_wijzigingen', { klant: 'albert', aantal: 1 })).json as unknown as { wat: string }[]
      expect(log[0].wat).toBe('Chez Albert: "Getekend contract in de groep en in de Drive" af')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('weekly verzetten via MCP', () => {
  it('weekly_verzetten: schrijf-tool, standaard de huidige weekly, zelfde id; weigert een gestarte weekly', async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === 'weekly_verzetten')
    expect(tool?.annotations?.readOnlyHint).toBe(false)
    expect((await call('weekly_verzetten', { datum: '2026-11-25', uur: '14:00', modus: 'online' })).text).toMatch(/geen weekly ingepland/)

    expect((await call('weekly_inplannen', { datum: '2026-11-24', uur: '10:00', einduur: '11:00', modus: 'live' })).isError).toBe(false)
    const [w] = await session.weekly.listWeeklies()
    let r = await call('weekly_verzetten', { datum: '2026-11-25', uur: '14:00', modus: 'online' })
    expect(r.isError).toBe(false)
    expect(r.json).toMatchObject({ id: w.id, verzet_naar: '2026-11-25 14:00–15:00', modus: 'online' })
    expect(await session.weekly.listWeeklies()).toHaveLength(1)
    expect(await session.weekly.getWeekly(w.id)).toMatchObject({ starts_at: '2026-11-25T13:00:00.000Z', mode: 'online', status: 'planned' })
    expect(logs.at(-1)).toMatchObject({ tool: 'weekly_verzetten', ok: true })

    // Ongeldig einduur: niets verandert.
    r = await call('weekly_verzetten', { weekly_id: w.id, datum: '2026-11-26', uur: '10:00', einduur: '09:00', modus: 'live' })
    expect(r.isError).toBe(true)
    expect((await session.weekly.getWeekly(w.id))?.starts_at).toBe('2026-11-25T13:00:00.000Z')

    await session.weekly.updateWeekly(w.id, { status: 'started' })
    r = await call('weekly_verzetten', { weekly_id: w.id, datum: '2026-11-26', uur: '10:00', modus: 'online' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/al bezig/)
  })
})

describe('whatsapp via MCP (read-only)', () => {
  it('whatsapp_gesprekken geeft de laatste berichten van gekoppelde, actieve chats; geen enkele tool verstuurt', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toContain('whatsapp_gesprekken')
    expect(names.filter((n) => /whatsapp/.test(n)).sort()).toEqual(['whatsapp_gesprekken', 'whatsapp_nieuw'])
    const klant = await session.clients.create({ name: 'Bakkerij Peeters', freelancer: null, contract_end: null, contract_indefinite: true }, 'test')
    let r = await call('whatsapp_gesprekken', { klant_id: klant.id })
    expect(r.json).toMatchObject({ chats: [], berichten: [] })
    expect(r.text).toMatch(/Nog geen WhatsApp-chat gekoppeld/)
    const { memoryWhatsapp } = await import('../whatsapp/repo')
    await memoryWhatsapp().updateChat('120363000000000001@g.us', { klant_id: klant.id, actief: true })
    r = await call('whatsapp_gesprekken', { klant_id: 'Bakkerij Peeters', limit: 2 })
    const out = r.json as { berichten: { van: string; tekst: string | null; media: string | null }[]; chats: { naam: string; actief: boolean }[] }
    expect(out.chats).toEqual([expect.objectContaining({ naam: 'IKR × Bakkerij Peeters', actief: true })])
    expect(out.berichten).toEqual([
      expect.objectContaining({ van: 'IKR', tekst: 'Top, dinsdag 9u! Briefing volgt morgen.' }),
      expect.objectContaining({ van: 'Jan Peeters', tekst: null, media: 'image' }),
    ])
    // Nieuwe berichten in alle actieve chats (werkplek-rondes).
    const nieuw = (await call('whatsapp_nieuw', { sinds: new Date(Date.now() - 2 * 3_600_000).toISOString() })).json as { chats: { chat: string; voor: string; berichten: unknown[] }[] }
    expect(nieuw.chats).toEqual([expect.objectContaining({ chat: 'IKR × Bakkerij Peeters', voor: 'klant Bakkerij Peeters' })])
    expect(nieuw.chats[0].berichten).toHaveLength(3)
    // Interne teamgroep.
    await memoryWhatsapp().updateChat('32470000002@s.whatsapp.net', { intern: true, actief: true })
    const intern = (await call('whatsapp_gesprekken', { intern: true })).json as { voor: string; chats: { naam: string }[] }
    expect(intern).toMatchObject({ voor: 'de interne chats (IKR-team)', chats: [{ naam: 'Mama' }] })
    expect((await call('whatsapp_gesprekken', {})).isError).toBe(true)
    expect((await call('whatsapp_gesprekken', { lead_id: leadId, klant_id: klant.id })).isError).toBe(true)
  })
})

describe('inloggegevens van klanten via MCP', () => {
  it('geen tool voor inloggegevens, en klanten_lijst geeft ze niet terug', async () => {
    vi.stubEnv('IKR_CREDENTIALS_KEY', 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=')
    ;(globalThis as { __ikrCredentials?: unknown }).__ikrCredentials = []
    const { memoryCredentials } = await import('../credentials/repo')
    const klant = await session.clients.create({ name: 'Bakkerij Login', freelancer: null, contract_end: null, contract_indefinite: false }, 'casper@iknowright.be')
    await memoryCredentials().create(klant.id, { platform: 'TikTok', username: 'geheime-gebruiker', password: 'Zeer-Geheim-42', note: '2FA via Milan' }, 'casper@iknowright.be')

    const tools = (await client.listTools()).tools
    expect(tools.filter((t) => /inlog|wachtwoord|password|credential|login/i.test(`${t.name} ${t.description}`)).map((t) => t.name)).toEqual([])
    // De sessie van de bot heeft geen toegang tot de inloggegevens.
    expect(Object.keys(session)).not.toContain('credentials')

    const r = await call('klanten_lijst', {})
    expect(r.text).toContain('Bakkerij Login')
    expect(r.text).not.toMatch(/Zeer-Geheim-42|geheime-gebruiker|password|wachtwoord|c1\./i)
    vi.unstubAllEnvs()
  })
})
