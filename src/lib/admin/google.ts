import 'server-only'
import { clip } from './ai/clip'
import { decryptSecret, encryptSecret, tokenKeyProblem } from './crypto'
import { isDemoMode, isSupabaseConfigured } from './env'
import { createServiceSupabase } from './supabase/server'
import { timeout, WRITE_TIMEOUT_MS } from './http'

/**
 * Google-koppeling per account (agenda + Meet; Drive voor contact@).
 * Tokens staan in public.google_connections en worden enkel server-side gelezen (service role).
 */

export const SCOPES = {
  calendar: 'https://www.googleapis.com/auth/calendar.events',
  drive: 'https://www.googleapis.com/auth/drive.file',
  // contact@ (de IKR-Drive): volledige toegang, om bv. transcripts in bestaande mappen te zetten.
  driveFull: 'https://www.googleapis.com/auth/drive',
  // Sales-inbox (enkel Casper): mails lezen en antwoorden versturen. Geen verwijderen.
  gmailRead: 'https://www.googleapis.com/auth/gmail.readonly',
  gmailSend: 'https://www.googleapis.com/auth/gmail.send',
}

/** Koppelingen per teamlid (Instellingen → Mijn koppelingen): enkel lezen, zo weinig mogelijk. */
export const TEAM_SCOPES = {
  mail: ['https://www.googleapis.com/auth/gmail.readonly'],
  agenda: ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.readonly'],
} as const

export function hasScopes(c: { scopes: string } | undefined, needed: string[]) {
  return Boolean(c && needed.every((s) => c.scopes.split(' ').includes(s)))
}

export function isGoogleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
}

