'use client'

import { createContext, useContext, useEffect, useState, useTransition, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { makeBriefingAction } from '@/app/admin/production-actions'
import { briefingKey, BRIEF_STEP, type BriefingStatus } from '@/lib/admin/production/briefing-core'
import { isNextCycle, type Step } from '@/lib/admin/production/core'
import { buttonClass, muted, Spinner } from '../ui'
import { cn } from '@/utilities/ui'

/** Status van "Maak briefing" per klant + draaidag ("clientId:nr"), geladen op de Productie-pagina. */
const BriefingContext = createContext<Record<string, BriefingStatus> | null>(null)

export function BriefingProvider({ statuses, children }: { statuses: Record<string, BriefingStatus>; children: ReactNode }) {
  return <BriefingContext.Provider value={statuses}>{children}</BriefingContext.Provider>
}

/** Zolang Grok Bot bezig is: zo vaak de pagina vernieuwen om de link te tonen zodra die er is. */
const POLL_MS = 15_000

/**
 * Knop "Maak briefing" bij de stap "briefing" van een draaidag (elk teamlid). Grok Bot maakt de briefing
 * als Google Doc; het dashboard zet de link bij de stap. Er wordt niets verstuurd en niets afgevinkt.
 */
export function BriefingButton({ clientId, step }: { clientId: string; step: Step }) {
  const statuses = useContext(BriefingContext)
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const cycle = step.cycle
  const status = statuses && cycle ? statuses[briefingKey(clientId, cycle.no)] : undefined
  const busy = status?.state === 'busy'

  useEffect(() => {
    if (!busy) return
    const t = setInterval(() => router.refresh(), POLL_MS)
    return () => clearInterval(t)
  }, [busy, router])

  if (!statuses || step.key !== BRIEF_STEP || !cycle || isNextCycle(cycle)) return null
  const noDate = !cycle.shoot_on
  const make = () =>
    start(async () => {
      setError(null)
      const res = await makeBriefingAction(clientId, cycle.no)
      if (!res.ok) setError(res.error ?? 'Er ging iets mis.')
      router.refresh()
    })

  return (
    <div className="ml-6 flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {busy || pending ? (
          <button type="button" disabled data-pending="true" className={buttonClass('soft', true, 'min-h-8 px-3')} aria-live="polite">
            <Spinner />
            Bezig…
          </button>
        ) : status?.state === 'done' ? (
          <>
            <a href={status.link} target="_blank" rel="noreferrer" className={buttonClass('navy', true, 'min-h-8 px-3')}>
              Briefing openen
            </a>
            <button type="button" onClick={make} disabled={noDate} className={buttonClass('soft', true, 'min-h-8 px-3')}>
              Opnieuw maken
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={make}
            disabled={noDate}
            title={noDate ? 'Plan eerst de draaidag: zonder datum kan Grok Bot geen briefing maken.' : undefined}
            className={buttonClass('soft', true, 'min-h-8 px-3')}
          >
            {status?.state === 'error' ? 'Opnieuw maken' : 'Maak briefing'}
          </button>
        )}
        {busy && <span className={cn('text-xs', muted)}>Grok Bot maakt de briefing; de link verschijnt hier.</span>}
      </div>
      {noDate && !busy && (
        <p className={cn('m-0 text-xs', muted)}>Nog geen datum voor draaidag {cycle.no}: plan eerst de draaidag, dan kan Grok Bot de briefing maken.</p>
      )}
      {status?.state === 'error' && !busy && !pending && (
        <p role="alert" className="m-0 text-xs text-adm-warn">
          Briefing niet gelukt: {status.error}
        </p>
      )}
      {error && (
        <p role="alert" className="m-0 text-xs text-adm-warn">
          {error}
        </p>
      )}
    </div>
  )
}
