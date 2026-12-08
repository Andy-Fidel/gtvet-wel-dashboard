import { ArrowRight, Building2, ChevronDown, ShieldAlert, ShieldCheck, Users } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { userRoleLabel } from '@/lib/user-directory'
import type { AdminOverviewStats } from '@/types/dashboard'

const formatCount = new Intl.NumberFormat('en-GH')
const previewSize = 3

function institutionUsers(institution: string, governance?: string) {
  const params = new URLSearchParams({ institution })
  if (governance) params.set('governance', governance)
  return `/users?${params}`
}

function ReviewList({ rows }: { rows: ReactNode[] }) {
  return (
    <>
      <ul className="divide-y divide-slate-200">{rows.slice(0, previewSize)}</ul>
      {rows.length > previewSize && (
        <details className="group border-t border-slate-200">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-1 text-sm font-semibold text-indigo-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-600 [&::-webkit-details-marker]:hidden">
            <span className="group-open:hidden">Show {formatCount.format(rows.length - previewSize)} more</span>
            <span className="hidden group-open:inline">Show fewer</span>
            <ChevronDown className="h-4 w-4 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <ul className="divide-y divide-slate-200 border-t border-slate-200">{rows.slice(previewSize)}</ul>
        </details>
      )}
    </>
  )
}

const reviewLinkClass = 'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md text-sm font-semibold text-indigo-700 underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-600'
const panelClass = 'min-w-0 rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:p-5'

export function RegionalUserGovernance({ governance }: { governance?: AdminOverviewStats['userGovernance'] }) {
  const roles = [...(governance?.roleBreakdown ?? [])].sort((a, b) => b.count - a.count || a.role.localeCompare(b.role))
  const accounts = roles.reduce((sum, entry) => sum + entry.count, 0)
  const coverage = governance?.institutionsWithoutActiveAdmins ?? []
  const anomalies = governance?.privilegedUserAnomalies ?? []

  return (
    <section aria-labelledby="regional-governance-title" className="min-w-0 rounded-3xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 p-4 sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-slate-900 text-amber-300">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 id="regional-governance-title" className="text-lg font-bold tracking-tight text-slate-950 sm:text-xl">Regional User Governance</h2>
            <p className="mt-1 text-sm text-slate-600">Review administrator coverage and account access in your region.</p>
          </div>
        </div>
        <Button asChild variant="outline" className="min-h-11 w-full sm:w-auto motion-safe:active:scale-[.98]">
          <Link to="/users">Open Users <ArrowRight className="size-4" aria-hidden="true" /></Link>
        </Button>
      </header>
      {governance ? (
        <div className="space-y-4 p-4 sm:p-6">
          <ul className="grid grid-cols-1 gap-2 rounded-2xl border border-slate-200 bg-slate-50 p-2 sm:grid-cols-3">
            {[
              { label: 'User accounts', count: accounts, to: '/users' },
              { label: 'Inactive accounts', count: governance.inactiveUsers, to: '/users?status=Inactive' },
              { label: 'Password setup pending', count: governance.pendingPasswordResets, to: '/users?governance=password-reset-pending' },
            ].map(({ label, count, to }) => (
              <li key={label}>
                <Link to={to} className="flex min-h-14 items-center gap-3 rounded-xl bg-white px-3 py-2 text-slate-800 hover:bg-indigo-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-600 motion-safe:active:scale-[.98]">
                  <span className="flex-1 text-sm font-medium">{label}</span>
                  <span className="font-bold tabular-nums text-slate-950">{formatCount.format(count)}</span>
                  <ArrowRight className="size-4 shrink-0 text-indigo-700" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
          <div className="grid min-w-0 items-start gap-4 xl:grid-cols-3">
            <section className={panelClass} aria-labelledby="regional-governance-coverage">
              <h3 id="regional-governance-coverage" className="flex items-start gap-2 font-semibold text-slate-950">
                <Building2 className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden="true" />
                <span className="flex-1">Institutions without an active admin</span>
                <span className="rounded-full bg-amber-100 px-2 text-sm tabular-nums text-amber-900">{formatCount.format(coverage.length)}</span>
              </h3>
              {coverage.length ? <ReviewList rows={coverage.map(({ _id, name, code }) => (
                <li key={_id} className="break-words py-3">
                  <p className="text-sm font-semibold text-slate-900">{name}</p>
                  {code && <p className="text-xs text-slate-600">{code}</p>}
                  <Link to={institutionUsers(name)} aria-label={`Review users at ${name}`} className={reviewLinkClass}>
                    Review users <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                  </Link>
                </li>
              ))} /> : <p className="mt-3 text-sm text-slate-600">No institutions are flagged for missing active admins.</p>}
            </section>
            <section className={panelClass} aria-labelledby="regional-governance-anomalies">
              <h3 id="regional-governance-anomalies" className="flex items-start gap-2 font-semibold text-slate-950">
                <ShieldAlert className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden="true" />
                <span className="flex-1">Privileged access flags</span>
                <span className="rounded-full bg-amber-100 px-2 text-sm tabular-nums text-amber-900">{formatCount.format(anomalies.length)}</span>
              </h3>
              {anomalies.length ? <ReviewList rows={anomalies.map(entry => (
                <li key={entry.institution} className="break-words py-3">
                  <p className="text-sm font-semibold text-slate-900">{entry.institution}</p>
                  <p className="mt-1 text-xs text-slate-600">
                    {formatCount.format(entry.activePrivilegedCount)} active privileged accounts · {formatCount.format(entry.adminCount)} admins · {formatCount.format(entry.managerCount)} managers
                  </p>
                  {entry.reasons.length > 0 && <ul className="mt-2 list-inside list-disc space-y-1 text-xs text-amber-900">
                    {entry.reasons.map(reason => <li key={reason}>{reason}</li>)}
                  </ul>}
                  <Link to={institutionUsers(entry.institution, 'privileged-anomalies')} aria-label={`Review privileged access at ${entry.institution}`} className={reviewLinkClass}>
                    Review access <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                  </Link>
                </li>
              ))} /> : <p className="mt-3 text-sm text-slate-600">No privileged access flags to review.</p>}
            </section>
            <section className={panelClass} aria-labelledby="regional-governance-roles">
              <h3 id="regional-governance-roles" className="flex items-center gap-2 font-semibold text-slate-950">
                <Users className="size-5 shrink-0 text-indigo-700" aria-hidden="true" /> Users by role
              </h3>
              {roles.length ? <dl className="mt-2 divide-y divide-slate-200">
                {roles.map(({ role, count }) => (
                  <div key={role} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <dt className="min-w-0 break-words text-slate-700">{userRoleLabel(role)}</dt>
                    <dd className="shrink-0 font-semibold tabular-nums text-slate-950">{formatCount.format(count)}</dd>
                  </div>
                ))}
              </dl> : <p className="mt-3 text-sm text-slate-600">No user accounts to show.</p>}
            </section>
          </div>
        </div>
      ) : <p className="p-4 text-sm text-slate-600 sm:p-6">Governance data is unavailable. Open Users to review accounts in your region.</p>}
    </section>
  )
}