export function authUrl(opts: {
  redirectUri: string
  state: string
  scopes: readonly string[]
  loginHint?: string
  /** false = token met enkel deze scopes (niet samengevoegd met eerder gegeven rechten). */
  includeGranted?: boolean
  /** Laat een ander Google-account kiezen (bv. een andere agenda). */
  chooseAccount?: boolean
}) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: ['openid', 'email', ...opts.scopes].join(' '),
    access_type: 'offline',
    prompt: opts.chooseAccount ? 'consent select_account' : 'consent',
    include_granted_scopes: opts.includeGranted === false ? 'false' : 'true',
    state: opts.state,
  })
  if (opts.loginHint) p.set('login_hint', opts.loginHint)
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`
}

type TokenResponse = { access_token: string; refresh_token?: string; scope: string; id_token?: string; error?: string }

/** Duidelijke melding bij een geweigerde Google-koppeling, met wat je moet doen. */
export function googleTokenError(code: string, kind: 'refresh' | 'code') {
  if (code === 'invalid_grant')
    return kind === 'refresh'
      ? 'Google weigerde de koppeling (invalid_grant): de koppeling is verlopen of ingetrokken (bv. nieuw wachtwoord of toegang ingetrokken). Koppel dat account opnieuw in Instellingen.'
      : 'Google weigerde de koppeling (invalid_grant): de inlogcode was al gebruikt of verlopen. Probeer opnieuw te koppelen.'
  if (code === 'invalid_client' || code === 'unauthorized_client')
    return `Google weigerde de koppeling (${code}): GOOGLE_CLIENT_ID of GOOGLE_CLIENT_SECRET in Vercel klopt niet (meer). Zet ze terug zoals in Google Cloud en deploy opnieuw.`
  return `Google weigerde de koppeling (${code}).`
}

async function token(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      ...body,
    }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as TokenResponse
  if (!res.ok) throw new Error(googleTokenError(String(json.error ?? res.status), body.refresh_token ? 'refresh' : 'code'))
  return json
}

/** Vraagt een access token met een refresh token (gooit bij een ingetrokken/verlopen koppeling). */
export async function refreshAccessToken(refreshToken: string) {
  const t = await token({ refresh_token: refreshToken, grant_type: 'refresh_token' })
  return { accessToken: t.access_token, expiresIn: (t as { expires_in?: number }).expires_in ?? 3600 }
}

/** Trekt een token in bij Google (bij ontkoppelen). Gooit niet: een al ingetrokken token is ook goed. */
export async function revokeToken(tokenValue: string) {
  try {
    const res = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokenValue }),
      cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
    })
    return res.ok || res.status === 400 // 400 = al ongeldig
  } catch {
    return false
  }
}

/** Wisselt de code om en geeft het Google-adres + refresh token terug. */
export async function exchangeCode(code: string, redirectUri: string) {
  const t = await token({ code, redirect_uri: redirectUri, grant_type: 'authorization_code' })
  if (!t.refresh_token) throw new Error('Google gaf geen blijvende toegang terug. Probeer opnieuw te koppelen.')
  // Het id_token komt rechtstreeks van Google over TLS; we lezen enkel het e-mailadres.
  const payload = JSON.parse(Buffer.from((t.id_token ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}')
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null
  if (!email || payload.email_verified === false) throw new Error('Kon het Google-adres niet bepalen.')
  return { email, refreshToken: t.refresh_token, scopes: t.scope, accessToken: t.access_token }
}

export type Connection = { email: string; scopes: string; connected_at: string }

/**
 * Refresh tokens van contact@ en casper@ worden versleuteld bewaard (zelfde sleutel als Mijn koppelingen,
 * IKR_TOKEN_KEY). Zonder sleutel blijft het zoals vroeger; oude onversleutelde tokens blijven leesbaar.
 */
const isTokenKeyReady = () => tokenKeyProblem() === null
const isSealed = (v: string) => v.startsWith('v1.')
const sealToken = (plain: string) => (isTokenKeyReady() ? encryptSecret(plain) : plain)
const openToken = (stored: string) => (isSealed(stored) ? decryptSecret(stored) : stored)

const g = globalThis as unknown as { __ikrGoogle?: Map<string, Connection & { refresh_token: string }> }
const memory = () => (g.__ikrGoogle ??= new Map())
const googleInMemory = () => !isSupabaseConfigured() && isDemoMode()

export async function saveConnection(email: string, refreshToken: string, scopes: string, by: string) {
  forgetAccessToken(email)
  if (googleInMemory()) {
    memory().set(email, { email, scopes, refresh_token: refreshToken, connected_at: new Date().toISOString() })
    return
  }
  const { error } = await createServiceSupabase()
    .from('google_connections')
    .upsert({ email, refresh_token: sealToken(refreshToken), scopes, connected_by: by, connected_at: new Date().toISOString() })
  if (error) throw new Error(error.message)
}

/** Welke accounts gekoppeld zijn (zonder tokens). */
export async function listConnections(): Promise<Connection[]> {
  if (googleInMemory()) return [...memory().values()].map(({ email, scopes, connected_at }) => ({ email, scopes, connected_at }))
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return []
  const { data, error } = await createServiceSupabase().from('google_connections').select('email, scopes, connected_at')
  if (error) throw new Error(error.message)
  return data ?? []
}

/**
 * Access tokens per account, in het geheugen van deze instantie. Zonder cache vroeg elke Google-call
 * (bv. 25 threads in de inbox) eerst de database én Google om een nieuw token.
 * Hooguit 30 minuten bewaard (Google geeft er 60), en meteen weg bij een fout of een nieuwe koppeling.
 */
const TOKEN_TTL_MS = 30 * 60_000
const tokenStore = globalThis as unknown as { __ikrAccessTokens?: Map<string, { token: Promise<string>; until: number }> }
const tokens = () => (tokenStore.__ikrAccessTokens ??= new Map())

/** Gecachet token vergeten (na opnieuw koppelen, ontkoppelen of een 401 van Google). */
export function forgetAccessToken(email: string) {
  tokens().delete(email)
  // Ook het gedeelde token vergeten (bv. na een 401 of opnieuw koppelen), anders pakt een andere instantie het op.
  if (hasTokenColumns && process.env.SUPABASE_SERVICE_ROLE_KEY)
    void createServiceSupabase().from('google_connections').update({ access_token_enc: null, access_token_expires_at: null }).eq('email', email).then(() => undefined, () => undefined)
}

type ConnRow = { refresh_token: string; access_token_enc?: string | null; access_token_expires_at?: string | null }
/** Bestaan de kolommen voor het gedeelde token al (migratie 20261117000300)? Zo niet: zoals vroeger. */
let hasTokenColumns = true

async function readConnection(email: string): Promise<ConnRow | null> {
  const db = createServiceSupabase().from('google_connections')
  if (hasTokenColumns) {
    const r = await db.select('refresh_token, access_token_enc, access_token_expires_at').eq('email', email).maybeSingle()
    if (!r.error) return r.data as ConnRow | null
    if (!/access_token/.test(r.error.message)) throw new Error(r.error.message)
    hasTokenColumns = false
  }
  const { data } = await createServiceSupabase().from('google_connections').select('refresh_token').eq('email', email).maybeSingle()
  return data as ConnRow | null
}

/** Nog minstens 5 minuten geldig? Dan het gedeelde token gebruiken. */
function sharedToken(row: ConnRow) {
  if (!row.access_token_enc || !row.access_token_expires_at || !isTokenKeyReady()) return null
  if (Date.parse(row.access_token_expires_at) - Date.now() < 5 * 60_000) return null
  try {
    return decryptSecret(row.access_token_enc)
  } catch {
    return null
  }
}

export async function accessToken(email: string): Promise<string> {
  const hit = tokens().get(email)
  if (hit && hit.until > Date.now()) return hit.token
  // Gelijktijdige calls (bv. threads ophalen) wachten op hetzelfde token in plaats van elk een eigen te vragen.
  const entry = { token: Promise.resolve(''), until: Date.now() + 60_000 }
  entry.token = (async () => {
    const data = await readConnection(email)
    if (!data) throw new Error(`${email} is nog niet gekoppeld (Instellingen).`)
    // Gedeeld token uit de database (gezet door een andere serverinstantie): geen ronde naar Google nodig.
    const shared = sharedToken(data)
    if (shared) {
      entry.until = Math.min(Date.now() + TOKEN_TTL_MS, Date.parse(data.access_token_expires_at!) - 5 * 60_000)
      return shared
    }
    try {
      const t = await token({ refresh_token: openToken(data.refresh_token), grant_type: 'refresh_token' })
      // Oude koppeling met een onversleuteld token: meteen versleuteld terugschrijven.
      if (!isSealed(data.refresh_token) && isTokenKeyReady())
        void createServiceSupabase().from('google_connections').update({ refresh_token: sealToken(data.refresh_token) }).eq('email', email).eq('refresh_token', data.refresh_token).then(() => undefined, () => undefined)
      const expiresIn = (t as { expires_in?: number }).expires_in ?? 3600
      entry.until = Date.now() + Math.min(TOKEN_TTL_MS, (expiresIn - 300) * 1000)
      if (hasTokenColumns && isTokenKeyReady())
        void createServiceSupabase()
          .from('google_connections')
          .update({ access_token_enc: encryptSecret(t.access_token), access_token_expires_at: new Date(Date.now() + expiresIn * 1000).toISOString() })
          .eq('email', email)
          .then(() => undefined, () => undefined)
      return t.access_token
    } catch (e) {
      // Zeg welk account: bv. "contact@iknowright.be: … Koppel dat account opnieuw in Instellingen."
      throw new Error(`${email}: ${e instanceof Error ? e.message : String(e)}`)
    }
  })()
  tokens().set(email, entry)
  entry.token.catch(() => {
    if (tokens().get(email) === entry) forgetAccessToken(email)
  })
  return entry.token
}

/**
 * Maakt een agenda-item in de agenda van `calendarOwner`, met uitnodigingen voor `attendees`.
 * Bij online wordt er meteen een Google Meet aangemaakt.
 */
export async function createEvent(opts: {
  calendarOwner: string
  summary: string
  startsAt: string
  minutes: number
  attendees: string[]
  meet: boolean
}): Promise<{ eventId: string; meetUrl: string | null }> {
  const at = await accessToken(opts.calendarOwner)
  const end = new Date(new Date(opts.startsAt).getTime() + opts.minutes * 60_000).toISOString()
  const res = await fetch(
    'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: opts.summary,
        start: { dateTime: opts.startsAt, timeZone: 'Europe/Brussels' },
        end: { dateTime: end, timeZone: 'Europe/Brussels' },
        attendees: opts.attendees.map((email) => ({ email })),
        ...(opts.meet
          ? { conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } } }
          : {}),
      }),
      cache: 'no-store', signal: timeout(),
    },
  )
  const json = (await res.json()) as { id?: string; hangoutLink?: string; error?: { message?: string } }
  if (!res.ok || !json.id) throw new Error(`Agenda-item maken mislukt: ${json.error?.message ?? res.status}`)
  return { eventId: json.id, meetUrl: json.hangoutLink ?? null }
}

/** Het agenda-item bestaat niet meer (verwijderd of geannuleerd): opnieuw aanmaken in plaats van aanpassen. */
export class EventGoneError extends Error {}

/**
 * Past een bestaand agenda-item aan (PATCH, met updates naar alle genodigden). `meet`: true = Meet erbij
 * (een bestaande blijft behouden), false = Meet weg, undefined = niet aanraken.
 */
export async function updateEvent(opts: {
  calendarOwner: string
  eventId: string
  summary?: string
  startsAt: string
  minutes: number
  meet?: boolean
}): Promise<{ eventId: string; meetUrl: string | null }> {
  const at = await accessToken(opts.calendarOwner)
  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(opts.eventId)}`
  let conferenceData: unknown
  if (opts.meet === false) conferenceData = null
  else if (opts.meet) {
    // Enkel een nieuwe Meet vragen als er nog geen is (anders krijgt iedereen een andere link).
    const cur = await fetch(url, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
    if (cur.status === 404 || cur.status === 410) throw new EventGoneError('Het agenda-item bestaat niet meer.')
    const ev = (await cur.json()) as { hangoutLink?: string; status?: string; error?: { message?: string } }
    if (!cur.ok) throw new Error(`Agenda-item lezen mislukt: ${ev.error?.message ?? cur.status}`)
    if (ev.status === 'cancelled') throw new EventGoneError('Het agenda-item is geannuleerd.')
    if (!ev.hangoutLink) conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
  }
  const end = new Date(new Date(opts.startsAt).getTime() + opts.minutes * 60_000).toISOString()
  const res = await fetch(`${url}?conferenceDataVersion=1&sendUpdates=all`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(opts.summary ? { summary: opts.summary } : {}),
      start: { dateTime: opts.startsAt, timeZone: 'Europe/Brussels' },
      end: { dateTime: end, timeZone: 'Europe/Brussels' },
      ...(conferenceData !== undefined ? { conferenceData } : {}),
    }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  if (res.status === 404 || res.status === 410) throw new EventGoneError('Het agenda-item bestaat niet meer.')
  const json = (await res.json()) as { id?: string; hangoutLink?: string; status?: string; error?: { message?: string } }
  if (!res.ok || !json.id) throw new Error(`Agenda-item aanpassen mislukt: ${json.error?.message ?? res.status}`)
  if (json.status === 'cancelled') throw new EventGoneError('Het agenda-item is geannuleerd.')
  return { eventId: json.id, meetUrl: opts.meet === false ? null : (json.hangoutLink ?? null) }
}

