import 'server-only'
import type { Client } from '../clients/types'
import { addDays } from '../production/rules'
import { briefingInput } from '../production/briefing'
import { briefingRef, briefingRefPrefix, briefingStatuses, OPEN_JOB, type BriefingStatus } from '../production/briefing-core'
import { today, type ProductionRepo } from '../production/service'
import { claimJob, jobsByRefPrefix, jobsOfType, type AiJob } from './jobs'
import { kickJobsLater } from './kick'

export type QueueBriefingResult = { job_id: string; nieuw: boolean }

/**
 * Knop "Maak briefing": één AI-taak `briefing` voor Grok Bot (klant + draaidag). Staat er voor die
 * draaidag al een open taak, dan komt er geen tweede (die wordt teruggegeven). Anders een nieuwe poging
 * (ref met volgnummer; de unieke index (type, ref) houdt ook een dubbele klik tegen), daarna de bestaande
 * webhook naar Grok Bot. Verstuurt niets naar klanten.
 */
export async function queueBriefing(
  repo: ProductionRepo,
  client: Pick<Client, 'id' | 'name' | 'freelancer'> & Partial<Client>,
  cycleNo: number,
  opts: { by: string; freelancers: string[] },
): Promise<QueueBriefingResult> {
  const prefix = briefingRefPrefix(client.id, cycleNo)
  const earlier = await jobsByRefPrefix('briefing', prefix)
  const open = earlier.find((j) => OPEN_JOB.includes(j.status))
  if (open) return { job_id: open.id, nieuw: false }
  const attempt = earlier.reduce((n, j) => Math.max(n, Number(j.ref?.slice(prefix.length)) || 0), 0) + 1
  const input = await briefingInput(repo, client, cycleNo, { attempt, freelancers: opts.freelancers })
  const job = await claimJob('briefing', briefingRef(client.id, cycleNo, attempt), input as unknown as Record<string, unknown>, opts.by)
  if (!job) {
    // Net tegelijk aangemaakt (dubbele klik): die taak teruggeven.
    const again = (await jobsByRefPrefix('briefing', prefix)).find((j) => OPEN_JOB.includes(j.status))
    if (again) return { job_id: again.id, nieuw: false }
    throw new Error('Er werd net al een briefing gevraagd; vernieuw de pagina.')
  }
  // Eén signaal naar Grok Bot (bestaande webhook, event ai_jobs_pending), na het antwoord aan de knop.
  kickJobsLater([job.id])
  return { job_id: job.id, nieuw: true }
}

/** Status van de knop per klant + draaidag ("clientId:nr"), van de taken van de laatste 6 maanden. */
export async function loadBriefingStatuses(): Promise<Record<string, BriefingStatus>> {
  const jobs: AiJob[] = await jobsOfType('briefing', `${addDays(today(), -183)}T00:00:00Z`)
  return briefingStatuses(jobs)
}
