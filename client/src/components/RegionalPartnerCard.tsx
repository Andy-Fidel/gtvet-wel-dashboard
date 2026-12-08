import { ChevronDown, MapPin } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { approvalLabels, locationLabel, partnerTypeLabels } from '@/lib/hqPartnerRegistry'
import type { IndustryPartner } from '@/pages/IndustryPartners'

interface Props {
  partner: IndustryPartner
  onRequestChange: () => void
  onEdit: () => void
  onCreateAccount: () => void
  accountPending: boolean
  accountCreated: boolean
}

const actionClass = 'min-h-11 rounded-xl'
const number = new Intl.NumberFormat('en-GH')

export function RegionalPartnerCard({ partner, onRequestChange, onEdit, onCreateAccount, accountPending, accountCreated }: Props) {
  const approval = partner.approvalStatus || 'Approved'
  const approved = approval === 'Approved'
  const active = partner.status === 'Active'
  const place = [partner.town || partner.location, partner.region].filter(Boolean).join(' · ')
  const programmes = [...new Set([partner.tradeArea, ...(partner.programs || [])].filter(Boolean))]
  const canCreateAccount = approved && active && Boolean(partner.contactEmail?.trim())
  const canEdit = partner.canResubmit || approval === 'PendingHQApproval'
  const canRequestChange = approved && partner.canRequestChanges
  const missingEmail = approved && active && !partner.contactEmail?.trim()
  const hasActions = canEdit || canRequestChange || canCreateAccount || accountCreated || missingEmail
  const capacity = partner.totalSlots > 0 ? `${number.format(partner.usedSlots ?? 0)} of ${number.format(partner.totalSlots)} slots used` : 'No slots reported'

  return (
    <article aria-labelledby={`regional-partner-${partner._id}`} className="flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="space-y-3 p-4 sm:p-5">
        <div>
          <h3 id={`regional-partner-${partner._id}`} className="break-words text-lg font-bold leading-snug text-slate-950">{partner.name}</h3>
          <p className="mt-1 break-words text-sm text-slate-600">{[partner.sector, partnerTypeLabels[partner.partnerType || 'RegisteredCompany']].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          <Badge className={approved ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : approval === 'Rejected' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-amber-200 bg-amber-50 text-amber-900'}>
            {approved ? 'HQ approved' : approvalLabels[approval]}
          </Badge>
          <Badge variant="outline" className="border-slate-200 bg-slate-50 text-slate-700">{active ? 'Active' : 'Inactive'}</Badge>
        </div>
        <p className="flex items-start gap-2 text-sm text-slate-700"><MapPin className="mt-0.5 size-4 shrink-0 text-indigo-700" aria-hidden="true" /><span className="min-w-0 break-words">{place || 'Location not recorded'}</span></p>
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm font-semibold tabular-nums text-slate-800" title="Reported capacity">{capacity}</p>
        {approval === 'Rejected' && partner.approvalComment && (
          <p className="break-words rounded-lg bg-rose-50 p-3 text-sm text-rose-800"><strong>HQ rejection reason:</strong> {partner.approvalComment}</p>
        )}
        <details className="group border-t border-slate-200">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-md text-sm font-semibold text-indigo-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-600 [&::-webkit-details-marker]:hidden">
            Partner details <ChevronDown className="size-4 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 gap-y-2 pb-2 text-sm text-slate-700">
            <dt>Trade or programme</dt><dd className="break-words">{programmes.join(', ') || 'Not recorded'}</dd>
            <dt>Location evidence</dt><dd>{locationLabel(partner)}</dd>
            <dt>Contact</dt><dd className="break-words">{partner.contactPerson || 'Not recorded'}</dd>
            <dt>Phone</dt><dd className="break-words">{partner.contactPhone || 'Not recorded'}</dd>
            <dt>Email</dt><dd className="[overflow-wrap:anywhere]">{partner.contactEmail || 'Not recorded'}</dd>
          </dl>
          {(partner.website || partner.mouDocumentUrl) && <div className="flex flex-wrap gap-x-4">
            {partner.website && <a href={partner.website} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-sm font-medium text-indigo-700 underline">Website</a>}
            {partner.mouDocumentUrl && <a href={partner.mouDocumentUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-sm font-medium text-indigo-700 underline">View MoU</a>}
          </div>}
        </details>
      </div>
      {hasActions && <div className="mt-auto flex flex-wrap gap-2 border-t border-slate-200 p-4 sm:p-5">
        {partner.canResubmit ? (
          <Button className={actionClass} onClick={onEdit}>Correct and resubmit</Button>
        ) : approval === 'PendingHQApproval' ? (
          <Button variant="outline" className={actionClass} onClick={onEdit}>Edit submission</Button>
        ) : canRequestChange ? (
          <Button variant="outline" className={actionClass} onClick={onRequestChange}>Request changes</Button>
        ) : null}
        {canCreateAccount && !accountCreated && <Button variant="outline" className={actionClass} disabled={accountPending} onClick={onCreateAccount}>{accountPending ? 'Creating account…' : 'Create portal account'}</Button>}
        {accountCreated && <p role="status" className="self-center text-sm font-medium text-emerald-800">Portal account created</p>}
        {missingEmail && <p className="basis-full text-sm text-slate-600">A contact email is needed to create portal access.</p>}
      </div>}
    </article>
  )
}