/** Verwijdert een agenda-item; `notify` = deelnemers een annulering sturen. */
export async function deleteEvent(calendarOwner: string, eventId: string, notify: boolean) {
  const at = await accessToken(calendarOwner)
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=${notify ? 'all' : 'none'}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS) },
  )
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new Error(`Agenda-item verwijderen mislukt (${res.status}).`)
}

export type CalendarEvent = {
  id: string
  summary: string
  start: string
  end: string
  meetUrl: string | null
  attendees: string[]
  status: string
}

/** Afspraken (los, niet herhalend) in de agenda van `calendarOwner` tussen twee tijdstippen. Enkel lezen. */
export async function listEvents(calendarOwner: string, timeMin: Date, timeMax: Date): Promise<CalendarEvent[]> {
  const at = await accessToken(calendarOwner)
  const p = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', maxResults: '250', timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString() })
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${p}`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
  const json = (await res.json()) as {
    items?: { id: string; summary?: string; status?: string; hangoutLink?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; attendees?: { email?: string }[] }[]
    error?: { message?: string }
  }
  if (!res.ok) throw new Error(`Agenda lezen mislukt: ${json.error?.message ?? res.status}`)
  return (json.items ?? [])
    .filter((e) => e.start?.dateTime && e.end?.dateTime) // geen hele-dag-items
    .map((e) => ({
      id: e.id,
      summary: e.summary ?? '',
      start: new Date(e.start!.dateTime!).toISOString(),
      end: new Date(e.end!.dateTime!).toISOString(),
      meetUrl: e.hangoutLink ?? null,
      attendees: (e.attendees ?? []).map((a) => (a.email ?? '').toLowerCase()).filter(Boolean),
      status: e.status ?? 'confirmed',
    }))
}

/** Tekst veilig in een Drive-zoekopdracht (tussen enkele aanhalingstekens): backslash en aanhalingsteken escapen. */
export const escDriveQuery = (v: string) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

/** Zoekt (of maakt) een map in de Drive van `owner`. Met drive.file ziet het dashboard enkel zijn eigen mappen. */
async function driveFolder(at: string, name: string) {
  const q = `name = '${escDriveQuery(name)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  const found = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`, {
    headers: { Authorization: `Bearer ${at}` },
    cache: 'no-store', signal: timeout(),
  }).then((r) => r.json() as Promise<{ files?: { id: string }[] }>)
  if (found.files?.[0]) return found.files[0].id
  const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as { id?: string; error?: { message?: string } }
  if (!json.id) throw new Error(`Map maken in de Drive mislukt: ${json.error?.message ?? res.status}`)
  return json.id
}

