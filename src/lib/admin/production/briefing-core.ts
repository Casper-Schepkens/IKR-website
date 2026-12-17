/**
 * Knop "Maak briefing" (pure logica, geen DB): refs van de AI-taak, de titel van het doc en de status
 * die de knop toont. Zie briefing.ts (opdracht en resultaat) en ai/briefing.ts (taak aanmaken).
 */

/** Stap van de draaidag waar de link van de briefing bij komt (Cédric, 7 dagen voor de draaidag). */
export const BRIEF_STEP = 'briefing'
/** Stap van dezelfde draaidag met de link naar Milans ideeëndoc. */
export const BRIEF_IDEA_STEP = 'ideeen_uitwerken'
/** Template "Briefing IKR – template (KORT)" in de IKR-Drive. */
export const BRIEF_TEMPLATE_ID = '1DBre2RrDKubKagQDmkpgkFj9xjqoB_JW2-F_w4LC_Is'
export const BRIEF_TEMPLATE_LINK = `https://docs.google.com/document/d/${BRIEF_TEMPLATE_ID}/edit`
/** Begin van de notitie die het dashboard bij de stap zet als de briefing klaar is. */
export const BRIEF_NOTE = 'Briefing klaar door Grok Bot'

/** Alle pogingen voor één draaidag beginnen zo (voor het opzoeken). */
export const briefingRefPrefix = (clientId: string, cycleNo: number) => `briefing:${clientId}:${cycleNo}:`
/** Eén ref per poging: de unieke index (type, ref) maakt twee taken voor dezelfde poging onmogelijk. */
export const briefingRef = (clientId: string, cycleNo: number, attempt: number) => `${briefingRefPrefix(clientId, cycleNo)}${attempt}`
/** Klant en draaidag uit een ref, of null. */
export function parseBriefingRef(ref: string | null): { clientId: string; cycleNo: number; attempt: number } | null {
  const m = ref?.match(/^briefing:([^:]+):(\d+):(\d+)$/)
  return m ? { clientId: m[1], cycleNo: Number(m[2]), attempt: Number(m[3]) } : null
}
/** Drive-id uit een link (…/d/<id>/…, ?id=<id> of …/folders/<id>), of null. */
export function driveFileId(link: string | null | undefined): string | null {
  return link?.match(/\/(?:d|folders)\/([\w-]{10,})/)?.[1] ?? link?.match(/[?&]id=([\w-]{10,})/)?.[1] ?? null
}
export const briefingKey = (clientId: string, cycleNo: number) => `${clientId}:${cycleNo}`

const WEEKDAY = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag']
/** "Briefing {klant} – draaidag {nr} ({dag} {dd-mm-jjjj})", met " (versie n)" vanaf de tweede poging. */
export function briefingTitle(client: string, cycleNo: number, date: string, attempt = 1) {
  const [y, m, d] = date.split('-')
  const day = WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()]
  return `Briefing ${client} – draaidag ${cycleNo} (${day} ${d}-${m}-${y})${attempt > 1 ? ` (versie ${attempt})` : ''}`
}

/** Wat de knop toont voor één draaidag. */
export type BriefingStatus =
  | { state: 'busy'; job_id: string }
  | { state: 'done'; job_id: string; link: string; opmerking: string | null }
  | { state: 'error'; job_id: string; error: string }

type JobLike = { id: string; ref: string | null; status: string; output: Record<string, unknown> | null; error: string | null; created_at: string }

export const OPEN_JOB = ['pending', 'running', 'waiting_limit']

/** Status van één taak (weggeklikt = geen status). */
export function jobBriefingStatus(j: JobLike): BriefingStatus | null {
  if (OPEN_JOB.includes(j.status)) return { state: 'busy', job_id: j.id }
  if (j.status === 'done') {
    const o = (j.output ?? {}) as { link?: string; opmerking?: string | null }
    return o.link ? { state: 'done', job_id: j.id, link: o.link, opmerking: o.opmerking ?? null } : null
  }
  if (j.status === 'error') return { state: 'error', job_id: j.id, error: j.error ?? 'Mislukt.' }
  return null
}

/**
 * Per klant + draaidag de status van de laatste poging (weggeklikte pogingen tellen niet).
 * Staat er nog een poging open, dan is het altijd "bezig" (ook als een latere al klaar zou zijn).
 */
export function briefingStatuses(jobs: JobLike[]): Record<string, BriefingStatus> {
  const groups = new Map<string, JobLike[]>()
  for (const j of jobs) {
    const r = parseBriefingRef(j.ref)
    if (!r) continue
    const k = briefingKey(r.clientId, r.cycleNo)
    groups.set(k, [...(groups.get(k) ?? []), j])
  }
  const out: Record<string, BriefingStatus> = {}
  for (const [k, list] of groups) {
    const open = list.find((j) => OPEN_JOB.includes(j.status))
    const latest = [...list].sort((a, b) => b.created_at.localeCompare(a.created_at) || attemptOf(b) - attemptOf(a)).map(jobBriefingStatus).find(Boolean)
    const s = open ? jobBriefingStatus(open) : latest
    if (s) out[k] = s
  }
  return out
}
const attemptOf = (j: JobLike) => parseBriefingRef(j.ref)?.attempt ?? 0

/** Notitie bij de stap: een vorige Grok-notitie vervangen, de rest (van het team) laten staan. */
export function briefingNote(current: string | null | undefined, opmerking: string | null | undefined) {
  const own = (current ?? '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith(BRIEF_NOTE))
    .join('\n')
  const line = `${BRIEF_NOTE} (nalezen en zelf doorsturen)${opmerking?.trim() ? `: ${opmerking.trim().replace(/\s*\n\s*/g, ' ')}` : ''}`
  return [own, line].filter(Boolean).join('\n').slice(0, 4000)
}
