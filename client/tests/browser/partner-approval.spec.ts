import releases from '../../src/data/releases.json' with { type: 'json' }
import AxeBuilder from '@axe-core/playwright'
import { test, expect, type Page } from '@playwright/test'

const partnerId = '507f1f77bcf86cd799439011'

async function setup(page: Page, role: string, status: string) {
  await page.addInitScript(latest => { localStorage.setItem('gtvets-help-auto-started:v1:qa-user', 'seen'); localStorage.setItem('gtvets-release-read:v1:qa-user', latest) }, releases[0].id)
  let partner = {
    _id: partnerId, name: 'QA workplace', sector: 'Automotive', region: 'Ashanti',
    totalSlots: 10, usedSlots: 0, status: 'Active', approvalStatus: status, approvalVersion: 3,
    approvalComment: status === 'Rejected' ? 'Confirm the contact person' : '',
    partnerType: 'RegisteredCompany', operatingModel: 'FixedSite', programs: [],
    canRequestChanges: true, canResubmit: status === 'Rejected',
  }
  const writes: { path: string; body: Record<string, unknown> }[] = []
  await page.route('**/api/**', async route => {
    const { pathname: path, searchParams } = new URL(route.request().url())
    if (route.request().method() === 'PUT' || route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>
      writes.push({ path, body })
      if (path.endsWith('/hq-reject')) partner = { ...partner, approvalStatus: 'Rejected', approvalVersion: 4 }
      if (path.endsWith('/resubmit')) partner = { ...partner, ...body, approvalStatus: 'PendingHQApproval', approvalVersion: 4 }
      return route.fulfill({ json: path.endsWith('/change-requests') ? { status: 'HQReview' } : partner })
    }
    if (path === '/api/auth/me') return route.fulfill({ json: { _id: 'qa-user', role, name: 'QA reviewer', email: 'qa@example.test', status: 'Active', institution: 'QA', region: 'Ashanti', hqScopeType: 'National' } })
    if (path === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'qa-csrf' } })
    if (path === '/api/industry-partners') {
      const approval = searchParams.get('approvalStatus')
      const search = searchParams.get('q')?.toLowerCase()
      const matches = (!approval || approval === partner.approvalStatus) && (!search || partner.name.toLowerCase().includes(search))
      return route.fulfill({ json: { items: matches ? [partner] : [], total: Number(matches), totalPages: Number(matches), summary: { total: 1, pending: status === 'PendingHQApproval' ? 1 : 0, approved: status === 'Approved' ? 1 : 0, rejected: status === 'Rejected' ? 1 : 0 } } })
    }
    if (path === '/api/industry-partners/search') return route.fulfill({ json: [partner] })
    if (path === '/api/partner-change-requests') return route.fulfill({ json: { items: [], total: 0 } })
    if (path === '/api/hq/partner-insights') return route.fulfill({ json: { summary: {}, regions: [], sectors: [], placements: [], requests: [] } })
    if (path === '/api/my-institution') return route.fulfill({ json: { name: 'QA', programs: [] } })
    if (path === '/api/institutions') return route.fulfill({ json: [{ name: 'QA', programs: [] }] })
    if (path === '/api/notifications') return route.fulfill({ json: { items: [], unreadCount: 0, total: 0 } })
    return route.fulfill({ json: {} })
  })
  return writes
}

test('HQ rejection requires a reason and sends the reviewed version', async ({ page }) => {
  const writes = await setup(page, 'HQManager', 'PendingHQApproval')
  await page.goto('/hq-industry-partners')
  await page.getByRole('button', { name: 'Actions for QA workplace', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Reject', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Reject Partner' })
  const submit = dialog.getByRole('button', { name: 'Reject Partner' })
  await expect(submit).toBeDisabled()
  await dialog.getByRole('textbox', { name: 'Rejection reason (at least 5 characters)' }).fill('four')
  await expect(submit).toBeDisabled()
  await dialog.getByRole('textbox').fill('Confirm the contact person')
  await submit.click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ path: `/api/industry-partners/${partnerId}/hq-reject`, body: { approvalComment: 'Confirm the contact person', sourceApprovalVersion: 3 } })
})