/**
 * Start een upload naar de Drive van `owner`. De browser stuurt het bestand daarna rechtstreeks
 * naar de teruggegeven URL (zo gaat de opname niet door de server, die een limiet van 4,5 MB heeft).
 */
export async function startDriveUpload(opts: { owner: string; folder: string; name: string; mimeType: string; origin: string }) {
  const at = await accessToken(opts.owner)
  const parent = await driveFolder(at, opts.folder)
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${at}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': opts.mimeType,
      // Nodig zodat de browser daarna rechtstreeks naar Google mag uploaden (CORS).
      Origin: opts.origin,
    },
    body: JSON.stringify({ name: opts.name, parents: [parent] }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const url = res.headers.get('location')
  if (!res.ok || !url) throw new Error(`Upload starten mislukt (${res.status}).`)
  return url
}

/** Deelt een bestand met iedereen van het domein (lezen) en geeft de link terug. */
export async function shareWithDomain(owner: string, fileId: string, domain: string) {
  const at = await accessToken(owner)
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?sendNotificationEmail=false`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'domain', role: 'reader', domain }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Delen in de Drive mislukt (${res.status}).`)
  return `https://drive.google.com/open?id=${fileId}`
}

/** Zet tekst als Google Doc in een map van de Drive van `owner`; geeft het bestands-id terug. */
export async function uploadDoc(opts: { owner: string; folder: string; name: string; text: string }) {
  const at = await accessToken(opts.owner)
  const parent = await driveFolder(at, opts.folder)
  const boundary = `ikr${crypto.randomUUID()}`
  const meta = JSON.stringify({ name: opts.name, parents: [parent], mimeType: 'application/vnd.google-apps.document' })
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${opts.text}\r\n--${boundary}--`
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as { id?: string; error?: { message?: string } }
  if (!json.id) throw new Error(`Transcript opslaan in de Drive mislukt: ${json.error?.message ?? res.status}`)
  return json.id
}

// ─── IKR-Drive (contact@, volledige Drive-rechten) ───────────────────────────
type DriveFile = { id: string; name: string; parents?: string[] }

async function driveGet<T>(at: string, path: string): Promise<T> {
  const sep = path.includes('?') ? '&' : '?'
  const res = await fetch(`https://www.googleapis.com/drive/v3/${path}${sep}supportsAllDrives=true`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
  const json = (await res.json()) as T & { error?: { message?: string } }
  if (!res.ok) throw new Error(`Drive: ${json.error?.message ?? res.status}`)
  return json
}

