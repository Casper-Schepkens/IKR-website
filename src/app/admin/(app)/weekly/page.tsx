import Link from 'next/link'
import { requireAdmin } from '@/lib/admin/session'
import { currentWeekly, weeklyEnd, weeklyTimeRange } from '@/lib/admin/weekly/board'
import { ownerOf } from '@/lib/admin/weekly/types'
import { fmtDate, fmtTime, isoDay } from '@/lib/admin/format'
import { buttonClass, Card, muted, PageHeader, Pill, Title } from '@/components/admin/ui'
import { TodoBoard } from '@/components/admin/weekly/TodoBoard'
import { NewTodoForm } from '@/components/admin/weekly/NewTodoForm'
import { RetryCalendarButton } from '@/components/admin/weekly/RetryCalendarButton'
import { Prikbord } from '@/components/admin/weekly/Prikbord'
import { SopProposals } from '@/components/admin/sops/SopProposals'
import { PlanWeeklyForm } from '@/components/admin/weekly/PlanWeeklyForm'
import { planWeeklyAction, rescheduleWeeklyAction, startWeeklyAction } from '../../weekly-actions'
import { ProductionOnWeekly } from '@/components/admin/weekly/ProductionOnWeekly'
import { today as todayBrussels, weeklyProduction } from '@/lib/admin/production/service'
import { cn } from '@/utilities/ui'

export const metadata = { title: 'Weekly' }

export default async function WeeklyPage() {
  const { weekly, user, sops, clients, production } = await requireAdmin()
  const [weeklies, todos, pins, allSops, clientList] = await Promise.all([weekly.listWeeklies(), weekly.listTodos(), weekly.listPins().catch(() => []), sops.list().catch(() => []), clients.list().catch(() => [])])
  const next = currentWeekly(weeklies)

  // Meeting bezig: alles gebeurt op de meetingpagina. Hier niets aanpassen (zo werkt niemand per ongeluk
  // in de gewone weergave terwijl de rest al in de meeting zit).
  if (next?.status === 'started')
    return (
      <>
        <PageHeader eyebrow="Wekelijkse teammeeting" title="Weekly" />
        <Card className="flex flex-col items-start gap-4 bg-adm-inverse p-8 text-ikr-cream-light">
          <span className="text-sm font-semibold tracking-wide text-ikr-cyan uppercase">Weekly bezig</span>
          <p className="m-0 font-display text-4xl leading-tight font-black">Yo, de meeting is bezig 👋</p>
          <p className="m-0 max-w-xl text-base text-[#D9D3E6]">
            Alles gebeurt nu op de meetingpagina: to-do&apos;s afvinken, notities, prikbord. Hier pas je niets aan tot de weekly afgesloten is.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link href={`/admin/weekly/${next.id}`} className={buttonClass('cyan')}>
              Naar de meeting →
            </Link>
            {next.meet_url && (
              <a href={next.meet_url} target="_blank" rel="noreferrer" className="text-sm font-semibold text-ikr-cyan underline">
                Open Google Meet
              </a>
            )}
          </div>
        </Card>
      </>
    )

  // Uit Productie: berekend (geen to-do's), tot en met de dag van de volgende weekly.
  const prod = await weeklyProduction(production, clientList.map((c) => ({ id: c.id, name: c.name })), next).catch(() => null)

  return (
    <>
      <PageHeader eyebrow="Wekelijkse teammeeting" title="Weekly">
        <Link href="/admin/weekly/vorige" className={buttonClass('light', true)}>
          Vorige weeklies
        </Link>
      </PageHeader>

      {next ? (
        <Card className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-col gap-1.5">
            <span className={cn('text-[13px] font-medium', muted)}>
              Volgende weekly
            </span>
            <span className="text-xl font-bold">
              {fmtDate(next.starts_at, { weekday: 'long', day: 'numeric', month: 'long' })} · {weeklyTimeRange(next)}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={next.mode === 'online' ? 'teal' : 'purple'}>{next.mode === 'online' ? 'Online' : 'Live'}</Pill>
              {next.meet_url && (
                <a href={next.meet_url} target="_blank" rel="noreferrer" className="text-sm font-semibold text-adm-teal">
                  Google Meet
                </a>
              )}
            </div>
            {next.calendar_error && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-adm-warn">Agenda: {next.calendar_error}</span>
                <RetryCalendarButton weeklyId={next.id} online={next.mode === 'online'} />
              </div>
            )}
          </div>
          <form action={startWeeklyAction.bind(null, next.id)}>
            <button type="submit" className={buttonClass('navy')}>
              Meeting starten
            </button>
          </form>
          <details className="w-full">
            <summary className={cn(buttonClass('light', true), 'w-fit cursor-pointer list-none')}>Verzetten</summary>
            <div className="mt-3 flex flex-col gap-2">
              <p className={cn('m-0 text-sm', muted)}>
                Andere dag, uur of live/online. To-do&apos;s, notities en prikbord blijven bij deze weekly; iedereen krijgt een update van het agenda-item.
              </p>
              <PlanWeeklyForm
                key={`${next.starts_at}|${next.mode}`}
                action={rescheduleWeeklyAction.bind(null, next.id)}
                submitLabel="Verzetten"
                defaults={{ date: isoDay(new Date(next.starts_at)), time: fmtTime(next.starts_at), endTime: fmtTime(weeklyEnd(next)), mode: next.mode }}
              />
            </div>
          </details>
        </Card>
      ) : (
        <Card className="flex flex-col gap-3">
          <Title className="m-0 text-2xl">Plan de eerste weekly</Title>
          <p className={cn('m-0 text-sm', muted)}>
            Daarna plan je telkens de volgende in bij &quot;Conclude meeting&quot;.
          </p>
          <PlanWeeklyForm action={planWeeklyAction} submitLabel="Inplannen" />
        </Card>
      )}

      <SopProposals proposals={allSops.filter((s) => s.status === 'voorstel')} compact />
      <Prikbord pins={pins} me={ownerOf(user.email)} />

      <Card className="flex flex-col gap-3">
        <Title className="m-0 text-2xl">Nieuwe to-do</Title>
        <NewTodoForm defaultOwner={ownerOf(user.email)} />
      </Card>

      <TodoBoard
        todos={todos}
        weeklies={weeklies}
        me={user.email}
        productionCounts={prod ? Object.fromEntries(Object.entries(prod.byOwner).map(([k, v]) => [k, v.length])) : undefined}
        production={prod && <ProductionOnWeekly byOwner={prod.byOwner} until={prod.until} planned={prod.planned} today={todayBrussels()} me={ownerOf(user.email)} />}
      />
    </>
  )
}
