import { beforeEach, describe, expect, it, vi } from 'vitest'

const google = vi.hoisted(() => ({
  isGoogleConfigured: vi.fn(() => true),
  listConnections: vi.fn(async () => [] as { email: string }[]),
  createEvent: vi.fn(async () => ({ eventId: 'EV1', meetUrl: 'https://meet.google.com/abc-defg-hij' })),
  updateEvent: vi.fn(async (o: { eventId: string; meet?: boolean }) => ({ eventId: o.eventId, meetUrl: o.meet ? 'https://meet.google.com/abc-defg-hij' : null })),
  EventGoneError: class EventGoneError extends Error {},
}))
vi.mock('../google', () => google)

import { memoryWeekly } from './repo'
import { rescheduleWeekly, retryOpenCalendars, scheduleWeekly } from './schedule'

beforeEach(() => {
  ;(globalThis as { __ikrWeekly?: unknown }).__ikrWeekly = undefined
  vi.clearAllMocks()
})

describe('agenda en Meet alsnog aanmaken', () => {
  it('weekly ingepland vóór het koppelen krijgt na het koppelen alsnog een Meet', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValueOnce([])
    const w = await scheduleWeekly(repo, 'casper@iknowright.be', { date: '2026-11-12', time: '10:00', mode: 'online' })
    expect(await repo.getWeekly(w.id)).toMatchObject({ meet_url: null, calendar_error: 'De contact-agenda is nog niet gekoppeld (Instellingen).' })

    google.listConnections.mockResolvedValue([{ email: 'contact@iknowright.be' }])
    expect(await retryOpenCalendars(repo)).toBe(1)
    expect(await repo.getWeekly(w.id)).toMatchObject({ meet_url: 'https://meet.google.com/abc-defg-hij', calendar_event_id: 'EV1', calendar_error: null })

    // Tweede keer: niets dubbel aanmaken.
    expect(await retryOpenCalendars(repo)).toBe(0)
    expect(google.createEvent).toHaveBeenCalledTimes(1)
  })

  it('afgesloten weeklies worden niet opnieuw geprobeerd', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValueOnce([])
    const w = await scheduleWeekly(repo, 'c', { date: '2026-11-12', time: '10:00', mode: 'online' })
    await repo.updateWeekly(w.id, { status: 'concluded' })
    google.listConnections.mockResolvedValue([{ email: 'contact@iknowright.be' }])
    expect(await retryOpenCalendars(repo)).toBe(0)
  })
})

describe('start- en einduur', () => {
  it('online duurt altijd 1 uur (einduur wordt genegeerd); live gebruikt het einduur', async () => {
    const { weeklyTimes } = await import('./schedule')
    expect(weeklyTimes('2026-11-12', '10:00', 'online', '15:00')).toEqual({ startsAt: '2026-11-12T09:00:00.000Z', endsAt: '2026-11-12T10:00:00.000Z' })
    expect(weeklyTimes('2026-11-12', '10:00', 'live', '11:30')).toEqual({ startsAt: '2026-11-12T09:00:00.000Z', endsAt: '2026-11-12T10:30:00.000Z' })
  })
  it('live: einduur verplicht, na het startuur, niet absurd lang', async () => {
    const { weeklyTimes } = await import('./schedule')
    expect(() => weeklyTimes('2026-11-12', '10:00', 'live', null)).toThrow(/einduur/)
    expect(() => weeklyTimes('2026-11-12', '10:00', 'live', '09:30')).toThrow(/na het startuur/)
    expect(() => weeklyTimes('2026-11-12', '08:00', 'live', '18:30')).toThrow(/8 uur/)
  })
  it('de agenda krijgt de echte duur mee', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValue([{ email: 'contact@iknowright.be' }])
    const w = await scheduleWeekly(repo, 'c', { date: '2026-11-12', time: '10:00', endTime: '12:15', mode: 'live' })
    expect(google.createEvent).toHaveBeenCalledWith(expect.objectContaining({ minutes: 135, meet: false }))
    expect((await repo.getWeekly(w.id))?.ends_at).toBe('2026-11-12T11:15:00.000Z')
  })
})

describe('weekly afsluiten en de volgende inplannen', () => {
  it('ongeldig uur: niets afgesloten', async () => {
    const { concludeAndSchedule } = await import('./schedule')
    const { memoryWeekly } = await import('./repo')
    const repo = memoryWeekly()
    const w = await repo.createWeekly({ starts_at: '2026-11-17T09:00:00.000Z', ends_at: '2026-11-17T10:00:00.000Z', mode: 'live', created_by: 'test' })
    await expect(concludeAndSchedule(repo, 'test', w.id, { date: '2026-11-24', time: '10:00', endTime: '09:00', mode: 'live' })).rejects.toThrow(/einduur/)
    expect((await repo.getWeekly(w.id))?.status).not.toBe('concluded')
  })

  it('volgende maken mislukt: de oude weekly blijft open', async () => {
    const { concludeAndSchedule } = await import('./schedule')
    const { memoryWeekly } = await import('./repo')
    const repo = memoryWeekly()
    const w = await repo.createWeekly({ starts_at: '2026-11-17T09:00:00.000Z', ends_at: '2026-11-17T10:00:00.000Z', mode: 'live', created_by: 'test' })
    const broken = { ...repo, createWeekly: async () => { throw new Error('DB plat') } }
    await expect(concludeAndSchedule(broken, 'test', w.id, { date: '2026-11-24', time: '10:00', endTime: '11:00', mode: 'live' })).rejects.toThrow('DB plat')
    expect((await repo.getWeekly(w.id))?.status).not.toBe('concluded')
  })
})