async function folderNamed(at: string, name: string, parent?: string): Promise<DriveFile[]> {
  const q = [`name = '${escDriveQuery(name)}'`, "mimeType = 'application/vnd.google-apps.folder'", 'trashed = false', parent ? `'${parent}' in parents` : '']
    .filter(Boolean)
    .join(' and ')
  const r = await driveGet<{ files?: DriveFile[] }>(at, `files?q=${encodeURIComponent(q)}&fields=files(id,name,parents)&includeItemsFromAllDrives=true&corpora=allDrives&pageSize=50`)
  return r.files ?? []
}

/**
 * Zoekt een mappenpad (bv. Sales / Sales calls / Fireflies) in de Drive van `owner`, ook in gedeelde
 * drives; ontbrekende mappen worden aangemaakt (onder het diepste gevonden deel, anders in Mijn Drive).
 */
export async function ensureDrivePath(owner: string, path: string[]): Promise<string> {
  const at = await accessToken(owner)
  // 1. Bestaat de laatste map al met de juiste ouders?
  for (const leaf of await folderNamed(at, path[path.length - 1])) {
    let ok = true
    let cur: DriveFile = leaf
    for (let i = path.length - 2; i >= 0 && ok; i--) {
      const parentId = cur.parents?.[0]
      if (!parentId) {
        ok = false
        break
      }
      const p = await driveGet<DriveFile>(at, `files/${encodeURIComponent(parentId)}?fields=id,name,parents`).catch(() => null)
      if (!p || p.name !== path[i]) ok = false
      else cur = p
    }
    if (ok) return leaf.id
  }
  // 2. Anders stap voor stap zoeken en aanmaken.
  let parent: string | undefined
  for (const name of path) {
    const found = (await folderNamed(at, name, parent))[0]
    if (found) {
      parent = found.id
      continue
    }
    const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true', {
      method: 'POST',
      headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) }),
      cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
    })
    const json = (await res.json()) as { id?: string; error?: { message?: string } }
    if (!json.id) throw new Error(`Map "${name}" maken mislukt: ${json.error?.message ?? res.status}`)
    parent = json.id
  }
  return parent!
}