test('submitting management sees the reason and corrects a rejected registration', async ({ page }) => {
  const writes = await setup(page, 'Manager', 'Rejected')
  await page.goto('/industry-partners')
  await page.getByRole('tab', { name: 'My submissions & changes' }).click()
  await expect(page.getByText('HQ rejection reason:')).toBeVisible()
  await page.getByRole('button', { name: 'Correct and resubmit' }).click()
  const dialog = page.getByRole('dialog', { name: 'Correct and resubmit partner' })
  await dialog.getByRole('textbox', { name: 'Company Name *', exact: true }).fill('Corrected QA workplace')
  await dialog.getByRole('button', { name: 'Resubmit for HQ approval' }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].path).toBe(`/api/industry-partners/${partnerId}/resubmit`)
  expect(writes[0].body).toMatchObject({ name: 'Corrected QA workplace', sourceApprovalVersion: 3 })
})

test('regional corrections use the HQ queue instead of editing approved details', async ({ page }) => {
  const writes = await setup(page, 'RegionalAdmin', 'Approved')
  await page.goto('/industry-partners')
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Request changes' }).click()
  const dialog = page.getByRole('dialog', { name: 'Request changes: QA workplace' })
  await dialog.getByRole('textbox', { name: 'General phone' }).fill('0240000000')
  await dialog.getByRole('textbox', { name: 'Reason for changes' }).fill('Confirmed contact phone with employer')
  await dialog.getByRole('button', { name: 'Submit changes for review' }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].path).toBe(`/api/industry-partners/${partnerId}/change-requests`)
  expect(writes[0].body).toMatchObject({ proposed: { contactPhone: '0240000000' }, reason: 'Confirmed contact phone with employer' })
})

test('regional partner directory filters across the region and separates change requests on mobile', async ({ page }) => {
  await setup(page, 'RegionalAdmin', 'Approved')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/industry-partners')
  const directory = page.getByRole('tabpanel', { name: 'Partner directory' })
  const changes = page.getByRole('tab', { name: 'Change requests' })
  const card = directory.getByRole('article', { name: 'QA workplace' })
  await expect(card.getByText('HQ approved', { exact: true })).toBeVisible()
  await expect(card.getByText('Active', { exact: true })).toBeVisible()
  await expect(card.getByText('0 of 10 slots used')).toBeVisible()
  await expect(card.getByText('A contact email is needed to create portal access.')).toBeVisible()
  await card.locator('summary').press('Enter')
  await expect(card.getByText('Location evidence pending')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Partner change requests' })).toBeHidden()
  const search = directory.getByRole('searchbox', { name: 'Search partners' })
  const requested = page.waitForRequest(req => {
    const url = new URL(req.url())
    return url.pathname === '/api/industry-partners' && url.searchParams.get('q') === 'workplace'
  })
  await search.fill('workplace')
  expect(new URL((await requested).url()).searchParams.get('includeAll')).toBe('1')
  await directory.getByRole('combobox', { name: 'HQ approval' }).selectOption('Rejected')
  await expect(directory.getByRole('heading', { name: 'No partners found' })).toBeVisible()
  await changes.click()
  await expect(page.getByRole('region', { name: 'Partner change requests' })).toBeVisible()
  await expect(directory).toBeHidden()
  await page.getByRole('tab', { name: 'Partner directory' }).click()
  await expect(search).toHaveValue('workplace')
  await directory.getByRole('button', { name: 'Clear filters' }).click()
  await expect(card).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await new AxeBuilder({ page }).include('[role="tabpanel"][data-state="active"]').analyze()).violations).toEqual([])
  await page.getByRole('button', { name: 'Add Partner', exact: true }).click()
  const duplicateSearch = page.getByRole('dialog', { name: 'Search Industry Partners' })
  await duplicateSearch.getByRole('textbox').fill('QA')
  await expect(duplicateSearch.getByText('QA workplace')).toBeVisible()
  await expect(duplicateSearch.getByRole('button', { name: 'Link', exact: true })).toHaveCount(0)
  await expect(duplicateSearch.getByRole('button', { name: 'Register New Partner' })).toBeEnabled()
})