describe('weekly verzetten', () => {
  const contact = [{ email: 'contact@iknowright.be' }]

  it('verzet een geplande weekly: zelfde id, to-do blijft eraan hangen, agenda-item aangepast', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValue(contact)
    const w = await scheduleWeekly(repo, 'c', { date: '2026-11-12', time: '10:00', endTime: '11:00', mode: 'live' })
    await repo.assignPending(w.id)
    await repo.createTodo({ owner: 'casper', title: 'Offerte', kind: 'weekly', weekly_id: w.id, created_by: 'c' }, null)

    const moved = await rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-13', time: '14:00', mode: 'online' })
    expect(moved.id).toBe(w.id)
    expect(await repo.listWeeklies()).toHaveLength(1)
    expect(await repo.getWeekly(w.id)).toMatchObject({
      starts_at: '2026-11-13T13:00:00.000Z',
      ends_at: '2026-11-13T14:00:00.000Z',
      mode: 'online',
      status: 'planned',
      calendar_event_id: 'EV1',
      meet_url: 'https://meet.google.com/abc-defg-hij',
      calendar_error: null,
    })
    expect(google.updateEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'EV1', startsAt: '2026-11-13T13:00:00.000Z', minutes: 60, meet: true, summary: 'IKR weekly (online)' }))
    expect(google.createEvent).toHaveBeenCalledTimes(1) // geen tweede agenda-item
    expect((await repo.listTodos()).map((t) => t.weekly_id)).toEqual([w.id])

    // Terug naar live: Meet weg.
    await rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-13', time: '09:00', endTime: '10:30', mode: 'live' })
    expect(google.updateEvent).toHaveBeenLastCalledWith(expect.objectContaining({ meet: false, minutes: 90 }))
    expect(await repo.getWeekly(w.id)).toMatchObject({ mode: 'live', meet_url: null, ends_at: '2026-11-13T09:30:00.000Z' })
  })

  it('weigert een gestarte of afgesloten weekly', async () => {
    const repo = memoryWeekly()
    const w = await repo.createWeekly({ starts_at: '2026-11-17T09:00:00.000Z', ends_at: '2026-11-17T10:00:00.000Z', mode: 'live', created_by: 'c' })
    await repo.updateWeekly(w.id, { status: 'started' })
    await expect(rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-18', time: '10:00', mode: 'online' })).rejects.toThrow(/al bezig/)
    await repo.updateWeekly(w.id, { status: 'concluded' })
    await expect(rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-18', time: '10:00', mode: 'online' })).rejects.toThrow(/al afgesloten/)
    expect((await repo.getWeekly(w.id))?.starts_at).toBe('2026-11-17T09:00:00.000Z')
    expect(google.updateEvent).not.toHaveBeenCalled()
  })

  it('ongeldig uur: niets verandert', async () => {
    const repo = memoryWeekly()
    const w = await repo.createWeekly({ starts_at: '2026-11-17T09:00:00.000Z', ends_at: '2026-11-17T10:00:00.000Z', mode: 'live', created_by: 'c' })
    const before = { ...(await repo.getWeekly(w.id)) }
    await expect(rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-18', time: '10:00', endTime: '09:00', mode: 'live' })).rejects.toThrow(/na het startuur/)
    await expect(rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-18', time: null, mode: 'live' })).rejects.toThrow(/Kies een datum/)
    expect(await repo.getWeekly(w.id)).toEqual(before)
    expect(google.updateEvent).not.toHaveBeenCalled()
  })

  it('agenda mislukt: nieuwe datum blijft, fout bewaard, opnieuw proberen past het item alsnog aan', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValue(contact)
    const w = await scheduleWeekly(repo, 'c', { date: '2026-11-12', time: '10:00', mode: 'online' })
    google.updateEvent.mockRejectedValueOnce(new Error('Agenda-item aanpassen mislukt: 500'))
    const moved = await rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-19', time: '10:00', mode: 'online' })
    expect(moved).toMatchObject({ starts_at: '2026-11-19T09:00:00.000Z', calendar_event_id: 'EV1', calendar_error: 'Agenda-item aanpassen mislukt: 500' })

    expect(await retryOpenCalendars(repo)).toBe(1)
    expect(google.updateEvent).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 'EV1', startsAt: '2026-11-19T09:00:00.000Z' }))
    expect(await repo.getWeekly(w.id)).toMatchObject({ calendar_error: null, calendar_event_id: 'EV1' })
    expect(await retryOpenCalendars(repo)).toBe(0)
  })

  it('agenda-item verdwenen: een nieuw item aanmaken', async () => {
    const repo = memoryWeekly()
    google.listConnections.mockResolvedValue(contact)
    const w = await scheduleWeekly(repo, 'c', { date: '2026-11-12', time: '10:00', mode: 'online' })
    google.updateEvent.mockRejectedValueOnce(new google.EventGoneError('weg'))
    google.createEvent.mockResolvedValueOnce({ eventId: 'EV2', meetUrl: 'https://meet.google.com/nie-uwee-mmm' })
    await rescheduleWeekly(repo, 'c', w.id, { date: '2026-11-19', time: '11:00', mode: 'online' })
    expect(await repo.getWeekly(w.id)).toMatchObject({ calendar_event_id: 'EV2', meet_url: 'https://meet.google.com/nie-uwee-mmm', calendar_error: null })
  })
})