/**
 * Tekst als Google Doc in een map (ook in een gedeelde drive); geeft de link terug.
 * Met `source: 'text/markdown'` zet Drive markdown om naar opmaak (koppen, lijsten, klikbare links).
 */
export async function createDocInFolder(owner: string, folderId: string, name: string, text: string, source: 'text/plain' | 'text/markdown' = 'text/plain') {
  const at = await accessToken(owner)
  const boundary = `ikr${crypto.randomUUID()}`
  const meta = JSON.stringify({ name, parents: [folderId], mimeType: 'application/vnd.google-apps.document' })
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: ${source}; charset=UTF-8\r\n\r\n${text}\r\n--${boundary}--`
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as { id?: string; webViewLink?: string; error?: { message?: string } }
  if (!json.id) throw new Error(`Doc in de Drive zetten mislukt: ${json.error?.message ?? res.status}`)
  return json.webViewLink ?? `https://docs.google.com/document/d/${json.id}/edit`
}

/** Tijdelijk "iedereen met de link kan bekijken" (bv. zodat Fireflies een opname kan ophalen). Geeft het permissie-id. */
export async function makeFilePublic(owner: string, fileId: string) {
  const at = await accessToken(owner)
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&fields=id`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'anyone', role: 'reader' }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as { id?: string; error?: { message?: string } }
  if (!json.id) throw new Error(`Opname delen mislukt: ${json.error?.message ?? res.status}`)
  return json.id
}

export async function removeFilePermission(owner: string, fileId: string, permissionId: string) {
  const at = await accessToken(owner)
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}?supportsAllDrives=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${at}` },
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  if (!res.ok && res.status !== 404) throw new Error(`Delen intrekken mislukt (${res.status}).`)
}

// ─── Drive lezen (IKR-Drive, bv. contracten) ────────────────────────────────
export type DriveDoc = { id: string; name: string; mimeType: string; modifiedTime: string; webViewLink: string }

/**
 * Zoekt bestanden in de Drive van `owner` (ook gedeelde drives), nieuwste eerst. `q` = Drive-zoekopdracht.
 * Met `fullText contains` sorteert Drive niet (orderBy is dan niet toegelaten): dan op relevantie.
 */
export async function driveSearch(owner: string, q: string, limit = 10): Promise<DriveDoc[]> {
  const at = await accessToken(owner)
  const order = /fullText contains/.test(q) ? '' : '&orderBy=modifiedTime desc'
  const r = await driveGet<{ files?: DriveDoc[] }>(
    at,
    `files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,modifiedTime,webViewLink)${order}&includeItemsFromAllDrives=true&corpora=allDrives&pageSize=${limit}`,
  )
  return r.files ?? []
}

const DOC = 'application/vnd.google-apps.document'
const SLIDES = 'application/vnd.google-apps.presentation'
const CONVERTIBLE = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword']
/** PowerPoint wordt een tijdelijke Google Slides-kopie (daarvan kan Google de tekst geven). */
const TO_SLIDES = ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-powerpoint']

/**
 * Tekst van een Drive-bestand. Google Docs: export als tekst. PDF en Word: tijdelijke Google Docs-kopie
 * (Google leest de tekst, ook gescand), exporteren en de kopie meteen weer verwijderen.
 */
export async function driveText(owner: string, file: Pick<DriveDoc, 'id' | 'mimeType'>, maxChars = 15_000): Promise<string | null> {
  const at = await accessToken(owner)
  const exportText = async (id: string) => {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=text/plain`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
    if (!res.ok) throw new Error(`Drive export: ${res.status}`)
    return clip(await res.text(), maxChars)
  }
  if (file.mimeType === DOC || file.mimeType === SLIDES || file.mimeType === 'application/vnd.google-apps.spreadsheet') {
    if (file.mimeType !== 'application/vnd.google-apps.spreadsheet') return exportText(file.id)
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}/export?mimeType=text/csv`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
    return res.ok ? clip(await res.text(), maxChars) : null
  }
  if (file.mimeType.startsWith('text/') || file.mimeType === 'application/json') {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
    return res.ok ? clip(await res.text(), maxChars) : null
  }
  const target = TO_SLIDES.includes(file.mimeType) ? SLIDES : CONVERTIBLE.includes(file.mimeType) ? DOC : null
  if (!target) return null
  const copy = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}/copy?fields=id&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mimeType: target, name: `tmp-ikr-dashboard-${file.id}` }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  }).then((r) => r.json() as Promise<{ id?: string; error?: { message?: string } }>)
  if (!copy.id) throw new Error(`Drive omzetten: ${copy.error?.message ?? 'mislukt'}`)
  try {
    return await exportText(copy.id)
  } finally {
    await fetch(`https://www.googleapis.com/drive/v3/files/${copy.id}?supportsAllDrives=true`, { method: 'DELETE', headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS) }).catch(() => undefined)
  }
}

/**
 * Vervangt een genodigde in een bestaand agenda-item (bv. nieuw uitnodigingsadres van een teamlid).
 * Het nieuwe adres krijgt een uitnodiging, het oude een annulering. Bestaat het item niet meer: niets doen.
 */
export async function swapAttendee(calendarOwner: string, eventId: string, from: string, to: string) {
  const at = await accessToken(calendarOwner)
  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
  if (res.status === 404 || res.status === 410) return false
  const ev = (await res.json()) as { attendees?: { email: string }[]; status?: string; error?: { message?: string } }
  if (!res.ok) throw new Error(`Agenda-item lezen mislukt: ${ev.error?.message ?? res.status}`)
  if (ev.status === 'cancelled') return false
  const lower = (s: string) => s.toLowerCase()
  const kept = (ev.attendees ?? []).filter((a) => lower(a.email) !== lower(from) && lower(a.email) !== lower(to))
  const patch = await fetch(`${url}?sendUpdates=all`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ attendees: [...kept, { email: to }] }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  if (!patch.ok) throw new Error(`Genodigde aanpassen mislukt (${patch.status}).`)
  return true
}

/** Hele-dag-item (bv. een draaidag) in de agenda van `calendarOwner`, met uitnodigingen. */
export async function createAllDayEvent(opts: { calendarOwner: string; summary: string; date: string; attendees: string[]; description?: string }) {
  const at = await accessToken(opts.calendarOwner)
  const next = new Date(Date.parse(`${opts.date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
  const res = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ summary: opts.summary, description: opts.description, start: { date: opts.date }, end: { date: next }, attendees: opts.attendees.map((email) => ({ email })), transparency: 'transparent' }),
    cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS),
  })
  const json = (await res.json()) as { id?: string; error?: { message?: string } }
  if (!res.ok || !json.id) throw new Error(`Agenda-item maken mislukt: ${json.error?.message ?? res.status}`)
  return json.id
}

export type CalendarItem = { id: string; summary: string; status: string; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string }; hangoutLink?: string }

/** Alle items (ook hele dagen) in de agenda van `calendarOwner` tussen twee tijdstippen. Enkel lezen. */
export async function listCalendarItems(calendarOwner: string, timeMin: Date, timeMax: Date): Promise<CalendarItem[]> {
  const at = await accessToken(calendarOwner)
  const out: CalendarItem[] = []
  let pageToken: string | undefined
  do {
    const p = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', maxResults: '250', timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString(), ...(pageToken ? { pageToken } : {}) })
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${p}`, { headers: { Authorization: `Bearer ${at}` }, cache: 'no-store', signal: timeout() })
    const json = (await res.json()) as { items?: (CalendarItem & { summary?: string; status?: string })[]; nextPageToken?: string; error?: { message?: string } }
    if (!res.ok) throw new Error(`Agenda lezen mislukt: ${json.error?.message ?? res.status}`)
    out.push(...(json.items ?? []).map((e) => ({ ...e, summary: e.summary ?? '(zonder titel)', status: e.status ?? 'confirmed' })))
    pageToken = json.nextPageToken
  } while (pageToken && out.length < 1000)
  return out
}

export type DriveFileInfo = { id: string; name: string; mimeType: string; webViewLink: string; parents?: string[]; size?: string }

/** Gegevens van één bestand of map in de Drive van `owner`. */
export async function driveFileInfo(owner: string, fileId: string): Promise<DriveFileInfo> {
  const at = await accessToken(owner)
  return driveGet<DriveFileInfo>(at, `files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink,parents,size`)
}

/** Mappen waarin het dashboard zelf uploadt (via startDriveUpload). */
export const UPLOAD_FOLDERS = ['IKR Dashboard – Chat', 'IKR Dashboard – Prikbord', 'IKR Dashboard – Weeklies', 'IKR Dashboard – Calls'] as const
export type UploadFolder = (typeof UPLOAD_FOLDERS)[number]

/**
 * Een file-id uit de browser mag enkel gedeeld (of tijdelijk publiek gemaakt) worden als het een bestand
 * is dat net via het dashboard in de juiste map geüpload werd. Anders kan iemand eender welk bestand uit
 * de Drive van contact@ delen.
 */
export async function assertDashboardUpload(owner: string, fileId: string, folder: UploadFolder, maxAgeMs = 6 * 3600_000) {
  if (!/^[\w-]{10,}$/.test(fileId)) throw new Error('Ongeldig bestand.')
  const at = await accessToken(owner)
  const f = await driveGet<{ parents?: string[]; createdTime?: string }>(at, `files/${encodeURIComponent(fileId)}?fields=parents,createdTime`).catch(() => null)
  if (!f) throw new Error('Bestand niet gevonden.')
  if (!f.createdTime || Date.now() - Date.parse(f.createdTime) > maxAgeMs) throw new Error('Dit bestand werd niet net via het dashboard geüpload.')
  const parents = await Promise.all((f.parents ?? []).map((p) => driveGet<{ name: string }>(at, `files/${encodeURIComponent(p)}?fields=name`).catch(() => null)))
  if (!parents.some((p) => p?.name === folder)) throw new Error('Dit bestand staat niet in de uploadmap van het dashboard.')
}

/** Verplaatst een bestand naar een andere map (Drive van `owner`). Geeft de link terug. */
export async function moveDriveFile(owner: string, fileId: string, folderId: string) {
  const at = await accessToken(owner)
  const info = await driveGet<DriveFileInfo>(at, `files/${encodeURIComponent(fileId)}?fields=id,parents,webViewLink`)
  const p = new URLSearchParams({ addParents: folderId, supportsAllDrives: 'true', fields: 'id,webViewLink' })
  if (info.parents?.length) p.set('removeParents', info.parents.join(','))
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${p}`, { method: 'PATCH', headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store', signal: timeout(WRITE_TIMEOUT_MS) })
  const json = (await res.json()) as { webViewLink?: string; error?: { message?: string } }
  if (!res.ok) throw new Error(`Verplaatsen in de Drive mislukt: ${json.error?.message ?? res.status}`)
  return json.webViewLink ?? info.webViewLink
}
