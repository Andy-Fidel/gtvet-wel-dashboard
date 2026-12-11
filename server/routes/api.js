import { actionCentreResponse, buildHqActions, buildDeadlineRisk, reviewStartedAt, deadlineDueAt, latestPlacementActivity, placementActivityByPlacement, missingSupervisorFilter, stalePendingFilter, overdueSignOffFilter, unvisitedPlacementPipeline } from '../utils/hqActionCentre.js';
import { intakeKey, intakeFilter, buildCohortComparison, learnerAttentionReasons } from '../utils/cohortComparison.js';
import { isHQRole, isScopedHQRole, enforceHQAccess } from '../utils/hqAccess.js';
import { canLogMonitoringVisit, monitoringScope } from '../utils/monitoringAccess.js';
import { canReadAssessment, canWriteAssessment, assessmentLearnerFields, serializeAssessment, assessmentInput, validateAssessmentInput, safeAssessmentCsvCell } from '../utils/assessmentAccess.js';
import express from 'express';
import { offlineReplay } from '../utils/offlineReplay.js';
import { isInspection } from '../utils/inspectionContext.js';
import mongoose from 'mongoose';
import { LRUCache } from 'lru-cache';
import { Learner } from '../models/Learner.js';
import { Placement } from '../models/Placement.js';
import { PlacementTransfer } from '../models/PlacementTransfer.js';
import { registerPlacementTransfers } from '../utils/placementTransfers.js';
import { registerPartnerChanges, canRequestPartnerChanges } from '../utils/partnerChanges.js';
import { approvalComment, approvalVersionFilter, canResubmitPartner } from '../utils/partnerApproval.js';
import { learnerSearchFilter } from '../utils/learnerSearch.js';
import { bulkDeleteLearners, validateBulkLearnerIds } from '../utils/learnerDeletion.js';
import { PlacementOperation } from '../models/PlacementOperation.js';
import { placementError, placementErrorStatus, placementInput, placementLearnerIds, validatePlacementDates, placementOperationKey, runPlacementOperation } from '../utils/placementWorkflow.js';
import { MonitoringVisit } from '../models/MonitoringVisit.js';
import { SemesterReport } from '../models/SemesterReport.js';
import { UNRESOLVED_REPORT_STATUSES, learnerYearAt, learnerAcademicStatusAt, learnerProgramAt, placementOverlapsPeriod } from '../utils/termClosure.js';
import { User } from '../models/User.js';
import { AuthSession } from '../models/AuthSession.js';
import { serializeManagedUser, userInput, userManagementMutation, userAssignmentMutation } from '../utils/userManagement.js';
import { Institution } from '../models/Institution.js';
import { CompetencyAssessment } from '../models/CompetencyAssessment.js';
import { AcademicCalendar } from '../models/AcademicCalendar.js';
import { IndustryPartner } from '../models/IndustryPartner.js';
import { PlacementRequest } from '../models/PlacementRequest.js';
import { EmployerEvaluation } from '../models/EmployerEvaluation.js';
import { AttendanceLog } from '../models/AttendanceLog.js';
import { SupportTicket } from '../models/SupportTicket.js';
import { AuditLog } from '../models/AuditLog.js';
import { PlacementMessage } from '../models/PlacementMessage.js';
import { SystemSetting } from '../models/SystemSetting.js';
import { AcademicTerm } from '../models/AcademicTerm.js';
import { Document } from '../models/Document.js';
import { AccessApproval } from '../models/AccessApproval.js';
import { GuardianConsent } from '../models/GuardianConsent.js';
import { PlacementAgreement } from '../models/PlacementAgreement.js';
import { Vacancy } from '../models/Vacancy.js';
import { auth, requireRole, requireRecentAuth } from '../middleware/auth.js';
import { Parser } from 'json2csv';
import { parsePartnerCsv } from '../utils/partnerImport.js';
import { partnerRegionMatch, partnerVisibilityFilter } from '../utils/partnerVisibility.js';
import { academicError, academicErrorStatus, pickFields, termFields, calendarFields, validAcademicYear, YEAR_GROUPS, termYearGroupSchedules, termScheduleForYearGroup, getAcademicState, effectiveTerm, currentAcademicTerm, withAcademicLock, activateTerm, termCalendarEvents } from '../utils/academicGovernance.js';
import { PartnerImport } from '../models/PartnerImport.js';
import { PartnerSlotAllocation } from '../models/PartnerSlotAllocation.js';
import { importSummary, preparePartnerImport, startPartnerImport, advancePartnerImport } from '../utils/partnerImportJobs.js';
import { decoratePartnerCapacities, partnerCapacityAt, availablePartnerPipeline } from '../utils/partnerCapacity.js';
import { partnerDirectoryFilters } from '../utils/partnerDirectory.js';
import { hqRegistryOptions, partnerPortalSummaries } from '../utils/hqPartnerRegistry.js';
import { canEditPlacementRequest, placementRequestEditValues } from '../utils/placementRequestEdits.js';
import { isPartnerSector } from '../utils/partnerTaxonomy.js';
import { hasCoordinates, isFlexibleWorksite, normalizeCoordinates, worksiteRequiresCoordinates, coordinateStatus, registeredCoordinates, monitoringLocationCheck } from '../utils/workplaceCoordinates.js';
import { getPartnerDependencySummary, getPartnerDeletionBlockers } from '../utils/partnerRegistry.js';
import { sendPlacementApprovalEmail, sendReportStatusEmail, sendHQIndustryPartnerSubmissionEmail, isMailerConfigured } from '../utils/mailer.js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { Notification } from '../models/Notification.js';
import { PushSubscription } from '../models/PushSubscription.js';
import { notifyUsers } from '../utils/notifications.js';
import { notifyGuardianUpdates } from '../utils/guardianNotifications.js';
import { getVapidPublicKey, isWebPushConfigured, isTrustedPushEndpoint } from '../utils/webPush.js';
import { logAuditEvent } from '../utils/audit.js';
import { auditLogQuery } from '../utils/auditLogQuery.js';
import { userRegistrySort } from '../utils/userRegistrySort.js';
import { canAccessSupportTicket, isSupportResponder } from '../utils/supportAccess.js';
import { sendPasswordResetEmail } from '../utils/mailer.js';
import { canSendWhatsApp, sendWhatsAppMessage } from '../utils/whatsapp.js';
import { systemHealthHandler } from '../utils/systemHealth.js';
import rateLimit from 'express-rate-limit';
import { workplaceSearchHandler } from '../utils/workplaceSearch.js';
import { normalizeApproximateLocation } from '../utils/townLocation.js';

const router = express.Router();
const ADMIN_ROLES = ['Admin', 'RegionalAdmin', 'SuperAdmin'];
const MANAGEMENT_ROLES = ['SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager'];
const INSTITUTION_MANAGEMENT_ROLES = ['Admin', 'Manager'];

// All routes below require authentication
router.use(auth);
router.use(enforceHQAccess);
router.use((req, res, next) => {
  const changesAccess = !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    && (/^\/users(?:\/|$)/.test(req.path) || /^\/access-approvals\/[^/]+\/implement$/.test(req.path));
  return changesAccess ? requireRecentAuth(req, res, next) : next();
});
router.use(offlineReplay);
router.use((req, res, next) => {
  if (Object.hasOwn(req.body || {}, 'workflowVersion')) return res.status(400).json({ message: 'Workflow version is managed by the server.' });
  if (Object.keys(req.body || {}).some(field => ['changeRequests', 'institutionDetails'].includes(field.split('.')[0]))) return res.status(400).json({ message: 'Use the partner change workflow to update these details.' });
  next();
});

const DASHBOARD_CACHE_TTL_MS = Number(process.env.DASHBOARD_CACHE_TTL_MS || 60 * 1000);
router.get('/system-health', requireRole('SuperAdmin', 'HQManager', 'HQStaff'), systemHealthHandler);
router.get('/workplace-location-search',
  requireRole('SuperAdmin', 'HQManager', 'HQStaff', 'RegionalAdmin', 'Admin', 'Manager', 'Staff', 'IndustryPartner'),
  rateLimit({ windowMs: 60000, limit: 10, keyGenerator: req => String(req.user._id),
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { message: 'Too many location searches. Please wait a minute and try again.' } }),
  workplaceSearchHandler);
const dashboardCache = new LRUCache({ max: 500, ttl: DASHBOARD_CACHE_TTL_MS });

const getScopedCacheKey = (prefix, user, extras = '') => [
  prefix,
  user?.role || 'unknown',
  user?.hqScopeType || '',
  user?.institution || '',
  user?.region || '',
  getPartnerId(user)?.toString?.() || getPartnerId(user) || '',
  extras,
].join(':');

const readScopedCache = (key) => {
  return dashboardCache.get(key) || null;
};

const writeScopedCache = (key, payload) => {
  dashboardCache.set(key, payload);
};

const escapeRegex = (value = '') => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getHQInstitutionFilter = async (user) => {
  if (!isScopedHQRole(user.role) || (user.hqScopeType || 'National') === 'National') return {};
  if (user.hqScopeType === 'Institution') return { institution: user.institution };
  const institutions = await Institution.find({ region: user.region }).select('name').lean();
  return { institution: { $in: institutions.map((institution) => institution.name) } };
};

const getHQRegionFilter = async (user) => {
  if (!isScopedHQRole(user.role) || (user.hqScopeType || 'National') === 'National') return {};
  if (user.hqScopeType === 'Region') return { region: user.region };
  const institution = await Institution.findOne({ name: user.institution }).select('region').lean();
  return { region: institution?.region || user.region || '__unassigned__' };
};

// Shared institution-data scope for HQ, regional, and institution portals.
export const getFilter = async (user) => {
  if (user.role === 'SuperAdmin') return {};
  if (isScopedHQRole(user.role)) return getHQInstitutionFilter(user);
  if (user.role === 'RegionalAdmin') {
     const insts = await Institution.find({ region: user.region }).select('name');
     const instNames = insts.map(i => i.name);
     return { institution: { $in: instNames } };
  }
  return { institution: user.institution };
};

// User management includes regional-office accounts as well as institution users.
export const getUserManagementFilter = async (user) => {
  if (user.role !== 'RegionalAdmin') return getFilter(user);
  const institutions = await Institution.find({ region: user.region }).select('name').lean();
  return {
    $or: [
      { role: 'RegionalAdmin', region: user.region },
      { institution: { $in: institutions.map((institution) => institution.name) } },
    ],
  };
};

const getMonitoringFilter = async (user, learnerOptions = false) => {
  if (isHQRole(user.role) || user.role === 'RegionalAdmin') return getFilter(user);
  if (!canLogMonitoringVisit(user)) return { _id: { $in: [] } };
  const delegated = await Placement.find({ delegate: user._id, status: 'Active' }).distinct(learnerOptions ? 'learner' : '_id');
  return monitoringScope(user, delegated, learnerOptions);
};

const getHQPartnerFilter = async (user) => {
  if (!isScopedHQRole(user.role) || (user.hqScopeType || 'National') === 'National') return {};
  if (user.hqScopeType === 'Institution') return { linkedInstitutions: user.institution };
  return { region: partnerRegionMatch(user.region) };
};

export const getScopedHQRecipients = async ({ institution, region, linkedInstitutions = [], roles = ['SuperAdmin', 'HQManager'] }) => {
    const users = await User.find({ role: { $in: roles }, status: 'Active' })
        .select('_id role hqScopeType institution region email notificationPreferences');
    return users.filter((user) => {
        if (user.role === 'SuperAdmin') return true;
        if (!user.hqScopeType || user.hqScopeType === 'National') return true;
        if (user.hqScopeType === 'Institution') {
            return Boolean(user.institution && (user.institution === institution || linkedInstitutions.includes(user.institution)));
        }
        return Boolean(region && partnerRegionMatch(user.region).test(region));
    });
};

const getInstitutionRegion = async (institutionName) => {
    const institution = await Institution.findOne({ name: institutionName }).select('region').lean();
    return institution?.region || null;
};

// Helper: Notify Institution Admins
const notifyInstitutionAdmins = async (institutionName, emailFn, ...args) => {
    try {
        const admins = await User.find({ role: 'Admin', institution: institutionName, status: 'Active', 'notificationPreferences.email': true });
        const emails = admins.map(u => u.email).filter(e => e).join(',');
        if (emails) {
            await emailFn(emails, ...args);
        }
    } catch(e) {
        console.error("Notify err:", e);
    }
}

const getPartnerId = (user) => user?.partnerId?._id || user?.partnerId || null;

const buildAttendanceScope = async (user) => {
  if (user.role === 'IndustryPartner') {
    const partner = getPartnerId(user);
    if (getPartnerPortalRole(user) === 'Supervisor') {
      const assignedPlacementIds = await Placement.find({
        partner,
        partnerSupervisor: user._id,
      }).distinct('_id');
      return { partner, placement: { $in: assignedPlacementIds } };
    }
    return { partner };
  }
  if (isHQRole(user.role) || user.role === 'RegionalAdmin') {
    return getFilter(user);
  }
  // Institution users: include attendance for own-institution AND delegated placements
  const delegatedPlacementIds = await Placement.find({ delegate: user._id, status: 'Active' }).distinct('_id');
  if (delegatedPlacementIds.length > 0) {
    return {
      $or: [
        { institution: user.institution },
        { placement: { $in: delegatedPlacementIds } },
      ]
    };
  }
  return { institution: user.institution };
};

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const validateAttendancePayload = ({
  entryType,
  periodStart,
  periodEnd,
  startTime,
  endTime,
  hoursWorked,
  tasksCompleted,
  skillsDemonstrated,
  learnerSignatureName,
  facilitatorName,
  facilitatorSignatureName,
  facilitatorSignedAt,
  userRole,
}) => {
  const start = new Date(periodStart);
  const end = new Date(periodEnd);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return 'Invalid attendance date range';
  }

  if (end < start) {
    return 'Period end cannot be before period start';
  }

  if (entryType === 'Daily' && start.toDateString() !== end.toDateString()) {
    return 'Daily entries must start and end on the same date';
  }

  if (entryType === 'Weekly') {
    const diffDays = Math.floor((end - start) / (1000 * 60 * 60 * 24));
    if (diffDays > 6) {
      return 'Weekly entries cannot span more than 7 days';
    }
  }

  if (entryType === 'Daily' && (hoursWorked < 0 || hoursWorked > 24)) {
    return 'Daily entries must be between 0 and 24 hours';
  }

  if (entryType === 'Weekly' && (hoursWorked < 0 || hoursWorked > 168)) {
    return 'Weekly entries must be between 0 and 168 hours';
  }

  if (!tasksCompleted || String(tasksCompleted).trim().length < 5) {
    return 'Describe the work completed for this period';
  }

  if (!skillsDemonstrated || String(skillsDemonstrated).trim().length < 3) {
    return 'Describe the skills demonstrated during this period';
  }

  if (!startTime || !TIME_PATTERN.test(String(startTime))) {
    return 'Start time must be in HH:MM format';
  }

  if (!endTime || !TIME_PATTERN.test(String(endTime))) {
    return 'End time must be in HH:MM format';
  }

  if (!learnerSignatureName || String(learnerSignatureName).trim().length < 2) {
    return 'Learner signature name is required';
  }

  if (userRole !== 'IndustryPartner') {
    if (!facilitatorName || String(facilitatorName).trim().length < 2) {
      return 'Facilitator name is required';
    }

    if (!facilitatorSignatureName || String(facilitatorSignatureName).trim().length < 2) {
      return 'Facilitator signature name is required';
    }

    if (!facilitatorSignedAt || Number.isNaN(new Date(facilitatorSignedAt).getTime())) {
      return 'Facilitator signed date is required';
    }
  }

  return null;
};

const buildStaleUpdateConflict = ({ entityType, currentRecord, clientPayload, clientUpdatedAt, fields }) => ({
  message: `${entityType} was updated on the server after this offline edit was created.`,
  conflict: {
    reason: 'stale_update',
    entityType,
    serverUpdatedAt: currentRecord.updatedAt,
    clientUpdatedAt,
    changedFields: fields.map((field) => ({
      field,
      serverValue: currentRecord[field] ?? null,
      clientValue: clientPayload[field] ?? null,
    })),
  },
});

const getSupportTicketScope = async (user, { includeArchived = false, archivedOnly = false } = {}) => {
  const archiveFilter = archivedOnly
    ? { archivedAt: { $ne: null } }
    : includeArchived
      ? {}
      : { archivedAt: null };

  if (user.role === 'SuperAdmin') return { ...archiveFilter };
  if (isScopedHQRole(user.role)) return { ...(await getHQInstitutionFilter(user)), ...archiveFilter };
  if (user.role === 'RegionalAdmin') {
    const insts = await Institution.find({ region: user.region }).select('name');
    return { institution: { $in: insts.map((inst) => inst.name) }, ...archiveFilter };
  }
  if (user.role === 'IndustryPartner') {
    return { partnerId: getPartnerId(user), ...archiveFilter };
  }
  if (user.role === 'Guardian') {
    return { requester: user._id, ...archiveFilter };
  }
  return { institution: user.institution, ...archiveFilter };
};

const getGuardianLearnerIds = async (user) => {
  if (user.role !== 'Guardian') return [];
  const hydratedUser = await User.findById(user._id).select('linkedLearners');
  return (hydratedUser?.linkedLearners || []).map((learnerId) => learnerId.toString());
};

const buildArchiveQueryFilter = ({ includeArchived = false, archivedOnly = false } = {}) => (
  archivedOnly
    ? { archivedAt: { $ne: null } }
    : includeArchived
      ? {}
      : { archivedAt: null }
);

const getAcademicYearBounds = (academicYear = '') => {
  const match = String(academicYear || '').match(/^(\d{4})\s*\/\s*(\d{4})$/);
  if (!match) return null;
  const startYear = Number.parseInt(match[1], 10);
  const endYear = Number.parseInt(match[2], 10);
  if (!Number.isFinite(startYear) || !Number.isFinite(endYear) || endYear !== startYear + 1) return null;
  return {
    start: new Date(Date.UTC(startYear, 7, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(endYear, 7, 1, 0, 0, 0, 0)),
  };
};

const isArchivedRecord = (record) => Boolean(record?.archivedAt);

const getAccessApprovalScope = async (user) => {
  if (user.role === 'SuperAdmin') return {};
  if (user.role === 'RegionalAdmin') {
    return {
      $or: [
        { requester: user._id },
        { region: user.region },
      ],
    };
  }
  return {
    $or: [
      { requester: user._id },
      { institution: user.institution || 'N/A' },
    ],
  };
};

const resolveCurrentAcademicYear = async () => {
  const activeTerm = await currentAcademicTerm();

  if (activeTerm?.academicYear) {
    return activeTerm.academicYear;
  }

  const settings = await SystemSetting.findOne({ key: 'global' }).select('defaultAcademicYear').lean();
  if (validAcademicYear(settings?.defaultAcademicYear)) return settings.defaultAcademicYear;

  const now = new Date();
  const startYear = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
  return `${startYear}/${startYear + 1}`;
};

const resolveCurrentAcademicTerm = currentAcademicTerm;

const resolveAcademicYearFromDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const startYear = date.getMonth() >= 7 ? date.getFullYear() : date.getFullYear() - 1;
  return `${startYear}/${startYear + 1}`;
};

const resolveNextAcademicYearLabel = (academicYear = '') => {
  const match = String(academicYear || '').match(/^(\d{4})\s*\/\s*(\d{4})$/);
  if (!match) return '';
  const nextStartYear = Number(match[1]) + 1;
  return `${nextStartYear}/${nextStartYear + 1}`;
};

const resolveLatestEligibleProgressionTerm = async () => {
  const now = new Date();
  return AcademicTerm.findOne({
    archived: { $ne: true },
    termType: 'Semester 2',
    endDate: { $lte: now },
  })
    .sort({ endDate: -1, startDate: -1 })
    .select('_id academicYear termType endDate status')
    .lean();
};

const buildProgressionLockKey = (academicYear, institutionName) =>
  `learner-auto-progression:${academicYear}:${institutionName}`;

const resolveScopedInstitutionNames = async (user) => {
  if (isHQRole(user.role)) {
    const hqFilter = await getHQInstitutionFilter(user);
    const institutions = await Institution.find(hqFilter.institution ? { name: hqFilter.institution } : {}).select('name').lean();
    return institutions.map((institution) => institution.name).filter(Boolean);
  }

  if (user.role === 'RegionalAdmin') {
    const institutions = await Institution.find({ region: user.region }).select('name').lean();
    return institutions.map((institution) => institution.name).filter(Boolean);
  }

  return user.institution ? [user.institution] : [];
};

const runAutomaticLearnerProgression = async (user) => {
  if (isInspection()) return null;
  if (!user || user.role === 'Guardian' || user.role === 'IndustryPartner') return null;

  const progressionTerm = await resolveLatestEligibleProgressionTerm();
  if (!progressionTerm?.academicYear) return null;

  const institutionNames = await resolveScopedInstitutionNames(user);
  if (!institutionNames.length) return null;

  const summary = {
    academicYear: progressionTerm.academicYear,
    promotedYear1To2: 0,
    promotedYear2To3: 0,
    graduatedYear3: 0,
    institutionsProcessed: 0,
    institutionsSkipped: 0,
  };

  for (const institutionName of institutionNames) {
    const lockKey = buildProgressionLockKey(progressionTerm.academicYear, institutionName);
    const existingLock = await SystemSetting.findOne({ key: lockKey }).select('_id').lean();
    if (existingLock) {
      summary.institutionsSkipped += 1;
      continue;
    }

    const [year1Learners, year2Learners, year3Learners] = await Promise.all([
      Learner.find({
        institution: institutionName,
        year: 'Year 1',
        academicStatus: { $in: ['Active', 'Graduating'] },
        idmsLearnerId: { $in: [null, ''] },
      }),
      Learner.find({
        institution: institutionName,
        year: 'Year 2',
        academicStatus: { $in: ['Active', 'Graduating'] },
        idmsLearnerId: { $in: [null, ''] },
      }),
      Learner.find({
        institution: institutionName,
        year: 'Year 3',
        academicStatus: { $ne: 'Graduated' },
        idmsLearnerId: { $in: [null, ''] },
      }),
    ]);

    for (const learner of year1Learners) {
      const fromAcademicStatus = learner.academicStatus;
      learner.year = 'Year 2';
      learner.academicStatus = 'Active';
      learner.progressionHistory.push({
        academicYear: progressionTerm.academicYear,
        action: 'Promoted',
        fromYear: 'Year 1',
        toYear: 'Year 2',
        fromAcademicStatus,
        note: 'Automatically promoted after Semester 2 completion',
        changedBy: user._id,
      });
      await learner.save();
    }

    for (const learner of year2Learners) {
      const fromAcademicStatus = learner.academicStatus;
      learner.year = 'Year 3';
      learner.academicStatus = 'Active';
      learner.progressionHistory.push({
        academicYear: progressionTerm.academicYear,
        action: 'Promoted',
        fromYear: 'Year 2',
        toYear: 'Year 3',
        fromAcademicStatus,
        note: 'Automatically promoted after Semester 2 completion',
        changedBy: user._id,
      });
      await learner.save();
    }

    for (const learner of year3Learners) {
      const fromAcademicStatus = learner.academicStatus;
      learner.academicStatus = 'Graduated';
      learner.graduationAcademicYear = progressionTerm.academicYear;
      learner.graduatedAt = learner.graduatedAt || new Date();
      learner.progressionHistory.push({
        academicYear: progressionTerm.academicYear,
        action: 'Graduated',
        fromYear: learner.year,
        toYear: learner.year,
        fromAcademicStatus,
        note: 'Automatically graduated after Semester 2 completion',
        changedBy: user._id,
      });
      await learner.save();
    }

    await SystemSetting.create({
      key: lockKey,
      organizationName: `Auto Progression ${institutionName}`,
      value: {
        institution: institutionName,
        academicYear: progressionTerm.academicYear,
        termId: progressionTerm._id,
        promotedYear1To2: year1Learners.length,
        promotedYear2To3: year2Learners.length,
        graduatedYear3: year3Learners.length,
        mode: 'automatic',
      },
      updatedBy: user._id,
    });

    if (year1Learners.length || year2Learners.length || year3Learners.length) {
      await logAuditEvent({
        req: { user },
        action: 'UPDATE',
        entityType: 'LearnerAutoProgression',
        entityId: lockKey,
        summary: `Automatically progressed learners for ${institutionName} in ${progressionTerm.academicYear}`,
        metadata: {
          institution: institutionName,
          academicYear: progressionTerm.academicYear,
          promotedYear1To2: year1Learners.length,
          promotedYear2To3: year2Learners.length,
          graduatedYear3: year3Learners.length,
          mode: 'automatic',
        },
      });
    }

    summary.promotedYear1To2 += year1Learners.length;
    summary.promotedYear2To3 += year2Learners.length;
    summary.graduatedYear3 += year3Learners.length;
    summary.institutionsProcessed += 1;
  }

  return summary;
};

const summarizePartnerUsedSlots = async () => {
  const activeCounts = await Placement.aggregate([
    {
      $match: {
        partner: { $ne: null },
        status: 'Active',
      },
    },
    {
      $group: {
        _id: '$partner',
        usedSlots: { $sum: 1 },
      },
    },
  ]);

  return {
    partnersWithActivePlacements: activeCounts.length,
    activePlacements: activeCounts.reduce((sum, entry) => sum + entry.usedSlots, 0),
  };
};

const findNextTermForRollover = async (currentTerm, preferredNextTermId = '') => {
  if (!currentTerm?._id) return null;

  if (preferredNextTermId) {
    if (String(preferredNextTermId) === String(currentTerm._id)) return null;
    return AcademicTerm.findOne({ _id: preferredNextTermId, archived: { $ne: true }, startDate: { $gt: currentTerm.endDate }, status: { $in: ['Planned', 'Active'] } }).lean();
  }

  return AcademicTerm.findOne({
    _id: { $ne: currentTerm._id },
    archived: { $ne: true },
    startDate: { $gt: currentTerm.endDate },
    status: { $in: ['Planned', 'Active'] },
  })
    .sort({ startDate: 1, createdAt: 1 })
    .lean();
};

const buildPlacementHistory = (placements = []) => placements.map((placement, index) => ({
  placementId: placement._id,
  cycleNumber: placements.length - index,
  academicYear: placement.academicYear || resolveAcademicYearFromDate(placement.startDate),
  companyName: placement.companyName,
  partnerName: placement.partner?.name || '',
  sector: placement.sector,
  location: placement.location,
  supervisorName: placement.supervisorName || '',
  startDate: placement.startDate || null,
  endDate: placement.endDate || null,
  status: placement.status,
  closureReason: placement.closureReason,
  closureNote: placement.closureNote,
  previousPlacement: placement.previousPlacement,
  replacementPlacement: placement.replacementPlacement,
  institution: placement.institution,
  owner: placement.owner || null,
  createdAt: placement.createdAt,
  updatedAt: placement.updatedAt,
}));

const calculateAgeYears = (dateOfBirth, referenceDate = new Date()) => {
  if (!dateOfBirth) return null;
  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return null;

  let age = referenceDate.getFullYear() - dob.getFullYear();
  const monthDiff = referenceDate.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && referenceDate.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
};

const isLearnerUnder18 = (learner, referenceDate = new Date()) => {
  const age = calculateAgeYears(learner?.dateOfBirth, referenceDate);
  return typeof age === 'number' ? age < 18 : false;
};

const buildGuardianConsentSummary = ({ learner, placement, consentRecord }) => {
  const reviewStatus = consentRecord?.submissionMethod === 'Uploaded' && (!consentRecord?.reviewStatus || consentRecord.reviewStatus === 'NotRequired')
    ? 'PendingReview'
    : consentRecord?.reviewStatus || (consentRecord ? 'Accepted' : null);
  const status = !consentRecord
    ? 'Pending'
    : reviewStatus === 'Rejected'
      ? 'Rejected'
      : reviewStatus === 'PendingReview'
        ? 'Submitted'
        : 'Signed';

  return ({
  consentId: consentRecord?._id?.toString?.() || null,
  requiresConsent: isLearnerUnder18(learner),
  hasDateOfBirth: Boolean(learner?.dateOfBirth),
  age: calculateAgeYears(learner?.dateOfBirth),
  status,
  signedAt: consentRecord?.signedAt || null,
  signedByName: consentRecord?.guardianDetails?.fullName || '',
  relationshipToLearner: consentRecord?.guardianDetails?.relationshipToLearner || '',
  contactNumber: consentRecord?.guardianDetails?.contactNumber || '',
  industryName: consentRecord?.placementSnapshot?.industryName || placement?.companyName || '',
  startDate: consentRecord?.placementSnapshot?.startDate || placement?.startDate || null,
  endDate: consentRecord?.placementSnapshot?.endDate || placement?.endDate || null,
  placementId: consentRecord?.placement?.toString?.() || placement?._id?.toString?.() || null,
  submissionMethod: consentRecord?.submissionMethod || (consentRecord ? 'Electronic' : null),
  reviewStatus,
  reviewedAt: consentRecord?.reviewedAt || null,
  reviewedByName: consentRecord?.reviewedBy?.name || '',
  reviewComment: consentRecord?.reviewComment || '',
  signedDocument: consentRecord?.signedDocument ? {
    id: consentRecord.signedDocument?._id?.toString?.() || consentRecord.signedDocument?.toString?.(),
    url: consentRecord.signedDocument?.url || '',
    fileName: consentRecord.signedDocument?.fileName || '',
  } : null,
  });
};

const buildPlacementAgreementSummary = ({ placement, learner, agreement }) => ({
  placementId: placement?._id?.toString?.() || agreement?.placement?.toString?.() || null,
  employerSigned: Boolean(agreement?.employerAcknowledgement?.signed),
  employerSignedAt: agreement?.employerAcknowledgement?.signedAt || null,
  employerSignerName: agreement?.employerAcknowledgement?.signerName || '',
  employerBusinessName: agreement?.employerAcknowledgement?.businessRepresentativeName || placement?.companyName || '',
  employerSignatureName: agreement?.employerAcknowledgement?.signatureName || '',
  learnerSigned: Boolean(agreement?.learnerAgreement?.signed),
  learnerSignedAt: agreement?.learnerAgreement?.signedAt || null,
  learnerSignerName: agreement?.learnerAgreement?.learnerName || learner?.name || '',
  learnerSignatureName: agreement?.learnerAgreement?.signatureName || '',
  fullySigned: Boolean(agreement?.employerAcknowledgement?.signed && agreement?.learnerAgreement?.signed),
});

const nextStudyYear = (year) => {
  if (year === 'Year 1') return 'Year 2';
  if (year === 'Year 2') return 'Year 3';
  return null;
};

const normalizeStudyYear = (value) => {
  const normalized = String(value || '').trim().toLowerCase();
  if (['year 1', 'year1', '1', 'first year', 'year one'].includes(normalized)) return 'Year 1';
  if (['year 2', 'year2', '2', 'second year', 'year two'].includes(normalized)) return 'Year 2';
  if (['year 3', 'year3', '3', 'third year', 'year three'].includes(normalized)) return 'Year 3';
  return value || '';
};

const studyYearAliases = (yearGroup) => ({
  'Year 1': ['Year 1', 'year 1', 'Year1', 'year1', '1', 'First Year', 'first year', 'Year One', 'year one'],
  'Year 2': ['Year 2', 'year 2', 'Year2', 'year2', '2', 'Second Year', 'second year', 'Year Two', 'year two'],
  'Year 3': ['Year 3', 'year 3', 'Year3', 'year3', '3', 'Third Year', 'third year', 'Year Three', 'year three'],
}[yearGroup] || []);

const WEL_PREPARATION_WINDOW_DAYS = 45;

const formatScheduleDate = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
};

const getInstitutionCalendarType = async (institutionName) => {
  if (!institutionName) return 'Single Track';
  const institution = await Institution.findOne({ name: institutionName }).select('calendarType').lean();
  return institution?.calendarType || 'Single Track';
};

const getInstitutionWELWindows = async ({ institutionName, academicYear, referenceDate = new Date() }) => {
  const calendarType = await getInstitutionCalendarType(institutionName);
  const resolvedAcademicYear = academicYear || await resolveCurrentAcademicYear();
  const windows = await AcademicCalendar.find({
    isActive: true,
    eventType: 'WEL Window',
    academicYear: resolvedAcademicYear,
    institutionCalendarType: calendarType,
  })
    .sort({ startDate: 1 })
    .lean();

  return windows.map((window) => {
    const startDate = new Date(window.startDate);
    const endDate = new Date(window.endDate);
    const preparationStart = new Date(startDate);
    preparationStart.setDate(preparationStart.getDate() - WEL_PREPARATION_WINDOW_DAYS);

    let status = 'upcoming';
    if (referenceDate >= startDate && referenceDate <= endDate) status = 'active';
    else if (referenceDate >= preparationStart && referenceDate < startDate) status = 'preparation';
    else if (referenceDate > endDate) status = 'closed';

    return {
      ...window,
      status,
      preparationStart,
    };
  });
};

const buildPlacementEligibility = ({
  learner,
  hasActivePlacement = false,
  welWindows = [],
}) => {
  const academicState = learner?.academicStatus || 'Active';
  const normalizedYear = normalizeStudyYear(learner?.year);

  const base = {
    isEligible: false,
    windowOverrideAllowed: false,
    calendarType: null,
    yearGroup: normalizedYear || '',
    allowedWindowStatus: null,
    schedule: null,
    reason: '',
  };

  if (!['Active', 'Graduating'].includes(academicState)) {
    return {
      ...base,
      reason: 'Only active or graduating learners can enter a WEL placement cycle.',
    };
  }

  if (hasActivePlacement) {
    return {
      ...base,
      reason: 'This learner already has an active placement.',
    };
  }

  if (!normalizedYear) {
    return {
      ...base,
      reason: 'Learner year group is missing, so WEL cohort eligibility cannot be resolved.',
    };
  }

  const matchingWindows = welWindows.filter((window) => normalizeStudyYear(window.targetYearGroup) === normalizedYear);
  const preferredWindow = matchingWindows.find((window) => ['active', 'preparation'].includes(window.status)) || matchingWindows[0] || null;

  if (!preferredWindow) {
    return {
      ...base,
      windowOverrideAllowed: true,
      reason: `No WEL window is configured for ${normalizedYear} in the current academic calendar.`,
    };
  }

  const schedule = {
    title: preferredWindow.title,
    semester: preferredWindow.semester || '',
    academicYear: preferredWindow.academicYear || '',
    startDate: preferredWindow.startDate,
    endDate: preferredWindow.endDate,
    totalWeeks: preferredWindow.totalWeeks || null,
    hoursPerDay: preferredWindow.hoursPerDay || null,
    institutionCalendarType: preferredWindow.institutionCalendarType || null,
    status: preferredWindow.status,
  };

  if (preferredWindow.status === 'active' || preferredWindow.status === 'preparation') {
    return {
      isEligible: true,
      calendarType: preferredWindow.institutionCalendarType || null,
      yearGroup: normalizedYear,
      allowedWindowStatus: preferredWindow.status,
      schedule,
      reason: preferredWindow.status === 'active'
        ? `Eligible now under the ${preferredWindow.semester} ${preferredWindow.academicYear} WEL window.`
        : `Eligible for preparation because the ${normalizedYear} WEL window opens on ${formatScheduleDate(preferredWindow.startDate)}.`,
    };
  }

  if (preferredWindow.status === 'upcoming') {
    return {
      ...base,
      windowOverrideAllowed: true,
      calendarType: preferredWindow.institutionCalendarType || null,
      schedule,
      reason: `${normalizedYear} is scheduled for WEL from ${formatScheduleDate(preferredWindow.startDate)} to ${formatScheduleDate(preferredWindow.endDate)}. Placement initiation opens ${WEL_PREPARATION_WINDOW_DAYS} days before the window starts.`,
    };
  }

  return {
    ...base,
    windowOverrideAllowed: true,
    calendarType: preferredWindow.institutionCalendarType || null,
    schedule,
    reason: `${normalizedYear} WEL for this academic cycle closed on ${formatScheduleDate(preferredWindow.endDate)}.`,
  };
};

const canManageSupportTicketStatus = (user, ticket) => {
  if (user.role === 'SuperAdmin') return true;
  if (user.role === 'RegionalAdmin') return true;
  if (user.role === 'Admin') return true;
  if (['Manager', 'Staff'].includes(user.role) && ticket.assignedTo?.toString() === user._id.toString() && ticket.institution === user.institution) return true;
  return ticket.requester?.toString() === user._id.toString();
};

const canManageSupportAssignments = (user) => ['SuperAdmin', 'RegionalAdmin', 'Admin'].includes(user.role);
const canManageOperationalOwnership = (user) => ['Admin', 'Manager'].includes(user.role);

const getPartnerPortalRole = (user) => {
  if (user?.role !== 'IndustryPartner') return null;
  // Partner accounts created before scoped partner roles were introduced were
  // effectively coordinators. Preserve that access until they are explicitly updated.
  return user.partnerPortalRole || 'Coordinator';
};

const canManagePartnerAssignments = (user) => (
  user?.role === 'IndustryPartner' && getPartnerPortalRole(user) === 'Coordinator'
);

const canActOnPartnerPlacement = (user, placement) => {
  if (user.role !== 'IndustryPartner') return true;
  const userPartnerId = getPartnerId(user)?.toString();
  const placementPartnerId = placement?.partner?._id?.toString?.() || placement?.partner?.toString?.();
  if (!userPartnerId || !placementPartnerId || placementPartnerId !== userPartnerId) return false;
  if (!placement.partnerSupervisor) return canManagePartnerAssignments(user);
  const assignedSupervisorId = placement.partnerSupervisor?._id?.toString?.() || placement.partnerSupervisor?.toString?.();
  return assignedSupervisorId === user._id.toString();
};

const getRequesterAwaitingParty = (role) => {
  if (role === 'IndustryPartner') return 'Support';
  return 'Support';
};

const getReplyAwaitingParty = (ticket, user) => (
  ticket.requester?.toString() === user._id.toString() ? 'Support' : 'Requester'
);

const getSlaTargets = (priority) => {
  const firstResponseHours = {
    Low: 24,
    Medium: 8,
    High: 4,
    Urgent: 1,
  };

  const resolutionHours = {
    Low: 120,
    Medium: 72,
    High: 24,
    Urgent: 8,
  };

  return {
    firstResponseHours: firstResponseHours[priority] || 8,
    resolutionHours: resolutionHours[priority] || 72,
  };
};

const computeSlaStatus = (ticket) => {
  const now = Date.now();
  const firstResponseBreached = !['Resolved', 'Closed'].includes(ticket.status) && !ticket.firstRespondedAt && ticket.firstResponseDueAt && new Date(ticket.firstResponseDueAt).getTime() < now;
  const resolutionBreached = !['Resolved', 'Closed'].includes(ticket.status) && ticket.resolutionDueAt && new Date(ticket.resolutionDueAt).getTime() < now;

  return {
    firstResponseBreached,
    resolutionBreached,
    hasBreach: Boolean(firstResponseBreached || resolutionBreached),
  };
};

const withSupportTicketMeta = (ticketDoc) => {
  const ticket = ticketDoc.toObject ? ticketDoc.toObject() : ticketDoc;
  return {
    ...ticket,
    learner: ticket.learner && typeof ticket.learner === 'object' && ticket.learner._id
      ? { ...ticket.learner, name: buildLearnerDisplayName(ticket.learner) || ticket.learner.trackingId || 'Learner' }
      : ticket.learner,
    slaStatus: computeSlaStatus(ticket),
  };
};

const withSupportTicketViewerMeta = (ticketDoc, user) => {
  const ticket = withSupportTicketMeta(ticketDoc);
  const readState = (ticket.readStates || []).find((entry) => entry.user?.toString() === user._id.toString());
  const lastReadAt = readState?.lastReadAt ? new Date(readState.lastReadAt) : null;
  const lastActivityAt = ticket.lastActivityAt ? new Date(ticket.lastActivityAt) : new Date(ticket.updatedAt || ticket.createdAt);
  const hasUnreadChanges = Boolean(
    ticket.lastActivityBy
    && ticket.lastActivityBy.toString() !== user._id.toString()
    && (!lastReadAt || lastActivityAt.getTime() > lastReadAt.getTime())
  );

  return {
    ...ticket,
    hasUnreadChanges,
    lastReadAt: readState?.lastReadAt || null,
    isOwnedByCurrentUser: Boolean(ticket.assignedTo?._id?.toString() === user._id.toString() || ticket.escalatedTo?._id?.toString() === user._id.toString()),
  };
};

const supportTicketAwaitsCurrentUser = (ticket, user) => {
  if (ticket.awaitingParty === 'Support') {
    return canManageSupportAssignments(user) || ticket.isOwnedByCurrentUser;
  }
  if (ticket.awaitingParty === 'Partner') return user.role === 'IndustryPartner' && ticket.requesterRole === 'IndustryPartner';
  if (ticket.awaitingParty === 'Institution') {
    return ['Admin', 'Manager', 'Staff'].includes(user.role);
  }
  if (ticket.awaitingParty === 'Requester') {
    return ticket.requester?._id?.toString?.() === user._id.toString() || ticket.requester?.toString?.() === user._id.toString();
  }
  return false;
};

const matchesSupportQueueView = (ticket, queueView, user) => {
  if (queueView === 'support') return !['Resolved', 'Closed'].includes(ticket.status) && ticket.awaitingParty === 'Support';
  if (queueView === 'new') return ticket.hasUnreadChanges;
  if (queueView === 'owned') return ticket.isOwnedByCurrentUser;
  if (queueView === 'awaiting') return !['Resolved', 'Closed'].includes(ticket.status) && supportTicketAwaitsCurrentUser(ticket, user);
  if (queueView === 'unassigned') return !['Resolved', 'Closed'].includes(ticket.status) && !ticket.assignedTo;
  return true;
};

const markSupportTicketReadForUser = (ticket, userId) => {
  const existing = ticket.readStates.find((entry) => entry.user.toString() === userId.toString());
  if (existing) {
    existing.lastReadAt = new Date();
  } else {
    ticket.readStates.push({ user: userId, lastReadAt: new Date() });
    }
};

const notifyHQOfPartnerSubmission = async ({ partner, sender }) => {
    try {
        const hqRecipients = await getScopedHQRecipients({ region: partner.region, linkedInstitutions: partner.linkedInstitutions || [] });
        await notifyUsers({
            recipientIds: hqRecipients.map((user) => user._id),
            sender: sender?._id || null,
            type: 'partner',
            title: 'New industry partner awaiting HQ approval',
            message: `${sender?.name || 'A user'} submitted ${partner.name} for HQ approval.`,
            link: '/hq-industry-partners',
            dedupeKey: `partner-hq-submission:${partner._id}:${partner.approvalVersion || 0}`,
        });

        const emails = hqRecipients.filter((user) => user.notificationPreferences?.email && user.notificationPreferences?.partnerUpdates !== false)
            .map((user) => user.email).filter(Boolean).join(',');
        if (emails) {
            await sendHQIndustryPartnerSubmissionEmail(emails, partner, sender);
        }
    } catch (error) {
        console.error('Error notifying HQ of industry partner submission:', error);
    }
};

const calculatePlacementManagementSummary = ({
  placement,
  attendanceLogs = [],
  visits = [],
  assessments = [],
  evaluations = [],
  supportTickets = [],
  cadenceSettings = {},
}) => {
  if (!placement) return null;

  const startDate = placement.startDate ? new Date(placement.startDate) : null;
  const endDate = placement.endDate ? new Date(placement.endDate) : null;
  const now = new Date();
  const attendanceCadenceDays = cadenceSettings.attendanceCadenceDays || 7;
  const monitoringVisitCadenceDays = cadenceSettings.monitoringVisitCadenceDays || 30;
  const midpointAssessmentOffsetDays = cadenceSettings.midpointAssessmentOffsetDays || 45;
  const finalAssessmentOffsetDays = cadenceSettings.finalAssessmentOffsetDays ?? 0;
  const employerEvaluationOffsetDays = cadenceSettings.employerEvaluationOffsetDays ?? 0;
  const placementDurationMs = startDate && endDate ? endDate.getTime() - startDate.getTime() : null;
  const midpointDate = startDate && placementDurationMs
    ? new Date(startDate.getTime() + placementDurationMs / 2)
    : startDate
      ? new Date(startDate.getTime() + midpointAssessmentOffsetDays * 24 * 60 * 60 * 1000)
      : null;
  const finalAssessmentDueAt = endDate
    ? new Date(endDate.getTime() + finalAssessmentOffsetDays * 24 * 60 * 60 * 1000)
    : null;
  const evaluationDueAt = endDate
    ? new Date(endDate.getTime() + employerEvaluationOffsetDays * 24 * 60 * 60 * 1000)
    : null;

  const latestAttendance = attendanceLogs[0] || null;
  const latestVisit = visits[0] || null;
  const latestAssessment = assessments[0] || null;
  const latestEvaluation = evaluations[0] || null;

  const attendanceDueAt = latestAttendance
    ? new Date(new Date(latestAttendance.periodEnd).getTime() + attendanceCadenceDays * 24 * 60 * 60 * 1000)
    : startDate
      ? new Date(startDate.getTime() + attendanceCadenceDays * 24 * 60 * 60 * 1000)
      : null;

  const monitoringDueAt = latestVisit
    ? new Date(new Date(latestVisit.visitDate).getTime() + monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
    : startDate
      ? new Date(startDate.getTime() + monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
      : null;

  const assessmentStatus = latestAssessment
    ? {
        complete: true,
        latestAt: latestAssessment.assessmentDate,
        dueAt: finalAssessmentDueAt,
        overdue: Boolean(finalAssessmentDueAt && new Date(finalAssessmentDueAt) < now && assessments.length < 2),
        summary: assessments.length > 1 ? 'Midpoint and final assessments captured' : 'Initial assessment captured',
      }
    : {
        complete: false,
        latestAt: null,
        dueAt: midpointDate || finalAssessmentDueAt,
        overdue: Boolean((midpointDate || finalAssessmentDueAt) && (midpointDate || finalAssessmentDueAt) < now),
        summary: midpointDate ? 'Midpoint assessment pending' : 'Assessment pending',
      };

  const evaluationStatus = latestEvaluation
    ? {
        complete: true,
        latestAt: latestEvaluation.evaluationDate,
        dueAt: evaluationDueAt,
        overdue: false,
      }
    : {
        complete: false,
        latestAt: null,
        dueAt: evaluationDueAt,
        overdue: Boolean(evaluationDueAt && evaluationDueAt < now),
      };

  return {
    attendance: {
      latestAt: latestAttendance?.periodEnd || null,
      dueAt: attendanceDueAt,
      overdue: Boolean(attendanceDueAt && attendanceDueAt < now),
      pendingSignOffCount: attendanceLogs.filter((log) => log.status === 'Pending').length,
    },
    monitoring: {
      latestAt: latestVisit?.visitDate || null,
      dueAt: monitoringDueAt,
      overdue: Boolean(monitoringDueAt && monitoringDueAt < now),
      visitCount: visits.length,
    },
    assessments: assessmentStatus,
    evaluations: evaluationStatus,
    blockers: {
      totalOpen: supportTickets.length,
      escalated: supportTickets.filter((ticket) => ticket.escalationLevel && ticket.escalationLevel !== 'None').length,
      items: supportTickets.map((ticket) => withSupportTicketMeta(ticket)),
    },
  };
};

const getAuditLogScope = async (user) => {
  if (user.role === 'SuperAdmin') return {};
  if (isScopedHQRole(user.role)) return getHQInstitutionFilter(user);
  if (user.role === 'RegionalAdmin') {
    const insts = await Institution.find({ region: partnerRegionMatch(user.region) }).select('name');
    return { $and: [{ $or: [
      { institution: { $in: insts.map((inst) => inst.name) } },
      { region: partnerRegionMatch(user.region) },
    ] }] };
  }
  return { institution: user.institution };
};

// Placement filter: includes delegated placements for institution-level users
const getPlacementFilter = async (user) => {
  if (user.role === 'SuperAdmin') return {};
  if (isScopedHQRole(user.role)) return getHQInstitutionFilter(user);
  if (user.role === 'RegionalAdmin') {
     const insts = await Institution.find({ region: user.region }).select('name');
     const instNames = insts.map(i => i.name);
     return { institution: { $in: instNames } };
  }
  if (user.role === 'IndustryPartner') {
    return { partner: getPartnerId(user) };
  }
  // Institution staff: own institution OR delegated to them
  if (!canLogMonitoringVisit(user)) return { _id: { $in: [] } };
  return {
    $or: [
      { institution: user.institution },
      { delegate: user._id, status: 'Active' },
    ]
  };
};

const getPlacementScope = async (user) => {
  return getPlacementFilter(user);
};

const delegationRoles = ['Admin', 'Manager', 'Staff'];

const regionInstitutionNames = async region => {
  if (!String(region || '').trim()) return [];
  const institutions = await Institution.find({ region: partnerRegionMatch(region) }).select('name').lean();
  return institutions.map(institution => institution.name).filter(Boolean);
};

export const regionalAdminIdsForRegion = async region => {
  if (!String(region || '').trim()) return [];
  const regionalAdmins = await User.find({
    role: 'RegionalAdmin',
    region: partnerRegionMatch(region),
    status: 'Active',
  }).select('_id').lean();
  return regionalAdmins.map(admin => admin._id.toString());
};

const findEligibleDelegate = async (delegateId, region) => {
  if (!mongoose.isObjectIdOrHexString(delegateId)) return null;
  const institutionNames = await regionInstitutionNames(region);
  if (!institutionNames.length) return null;
  return User.findOne({
    _id: delegateId,
    role: { $in: delegationRoles },
    institution: { $in: institutionNames },
    status: 'Active',
  }).select('_id name role institution');
};

const delegationVersionFilter = version => version === 0
  ? { $or: [{ workflowVersion: 0 }, { workflowVersion: { $exists: false } }] }
  : { workflowVersion: version };

export const delegationChangesForRegion = async (existing, nextRegion) => {
  const regionChanged = String(nextRegion || '').trim() !== String(existing?.placementRegion || '').trim();
  if (!regionChanged || !existing?.delegate) return {};
  const validDelegate = await findEligibleDelegate(existing.delegate, nextRegion);
  return validDelegate ? {} : { delegate: null, delegatedAt: null, delegatedBy: null, delegateInstitution: '' };
};

const findPlacementForUser = async (user, placementId) => {
  const scope = await getPlacementScope(user);
  return Placement.findOne({ _id: placementId, ...scope })
    .populate('learner', 'name trackingId firstName lastName program')
    .populate('partner', 'name sector region');
};

const getOrCreateSystemSettings = async () => {
  let settings = await SystemSetting.findOne({ key: 'global' });
  if (!settings) {
    if (isInspection()) return new SystemSetting({ key: 'global' });
    settings = await SystemSetting.create({ key: 'global' });
  }
  return settings;
};

const getManageableUserRoles = (actorRole) => {
  if (actorRole === 'SuperAdmin') {
    return ['SuperAdmin', 'HQManager', 'HQStaff', 'RegionalAdmin', 'Admin', 'Manager', 'Staff', 'IndustryPartner', 'Guardian'];
  }
  if (actorRole === 'RegionalAdmin') {
    return ['RegionalAdmin', 'Admin', 'Manager', 'Staff', 'Guardian'];
  }
  if (actorRole === 'Admin') {
    return ['Manager', 'Staff', 'Guardian'];
  }
  return [];
};

const PRIVILEGED_USER_ROLES = ['HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin', 'Admin'];

const getUserLifecycleState = (user) => {
  if (user.status === 'Inactive') {
    return { code: 'Inactive', label: 'Inactive' };
  }

  if (user.resetPasswordToken && user.resetPasswordExpires && new Date(user.resetPasswordExpires).getTime() > Date.now()) {
    return {
      code: user.inviteAcceptedAt ? 'ResetPending' : 'Invited',
      label: user.inviteAcceptedAt ? 'Reset Pending' : 'Invited',
    };
  }

  if (user.passwordChangeRequired) {
    return {
      code: user.inviteAcceptedAt ? 'PasswordChangeRequired' : 'Invited',
      label: user.inviteAcceptedAt ? 'Password Change Required' : 'Invited',
    };
  }

  return { code: 'Active', label: 'Active' };
};

export const issueSetupLink = async (user, { expiresInMs = 3600000, sendEmail = sendPasswordResetEmail } = {}) => {
  const rawToken = crypto.randomBytes(20).toString('hex');
  user.resetPasswordToken = crypto.createHash('sha256').update(rawToken).digest('hex');
  user.resetPasswordExpires = Date.now() + expiresInMs;
  user.passwordChangeRequired = true;
  await user.save();

  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
  const resetUrl = `${frontendUrl}/reset-password/${rawToken}`;
  try {
    await sendEmail(user.email, resetUrl);
  } catch (error) {
    user.invitationDeliveryStatus = 'failed';
    await user.save();
    throw error;
  }
  user.invitationDeliveryStatus = 'sent';
  user.invitationSentAt = new Date();
  await user.save();
};

const withUserLifecycleMeta = (userDoc) => {
  const user = userDoc.toObject ? userDoc.toObject() : userDoc;
  return {
    ...serializeManagedUser(userDoc),
    lifecycleStatus: getUserLifecycleState(user),
  };
};

const SENSITIVE_USER_AUDIT_FIELDS = new Set([
  'role',
  'status',
  'password',
  'passwordChangeRequired',
  'resetPasswordToken',
  'resetPasswordExpires',
  'partnerId',
  'institution',
  'region',
]);

const attachUserAuditSummaries = async (users) => {
  if (!users.length) return [];

  const userIds = users.map((user) => user._id.toString());
  const userObjectIds = users.map((user) => user._id);
  const institutionNames = [...new Set(users.map((user) => user.institution).filter(Boolean))];

  const [userLogs, authLogs, institutions, learnerOwnership, placementOwnership] = await Promise.all([
    AuditLog.find({
      entityType: 'User',
      entityId: { $in: userIds },
    })
      .sort({ createdAt: -1 })
      .lean(),
    AuditLog.find({
      action: 'AUTH',
      entityType: 'AuthSession',
      entityId: { $in: userIds },
    })
      .sort({ createdAt: -1 })
      .lean(),
    institutionNames.length
      ? Institution.find({ name: { $in: institutionNames } }).select('name region').lean()
      : [],
    Learner.aggregate([
      { $match: { owner: { $in: userObjectIds } } },
      { $group: { _id: '$owner', count: { $sum: 1 } } },
    ]),
    Placement.aggregate([
      { $match: { owner: { $in: userObjectIds }, status: 'Active' } },
      { $group: { _id: '$owner', count: { $sum: 1 } } },
    ]),
  ]);

  const institutionRegionMap = new Map(
    institutions.map((institution) => [institution.name, institution.region || ''])
  );

  const logsByEntity = new Map();
  userLogs.forEach((log) => {
    if (!logsByEntity.has(log.entityId)) logsByEntity.set(log.entityId, []);
    logsByEntity.get(log.entityId).push(log);
  });

  const authLogsByEntity = new Map();
  authLogs.forEach((log) => {
    if (!authLogsByEntity.has(log.entityId)) authLogsByEntity.set(log.entityId, []);
    authLogsByEntity.get(log.entityId).push(log);
  });

  const learnerOwnershipMap = new Map(
    learnerOwnership.map((entry) => [entry._id?.toString(), entry.count || 0])
  );
  const placementOwnershipMap = new Map(
    placementOwnership.map((entry) => [entry._id?.toString(), entry.count || 0])
  );

  return users.map((user) => {
    const baseUser = withUserLifecycleMeta(user);
    const entityLogs = logsByEntity.get(user._id.toString()) || [];
    const entityAuthLogs = authLogsByEntity.get(user._id.toString()) || [];

    const createdEvent = [...entityLogs].reverse().find((log) => log.action === 'CREATE');
    const lastRoleChange = entityLogs.find((log) => (log.changedFields || []).includes('role'));
    const failedLoginCount = entityAuthLogs.filter((log) => log.metadata?.outcome === 'FAILED').length;
    const recentSensitiveActions = entityLogs
      .filter((log) => {
        const changedFields = log.changedFields || [];
        return log.action === 'DELETE'
          || log.action === 'CREATE'
          || changedFields.some((field) => SENSITIVE_USER_AUDIT_FIELDS.has(field));
      })
      .slice(0, 5)
      .map((log) => ({
        _id: log._id,
        action: log.action,
        summary: log.summary,
        actorName: log.actorName,
        actorRole: log.actorRole,
        changedFields: log.changedFields || [],
        createdAt: log.createdAt,
      }));

    return {
      ...baseUser,
      effectiveRegion: baseUser.region || (baseUser.institution ? institutionRegionMap.get(baseUser.institution) || '' : ''),
      workloadSummary: {
        learnersOwned: learnerOwnershipMap.get(user._id.toString()) || 0,
        activePlacementsOwned: placementOwnershipMap.get(user._id.toString()) || 0,
      },
      auditSummary: {
        createdBy: createdEvent ? {
          actorName: createdEvent.actorName,
          actorRole: createdEvent.actorRole,
          createdAt: createdEvent.createdAt,
        } : null,
        lastRoleChange: lastRoleChange ? {
          actorName: lastRoleChange.actorName,
          actorRole: lastRoleChange.actorRole,
          createdAt: lastRoleChange.createdAt,
        } : null,
        lastLoginAt: baseUser.lastLoginAt || null,
        failedLoginCount,
        recentSensitiveActions,
      },
    };
  });
};

const getUserDeactivationImpact = async (userId) => {
  const [ownedLearners, ownedPlacements, supervisorPlacements, assignedTickets, escalatedTickets, delegatedPlacements] = await Promise.all([
    Learner.find({ owner: userId }).select('_id trackingId firstName lastName lastName institution status').lean(),
    Placement.find({ owner: userId, status: 'Active' }).populate('learner', 'trackingId firstName lastName middleName').select('_id companyName status learner institution').lean(),
    Placement.find({ partnerSupervisor: userId, status: 'Active' }).populate('learner', 'trackingId firstName lastName middleName').select('_id companyName status learner institution partner').lean(),
    SupportTicket.find({ assignedTo: userId, status: { $in: ['Open', 'InProgress'] } }).select('_id subject status institution').lean(),
    SupportTicket.find({ escalatedTo: userId, status: { $in: ['Open', 'InProgress'] } }).select('_id subject status institution').lean(),
    Placement.find({ delegate: userId, status: 'Active' }).populate('learner', 'trackingId firstName middleName lastName').select('_id companyName learner institution').lean(),
  ]);

  return {
    learnersOwned: ownedLearners.map((learner) => ({
      _id: learner._id,
      trackingId: learner.trackingId,
      name: [learner.lastName, learner.firstName, learner.middleName].filter(Boolean).join(' '),
      institution: learner.institution,
      status: learner.status,
    })),
    activePlacementsOwned: ownedPlacements.map((placement) => ({
      _id: placement._id,
      companyName: placement.companyName,
      learnerTrackingId: placement.learner?.trackingId || '',
      learnerName: placement.learner ? [placement.learner.lastName, placement.learner.firstName, placement.learner.middleName].filter(Boolean).join(' ') : '',
      institution: placement.institution,
    })),
    partnerPlacementsAssigned: supervisorPlacements.map((placement) => ({
      _id: placement._id,
      companyName: placement.companyName,
      learnerTrackingId: placement.learner?.trackingId || '',
      learnerName: placement.learner ? [placement.learner.lastName, placement.learner.firstName, placement.learner.middleName].filter(Boolean).join(' ') : '',
      institution: placement.institution,
      partnerId: placement.partner?.toString?.() || '',
    })),
    supportAssignments: assignedTickets,
    supportEscalations: escalatedTickets,
    delegatedPlacements: delegatedPlacements.map(placement => ({ _id: placement._id, companyName: placement.companyName, institution: placement.institution,
      learnerName: placement.learner ? [placement.learner.lastName, placement.learner.middleName, placement.learner.firstName].filter(Boolean).join(' ') : '',
      learnerTrackingId: placement.learner?.trackingId || '' })),
  };
};

const hasDeactivationBlockers = (impact) => {
  return (
    impact.learnersOwned.length > 0
    || impact.activePlacementsOwned.length > 0
    || impact.partnerPlacementsAssigned.length > 0
    || impact.supportAssignments.length > 0
    || impact.supportEscalations.length > 0
    || impact.delegatedPlacements.length > 0
  );
};

export const normalizeUserPayloadForRole = async (actor, payload, existingUser = null) => {
  const normalized = { ...payload };
  const targetRole = payload.role || existingUser?.role;

  if (!targetRole) {
    return { status: 400, message: 'Role is required' };
  }

  if (targetRole !== 'IndustryPartner') normalized.partnerPortalRole = undefined;

  const manageableRoles = getManageableUserRoles(actor.role);
  if (existingUser && !manageableRoles.includes(existingUser.role)) {
    return { status: 403, message: 'Forbidden: You cannot manage this user role' };
  }
  if (!manageableRoles.includes(targetRole)) {
    return { status: 403, message: `Forbidden: You cannot assign the ${targetRole} role` };
  }

  if (actor.role !== 'SuperAdmin' && targetRole === 'IndustryPartner') {
    return { status: 403, message: 'Forbidden: Only SuperAdmins can manage Industry Partner accounts' };
  }

  if (targetRole === 'SuperAdmin') {
    normalized.hqScopeType = undefined;
    normalized.institution = '';
    normalized.region = '';
    normalized.partnerId = undefined;
    normalized.linkedLearners = [];
    return { normalized };
  }

  if (isScopedHQRole(targetRole)) {
    normalized.hqScopeType = normalized.hqScopeType || existingUser?.hqScopeType || 'National';
    if (!['National', 'Region', 'Institution'].includes(normalized.hqScopeType)) {
      return { status: 400, message: 'A valid HQ access scope is required' };
    }

    if (normalized.hqScopeType === 'Institution') {
      const institutionName = normalized.institution?.trim();
      if (!institutionName) return { status: 400, message: 'Institution is required for this HQ scope' };
      const institution = await Institution.findOne({ name: institutionName }).select('name region');
      if (!institution) return { status: 400, message: 'Selected institution was not found' };
      normalized.institution = institution.name;
      normalized.region = institution.region || '';
    } else if (normalized.hqScopeType === 'Region') {
      if (!normalized.region?.trim()) return { status: 400, message: 'Region is required for this HQ scope' };
      const regionExists = await Institution.exists({ region: normalized.region.trim() });
      if (!regionExists) return { status: 400, message: 'Selected region was not found' };
      normalized.region = normalized.region.trim();
      normalized.institution = '';
    } else {
      normalized.institution = '';
      normalized.region = '';
    }

    normalized.partnerId = undefined;
    normalized.partnerPortalRole = undefined;
    normalized.linkedLearners = [];
    return { normalized };
  }

  if (targetRole === 'RegionalAdmin') {
    normalized.hqScopeType = undefined;
    if (actor.role === 'RegionalAdmin') {
      if (!actor.region?.trim()) return { status: 403, message: 'Your account has no assigned region' };
      normalized.region = actor.region.trim();
    }
    if (!normalized.region?.trim()) {
      return { status: 400, message: 'Region is required for Regional Admins' };
    }
    normalized.region = normalized.region.trim();
    normalized.institution = 'N/A';
    normalized.partnerId = undefined;
    normalized.linkedLearners = [];
    return { normalized };
  }

  if (targetRole === 'IndustryPartner') {
    normalized.hqScopeType = undefined;
    if (!normalized.partnerId) {
      return { status: 400, message: 'Industry Partner is required for this role' };
    }

    const partner = await IndustryPartner.findById(normalized.partnerId).select('_id region');
    if (!partner) {
      return { status: 400, message: 'Selected industry partner was not found' };
    }

    normalized.institution = 'N/A';
    normalized.region = partner.region || '';
    normalized.linkedLearners = [];
    normalized.partnerPortalRole = normalized.partnerPortalRole || (existingUser ? (existingUser.partnerPortalRole || 'Coordinator') : 'Supervisor');
    return { normalized };
  }

  if (targetRole === 'Guardian') {
    normalized.hqScopeType = undefined;
    const learnerIds = Array.isArray(normalized.linkedLearners)
      ? normalized.linkedLearners.filter(Boolean)
      : [];

    if (learnerIds.length === 0) {
      return { status: 400, message: 'At least one learner must be linked to a guardian account' };
    }

    const learnerScope = await getFilter(actor);
    const learners = await Learner.find({
      _id: { $in: learnerIds },
      ...learnerScope,
    }).select('_id institution region');

    if (learners.length !== learnerIds.length) {
      return { status: 400, message: 'One or more selected learners are outside your management scope' };
    }

    const institutionNames = [...new Set(learners.map((learner) => learner.institution).filter(Boolean))];
    const regions = [...new Set(learners.map((learner) => learner.region).filter(Boolean))];

    normalized.linkedLearners = learners.map((learner) => learner._id);
    normalized.institution = institutionNames.length === 1 ? institutionNames[0] : 'Multi-Institution';
    normalized.region = regions.length === 1 ? regions[0] : '';
    normalized.partnerId = undefined;
    return { normalized };
  }

  let institutionName = normalized.institution?.trim();
  normalized.hqScopeType = undefined;
  if (actor.role === 'Admin') {
    institutionName = actor.institution;
  }

  if (!institutionName) {
    return { status: 400, message: 'Institution is required for this role' };
  }

  const institution = await Institution.findOne({ name: institutionName }).select('name region');
  if (!institution) {
    return { status: 400, message: 'Selected institution was not found' };
  }

  if (actor.role === 'RegionalAdmin' && institution.region !== actor.region) {
    return { status: 403, message: 'Forbidden: Institution is outside your region' };
  }

  normalized.institution = institution.name;
  normalized.region = institution.region || '';
  normalized.partnerId = undefined;
  normalized.linkedLearners = [];
  return { normalized };
};

const requirePrivilegedRoleConfirmation = (actor, payload, existingUser = null) => {
  const targetRole = payload.role || existingUser?.role;
  const previousRole = existingUser?.role || null;
  const isPrivilegedTarget = PRIVILEGED_USER_ROLES.includes(targetRole);
  const isNewPrivilegedAssignment = isPrivilegedTarget && previousRole !== targetRole;

  if (!isNewPrivilegedAssignment) {
    return null;
  }

  if (payload.privilegedRoleConfirmed === true) {
    return null;
  }

  return {
    status: 409,
    message: `Confirm assignment of privileged role ${targetRole} before saving this user.`,
    confirmationRequired: {
      role: targetRole,
      previousRole,
      scope: targetRole === 'SuperAdmin'
        ? 'Platform-wide governance'
        : isScopedHQRole(targetRole)
          ? payload.hqScopeType === 'Institution'
            ? `HQ governance for ${payload.institution || existingUser?.institution || 'the selected institution'}`
            : payload.hqScopeType === 'Region'
              ? `HQ governance for ${payload.region || existingUser?.region || 'the selected region'}`
              : 'National HQ governance'
        : targetRole === 'RegionalAdmin'
          ? `Regional governance for ${payload.region || existingUser?.region || 'the selected region'}`
          : `Institution administration for ${payload.institution || existingUser?.institution || 'the selected institution'}`,
    },
  };
};

const getOperationalOwnerCandidates = async (user) => {
  if (isHQRole(user.role)) {
    const scope = await getHQInstitutionFilter(user);
    return User.find({ role: { $in: ['Admin', 'Manager', 'Staff'] }, status: 'Active', ...scope })
      .select('_id name role institution')
      .sort({ institution: 1, name: 1 })
      .lean();
  }

  if (user.role === 'RegionalAdmin') {
    const institutions = await Institution.find({ region: user.region }).select('name');
    return User.find({
      role: { $in: ['Admin', 'Manager', 'Staff'] },
      status: 'Active',
      institution: { $in: institutions.map((inst) => inst.name) },
    })
      .select('_id name role institution')
      .sort({ institution: 1, name: 1 })
      .lean();
  }

  return User.find({
    role: { $in: ['Admin', 'Manager', 'Staff'] },
    status: 'Active',
    institution: user.institution,
  })
    .select('_id name role institution')
    .sort({ name: 1 })
    .lean();
};

const getVisibleSupportAssignees = async (user) => {
  const hqScope = isScopedHQRole(user.role) ? await getHQInstitutionFilter(user) : {};
  const users = await User.find({ status: 'Active', ...hqScope })
    .select('name email role institution region partnerId')
    .lean();

  return users.filter((candidate) => {
    if (!['SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager', 'Staff'].includes(candidate.role)) return false;
    if (isHQRole(user.role)) return true;
    if (user.role === 'RegionalAdmin') {
      return candidate.role === 'SuperAdmin' || candidate.region === user.region || candidate.institution === user.institution;
    }
    return candidate.institution === user.institution || (candidate.role === 'RegionalAdmin' && candidate.region === user.region);
  });
};

const getEligibleSupportTarget = async (actor, ticket, targetId) => {
  if (!mongoose.isValidObjectId(targetId)) return null;
  const target = await User.findOne({ _id: targetId, status: 'Active' }).select('_id role institution region partnerId hqScopeType');
  if (!target || !isSupportResponder(target, ticket) || !(await canAccessSupportTicket(target, ticket))) return null;
  if (actor.role === 'Admin' && target.institution !== actor.institution && !(target.role === 'RegionalAdmin' && target.region === actor.region)) return null;
  if (actor.role === 'RegionalAdmin' && target.role !== 'SuperAdmin' && target.region !== actor.region && target.institution !== actor.institution) return null;
  return target;
};

const getPlacementExceptionData = async (institution) => {
  const settings = await getOrCreateSystemSettings();
  const placements = await Placement.find({ institution, status: 'Active' })
    .populate('learner', 'firstName middleName lastName trackingId owner')
    .populate('owner', 'name role institution')
    .select('_id learner owner companyName supervisorName supervisorPhone supervisorEmail startDate endDate updatedAt institution')
    .lean();

  if (placements.length === 0) {
    return { settings, placements: [], attendanceByPlacement: new Map(), visitsByLearner: new Map(), assessmentsByLearner: new Map() };
  }

  const placementIds = placements.map((placement) => placement._id);
  const learnerIds = placements
    .map((placement) => placement.learner?._id || placement.learner)
    .filter(Boolean);

  const [attendanceLogs, visits, assessments] = await Promise.all([
    AttendanceLog.find({ placement: { $in: placementIds } })
      .select('placement periodEnd')
      .sort({ periodEnd: -1 })
      .lean(),
    MonitoringVisit.find({ learner: { $in: learnerIds } })
      .select('learner visitDate')
      .sort({ visitDate: -1 })
      .lean(),
    CompetencyAssessment.find({ learner: { $in: learnerIds } })
      .select('learner assessmentDate')
      .sort({ assessmentDate: -1 })
      .lean(),
  ]);

  const attendanceByPlacement = new Map();
  attendanceLogs.forEach((log) => {
    const key = log.placement.toString();
    if (!attendanceByPlacement.has(key)) {
      attendanceByPlacement.set(key, log);
    }
  });

  const visitsByLearner = new Map();
  visits.forEach((visit) => {
    const key = visit.learner.toString();
    if (!visitsByLearner.has(key)) {
      visitsByLearner.set(key, visit);
    }
  });

  const assessmentsByLearner = new Map();
  assessments.forEach((assessment) => {
    const key = assessment.learner.toString();
    const existing = assessmentsByLearner.get(key) || [];
    existing.push(assessment);
    assessmentsByLearner.set(key, existing);
  });

  return {
    settings,
    placements,
    attendanceByPlacement,
    visitsByLearner,
    assessmentsByLearner,
  };
};

export const getPlacementExceptionSignals = ({ settings, placements, attendanceByPlacement, visitsByLearner, assessmentsByLearner }) => {
  const now = new Date();
  const attendanceCadenceMs = settings.attendanceCadenceDays * 24 * 60 * 60 * 1000;
  const monitoringCadenceMs = settings.monitoringVisitCadenceDays * 24 * 60 * 60 * 1000;
  const signals = [];

  placements.forEach((placement) => {
    const learnerId = placement.learner?._id?.toString?.() || placement.learner?.toString?.();
    const learnerName = buildLearnerDisplayName(placement.learner) || placement.learner?.trackingId || 'Learner unavailable';
    const placementId = placement._id.toString();
    const latestAttendance = attendanceByPlacement.get(placementId);
    const latestVisit = learnerId ? visitsByLearner.get(learnerId) : null;
    const learnerAssessments = learnerId ? (assessmentsByLearner.get(learnerId) || []) : [];

    const missingSupervisorFields = [];
    if (!placement.supervisorName?.trim()) missingSupervisorFields.push('name');
    if (!placement.supervisorPhone?.trim() && !placement.supervisorEmail?.trim()) missingSupervisorFields.push('contact');

    if (missingSupervisorFields.length > 0) {
      signals.push({
        type: 'placementSetup',
        placement,
        learnerName,
        placementId,
        dedupeKey: `placement-setup:${placementId}:${missingSupervisorFields.join('-')}:${placement.updatedAt ? new Date(placement.updatedAt).toISOString() : placementId}`,
        title: 'Placement setup incomplete',
        message: `${learnerName}'s placement at ${placement.companyName} is missing supervisor ${missingSupervisorFields.join(' and ')} details.`,
        link: '/placements',
      });
    }

    const attendanceDueAt = latestAttendance
      ? new Date(new Date(latestAttendance.periodEnd).getTime() + attendanceCadenceMs)
      : placement.startDate
        ? new Date(new Date(placement.startDate).getTime() + attendanceCadenceMs)
        : null;

    if (attendanceDueAt && attendanceDueAt < now) {
      signals.push({
        type: 'attendanceOverdue',
        placement,
        learnerName,
        placementId,
        dueAt: attendanceDueAt,
        dedupeKey: `attendance-overdue:${placementId}:${attendanceDueAt.toISOString().slice(0, 10)}`,
        title: `Attendance overdue: ${learnerName}`,
        message: `No attendance has been logged for ${learnerName} since ${attendanceDueAt.toLocaleDateString()}.`,
        link: learnerId ? `/attendance-logs?learnerId=${learnerId}` : '/attendance-logs',
      });
    }

    const monitoringDueAt = latestVisit
      ? new Date(new Date(latestVisit.visitDate).getTime() + monitoringCadenceMs)
      : placement.startDate
        ? new Date(new Date(placement.startDate).getTime() + monitoringCadenceMs)
        : null;

    if (monitoringDueAt && monitoringDueAt < now) {
      signals.push({
        type: 'monitoringOverdue',
        placement,
        learnerName,
        placementId,
        dueAt: monitoringDueAt,
        dedupeKey: `monitoring-overdue:${placementId}:${monitoringDueAt.toISOString().slice(0, 10)}`,
        title: 'Monitoring visit overdue',
        message: `${learnerName} is due for a monitoring visit. Expected by ${monitoringDueAt.toLocaleDateString()}.`,
        link: '/monitoring-visits',
      });
    }

    const startDate = placement.startDate ? new Date(placement.startDate) : null;
    const endDate = placement.endDate ? new Date(placement.endDate) : null;
    const placementDurationMs = startDate && endDate ? endDate.getTime() - startDate.getTime() : null;
    const midpointDueAt = startDate && placementDurationMs
      ? new Date(startDate.getTime() + placementDurationMs / 2)
      : startDate
        ? new Date(startDate.getTime() + settings.midpointAssessmentOffsetDays * 24 * 60 * 60 * 1000)
        : null;
    const finalDueAt = endDate
      ? new Date(endDate.getTime() + settings.finalAssessmentOffsetDays * 24 * 60 * 60 * 1000)
      : null;
    const assessmentCount = learnerAssessments.length;

    if (midpointDueAt && midpointDueAt < now && assessmentCount === 0) {
      signals.push({
        type: 'assessmentMidpointOverdue',
        placement,
        learnerName,
        placementId,
        dueAt: midpointDueAt,
        dedupeKey: `assessment-midpoint-overdue:${placementId}:${midpointDueAt.toISOString().slice(0, 10)}`,
        title: 'Midpoint assessment overdue',
        message: `${learnerName} does not have a midpoint competency assessment logged yet.`,
        link: '/assessments',
      });
    }

    if (finalDueAt && finalDueAt < now && assessmentCount < 2) {
      signals.push({
        type: 'assessmentFinalOverdue',
        placement,
        learnerName,
        placementId,
        dueAt: finalDueAt,
        dedupeKey: `assessment-final-overdue:${placementId}:${finalDueAt.toISOString().slice(0, 10)}`,
        title: 'Final assessment overdue',
        message: `${learnerName} has not completed the final competency assessment due on ${finalDueAt.toLocaleDateString()}.`,
        link: '/assessments',
      });
    }
  });

  return signals;
};

const INSTITUTION_NOTIFICATION_ROLES = ['Admin', 'Manager', 'Staff'];

const ensureInstitutionExceptionNotifications = async (user) => {
  if (isInspection()) return;
  if (!INSTITUTION_NOTIFICATION_ROLES.includes(user.role) || !user.institution) {
    return;
  }

  const exceptionData = await getPlacementExceptionData(user.institution);
  const signals = getPlacementExceptionSignals(exceptionData);

  for (const signal of signals) {
    await notifyUsers({
      institution: user.institution,
      roles: INSTITUTION_NOTIFICATION_ROLES,
      type: signal.type.startsWith('assessment') ? 'assessment' : signal.type === 'monitoringOverdue' ? 'visit' : signal.type === 'attendanceOverdue' ? 'report' : 'placement',
      title: signal.title,
      message: signal.message,
      link: signal.link,
      dedupeKey: signal.dedupeKey,
    });
  }
};

const ensurePartnerEvaluationNotifications = async (user) => {
  if (isInspection()) return;
  if (user.role !== 'IndustryPartner') {
    return;
  }

  const partnerId = getPartnerId(user);
  if (!partnerId) {
    return;
  }

  const placements = await Placement.find({ partner: partnerId, status: 'Active' })
    .populate('learner', 'name')
    .populate('partnerSupervisor', 'name')
    .select('_id learner endDate partnerSupervisor')
    .lean();

  if (placements.length === 0) {
    return;
  }

  const learnerIds = placements.map((placement) => placement.learner?._id).filter(Boolean);
  const evaluations = await EmployerEvaluation.find({ partner: partnerId, learner: { $in: learnerIds } })
    .select('learner')
    .lean();
  const evaluatedLearners = new Set(evaluations.map((evaluation) => evaluation.learner.toString()));
  const now = Date.now();

  for (const placement of placements) {
    if (placement.partnerSupervisor && placement.partnerSupervisor._id?.toString() !== user._id.toString()) {
      continue;
    }

    if (!placement.learner?._id || evaluatedLearners.has(placement.learner._id.toString()) || !placement.endDate) {
      continue;
    }

    const daysUntilEnd = Math.ceil((new Date(placement.endDate).getTime() - now) / (1000 * 60 * 60 * 24));
    if (daysUntilEnd > 14) {
      continue;
    }

    await notifyUsers({
      recipientIds: [user._id.toString()],
      type: 'partner',
      title: 'Employer evaluation due soon',
      message: `${placement.learner.name}'s placement ends in ${Math.max(daysUntilEnd, 0)} day(s). Submit the employer evaluation before closeout.`,
      link: '/partner-dashboard?view=mine',
      dedupeKey: `partner-evaluation-due:${placement._id}:${Math.max(daysUntilEnd, 0)}`,
    });
  }
};

export const processDueNotifications = async () => {
  const institutions = await User.distinct('institution', { role: { $in: INSTITUTION_NOTIFICATION_ROLES }, status: 'Active', institution: { $nin: ['', 'N/A', null] } });
  for (const institution of institutions) {
    await ensureInstitutionExceptionNotifications({ role: 'Admin', institution });
  }
  const partners = await User.find({ role: 'IndustryPartner', status: 'Active', partnerId: { $ne: null } }).select('_id role partnerId');
  for (const partner of partners) await ensurePartnerEvaluationNotifications(partner);
};

const buildLearnerReadiness = (learner, documents = []) => {
  const missingFields = [];

  if (!learner.phone?.trim()) missingFields.push('phone');
  if (!learner.program?.trim()) missingFields.push('program');
  if (!learner.year?.trim()) missingFields.push('year');

  return {
    isReadyForPlacement: missingFields.length === 0,
    missingFields,
    missingDocuments: [],
    documentCount: documents.length,
  };
};

const buildPlacementOperationalReadiness = (placement) => {
  const missingFields = [];
  if (!placement.supervisorName?.trim()) missingFields.push('supervisorName');
  if (!placement.supervisorPhone?.trim() && !placement.supervisorEmail?.trim()) missingFields.push('supervisorContact');

  return {
    isOperational: missingFields.length === 0,
    missingFields,
  };
};

const withCohortRiskMeta = (cohort) => {
  const totalLearners = cohort.totalLearners || 0;
  const placementRate = totalLearners > 0 ? Math.round((((cohort.placed || 0) + (cohort.completed || 0)) / totalLearners) * 100) : 0;
  const dropRate = totalLearners > 0 ? Math.round(((cohort.dropped || 0) / totalLearners) * 100) : 0;
  const riskReasons = [];

  if (placementRate < 40) riskReasons.push('Low placement conversion');
  else if (placementRate < 60) riskReasons.push('Placement conversion below target');

  if (dropRate >= 20) riskReasons.push('High dropout rate');
  else if (dropRate >= 10) riskReasons.push('Dropout rate rising');

  if ((cohort.graduating || 0) > Math.max((cohort.graduated || 0) * 2, 5)) {
    riskReasons.push('Large graduating cohort not yet exiting');
  }

  const riskLevel = riskReasons.some((reason) => ['Low placement conversion', 'High dropout rate'].includes(reason))
    ? 'high'
    : riskReasons.length > 0
      ? 'medium'
      : 'low';

  return {
    ...cohort,
    placementRate,
    dropRate,
    riskLevel,
    riskReasons,
  };
};

const buildLearnerProgressSummary = (learners, placements, visits, assessments, evaluations, semesterReports, settings) => {
  const placementsByLearner = new Map();
  placements.forEach((placement) => {
    const key = placement.learner?.toString?.();
    if (!key) return;
    if (!placementsByLearner.has(key)) placementsByLearner.set(key, []);
    placementsByLearner.get(key).push(placement);
  });

  const visitsByLearner = new Map();
  visits.forEach((visit) => {
    const key = visit.learner?.toString?.();
    if (!key) return;
    if (!visitsByLearner.has(key)) visitsByLearner.set(key, []);
    visitsByLearner.get(key).push(visit);
  });

  const assessmentsByLearner = new Map();
  assessments.forEach((assessment) => {
    const key = assessment.learner?.toString?.();
    if (!key) return;
    if (!assessmentsByLearner.has(key)) assessmentsByLearner.set(key, []);
    assessmentsByLearner.get(key).push(assessment);
  });

  const evaluationsByLearner = new Map();
  evaluations.forEach((evaluation) => {
    const key = evaluation.learner?.toString?.();
    if (!key) return;
    if (!evaluationsByLearner.has(key)) evaluationsByLearner.set(key, []);
    evaluationsByLearner.get(key).push(evaluation);
  });

  const reportsByInstitution = new Map();
  semesterReports.forEach((report) => {
    const key = report.institution;
    if (!key) return;
    if (!reportsByInstitution.has(key)) reportsByInstitution.set(key, []);
    reportsByInstitution.get(key).push(report);
  });

  const progressSummary = learners.map((learner) => {
    const learnerPlacements = placementsByLearner.get(learner._id.toString()) || [];
    const learnerVisits = visitsByLearner.get(learner._id.toString()) || [];
    const learnerAssessments = assessmentsByLearner.get(learner._id.toString()) || [];
    const learnerEvaluations = evaluationsByLearner.get(learner._id.toString()) || [];
    const learnerYearGroup = normalizeStudyYear(learner.year);
    const learnerReports = (reportsByInstitution.get(learner.institution) || []).filter(report => (
      !report.yearGroup || report.yearGroup === 'All' || normalizeStudyYear(report.yearGroup) === learnerYearGroup
    ));

    const progress = calculateLearnerProgress(
      learner,
      learnerPlacements,
      learnerVisits,
      learnerAssessments,
      learnerEvaluations,
      learnerReports,
      settings
    );

    return {
      learner,
      progress,
    };
  });

  const totalLearners = progressSummary.length;

  return {
    totalLearners,
    intakeCohorts: buildCohortComparison(progressSummary),
    averageProgress: totalLearners > 0
      ? Math.round(progressSummary.reduce((sum, item) => sum + item.progress.overall, 0) / totalLearners)
      : 0,
    atRiskCount: progressSummary.filter((item) => item.progress.atRisk).length,
    completedCount: progressSummary.filter((item) => item.learner.status === 'Completed').length,
    placedCount: progressSummary.filter((item) => item.learner.status === 'Placed').length,
    ownershipSummary: {
      assignedCount: progressSummary.filter((item) => Boolean(item.learner.owner?._id)).length,
      unassignedCount: progressSummary.filter((item) => !item.learner.owner?._id).length,
      atRiskOwnedCount: progressSummary.filter((item) => item.progress.atRisk && item.learner.owner?._id).length,
    },
  };
};

// ---- Placement Health Scoring (5 dimensions × 20 pts = 100) ----
const calculatePlacementHealth = (placement, { attendanceLogs, visits, assessments, openTicketCount }) => {
  const dims = {};

  // 1. Contact Completeness (20 pts)
  const contactFields = [
    { key: 'supervisorName', label: 'Supervisor name', present: !!placement.supervisorName?.trim() },
    { key: 'supervisorPhone', label: 'Supervisor phone', present: !!placement.supervisorPhone?.trim() },
    { key: 'supervisorEmail', label: 'Supervisor email', present: !!placement.supervisorEmail?.trim() },
    { key: 'location', label: 'Location', present: !!placement.location?.trim() },
    { key: 'coordinates', label: 'GPS coordinates', present: hasCoordinates(placement.coordinates) },
  ];
  const filledCount = contactFields.filter(f => f.present).length;
  const missingContact = contactFields.filter(f => !f.present).map(f => f.label);
  dims.contactCompleteness = {
    score: Math.round((filledCount / contactFields.length) * 20),
    max: 20,
    details: missingContact.length > 0 ? [`Missing: ${missingContact.join(', ')}`] : ['All contact fields complete'],
  };

  // 2. Attendance Freshness (20 pts)
  const now = new Date();
  if (attendanceLogs.length > 0) {
    const latest = attendanceLogs.reduce((max, l) => (new Date(l.periodEnd) > new Date(max.periodEnd) ? l : max), attendanceLogs[0]);
    const daysSince = Math.floor((now - new Date(latest.periodEnd)) / (1000 * 60 * 60 * 24));
    if (daysSince <= 7) {
      dims.attendanceFreshness = { score: 20, max: 20, details: [`Last entry ${daysSince}d ago`] };
    } else if (daysSince <= 14) {
      dims.attendanceFreshness = { score: 10, max: 20, details: [`Last entry ${daysSince}d ago (stale)`] };
    } else {
      dims.attendanceFreshness = { score: 0, max: 20, details: [`Last entry ${daysSince}d ago (very stale)`] };
    }
  } else {
    dims.attendanceFreshness = { score: 0, max: 20, details: ['No attendance logs'] };
  }

  // 3. Visit Coverage (20 pts)
  if (visits.length >= 2) {
    dims.visitCoverage = { score: 20, max: 20, details: [`${visits.length} visits logged`] };
  } else if (visits.length === 1) {
    dims.visitCoverage = { score: 10, max: 20, details: ['1 visit logged (need ≥2)'] };
  } else {
    dims.visitCoverage = { score: 0, max: 20, details: ['No monitoring visits'] };
  }

  // 4. Assessment Completion (20 pts)
  if (assessments.length >= 1) {
    dims.assessmentCompletion = { score: 20, max: 20, details: [`${assessments.length} assessment(s)`] };
  } else {
    dims.assessmentCompletion = { score: 0, max: 20, details: ['No competency assessments'] };
  }

  // 5. Support / Escalation (20 pts — full marks if no open tickets)
  if (openTicketCount === 0) {
    dims.supportEscalation = { score: 20, max: 20, details: ['No open support tickets'] };
  } else {
    dims.supportEscalation = { score: 0, max: 20, details: [`${openTicketCount} open support ticket(s)`] };
  }

  const totalScore = Object.values(dims).reduce((sum, d) => sum + d.score, 0);
  let grade = 'F';
  if (totalScore >= 80) grade = 'A';
  else if (totalScore >= 60) grade = 'B';
  else if (totalScore >= 40) grade = 'C';
  else if (totalScore >= 20) grade = 'D';

  return { score: totalScore, grade, dimensions: dims };
};


const assertLearnersReadyForPlacement = async (learnerIds, institution) => {
  const learners = await Learner.find({ _id: { $in: learnerIds }, institution });
  if (learners.length !== learnerIds.length) {
    return { ok: false, message: 'One or more learners were not found for your institution' };
  }

  const documents = await Document.find({ learner: { $in: learnerIds }, institution }).select('learner category');
  const documentsByLearner = new Map();
  documents.forEach((doc) => {
    const key = doc.learner?.toString();
    if (!documentsByLearner.has(key)) documentsByLearner.set(key, []);
    documentsByLearner.get(key).push(doc);
  });

  const blocked = learners
    .map((learner) => ({
      learner,
      readiness: buildLearnerReadiness(learner, documentsByLearner.get(learner._id.toString()) || []),
    }))
    .filter((entry) => !entry.readiness.isReadyForPlacement);

  if (blocked.length > 0) {
    return {
      ok: false,
      message: blocked.map((entry) => `${entry.learner.name}: missing ${entry.readiness.missingFields.join(', ')}`).join('; '),
    };
  }

  return { ok: true, learners };
};

// ==================== NOTIFICATIONS ====================

router.get('/push/status', async (req, res) => {
    try {
        const subscriptionCount = await PushSubscription.countDocuments({ user: req.user._id });
        res.json({
            supported: isWebPushConfigured(),
            subscriptionCount,
        });
    } catch (error) {
        console.error('Error fetching push status:', error);
        res.status(500).json({ message: 'Error fetching push notification status' });
    }
});

router.get('/push/vapid-public-key', (_req, res) => {
    const vapidPublicKey = getVapidPublicKey();
    if (!vapidPublicKey) {
        return res.status(503).json({ message: 'Push notifications are not configured' });
    }
    res.json({ publicKey: vapidPublicKey });
});

router.post('/push/subscribe', async (req, res) => {
    try {
        const { endpoint, expirationTime = null, keys } = req.body || {};
        if (
            typeof endpoint !== 'string'
            || endpoint.length > 2048
            || !isTrustedPushEndpoint(endpoint)
            || typeof keys?.p256dh !== 'string'
            || typeof keys?.auth !== 'string'
            || keys.p256dh.length > 512
            || keys.auth.length > 512
        ) {
            return res.status(400).json({ message: 'Invalid push subscription' });
        }

        await PushSubscription.findOneAndUpdate(
            { endpoint },
            {
                $set: {
                    user: req.user._id,
                    expirationTime: typeof expirationTime === 'number' ? expirationTime : null,
                    keys: { p256dh: keys.p256dh, auth: keys.auth },
                    userAgent: String(req.get('user-agent') || '').slice(0, 500),
                    lastUsedAt: new Date(),
                },
            },
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        );

        await User.updateOne(
            { _id: req.user._id },
            { $set: { 'notificationPreferences.push': true } }
        );

        res.status(201).json({ message: 'Push notifications enabled on this device' });
    } catch (error) {
        console.error('Error saving push subscription:', error);
        res.status(500).json({ message: 'Error enabling push notifications' });
    }
});

router.delete('/push/subscribe', async (req, res) => {
    try {
        const endpoint = req.body?.endpoint;
        if (typeof endpoint !== 'string' || endpoint.length > 2048) {
            return res.status(400).json({ message: 'A valid subscription endpoint is required' });
        }
        await PushSubscription.deleteOne({ endpoint, user: req.user._id });
        res.json({ message: 'Push notifications disabled on this device' });
    } catch (error) {
        console.error('Error removing push subscription:', error);
        res.status(500).json({ message: 'Error disabling push notifications' });
    }
});

router.post('/push/test', async (req, res) => {
    try {
        if (!isWebPushConfigured()) {
            return res.status(503).json({ message: 'Push notifications are not configured' });
        }
        const hasSubscription = await PushSubscription.exists({ user: req.user._id });
        if (!hasSubscription) {
            return res.status(400).json({ message: 'Enable push notifications on this device first' });
        }

        const result = await notifyUsers({
            recipientIds: [req.user._id],
            type: 'system',
            title: 'Push notifications are working',
            message: 'You will now receive important GTVETS WEL updates on this device.',
            link: '/notifications',
        });
        if (!result.pushSent) return res.status(502).json({ message: 'Push delivery was not accepted by a push service. Check your subscription and try again.' });
        res.json({ message: 'Test notification sent' });
    } catch (error) {
        console.error('Error sending test push notification:', error);
        res.status(500).json({ message: 'Error sending test push notification' });
    }
});

router.get('/notifications', async (req, res) => {
    try {
        const view = req.query.view || 'active';
        const status = req.query.status || 'all';
        const type = req.query.type || 'all';
        const types = Notification.schema.path('type').enumValues;
        if (!['active', 'dismissed'].includes(view) || !['all', 'read', 'unread'].includes(status) || (type !== 'all' && !types.includes(type))) {
            return res.status(400).json({ message: 'Invalid notification filter' });
        }
        const archivedOnly = req.query.archived === 'true';
        const includeArchived = req.query.includeArchived === 'true';
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
        const before = req.query.before;
        if (before && !mongoose.isValidObjectId(before)) return res.status(400).json({ message: 'Invalid notification cursor' });

        const filter = {
            recipient: req.user._id,
            visibleInApp: { $ne: false },
            ...buildArchiveQueryFilter({ includeArchived, archivedOnly }),
            dismissedAt: view === 'dismissed' ? { $ne: null } : null,
            ...(status === 'read' ? { read: true } : status === 'unread' ? { read: false } : {}),
            ...(type === 'all' ? {} : { type }),
            ...(before ? { _id: { $lt: before } } : {}),
        };
        const [notifications, unreadCount] = await Promise.all([
          Notification.find(filter)
            .sort({ _id: -1 })
            .limit(limit + 1)
            .populate('sender', 'name role profilePicture'),
          Notification.countDocuments({ recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: null, read: false }),
        ]);
        const hasMore = notifications.length > limit;
        if (hasMore) notifications.pop();
        res.json({ items: notifications, unreadCount, nextCursor: hasMore ? String(notifications.at(-1)._id) : null });
    } catch (error) {
        res.status(500).json({ message: 'Error fetching notifications' });
    }
});

router.put('/notifications/read-all', async (req, res) => {
    try {
        await Notification.updateMany(
            { recipient: req.user._id, read: false, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: null },
            { $set: { read: true } }
        );
        res.json({ message: 'All notifications marked as read' });
    } catch (error) {
        res.status(500).json({ message: 'Error updating notifications' });
    }
});

router.put('/notifications/:id/read', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid notification ID' });
        const notification = await Notification.findOneAndUpdate(
            { _id: req.params.id, recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: null },
            { $set: { read: true } },
            { returnDocument: 'after' }
        );
        if (!notification) return res.status(404).json({ message: 'Notification not found' });
        res.json(notification);
    } catch (error) {
        res.status(500).json({ message: 'Error updating notification' });
    }
});

router.put('/notifications/:id/unread', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid notification ID' });
        const notification = await Notification.findOneAndUpdate(
            { _id: req.params.id, recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: null },
            { $set: { read: false } },
            { returnDocument: 'after' }
        );
        if (!notification) return res.status(404).json({ message: 'Notification not found' });
        res.json(notification);
    } catch (error) {
        res.status(500).json({ message: 'Error updating notification' });
    }
});

router.put('/notifications/:id/dismiss', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid notification ID' });
        const notification = await Notification.findOneAndUpdate(
            { _id: req.params.id, recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: null },
            { $set: { dismissedAt: new Date(), read: true } },
            { returnDocument: 'after' }
        );
        if (!notification) return res.status(404).json({ message: 'Notification not found' });
        res.json(notification);
    } catch (error) {
        res.status(500).json({ message: 'Error dismissing notification' });
    }
});

router.put('/notifications/:id/restore', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid notification ID' });
        const notification = await Notification.findOneAndUpdate(
            { _id: req.params.id, recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, dismissedAt: { $ne: null } },
            { $set: { dismissedAt: null } },
            { returnDocument: 'after' }
        );
        if (!notification) return res.status(404).json({ message: 'Notification not found' });
        res.json(notification);
    } catch (error) {
        res.status(500).json({ message: 'Error restoring notification' });
    }
});

router.get('/ownership/users', async (req, res) => {
    try {
        const users = await getOperationalOwnerCandidates(req.user);
        res.json(users);
    } catch (error) {
        console.error('Error fetching operational owner candidates:', error);
        res.status(500).json({ message: 'Error fetching owner candidates' });
    }
});

// ==================== SETTINGS ====================

router.get('/settings/notifications', async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select('notificationPreferences');
        res.json(user?.notificationPreferences || {});
    } catch (error) {
        console.error('Error fetching notification preferences:', error);
        res.status(500).json({ message: 'Error fetching notification preferences' });
    }
});

router.get('/settings/notifications/whatsapp-status', async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select('phone notificationPreferences');
        res.json({
            configured: canSendWhatsApp(),
            phoneNumberPresent: Boolean(user?.phone?.trim()),
            optedIn: Boolean(user?.notificationPreferences?.whatsApp),
            phoneNumber: user?.phone || '',
        });
    } catch (error) {
        console.error('Error fetching WhatsApp status:', error);
        res.status(500).json({ message: 'Error fetching WhatsApp status' });
    }
});

router.put('/settings/notifications', async (req, res) => {
    try {
        const allowedKeys = [
            'inApp',
            'email',
            'whatsApp',
            'push',
            'systemUpdates',
            'placementUpdates',
            'supportUpdates',
            'visitUpdates',
            'assessmentUpdates',
            'reportReminders',
            'partnerUpdates',
        ];

        const nextPreferences = allowedKeys.reduce((acc, key) => {
            if (typeof req.body[key] === 'boolean') {
                acc[`notificationPreferences.${key}`] = req.body[key];
            }
            return acc;
        }, {});

        const updatedUser = await User.findByIdAndUpdate(
            req.user._id,
            { $set: nextPreferences },
            { returnDocument: 'after' }
        ).select('notificationPreferences');

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'UserSettings',
            entityId: req.user._id,
            summary: `Updated notification preferences for ${req.user.name}`,
            metadata: { notificationPreferences: updatedUser?.notificationPreferences || {} },
            changedFields: Object.keys(nextPreferences).map((key) => key.replace('notificationPreferences.', '')),
        });

        res.json(updatedUser?.notificationPreferences || {});
    } catch (error) {
        console.error('Error updating notification preferences:', error);
        res.status(500).json({ message: 'Error updating notification preferences' });
    }
});

router.post('/settings/notifications/test-whatsapp', async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select('name phone notificationPreferences');
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (!canSendWhatsApp()) {
            return res.status(400).json({ message: 'WhatsApp provider is not configured on the server' });
        }

        if (!user.phone?.trim()) {
            return res.status(400).json({ message: 'Add a phone number to your account before sending a WhatsApp test' });
        }

        if (!user.notificationPreferences?.whatsApp) {
            return res.status(400).json({ message: 'Enable WhatsApp notifications in your preferences before sending a test' });
        }

        const frontendBase = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
        const delivery = await sendWhatsAppMessage({
            to: user.phone,
            body: `GTVET WhatsApp test\n\nHello ${user.name}, WhatsApp notifications are now connected to your account.\n\nOpen dashboard: ${frontendBase}/notifications`,
        });

        if (!delivery.ok) {
            return res.status(400).json({ message: delivery.error || 'Failed to send WhatsApp test message' });
        }

        await Notification.create({
            recipient: user._id,
            sender: req.user._id,
            type: 'system',
            title: 'WhatsApp test sent',
            message: 'A WhatsApp test message was sent to your account phone number.',
            visibleInApp: true,
            deliveryChannels: ['inApp', 'whatsApp'],
            whatsAppStatus: 'sent',
            whatsAppSentAt: new Date(),
            link: '/settings',
        });

        res.json({ message: 'WhatsApp test message sent successfully' });
    } catch (error) {
        console.error('Error sending WhatsApp test message:', error);
        res.status(500).json({ message: 'Error sending WhatsApp test message' });
    }
});

router.get('/settings/system', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const settings = await getOrCreateSystemSettings();
        const current = await currentAcademicTerm();
        res.json({ ...settings.toObject(), defaultAcademicYear: current?.academicYear || settings.defaultAcademicYear });
    } catch (error) {
        console.error('Error fetching system settings:', error);
        res.status(500).json({ message: 'Error fetching system settings' });
    }
});

router.put('/settings/system', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const settings = await getOrCreateSystemSettings();
        const before = settings.toObject();

        const current = await currentAcademicTerm();
        if (req.body.defaultAcademicYear && !validAcademicYear(req.body.defaultAcademicYear)) return res.status(400).json({ message: 'Use consecutive academic years, for example 2026/2027' });
        if (current && req.body.defaultAcademicYear !== undefined && req.body.defaultAcademicYear !== current.academicYear) return res.status(409).json({ message: 'The active term controls the academic year. Use semester rollover to change it.' });

        settings.organizationName = req.body.organizationName?.trim?.() || settings.organizationName;
        settings.supportEmail = req.body.supportEmail ?? settings.supportEmail;
        settings.supportPhone = req.body.supportPhone ?? settings.supportPhone;
        settings.defaultPlacementDurationWeeks = Number(req.body.defaultPlacementDurationWeeks) || settings.defaultPlacementDurationWeeks;
        settings.attendanceCadenceDays = Number(req.body.attendanceCadenceDays) || settings.attendanceCadenceDays;
        settings.monitoringVisitCadenceDays = Number(req.body.monitoringVisitCadenceDays) || settings.monitoringVisitCadenceDays;
        settings.midpointAssessmentOffsetDays = Number(req.body.midpointAssessmentOffsetDays) || settings.midpointAssessmentOffsetDays;
        settings.finalAssessmentOffsetDays = Number.isFinite(Number(req.body.finalAssessmentOffsetDays)) ? Number(req.body.finalAssessmentOffsetDays) : settings.finalAssessmentOffsetDays;
        settings.employerEvaluationOffsetDays = Number.isFinite(Number(req.body.employerEvaluationOffsetDays)) ? Number(req.body.employerEvaluationOffsetDays) : settings.employerEvaluationOffsetDays;
        settings.maintenanceMode = typeof req.body.maintenanceMode === 'boolean' ? req.body.maintenanceMode : settings.maintenanceMode;
        settings.allowPlacementMessaging = typeof req.body.allowPlacementMessaging === 'boolean' ? req.body.allowPlacementMessaging : settings.allowPlacementMessaging;
        settings.enablePartnerSelfService = typeof req.body.enablePartnerSelfService === 'boolean' ? req.body.enablePartnerSelfService : settings.enablePartnerSelfService;
        settings.defaultAcademicYear = req.body.defaultAcademicYear ?? settings.defaultAcademicYear;
        settings.timezone = req.body.timezone ?? settings.timezone;
        settings.updatedBy = req.user._id;
        await settings.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'SystemSetting',
            entityId: settings._id,
            summary: `Updated system settings`,
            before,
            after: settings,
        });

        res.json(settings);
    } catch (error) {
        console.error('Error updating system settings:', error);
        res.status(500).json({ message: 'Error updating system settings' });
    }
});

router.post('/settings/rollover/semester', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const now = new Date();
        const currentTerm = await resolveCurrentAcademicTerm();
        if (!currentTerm?._id) {
            return res.status(404).json({ message: 'No active academic term found.' });
        }

        const currentEndDate = new Date(currentTerm.endDate);
        if (Number.isNaN(currentEndDate.getTime())) {
            return res.status(400).json({ message: 'The current academic term has an invalid end date.' });
        }

        if (currentEndDate > now) {
            return res.status(409).json({
                message: `The current term cannot be rolled over before ${currentEndDate.toLocaleDateString()}.`,
            });
        }

        const openReportStatuses = UNRESOLVED_REPORT_STATUSES;
        const openReportCount = await SemesterReport.countDocuments({
            academicTerm: currentTerm._id,
            status: { $in: openReportStatuses },
        });
        if (openReportCount > 0) {
            return res.status(409).json({
                message: `Resolve ${openReportCount} in-progress term closure report(s) before semester rollover.`,
                openReportCount,
            });
        }

        const nextTerm = await findNextTermForRollover(currentTerm, req.body.nextTermId || '');
        if (!nextTerm?._id) {
            return res.status(404).json({ message: 'No next academic term is available for activation.' });
        }

        const currentBefore = currentTerm;
        const nextBefore = await AcademicTerm.findById(nextTerm._id).lean();
        const settings = await getOrCreateSystemSettings();
        const previousDefaultAcademicYear = currentTerm.academicYear || settings.defaultAcademicYear;

        const updatedNextTerm = await withAcademicLock(async state => {
            if (String(state.currentTerm) !== String(currentTerm._id)) throw academicError('The current term changed. Refresh before rolling over.');
            const freshCurrent = await AcademicTerm.findById(currentTerm._id);
            const freshNext = await AcademicTerm.findById(nextTerm._id);
            if (!freshCurrent || !freshNext || freshNext.archived || new Date(freshCurrent.endDate) > new Date()) throw academicError('The selected terms are no longer eligible for rollover.');
            if (await SemesterReport.exists({ academicTerm: currentTerm._id, status: { $in: openReportStatuses } })) throw academicError('Resolve all in-progress closure reports before rollover.');
            if (state.completedTerms.some(id => String(id) === String(freshNext._id))) throw academicError('A completed term cannot be reactivated.');
            await freshNext.validate();
            return activateTerm(freshNext.toObject(), state, freshCurrent.toObject());
        });

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterRollover',
            entityId: String(currentTerm._id),
            summary: `Rolled over from ${currentTerm.name} to ${updatedNextTerm?.name || nextTerm.name}`,
            before: {
                currentTerm: currentBefore,
                nextTerm: nextBefore,
                defaultAcademicYear: previousDefaultAcademicYear,
            },
            after: {
                currentTerm: { ...currentBefore, isCurrent: false, status: 'Completed' },
                nextTerm: updatedNextTerm,
                defaultAcademicYear: updatedNextTerm.academicYear,
            },
            metadata: {
                outgoingTermId: String(currentTerm._id),
                incomingTermId: String(nextTerm._id),
                openReportCount,
            },
        });

        res.json({
            message: `Semester rollover completed. ${updatedNextTerm?.name || nextTerm.name} is now the current term.`,
            summary: {
                outgoingTerm: {
                    id: String(currentTerm._id),
                    name: currentTerm.name,
                    academicYear: currentTerm.academicYear,
                },
                incomingTerm: {
                    id: String(nextTerm._id),
                    name: updatedNextTerm?.name || nextTerm.name,
                    academicYear: updatedNextTerm?.academicYear || nextTerm.academicYear,
                },
                defaultAcademicYear: updatedNextTerm.academicYear,
            },
        });
    } catch (error) {
        console.error('Error running semester rollover:', error);
        res.status(academicErrorStatus(error)).json({ message: error.message });
    }
});

router.post('/settings/rollover/academic-year', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const progressionTerm = await resolveLatestEligibleProgressionTerm();
        if (!progressionTerm?._id || !progressionTerm.academicYear) {
            return res.status(404).json({ message: 'No completed Semester 2 term is available for academic year rollover.' });
        }

        const rolloverKey = `academic-year-rollover:${progressionTerm.academicYear}`;
        const existingRollover = await SystemSetting.findOne({ key: rolloverKey }).select('_id value').lean();
        if (existingRollover) {
            return res.status(409).json({
                message: `Academic year rollover for ${progressionTerm.academicYear} has already been completed.`,
                summary: existingRollover.value || null,
            });
        }

        const openReportStatuses = UNRESOLVED_REPORT_STATUSES;
        const openReportCount = await SemesterReport.countDocuments({
            academicYear: progressionTerm.academicYear,
            status: { $in: openReportStatuses },
        });
        if (openReportCount > 0) {
            return res.status(409).json({
                message: `Resolve ${openReportCount} in-progress report(s) for ${progressionTerm.academicYear} before academic year rollover.`,
                openReportCount,
            });
        }

        const progressionSummary = await runAutomaticLearnerProgression(req.user);
        const outgoingAcademicYear = progressionTerm.academicYear;
        const nextAcademicYear = resolveNextAcademicYearLabel(outgoingAcademicYear);
        const academicYearBounds = getAcademicYearBounds(outgoingAcademicYear);
        const rolloverTimestamp = new Date();

        const closurePlan = await runPlacementOperation(`year-close:${outgoingAcademicYear}`, async () => {
            const placements = await Placement.find({ academicYear: outgoingAcademicYear, status: 'Active' }).select('_id learner partner').lean();
            return {
                placements: placements.map(placement => ({ id: placement._id, insert: false, values: {
                    status: 'Completed', closedAt: rolloverTimestamp, closedBy: req.user._id,
                    closureReason: 'Academic year rollover', closureNote: `Closed during academic year rollover for ${outgoingAcademicYear}.`,
                } })),
                learnerIds: placements.map(placement => placement.learner),
                partnerIds: placements.map(placement => placement.partner).filter(Boolean),
                actor: { id: req.user._id, role: req.user.role },
            };
        });
        const closedPlacementCount = closurePlan.placements.length;
        const outgoingPlacementIds = await Placement.find({ academicYear: outgoingAcademicYear }).distinct('_id');
        const partnerCapacitySummary = await summarizePartnerUsedSlots();

        const archivedRequestResult = await PlacementRequest.updateMany(
            {
                archivedAt: null,
                ...(academicYearBounds
                    ? {
                        $or: [
                            { startDate: { $lt: academicYearBounds.end } },
                            { startDate: null, createdAt: { $lt: academicYearBounds.end } },
                        ],
                    }
                    : {}),
            },
            {
                $set: {
                    archivedAt: rolloverTimestamp,
                    archivedBy: req.user._id,
                    archiveReason: `Archived during academic year rollover for ${outgoingAcademicYear}.`,
                    archivedAcademicYear: outgoingAcademicYear,
                },
            }
        );

        const archivedSupportResult = await SupportTicket.updateMany(
            {
                archivedAt: null,
                status: { $in: ['Resolved', 'Closed'] },
                ...(academicYearBounds
                    ? {
                        $or: [
                            { placement: { $in: outgoingPlacementIds } },
                            { createdAt: { $lt: academicYearBounds.end } },
                        ],
                    }
                    : {
                        placement: { $in: outgoingPlacementIds },
                    }),
            },
            {
                $set: {
                    archivedAt: rolloverTimestamp,
                    archivedBy: req.user._id,
                    archiveReason: `Archived during academic year rollover for ${outgoingAcademicYear}.`,
                    archivedAcademicYear: outgoingAcademicYear,
                },
            }
        );

        const carryOverSupportTicketCount = await SupportTicket.countDocuments({
            archivedAt: null,
            status: { $in: ['Open', 'InProgress'] },
            ...(academicYearBounds
                ? {
                    $or: [
                        { placement: { $in: outgoingPlacementIds } },
                        { createdAt: { $lt: academicYearBounds.end } },
                    ],
                }
                : {
                    placement: { $in: outgoingPlacementIds },
                }),
        });

        const archivedNotificationResult = await Notification.updateMany(
            {
                archivedAt: null,
                visibleInApp: { $ne: false },
                ...(academicYearBounds ? { createdAt: { $lt: academicYearBounds.end } } : {}),
                $or: [
                    { type: { $ne: 'system' } },
                    { read: true },
                ],
            },
            {
                $set: {
                    archivedAt: rolloverTimestamp,
                    archiveReason: `Archived during academic year rollover for ${outgoingAcademicYear}.`,
                    visibleInApp: false,
                    read: true,
                },
            }
        );

        const settings = await getOrCreateSystemSettings();
        const activeTerm = await currentAcademicTerm();
        const previousDefaultAcademicYear = activeTerm?.academicYear || settings.defaultAcademicYear;
        if (nextAcademicYear && !activeTerm) {
            settings.defaultAcademicYear = nextAcademicYear;
        }
        settings.updatedBy = req.user._id;
        await settings.save();

        const summary = {
            outgoingAcademicYear,
            nextAcademicYear: nextAcademicYear || settings.defaultAcademicYear,
            learnerProgression: progressionSummary || {
                academicYear: outgoingAcademicYear,
                promotedYear1To2: 0,
                promotedYear2To3: 0,
                graduatedYear3: 0,
                institutionsProcessed: 0,
                institutionsSkipped: 0,
            },
            closedPlacements: closedPlacementCount,
            activePartnerCapacity: partnerCapacitySummary,
            archivedPlacementRequests: archivedRequestResult.modifiedCount || 0,
            archivedSupportTickets: archivedSupportResult.modifiedCount || 0,
            carryOverSupportTickets: carryOverSupportTicketCount,
            archivedNotifications: archivedNotificationResult.modifiedCount || 0,
            previousDefaultAcademicYear,
            defaultAcademicYear: activeTerm?.academicYear || settings.defaultAcademicYear,
        };

        await SystemSetting.create({
            key: rolloverKey,
            organizationName: `Academic Year Rollover ${outgoingAcademicYear}`,
            value: summary,
            updatedBy: req.user._id,
        });

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'AcademicYearRollover',
            entityId: outgoingAcademicYear,
            summary: `Completed academic year rollover for ${outgoingAcademicYear}`,
            metadata: summary,
        });

        res.json({
            message: `Academic year rollover for ${outgoingAcademicYear} completed.`,
            summary,
        });
    } catch (error) {
        console.error('Error running academic year rollover:', error);
        res.status(500).json({ message: 'Error running academic year rollover' });
    }
});

router.get('/settings/archive-summary', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const academicYear = String(req.query.academicYear || '').trim();

        const placementRequestFilter = academicYear
            ? { archivedAcademicYear: academicYear, archivedAt: { $ne: null } }
            : { archivedAt: { $ne: null } };
        const supportTicketFilter = academicYear
            ? { archivedAcademicYear: academicYear, archivedAt: { $ne: null } }
            : { archivedAt: { $ne: null } };
        const notificationFilter = academicYear
            ? {
                archivedAt: { $ne: null },
                archiveReason: { $regex: academicYear.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' },
            }
            : { archivedAt: { $ne: null } };

        const [
            placementRequestCount,
            supportTicketCount,
            notificationCount,
            recentPlacementRequests,
            recentSupportTickets,
            recentNotifications,
        ] = await Promise.all([
            PlacementRequest.countDocuments(placementRequestFilter),
            SupportTicket.countDocuments(supportTicketFilter),
            Notification.countDocuments(notificationFilter),
            PlacementRequest.find(placementRequestFilter)
                .select('institution program status archivedAt archiveReason archivedAcademicYear sourceType requestedSlots createdAt')
                .sort({ archivedAt: -1, createdAt: -1 })
                .limit(5)
                .lean(),
            SupportTicket.find(supportTicketFilter)
                .select('subject ticketType status institution archivedAt archiveReason archivedAcademicYear priority updatedAt')
                .sort({ archivedAt: -1, updatedAt: -1 })
                .limit(5)
                .lean(),
            Notification.find(notificationFilter)
                .select('type title archivedAt archiveReason createdAt recipient')
                .populate('recipient', 'name role')
                .sort({ archivedAt: -1, createdAt: -1 })
                .limit(5)
                .lean(),
        ]);

        res.json({
            academicYear: academicYear || null,
            totals: {
                placementRequests: placementRequestCount,
                supportTickets: supportTicketCount,
                notifications: notificationCount,
            },
            recent: {
                placementRequests: recentPlacementRequests.map((item) => ({
                    id: item._id,
                    label: `${item.program} · ${item.institution}`,
                    status: item.status,
                    archivedAt: item.archivedAt,
                    archiveReason: item.archiveReason || '',
                    archivedAcademicYear: item.archivedAcademicYear || '',
                    detail: `${item.sourceType === 'LearnerFound' ? 'Learner-sourced' : 'Institution-sourced'} · ${item.requestedSlots} slot(s)`,
                })),
                supportTickets: recentSupportTickets.map((item) => ({
                    id: item._id,
                    label: item.subject,
                    status: item.status,
                    archivedAt: item.archivedAt,
                    archiveReason: item.archiveReason || '',
                    archivedAcademicYear: item.archivedAcademicYear || '',
                    detail: `${item.ticketType} · ${item.priority} · ${item.institution}`,
                })),
                notifications: recentNotifications.map((item) => ({
                    id: item._id,
                    label: item.title,
                    status: item.type,
                    archivedAt: item.archivedAt,
                    archiveReason: item.archiveReason || '',
                    detail: `${item.type} · ${item.recipient?.name || 'Unknown recipient'}${item.recipient?.role ? ` · ${item.recipient.role}` : ''}`,
                })),
            },
        });
    } catch (error) {
        console.error('Error fetching archive summary:', error);
        res.status(500).json({ message: 'Error fetching archive summary' });
    }
});

// ==================== SUPPORT CENTER ====================

// Bounded context lookup; both learner and placement queries retain actor scope.
router.get('/support-context', requireRole('SuperAdmin', 'HQManager', 'HQStaff', 'RegionalAdmin', 'Admin', 'Manager', 'Staff'), async (req, res) => {
    try {
        const scope = await getFilter(req.user);
        const search = typeof req.query.search === 'string' ? escapeRegex(req.query.search.trim().slice(0, 120)) : '';
        const learners = await Learner.find({ $and: [scope, { archivedAt: null }, ...(search ? [{ $or: ['firstName', 'middleName', 'lastName', 'trackingId'].map(field => ({ [field]: { $regex: search, $options: 'i' } })) }] : [])] })
            .select('firstName middleName lastName trackingId institution').sort({ lastName: 1, firstName: 1, _id: 1 }).limit(25).lean();
        let placements = [];
        if (req.query.learnerId) {
            if (!mongoose.isValidObjectId(req.query.learnerId)) return res.status(400).json({ message: 'Invalid learner' });
            const learner = await Learner.findOne({ $and: [scope, { _id: req.query.learnerId, archivedAt: null }] }).select('_id').lean();
            if (!learner) return res.status(404).json({ message: 'Learner not found or unauthorized' });
            placements = await Placement.find({ $and: [await getPlacementScope(req.user), { learner: learner._id, archivedAt: null }] })
                .select('companyName status').sort({ createdAt: -1, _id: -1 }).limit(50).lean();
        }
        res.json({ learners: learners.map(learner => ({ ...learner, name: buildLearnerDisplayName(learner) })), placements });
    } catch (error) {
        console.error('Error loading support context:', error);
        res.status(500).json({ message: 'Unable to load learner context' });
    }
});

router.get('/support-tickets', async (req, res) => {
    try {
        const archivedOnly = req.query.archived === 'true';
        const includeArchived = req.query.includeArchived === 'true';
        const scope = await getSupportTicketScope(req.user, { includeArchived, archivedOnly });
        const { status, category, priority, learnerId, placementId, queueView, focusedTicketId } = req.query;
        const query = { ...scope };
        const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
        const pageSize = Math.min(Math.max(Number.parseInt(req.query.pageSize, 10) || 10, 1), 50);
        const paginationRequested = Boolean(req.query.page || req.query.pageSize || queueView || focusedTicketId);

        if (status) query.status = status;
        if (category) query.category = category;
        if (priority) query.priority = priority;
        // Keep user-selected filters inside the authorized scope.
        if (req.query.institution) query.$and = [...(query.$and || []), { institution: String(req.query.institution) }];
        if (req.query.region) query.$and = [...(query.$and || []), { region: String(req.query.region) }];
        if (['Support', 'Incident'].includes(req.query.ticketType)) query.ticketType = req.query.ticketType;
        const sort = req.query.sort === 'oldest' ? { createdAt: 1, _id: 1 }
            : req.query.sort === 'deadline' ? { resolutionDueAt: 1, _id: 1 }
            : { lastActivityAt: -1, createdAt: -1, _id: -1 };
        if (typeof req.query.search === 'string' && req.query.search.trim()) {
            const search = escapeRegex(req.query.search.trim().slice(0, 120));
            const alternatives = [{ subject: { $regex: search, $options: 'i' } }, { description: { $regex: search, $options: 'i' } }, { institution: { $regex: search, $options: 'i' } }];
            if (/^[a-f\d]{24}$/i.test(req.query.search.trim())) alternatives.push({ _id: req.query.search.trim() });
            query.$and = [...(query.$and || []), { $or: alternatives }];
        }
        if (learnerId) query.learner = learnerId;
        if (placementId) query.placement = placementId;

        if (!paginationRequested) {
            const tickets = await SupportTicket.find(query)
                .populate('requester', 'name email role institution')
                .populate('learner', 'firstName middleName lastName trackingId')
                .populate('placement', 'companyName status')
                .populate('assignedTo', 'name email role institution')
                .populate('escalatedTo', 'name email role institution')
                .populate('replies.createdBy', 'name role')
                .sort(sort);

            const ticketIds = tickets.map((ticket) => ticket._id);
            const documents = await Document.find({ supportTicket: { $in: ticketIds } })
                .populate('uploadedBy', 'name')
                .sort({ createdAt: -1 })
                .lean();
            const docsByTicket = new Map();
            documents.forEach((doc) => {
                const key = doc.supportTicket?.toString();
                if (!key) return;
                if (!docsByTicket.has(key)) docsByTicket.set(key, []);
                docsByTicket.get(key).push(doc);
            });

            return res.json(tickets.map((ticket) => ({
                ...withSupportTicketViewerMeta(ticket, req.user),
                documents: docsByTicket.get(ticket._id.toString()) || [],
            })));
        }

        const ticketMeta = await SupportTicket.find(query)
            .select('_id status priority ticketType requester assignedTo escalatedTo awaitingParty escalationLevel lastActivityBy lastActivityAt updatedAt createdAt firstRespondedAt firstResponseDueAt resolutionDueAt readStates')
            .populate('requester', '_id')
            .populate('assignedTo', '_id')
            .populate('escalatedTo', '_id')
            .sort(sort)
            .lean();

        const scopedTickets = ticketMeta.map((ticket) => withSupportTicketViewerMeta(ticket, req.user));
        const stats = {
            total: scopedTickets.length,
            open: scopedTickets.filter((ticket) => ticket.status === 'Open').length,
            inProgress: scopedTickets.filter((ticket) => ticket.status === 'InProgress').length,
            resolved: scopedTickets.filter((ticket) => ticket.status === 'Resolved').length,
            breached: scopedTickets.filter((ticket) => ticket.slaStatus?.hasBreach).length,
            escalated: scopedTickets.filter((ticket) => ticket.escalationLevel && ticket.escalationLevel !== 'None').length,
            unread: scopedTickets.filter((ticket) => ticket.hasUnreadChanges).length,
            ownedByMe: scopedTickets.filter((ticket) => ticket.isOwnedByCurrentUser).length,
            awaitingMe: scopedTickets.filter((ticket) => !['Resolved', 'Closed'].includes(ticket.status) && supportTicketAwaitsCurrentUser(ticket, req.user)).length,
        };
        const hqQueueStats = {
            awaitingSupport: scopedTickets.filter((ticket) => !['Resolved', 'Closed'].includes(ticket.status) && ticket.awaitingParty === 'Support').length,
            urgent: scopedTickets.filter((ticket) => !['Resolved', 'Closed'].includes(ticket.status) && ticket.priority === 'Urgent').length,
            unassigned: scopedTickets.filter((ticket) => !['Resolved', 'Closed'].includes(ticket.status) && !ticket.assignedTo?._id).length,
            incidents: scopedTickets.filter((ticket) => !['Resolved', 'Closed'].includes(ticket.status) && ticket.ticketType === 'Incident').length,
        };

        const queueFilteredTickets = scopedTickets.filter((ticket) => matchesSupportQueueView(ticket, queueView, req.user)
            && (req.query.sla === 'breached' ? ticket.slaStatus?.hasBreach : req.query.sla === 'on-track' ? !ticket.slaStatus?.hasBreach : true));
        if (req.query.sort === 'priority') {
            const rank = { Urgent: 0, High: 1, Medium: 2, Low: 3 };
            queueFilteredTickets.sort((a, b) => rank[a.priority] - rank[b.priority]);
        }
        const total = queueFilteredTickets.length;
        const totalPages = total > 0 ? Math.ceil(total / pageSize) : 1;
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * pageSize;
        const pagedTicketIds = queueFilteredTickets
            .slice(start, start + pageSize)
            .map((ticket) => ticket._id.toString());

        const tickets = pagedTicketIds.length
            ? await SupportTicket.find({ _id: { $in: pagedTicketIds } })
                .populate('requester', 'name email role institution')
                .populate('learner', 'firstName middleName lastName trackingId')
                .populate('placement', 'companyName status')
                .populate('assignedTo', 'name email role institution')
                .populate('escalatedTo', 'name email role institution')
                .populate('replies.createdBy', 'name role')
                .lean()
            : [];

        const orderedTicketMap = new Map(
            tickets.map((ticket) => [ticket._id.toString(), withSupportTicketViewerMeta(ticket, req.user)])
        );
        const orderedTickets = pagedTicketIds
            .map((id) => orderedTicketMap.get(id))
            .filter(Boolean);

        const pageTicketIds = orderedTickets.map((ticket) => ticket._id);
        const documents = await Document.find({ supportTicket: { $in: pageTicketIds } })
            .populate('uploadedBy', 'name')
            .sort({ createdAt: -1 })
            .lean();
        const docsByTicket = new Map();
        documents.forEach((doc) => {
            const key = doc.supportTicket?.toString();
            if (!key) return;
            if (!docsByTicket.has(key)) docsByTicket.set(key, []);
            docsByTicket.get(key).push(doc);
        });

        const items = orderedTickets.map((ticket) => ({
            documents: docsByTicket.get(ticket._id.toString()) || [],
            ...ticket,
        }));

        let focusedTicket = null;
        if (focusedTicketId && !pagedTicketIds.includes(focusedTicketId.toString())) {
            const hasFocusedMatch = queueFilteredTickets.some((ticket) => ticket._id.toString() === focusedTicketId.toString());
            if (hasFocusedMatch) {
                const focusedRecord = await SupportTicket.findOne({ _id: focusedTicketId, ...query })
                    .populate('requester', 'name email role institution')
                    .populate('learner', 'firstName middleName lastName trackingId')
                    .populate('placement', 'companyName status')
                    .populate('assignedTo', 'name email role institution')
                    .populate('escalatedTo', 'name email role institution')
                    .populate('replies.createdBy', 'name role')
                    .lean();

                if (focusedRecord) {
                    const focusedDocuments = await Document.find({ supportTicket: focusedRecord._id })
                        .populate('uploadedBy', 'name')
                        .sort({ createdAt: -1 })
                        .lean();
                    focusedTicket = {
                        ...withSupportTicketViewerMeta(focusedRecord, req.user),
                        documents: focusedDocuments,
                    };
                }
            }
        }

        res.json({
            items,
            total,
            page: safePage,
            pageSize,
            totalPages,
            stats: { ...stats, total },
            hqQueueStats,
            focusedTicket,
        });
    } catch (error) {
        console.error('Error fetching support tickets:', error);
        res.status(500).json({ message: 'Error fetching support tickets' });
    }
});

router.put('/support-tickets/:id/read', async (req, res) => {
    try {
        const scope = await getSupportTicketScope(req.user, { includeArchived: true });
        const ticket = await SupportTicket.findOne({ _id: req.params.id, ...scope });
        if (!ticket) {
            return res.status(404).json({ message: 'Support ticket not found or unauthorized' });
        }
        if (isArchivedRecord(ticket)) {
            return res.status(409).json({ message: 'Archived support tickets cannot be updated.' });
        }

        markSupportTicketReadForUser(ticket, req.user._id);
        await ticket.save();

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error marking support ticket as read:', error);
        res.status(500).json({ message: 'Error updating support ticket read state' });
    }
});

router.get('/support-tickets/assignees', async (req, res) => {
    try {
        if (!canManageSupportAssignments(req.user)) {
            return res.status(403).json({ message: 'You do not have permission to manage assignments' });
        }

        const visibleUsers = await getVisibleSupportAssignees(req.user);

        res.json(visibleUsers);
    } catch (error) {
        console.error('Error fetching support assignees:', error);
        res.status(500).json({ message: 'Error fetching support assignees' });
    }
});

router.get('/access-approvals', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const scope = await getAccessApprovalScope(req.user);
        const query = { ...scope };
        if (req.query.status) {
            query.status = req.query.status;
        }
        if (req.query.implemented === 'true') {
            query.implementedAt = { $ne: null };
        } else if (req.query.implemented === 'false') {
            query.implementedAt = null;
        }

        const approvals = await AccessApproval.find(query)
            .populate('requester', 'name email role institution region')
            .populate('targetUser', 'name email role institution region')
            .populate('decisionBy', 'name email role')
            .populate('implementedBy', 'name email role')
            .populate('implementedUser', 'name email role institution region')
            .sort({ createdAt: -1 })
            .lean();

        res.json(approvals);
    } catch (error) {
        console.error('Error fetching access approvals:', error);
        res.status(500).json({ message: 'Error fetching access approvals' });
    }
});

router.post('/access-approvals', requireRole('Admin', 'RegionalAdmin'), async (req, res) => {
    try {
        const {
            subject,
            description,
            priority = 'Medium',
            requestType = 'Other',
            targetUserId,
            requestedRole = '',
            requestedInstitution = '',
            requestedRegion = '',
        } = req.body;

        if (!subject?.trim() || !description?.trim()) {
            return res.status(400).json({ message: 'Subject and description are required' });
        }

        let institution = req.user.institution || 'N/A';
        let region = req.user.region || '';

        if (isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Institution') {
            filter.name = req.user.institution;
        } else if (isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Region') {
            filter.region = req.user.region;
        } else if (req.user.role === 'RegionalAdmin') {
            if (requestedInstitution) {
                const institutionRecord = await Institution.findOne({ name: requestedInstitution }).select('name region');
                if (!institutionRecord) {
                    return res.status(404).json({ message: 'Requested institution not found' });
                }
                if (institutionRecord.region !== req.user.region) {
                    return res.status(403).json({ message: 'Regional admins can only request changes within their own region' });
                }
                institution = institutionRecord.name;
                region = institutionRecord.region;
            } else {
                region = req.user.region || '';
            }
        }

        let targetUser = null;
        if (targetUserId) {
            targetUser = await User.findById(targetUserId).select('_id institution region');
            if (!targetUser) {
                return res.status(404).json({ message: 'Target user not found' });
            }

            if (req.user.role === 'Admin' && targetUser.institution !== req.user.institution) {
                return res.status(403).json({ message: 'You can only escalate access requests for users in your institution' });
            }

            if (req.user.role === 'RegionalAdmin') {
                const targetRegion = targetUser.region || (targetUser.institution ? (await Institution.findOne({ name: targetUser.institution }).select('region'))?.region : '');
                if (targetRegion && targetRegion !== req.user.region) {
                    return res.status(403).json({ message: 'You can only escalate access requests for users in your region' });
                }
            }

            institution = targetUser.institution || institution;
        }

        if (!region && institution && institution !== 'N/A') {
            const institutionRecord = await Institution.findOne({ name: institution }).select('region');
            if (institutionRecord?.region) {
                region = institutionRecord.region;
            }
        }

        const approval = await AccessApproval.create({
            subject: subject.trim(),
            description: description.trim(),
            priority,
            requestType,
            requester: req.user._id,
            requesterRole: req.user.role,
            targetUser: targetUser?._id,
            institution,
            region,
            requestedRole,
            requestedInstitution: requestedInstitution || institution,
            requestedRegion: requestedRegion || region,
        });

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'AccessApproval',
            entityId: approval._id,
            summary: `Created access approval request "${approval.subject}"`,
            after: approval,
        });

        await notifyUsers({
            roles: ['SuperAdmin'],
            sender: req.user._id,
            type: 'system',
            title: 'New access approval request',
            message: `${req.user.name} submitted an access governance request: ${approval.subject}.`,
            link: '/users?governance=pending-approvals',
        });

        const populated = await AccessApproval.findById(approval._id)
            .populate('requester', 'name email role institution region')
            .populate('targetUser', 'name email role institution region')
            .populate('decisionBy', 'name email role')
            .populate('implementedBy', 'name email role')
            .populate('implementedUser', 'name email role institution region')
            .lean();

        res.status(201).json(populated);
    } catch (error) {
        console.error('Error creating access approval:', error);
        res.status(500).json({ message: 'Error creating access approval' });
    }
});

router.put('/access-approvals/:id/decision', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const { decision, comment = '' } = req.body;
        if (!['Approved', 'Rejected'].includes(decision)) {
            return res.status(400).json({ message: 'Decision must be Approved or Rejected' });
        }

        const approval = await AccessApproval.findById(req.params.id);
        if (!approval) {
            return res.status(404).json({ message: 'Access approval not found' });
        }

        if (approval.status !== 'Pending') {
            return res.status(400).json({ message: 'This access approval has already been decided' });
        }

        const before = approval.toObject();
        const decided = await AccessApproval.findOneAndUpdate({ _id: approval._id, status: 'Pending' }, { $set: {
            status: decision, decisionComment: comment, decisionBy: req.user._id, decidedAt: new Date(),
        } }, { returnDocument: 'after', runValidators: true });
        if (!decided) return res.status(409).json({ message: 'Another reviewer has already decided this request. Refresh the queue.' });

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'AccessApproval',
            entityId: approval._id,
            summary: `${decision} access approval "${approval.subject}"`,
            before,
            after: decided,
            changedFields: ['status', 'decisionComment', 'decisionBy', 'decidedAt'],
        });

        await notifyUsers({
            recipientIds: [approval.requester],
            sender: req.user._id,
            type: 'system',
            title: `Access approval ${decision.toLowerCase()}`,
            message: `Your access governance request "${approval.subject}" was ${decision.toLowerCase()}.`,
            link: '/users',
        });

        const populated = await AccessApproval.findById(approval._id)
            .populate('requester', 'name email role institution region')
            .populate('targetUser', 'name email role institution region')
            .populate('decisionBy', 'name email role')
            .populate('implementedBy', 'name email role')
            .populate('implementedUser', 'name email role institution region')
            .lean();

        res.json(populated);
    } catch (error) {
        console.error('Error deciding access approval:', error);
        res.status(500).json({ message: 'Error deciding access approval' });
    }
});

router.put('/access-approvals/:id/implement', requireRole('SuperAdmin'), userManagementMutation(async (req, res, assertLease) => {
    try {
        const { implementedUserId } = req.body;
        const approval = await AccessApproval.findById(req.params.id);
        if (!approval) {
            return res.status(404).json({ message: 'Access approval not found' });
        }

        if (approval.status !== 'Approved') {
            return res.status(400).json({ message: 'Only approved access requests can be marked as implemented' });
        }

        if (!mongoose.isValidObjectId(implementedUserId)) return res.status(400).json({ message: 'Select the account that implements this request.' });
        if (approval.implementedAt) {
            if (String(approval.implementedUser) !== String(implementedUserId)) return res.status(409).json({ message: 'This request has already been implemented for another account.' });
            return res.json(approval);
        }
        const implementedUser = await User.findById(implementedUserId);
        if (!implementedUser) return res.status(404).json({ message: 'Implementation account not found.' });
        if (approval.targetUser && String(approval.targetUser) !== String(implementedUser._id)) return res.status(409).json({ message: 'Implement the change for the account named in this request.' });
        if (approval.requestedRole && approval.requestedRole !== implementedUser.role) return res.status(409).json({ message: 'The account role does not match the approved request.' });
        const institutionScoped = ['Admin', 'Manager', 'Staff', 'Guardian'].includes(implementedUser.role)
            || (isScopedHQRole(implementedUser.role) && implementedUser.hqScopeType === 'Institution');
        const regionScoped = implementedUser.role === 'RegionalAdmin' || (isScopedHQRole(implementedUser.role) && implementedUser.hqScopeType === 'Region');
        if (institutionScoped && approval.requestedInstitution && approval.requestedInstitution !== 'N/A' && approval.requestedInstitution !== implementedUser.institution)
            return res.status(409).json({ message: 'The account institution does not match the approved request.' });
        if ((institutionScoped || regionScoped) && approval.requestedRegion && approval.requestedRegion !== implementedUser.region)
            return res.status(409).json({ message: 'The account region does not match the approved request.' });
        if (approval.requestType === 'AccountRecovery' && (implementedUser.status !== 'Active' || implementedUser.passwordChangeRequired))
            return res.status(409).json({ message: 'The account must be active and finish password setup before recovery can be marked complete.' });
        const before = approval.toObject();
        await assertLease();
        const implemented = await AccessApproval.findOneAndUpdate({ _id: approval._id, status: 'Approved', implementedAt: null }, { $set: {
            implementedBy: req.user._id, implementedAt: new Date(), implementedUser: implementedUser._id,
        } }, { returnDocument: 'after', runValidators: true });
        if (!implemented) return res.status(409).json({ message: 'The request changed. Refresh before continuing.' });

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'AccessApproval',
            entityId: approval._id,
            summary: `Marked access approval "${approval.subject}" as implemented`,
            before,
            after: implemented,
            changedFields: ['implementedBy', 'implementedAt', 'implementedUser'],
        });

        await notifyUsers({
            recipientIds: [approval.requester],
            sender: req.user._id,
            type: 'system',
            title: 'Access request implemented',
            message: `Your approved access request "${approval.subject}" has now been implemented.`,
            link: '/users',
        });

        const populated = await AccessApproval.findById(approval._id)
            .populate('requester', 'name email role institution region')
            .populate('targetUser', 'name email role institution region')
            .populate('decisionBy', 'name email role')
            .populate('implementedBy', 'name email role')
            .populate('implementedUser', 'name email role institution region')
            .lean();

        res.json(populated);
    } catch (error) {
        console.error('Error marking access approval as implemented:', error);
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Error marking access approval as implemented' });
    }
}));

router.post('/support-tickets', userAssignmentMutation(async (req, res) => {
    try {
        const {
            subject,
            category,
            priority,
            description,
            learnerId,
            placementId,
            ticketType = 'Support',
            incidentType,
            incidentDate,
            requestKey,
        } = req.body;

        const normalizedSubject = typeof subject === 'string' ? subject.trim() : '';
        const normalizedDescription = typeof description === 'string' ? description.trim() : '';
        const normalizedPriority = priority || 'Medium';
        const normalizedCategory = category || 'Other';
        if (!['Support', 'Incident'].includes(ticketType) || !['Technical', 'Access', 'Data', 'Workflow', 'Training', 'Other'].includes(normalizedCategory) || !['Low', 'Medium', 'High', 'Urgent'].includes(normalizedPriority)) {
            return res.status(400).json({ message: 'Choose a valid ticket type, category, and priority' });
        }
        if (!normalizedDescription || (!normalizedSubject && ticketType !== 'Incident')) return res.status(400).json({ message: 'Subject and description are required' });
        if (normalizedSubject.length > 180 || normalizedDescription.length > 10000) return res.status(400).json({ message: 'Ticket subject or description is too long' });
        if (requestKey && (typeof requestKey !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestKey))) return res.status(400).json({ message: 'Invalid ticket request key' });
        if (requestKey) {
            const previous = await SupportTicket.findOne({ requester: req.user._id, requestKey });
            if (previous) return res.status(200).json(withSupportTicketViewerMeta(previous, req.user));
        }

        let placement = null;
        let learner = null;
        let institution = req.user.institution || 'N/A';
        let region = req.user.region || '';
        const partnerId = getPartnerId(req.user) || undefined;

        if (req.user.role === 'IndustryPartner' && learnerId && !placementId) return res.status(400).json({ message: 'Choose the placement associated with this learner' });
        if ((learnerId && !mongoose.isValidObjectId(learnerId)) || (placementId && !mongoose.isValidObjectId(placementId))) return res.status(400).json({ message: 'Invalid learner or placement' });

        if (placementId) {
            placement = await Placement.findById(placementId).select('learner institution partner owner partnerSupervisor');
            if (!placement) {
                return res.status(404).json({ message: 'Placement not found' });
            }

            if (req.user.role === 'IndustryPartner' && placement.partner?.toString() !== partnerId?.toString()) {
                return res.status(403).json({ message: 'You do not have access to this placement' });
            }

            if (req.user.role === 'IndustryPartner' && !canActOnPartnerPlacement(req.user, placement)) {
                return res.status(403).json({ message: 'This placement is assigned to another supervisor' });
            }

            if (req.user.role === 'Guardian') {
                const linkedLearnerIds = await getGuardianLearnerIds(req.user);
                if (!linkedLearnerIds.includes(placement.learner?.toString())) return res.status(403).json({ message: 'You do not have access to this placement' });
            } else if (req.user.role === 'RegionalAdmin') {
                const allowed = await Institution.exists({ name: placement.institution, region: req.user.region });
                if (!allowed) return res.status(403).json({ message: 'You do not have access to this placement' });
            } else if (!isHQRole(req.user.role) && req.user.role !== 'IndustryPartner' && placement.institution !== req.user.institution) {
                return res.status(403).json({ message: 'You do not have access to this placement' });
            }
            if (learnerId && placement.learner?.toString() !== learnerId) return res.status(400).json({ message: 'Learner and placement do not match' });

            institution = placement.institution || institution;
        }

        const effectiveLearnerId = learnerId || placement?.learner?.toString();
        if (effectiveLearnerId) {
            learner = await Learner.findById(effectiveLearnerId).select('institution region placement');
            if (!learner) {
                return res.status(404).json({ message: 'Learner not found' });
            }

            if (req.user.role === 'Guardian') {
                const linkedLearnerIds = await getGuardianLearnerIds(req.user);
                if (!linkedLearnerIds.includes(learner._id.toString())) {
                    return res.status(403).json({ message: 'You do not have access to this learner' });
                }
            } else if (req.user.role === 'RegionalAdmin') {
                const allowed = await Institution.exists({ name: learner.institution, region: req.user.region });
                if (!allowed) return res.status(403).json({ message: 'You do not have access to this learner' });
            } else if (!isHQRole(req.user.role) && req.user.role !== 'IndustryPartner' && learner.institution !== req.user.institution) {
                return res.status(403).json({ message: 'You do not have access to this learner' });
            }

            if (placement && learner.institution !== placement.institution) return res.status(400).json({ message: 'Learner and placement do not match' });

            institution = learner.institution || institution;
            region = learner.region || region;
        }

        if (!region && institution && institution !== 'N/A') {
            const institutionRecord = await Institution.findOne({ name: institution }).select('region');
            if (institutionRecord?.region) {
                region = institutionRecord.region;
            }
        }

        if (ticketType === 'Incident' && !['AbsentLearner', 'EarlyTermination', 'SafetyIssue', 'Misconduct', 'SupervisorChanged', 'WorksiteChanged', 'Other'].includes(incidentType)) {
            return res.status(400).json({ message: 'Incident type is required for incident reports' });
        }
        if (ticketType === 'Incident' && incidentDate && Number.isNaN(new Date(incidentDate).getTime())) return res.status(400).json({ message: 'Choose a valid incident date' });

        const ticketSubject = ticketType === 'Incident' && !normalizedSubject
            ? `${incidentType || 'Incident'} reported`
            : normalizedSubject;

        const ticket = await SupportTicket.create({
            subject: ticketSubject,
            ticketType,
            category: normalizedCategory,
            priority: normalizedPriority,
            description: normalizedDescription,
            incidentType: ticketType === 'Incident' ? incidentType : undefined,
            incidentDate: ticketType === 'Incident' ? (incidentDate || new Date()) : undefined,
            requester: req.user._id,
            requestKey: requestKey || undefined,
            learner: effectiveLearnerId || undefined,
            placement: placementId || undefined,
            institution,
            region,
            partnerId,
            requesterRole: req.user.role,
            awaitingParty: getRequesterAwaitingParty(req.user.role),
            firstResponseDueAt: new Date(Date.now() + getSlaTargets(normalizedPriority).firstResponseHours * 60 * 60 * 1000),
            resolutionDueAt: new Date(Date.now() + getSlaTargets(normalizedPriority).resolutionHours * 60 * 60 * 1000),
            lastActivityBy: req.user._id,
            lastActivityAt: new Date(),
            readStates: [{ user: req.user._id, lastReadAt: new Date() }],
        });

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'SupportTicket',
            entityId: ticket._id,
            summary: ticketType === 'Incident'
                ? `Created incident report "${ticket.subject}"`
                : `Created support ticket "${ticket.subject}"`,
            after: ticket,
        });

        if (!isHQRole(req.user.role)) {
            const recipientIds = [];
            if (placement?.owner) recipientIds.push(placement.owner);

            const notificationPayload = {
                sender: req.user._id,
                type: 'support',
                title: ticketType === 'Incident' ? 'New placement incident' : 'New support ticket',
                message: ticketType === 'Incident'
                    ? `${req.user.name} reported a ${incidentType} incident${institution && institution !== 'N/A' ? ` for ${institution}` : ''}: ${ticket.subject}.`
                    : `${req.user.name} submitted a ${normalizedPriority.toLowerCase()} priority support request: ${ticket.subject}.`,
                link: `/support-center?ticket=${ticket._id}`,
            };

            await notifyUsers({
                roles: ['SuperAdmin'],
                ...notificationPayload,
            });

            if (ticketType === 'Incident' || req.user.role === 'Guardian') {
                if (institution && institution !== 'N/A') {
                    await notifyUsers({
                        recipientIds,
                        roles: ['Admin', 'Manager'],
                        institution,
                        ...notificationPayload,
                        link: `/support-center?ticket=${ticket._id}`,
                    });
                }
            }
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.status(201).json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error creating support ticket:', error);
        if (error?.code === 11000 && req.body?.requestKey) {
            const existing = await SupportTicket.findOne({ requester: req.user._id, requestKey: req.body.requestKey });
            if (existing) return res.status(200).json(withSupportTicketViewerMeta(existing, req.user));
        }
        res.status(500).json({ message: 'Error creating support ticket' });
    }
}));

router.post('/support-tickets/:id/replies', async (req, res) => {
    try {
        const scope = await getSupportTicketScope(req.user, { includeArchived: true });
        let ticket = await SupportTicket.findOne({ _id: req.params.id, ...scope });
        if (!ticket) {
            return res.status(404).json({ message: 'Support ticket not found or unauthorized' });
        }
        if (isArchivedRecord(ticket)) {
            return res.status(409).json({ message: 'Archived support tickets cannot receive replies.' });
        }

        const { message, requestKey } = req.body;
        if (typeof message !== 'string' || !message.trim()) {
            return res.status(400).json({ message: 'Reply message is required' });
        }
        if (message.length > 10000) return res.status(400).json({ message: 'Reply must be at most 10,000 characters' });
        if (requestKey && (typeof requestKey !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestKey))) return res.status(400).json({ message: 'Invalid reply request key' });
        const previous = requestKey && ticket.replies.find(reply => reply.requestKey === requestKey && reply.createdBy.toString() === req.user._id.toString());
        if (previous) {
            if (previous.message !== message.trim()) return res.status(409).json({ message: 'This reply key was already used for different text' });
            const populated = await SupportTicket.findById(ticket._id)
                .populate('requester', 'name email role institution').populate('learner', 'firstName middleName lastName trackingId')
                .populate('placement', 'companyName status').populate('assignedTo', 'name role').populate('escalatedTo', 'name role');
            return res.json(withSupportTicketViewerMeta(populated, req.user));
        }
        if (['Resolved', 'Closed'].includes(ticket.status)) return res.status(409).json({ message: 'Reopen this ticket before replying' });
        const reply = { message: message.trim(), createdBy: req.user._id, createdByName: req.user.name, createdByRole: req.user.role, ...(requestKey ? { requestKey } : {}) };
        const firstResponse = !ticket.firstRespondedAt && ticket.requester?.toString() !== req.user._id.toString() && isSupportResponder(req.user, ticket);
        if (requestKey) {
            // The conditional push makes concurrent retries one database write.
            const updated = await SupportTicket.findOneAndUpdate({
                _id: ticket._id, archivedAt: null, status: { $nin: ['Resolved', 'Closed'] },
                replies: { $not: { $elemMatch: { requestKey, createdBy: req.user._id } } },
            }, {
                $push: { replies: reply },
                $set: { awaitingParty: getReplyAwaitingParty(ticket, req.user), lastActivityBy: req.user._id, lastActivityAt: new Date() },
            }, { returnDocument: 'after', runValidators: true });
            if (!updated) return res.status(409).json({ message: 'Ticket changed. Refresh and retry this reply.' });
            ticket = updated;
            if (firstResponse) await SupportTicket.updateOne({ _id: ticket._id, firstRespondedAt: null }, { $set: { firstRespondedAt: new Date() } });
        } else {
            ticket.replies.push(reply);
            if (firstResponse) ticket.firstRespondedAt = new Date();
            ticket.awaitingParty = getReplyAwaitingParty(ticket, req.user);
            ticket.lastActivityBy = req.user._id;
            ticket.lastActivityAt = new Date();
            markSupportTicketReadForUser(ticket, req.user._id);
            await ticket.save();
        }

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'SupportTicket',
            entityId: ticket._id,
            summary: `Added a reply to support ticket "${ticket.subject}"`,
            metadata: { replyMessage: message.trim() },
            changedFields: ['replies'],
        });

        const isRequester = ticket.requester.toString() === req.user._id.toString();
        const responseNotification = {
            sender: req.user._id,
            type: 'support',
            title: 'Support ticket updated',
            message: `${req.user.name} replied to ticket: ${ticket.subject}.`,
            link: `/support-center?ticket=${ticket._id}`,
        };
        if (!isRequester) {
            await notifyUsers({ ...responseNotification, recipientIds: [ticket.requester] });
        } else {
            const owners = [ticket.assignedTo, ticket.escalatedTo].filter(Boolean);
            if (owners.length) await notifyUsers({ ...responseNotification, recipientIds: owners });
            else {
                await notifyUsers({ ...responseNotification, roles: ['SuperAdmin'] });
                if (ticket.institution && ticket.institution !== 'N/A') {
                    await notifyUsers({ ...responseNotification, institution: ticket.institution, roles: ['Admin', 'Manager'] });
                }
            }
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error replying to support ticket:', error);
        res.status(500).json({ message: 'Error replying to support ticket' });
    }
});

router.put('/support-tickets/:id/status', userAssignmentMutation(async (req, res) => {
    try {
        const scope = await getSupportTicketScope(req.user, { includeArchived: true });
        const ticket = await SupportTicket.findOne({ _id: req.params.id, ...scope });
        if (!ticket) {
            return res.status(404).json({ message: 'Support ticket not found or unauthorized' });
        }
        if (isArchivedRecord(ticket)) {
            return res.status(409).json({ message: 'Archived support tickets cannot change status.' });
        }

        if (!canManageSupportTicketStatus(req.user, ticket)) {
            return res.status(403).json({ message: 'You do not have permission to change this ticket status' });
        }

        const { status } = req.body;
        const allowedStatuses = ['Open', 'InProgress', 'Resolved', 'Closed'];
        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({ message: 'Invalid support ticket status' });
        }
        const requesterIsActor = ticket.requester.toString() === req.user._id.toString();
        if (requesterIsActor && !isSupportResponder(req.user, ticket)) {
            const canClose = status === 'Closed' && ticket.status === 'Resolved';
            const canReopen = status === 'Open' && ['Resolved', 'Closed'].includes(ticket.status);
            if (!canClose && !canReopen) return res.status(403).json({ message: 'Requesters can close resolved tickets or reopen resolved and closed tickets' });
        }
        if (status === ticket.status) return res.json(withSupportTicketViewerMeta(ticket, req.user));
        const resolutionSummary = typeof req.body.resolutionSummary === 'string' ? req.body.resolutionSummary.trim() : '';
        if (status === 'Resolved' && !resolutionSummary) return res.status(400).json({ message: 'A resolution summary is required' });
        if (status === 'Closed' && ticket.status !== 'Resolved') return res.status(400).json({ message: 'Resolve the ticket before closing it' });

        const before = ticket.toObject();
        ticket.status = status;
        if (status === 'Resolved' || status === 'Closed') {
            ticket.resolvedAt = new Date();
            ticket.awaitingParty = 'None';
            if (status === 'Resolved') {
                ticket.resolutionSummary = resolutionSummary;
                ticket.resolvedBy = req.user._id;
            }
        } else if (status === 'Open' || status === 'InProgress') {
            ticket.resolvedAt = undefined;
            ticket.awaitingParty = 'Support';
            if (['Resolved', 'Closed'].includes(before.status)) {
                ticket.firstResponseDueAt = new Date(Date.now() + getSlaTargets(ticket.priority).firstResponseHours * 60 * 60 * 1000);
                ticket.resolutionDueAt = new Date(Date.now() + getSlaTargets(ticket.priority).resolutionHours * 60 * 60 * 1000);
                ticket.firstRespondedAt = undefined;
            }
        }
        ticket.lastActivityBy = req.user._id;
        ticket.lastActivityAt = new Date();
        markSupportTicketReadForUser(ticket, req.user._id);
        ticket.activity.push({ action: 'Status', actorName: req.user.name, detail: `Status changed from ${before.status} to ${status}${status === 'Resolved' ? ': ' + resolutionSummary : ''}` });
        await ticket.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SupportTicket',
            entityId: ticket._id,
            summary: `Changed support ticket "${ticket.subject}" status to ${status}`,
            before,
            after: ticket,
            changedFields: ['status'],
        });

        if (ticket.requester.toString() !== req.user._id.toString()) {
            await notifyUsers({
                recipientIds: [ticket.requester.toString()],
                sender: req.user._id,
                type: 'support',
                title: 'Support ticket status updated',
                message: `Your ticket "${ticket.subject}" is now marked as ${status}.`,
                link: `/support-center?ticket=${ticket._id}`,
            });
        } else if (status === 'Open') {
            const owners = [ticket.assignedTo, ticket.escalatedTo].filter(Boolean);
            if (owners.length) await notifyUsers({ recipientIds: owners, sender: req.user._id, type: 'support', title: 'Support ticket reopened', message: `The requester reopened ticket: ${ticket.subject}.`, link: `/support-center?ticket=${ticket._id}` });
            else await notifyUsers({ roles: ['SuperAdmin'], sender: req.user._id, type: 'support', title: 'Support ticket reopened', message: `The requester reopened ticket: ${ticket.subject}.`, link: `/support-center?ticket=${ticket._id}` });
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error updating support ticket status:', error);
        res.status(500).json({ message: 'Error updating support ticket status' });
    }
}));

router.put('/support-tickets/:id/assignment', userAssignmentMutation(async (req, res) => {
    try {
        if (!canManageSupportAssignments(req.user)) {
            return res.status(403).json({ message: 'You do not have permission to assign tickets' });
        }

        const scope = await getSupportTicketScope(req.user, { includeArchived: true });
        const ticket = await SupportTicket.findOne({ _id: req.params.id, ...scope });
        if (!ticket) {
            return res.status(404).json({ message: 'Support ticket not found or unauthorized' });
        }
        if (isArchivedRecord(ticket)) {
            return res.status(409).json({ message: 'Archived support tickets cannot be reassigned.' });
        }

        const { assignedTo } = req.body;
        const assignmentTarget = assignedTo ? await getEligibleSupportTarget(req.user, ticket, assignedTo) : null;
        if (assignedTo && !assignmentTarget) return res.status(400).json({ message: 'Choose an active responder who can access this ticket' });
        if (['Resolved', 'Closed'].includes(ticket.status)) return res.status(409).json({ message: 'Reopen the ticket before changing ownership' });
        if ((ticket.assignedTo?.toString() || '') === (assignedTo || '')) return res.json(withSupportTicketViewerMeta(ticket, req.user));
        const before = ticket.toObject();
        ticket.assignedTo = assignedTo || undefined;
        if (ticket.status === 'Open' && assignedTo) {
            ticket.status = 'InProgress';
        }
        if (assignedTo) {
            ticket.awaitingParty = 'Support';
        }
        ticket.lastActivityBy = req.user._id;
        ticket.lastActivityAt = new Date();
        markSupportTicketReadForUser(ticket, req.user._id);
        ticket.activity.push({ action: 'Assignment', actorName: req.user.name, detail: assignedTo ? `Assigned to ${assignmentTarget.name}` : 'Assignment removed' });
        await ticket.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'SupportTicket',
            entityId: ticket._id,
            summary: `Updated support ticket assignment for "${ticket.subject}"`,
            before,
            after: ticket,
            changedFields: ['assignedTo', ...(ticket.status !== before.status ? ['status'] : [])],
        });

        if (assignedTo) {
            await notifyUsers({
                recipientIds: [assignedTo],
                sender: req.user._id,
                type: 'support',
                title: 'Support ticket assigned',
                message: `${req.user.name} assigned you ticket "${ticket.subject}".`,
                link: `/support-center?ticket=${ticket._id}`,
            });
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error updating support ticket assignment:', error);
        res.status(500).json({ message: 'Error updating support ticket assignment' });
    }
}));

router.put('/support-tickets/:id/escalation', userAssignmentMutation(async (req, res) => {
    try {
        if (!canManageSupportAssignments(req.user)) {
            return res.status(403).json({ message: 'You do not have permission to escalate tickets' });
        }

        const scope = await getSupportTicketScope(req.user, { includeArchived: true });
        const ticket = await SupportTicket.findOne({ _id: req.params.id, ...scope });
        if (!ticket) {
            return res.status(404).json({ message: 'Support ticket not found or unauthorized' });
        }
        if (isArchivedRecord(ticket)) {
            return res.status(409).json({ message: 'Archived support tickets cannot be escalated.' });
        }

        const { escalatedTo, escalationLevel, escalationReason } = req.body;
        if (['Resolved', 'Closed'].includes(ticket.status)) return res.status(409).json({ message: 'Reopen the ticket before escalating' });
        if (!['None', 'Regional', 'HQ'].includes(escalationLevel)) return res.status(400).json({ message: 'Choose a valid escalation level' });
        if ((escalationLevel === 'None') !== !escalatedTo) return res.status(400).json({ message: 'Escalation level and owner must be set together' });
        if (escalatedTo) {
            const target = await getEligibleSupportTarget(req.user, ticket, escalatedTo);
            if (!target) return res.status(400).json({ message: 'Choose an active escalation owner who can access this ticket' });
            if (escalationLevel === 'HQ' && target.role !== 'SuperAdmin') return res.status(400).json({ message: 'HQ escalation requires a SuperAdmin owner' });
            if (escalationLevel === 'Regional' && target.role !== 'RegionalAdmin') return res.status(400).json({ message: 'Regional escalation requires a RegionalAdmin owner' });
            if (typeof escalationReason !== 'string' || !escalationReason.trim()) return res.status(400).json({ message: 'Give a reason for escalation' });
        }
        if ((ticket.escalatedTo?.toString() || '') === (escalatedTo || '') && ticket.escalationLevel === escalationLevel && (ticket.escalationReason || '') === (escalationReason?.trim?.() || '')) return res.json(withSupportTicketViewerMeta(ticket, req.user));
        const before = ticket.toObject();
        ticket.escalatedTo = escalatedTo || undefined;
        ticket.escalationLevel = escalationLevel || 'None';
        ticket.escalationReason = escalationReason?.trim?.() || '';
        ticket.escalatedAt = escalatedTo ? new Date() : undefined;
        if (ticket.status === 'Open' && escalatedTo) {
            ticket.status = 'InProgress';
        }
        if (escalatedTo) {
            ticket.awaitingParty = 'Support';
        }
        ticket.lastActivityBy = req.user._id;
        ticket.lastActivityAt = new Date();
        markSupportTicketReadForUser(ticket, req.user._id);
        ticket.activity.push({ action: 'Escalation', actorName: req.user.name, detail: escalatedTo ? `Escalated to ${escalationLevel}: ${ticket.escalationReason}` : 'Escalation removed' });
        await ticket.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SupportTicket',
            entityId: ticket._id,
            summary: `Escalation updated for support ticket "${ticket.subject}"`,
            before,
            after: ticket,
            changedFields: ['escalatedTo', 'escalationLevel', 'escalationReason', 'escalatedAt'],
        });

        if (escalatedTo) {
            await notifyUsers({
                recipientIds: [escalatedTo],
                sender: req.user._id,
                type: 'support',
                title: 'Support ticket escalated',
                message: `${req.user.name} escalated ticket "${ticket.subject}" to you.`,
                link: `/support-center?ticket=${ticket._id}`,
                dedupeKey: `support-escalation:${ticket._id}:${ticket.escalatedAt ? new Date(ticket.escalatedAt).toISOString() : 'current'}`,
            });
        }

        const populated = await SupportTicket.findById(ticket._id)
            .populate('requester', 'name email role institution')
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'companyName status')
            .populate('assignedTo', 'name email role institution')
            .populate('escalatedTo', 'name email role institution')
            .populate('replies.createdBy', 'name role');

        res.json(withSupportTicketViewerMeta(populated, req.user));
    } catch (error) {
        console.error('Error escalating support ticket:', error);
        res.status(500).json({ message: 'Error escalating support ticket' });
    }
}));

// ==================== AUDIT LOGS ====================

const buildAuditLogQuery = async (user, params) => auditLogQuery(await getAuditLogScope(user), params);

router.get('/audit-logs', requireRole('HQManager', 'HQStaff', 'Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const optionScope = await getAuditLogScope(req.user);
        const query = auditLogQuery(optionScope, req.query);
        const parsedPage = Number.parseInt(String(req.query.page || ''), 10);
        const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0 ? Math.min(parsedPageSize, 100) : 25;
        const paginationRequested = Boolean(req.query.page || req.query.pageSize);

        if (!paginationRequested) {
            const logs = await AuditLog.find(query).sort({ createdAt: -1 }).limit(300);
            return res.json(logs);
        }

        const [total, items, statsRaw, entityOptionsRaw, actorOptionsRaw] = await Promise.all([
            AuditLog.countDocuments(query),
            AuditLog.find(query).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize),
            AuditLog.aggregate([
                { $match: query },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        creates: { $sum: { $cond: [{ $eq: ['$action', 'CREATE'] }, 1, 0] } },
                        updates: {
                            $sum: {
                                $cond: [
                                    { $in: ['$action', ['UPDATE', 'STATUS_CHANGE']] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        deletes: { $sum: { $cond: [{ $eq: ['$action', 'DELETE'] }, 1, 0] } },
                    },
                },
            ]),
            AuditLog.distinct('entityType', optionScope),
            AuditLog.aggregate([
                { $match: optionScope },
                { $match: { actorId: { $exists: true, $ne: null } } },
                {
                    $group: {
                        _id: '$actorId',
                        actorName: { $first: '$actorName' },
                        actorRole: { $first: '$actorRole' },
                    },
                },
                { $sort: { actorName: 1 } },
                { $limit: 200 },
            ]),
        ]);

        const stats = statsRaw[0] || { total: 0, creates: 0, updates: 0, deletes: 0 };
        res.json({
            items,
            total,
            page,
            pageSize,
            totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
            stats: {
                total: stats.total || 0,
                creates: stats.creates || 0,
                updates: stats.updates || 0,
                deletes: stats.deletes || 0,
            },
            entityOptions: (entityOptionsRaw || []).filter(Boolean).sort(),
            actorOptions: actorOptionsRaw.map((entry) => ({
                actorId: entry._id,
                actorName: entry.actorName || 'Unknown',
                actorRole: entry.actorRole || 'Unknown',
            })),
        });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error('Error fetching audit logs:', error);
        res.status(500).json({ message: 'Error fetching audit logs' });
    }
});

router.get('/audit-logs/export', requireRole('HQManager', 'HQStaff', 'Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const query = await buildAuditLogQuery(req.user, req.query);

        const logs = await AuditLog.find(query).sort({ createdAt: -1 }).limit(1000);
        const rows = logs.map((log) => ({
            Timestamp: new Date(log.createdAt).toISOString(),
            Action: log.action,
            EntityType: log.entityType,
            EntityId: log.entityId,
            Summary: log.summary,
            ActorName: log.actorName,
            ActorRole: log.actorRole,
            Institution: log.institution || 'N/A',
            Route: log.route || '',
            Method: log.method || '',
            ChangedFields: log.changedFields?.join(', ') || '',
        }));

        const json2csvParser = new Parser();
        const csv = json2csvParser.parse(rows);

        res.header('Content-Type', 'text/csv');
        res.attachment(`Audit_Log_Export_${new Date().toISOString().split('T')[0]}.csv`);
        return res.send(csv);
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error('Error exporting audit logs:', error);
        res.status(500).json({ message: 'Error exporting audit logs' });
    }
});

router.get('/audit-logs/anomalies', requireRole('HQManager', 'HQStaff', 'Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const scope = await getAuditLogScope(req.user);
        const days = Number(req.query.days) || 30;
        const since = new Date();
        since.setDate(since.getDate() - days);
        const baseMatch = {
            ...scope,
            createdAt: { $gte: since },
        };

        const [deleteSpikeRows, failedAuthActorRows, failedAuthInstitutionRows, massUpdateRows] = await Promise.all([
            AuditLog.aggregate([
                { $match: { ...baseMatch, action: 'DELETE' } },
                {
                    $group: {
                        _id: {
                            institution: { $ifNull: ['$institution', 'N/A'] },
                            date: {
                                $dateToString: {
                                    format: '%Y-%m-%d',
                                    date: '$createdAt',
                                },
                            },
                        },
                        count: { $sum: 1 },
                    },
                },
                { $match: { count: { $gte: 5 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
            ]),
            AuditLog.aggregate([
                { $match: { ...baseMatch, action: 'AUTH', 'metadata.outcome': 'FAILED' } },
                {
                    $group: {
                        _id: {
                            actorKey: { $ifNull: ['$actorId', '$actorName'] },
                            institution: { $ifNull: ['$institution', 'N/A'] },
                        },
                        actorName: { $first: '$actorName' },
                        actorId: { $first: '$actorId' },
                        count: { $sum: 1 },
                    },
                },
                { $match: { count: { $gte: 3 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
            ]),
            AuditLog.aggregate([
                { $match: { ...baseMatch, action: 'AUTH', 'metadata.outcome': 'FAILED' } },
                {
                    $group: {
                        _id: { institution: { $ifNull: ['$institution', 'N/A'] } },
                        count: { $sum: 1 },
                    },
                },
                { $match: { count: { $gte: 3 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
            ]),
            AuditLog.aggregate([
                { $match: { ...baseMatch, action: { $in: ['UPDATE', 'STATUS_CHANGE'] } } },
                {
                    $group: {
                        _id: {
                            actorKey: { $ifNull: ['$actorId', '$actorName'] },
                            institution: { $ifNull: ['$institution', 'N/A'] },
                        },
                        actorName: { $first: '$actorName' },
                        actorId: { $first: '$actorId' },
                        count: { $sum: 1 },
                    },
                },
                { $match: { count: { $gte: 20 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
            ]),
        ]);

        const deleteSpikes = deleteSpikeRows.map((entry) => ({
            institution: entry._id.institution,
            date: entry._id.date,
            count: entry.count,
            severity: entry.count >= 10 ? 'high' : 'medium',
        }));

        const failedAuthActors = failedAuthActorRows.map((entry) => ({
            actorName: entry.actorName || 'Unknown',
            actorId: entry.actorId || null,
            institution: entry._id.institution,
            count: entry.count,
        }));

        const failedAuthInstitutions = failedAuthInstitutionRows.map((entry) => ({
            institution: entry._id.institution,
            count: entry.count,
        }));

        const massUpdates = massUpdateRows.map((entry) => ({
            actorName: entry.actorName || 'Unknown',
            actorId: entry.actorId || null,
            institution: entry._id.institution,
            count: entry.count,
            severity: entry.count >= 40 ? 'high' : 'medium',
        }));

        const failedAuthInstitutionMap = new Map(failedAuthInstitutions.map((entry) => [entry.institution, entry.count]));
        const deleteSpikeCountMap = new Map();
        deleteSpikes.forEach((entry) => {
            deleteSpikeCountMap.set(entry.institution, (deleteSpikeCountMap.get(entry.institution) || 0) + 1);
        });
        const massUpdateInstitutionMap = new Map();
        massUpdates.forEach((entry) => {
            massUpdateInstitutionMap.set(entry.institution, (massUpdateInstitutionMap.get(entry.institution) || 0) + entry.count);
        });

        const riskyInstitutions = Array.from(
            new Set([
                ...failedAuthInstitutionMap.keys(),
                ...deleteSpikeCountMap.keys(),
                ...massUpdateInstitutionMap.keys(),
            ])
        )
            .map((institution) => ({
                institution,
                score:
                    (failedAuthInstitutionMap.get(institution) || 0) * 2
                    + (deleteSpikeCountMap.get(institution) || 0) * 3
                    + (massUpdateInstitutionMap.get(institution) || 0),
                failedAuths: failedAuthInstitutionMap.get(institution) || 0,
                deleteSpikes: deleteSpikeCountMap.get(institution) || 0,
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 10);

        res.json({
            windowDays: days,
            deleteSpikes,
            failedAuthActors,
            failedAuthInstitutions,
            massUpdates,
            riskyInstitutions,
        });
    } catch (error) {
        console.error('Error fetching audit anomalies:', error);
        res.status(500).json({ message: 'Error fetching audit anomalies' });
    }
});

// ==================== MONITORING VISITS ====================

router.get('/monitoring-visits/export', async (req, res) => {
    try {
        const filter = await getMonitoringFilter(req.user);
        const systemSettings = await getOrCreateSystemSettings();
        const visits = await MonitoringVisit.find(filter)
            .populate({
                path: 'learner',
                populate: { path: 'placement' }
            })
            .sort({ visitDate: -1 });

        const mappedData = visits.map(v => ({
            'Learner Name': v.learner?.name || 'Unknown',
            'Tracking ID': v.learner?.trackingId || 'N/A',
            'Institution': v.institution || 'N/A',
            'Visit Date': new Date(v.visitDate).toLocaleDateString(),
            'Visit Type': v.visitType,
            'Attendance': v.attendanceStatus,
            'Performance Rating': `${v.performanceRating}/5`,
            'Issues Identified': v.issuesIdentified || 'None reported',
            'Action Taken': v.actionTaken || 'None',
            'Next Steps': v.nextSteps || 'None'
        }));

        const json2csvParser = new Parser();
        const csv = json2csvParser.parse(mappedData);

        res.header('Content-Type', 'text/csv');
        res.attachment('Monitoring_Visits_Export.csv');
        return res.send(csv);
    } catch (error) {
        console.error("Export Error:", error);
        res.status(500).json({ message: 'Error exporting monitoring visits', error: error.message });
    }
});

router.get('/monitoring-visits', async (req, res) => {
    try {
      const filter = await getMonitoringFilter(req.user);
      const parsedPage = Number.parseInt(String(req.query.page || ''), 10);
      const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
      const usePagination = Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize);
      const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
      const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
        ? Math.min(parsedPageSize, 100)
        : 25;

      // Search by learner name/trackingId
      const search = (req.query.search || '').toString().trim();
      let learnerIds = null;
      if (search) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const matchingLearners = await Learner.find({
          ...filter.institution ? { institution: filter.institution } : {},
          $or: [{ name: regex }, { trackingId: regex }, { firstName: regex }, { lastName: regex }],
        }).select('_id').lean();
        learnerIds = matchingLearners.map(l => l._id);
      }

      // Build visit filter
      const visitFilter = { ...filter };
      if (learnerIds) visitFilter.learner = { $in: learnerIds };
      if (req.query.visitType) visitFilter.visitType = req.query.visitType;
      if (req.query.attendanceStatus) visitFilter.attendanceStatus = req.query.attendanceStatus;
      if (req.query.gpsReviewStatus) visitFilter.gpsReviewStatus = req.query.gpsReviewStatus;

      const visitsQuery = MonitoringVisit.find(visitFilter)
        .select('visitDate visitType attendanceStatus performanceRating keyObservations issuesIdentified actionRequired locationVerified gpsReviewStatus gpsExceptionReason gpsReviewComment gpsReviewedAt distanceFromSite verificationLocationType verificationRadiusMetres verificationTownName referenceCoordinates learner placement institution isDelegatedVisit delegatedFromInstitution createdAt updatedAt')
        .populate({
            path: 'learner',
            select: 'firstName middleName lastName name trackingId program placement',
            populate: { path: 'placement', select: 'location companyName' }
        })
        .populate('placement', 'companyName')
        .sort({ visitDate: -1, createdAt: -1, _id: -1 });

      if (usePagination) {
        visitsQuery.skip((page - 1) * pageSize).limit(pageSize);
      }

      const [visits, total, stats, institutionRanking] = await Promise.all([
        visitsQuery.lean(),
        usePagination ? MonitoringVisit.countDocuments(visitFilter) : Promise.resolve(null),
        usePagination ? MonitoringVisit.aggregate([
          { $match: visitFilter },
          { $group: {
            _id: null,
            avgRating: { $avg: '$performanceRating' },
            totalRoutine: { $sum: { $cond: [{ $eq: ['$visitType', 'Routine'] }, 1, 0] } },
            totalUrgent: { $sum: { $cond: [{ $eq: ['$visitType', 'Urgent'] }, 1, 0] } },
            totalEmergency: { $sum: { $cond: [{ $eq: ['$visitType', 'Emergency'] }, 1, 0] } },
            totalFollowUp: { $sum: { $cond: [{ $eq: ['$visitType', 'Follow-up'] }, 1, 0] } },
            gpsVerified: { $sum: { $cond: [{ $eq: ['$locationVerified', 'Verified'] }, 1, 0] } },
            gpsUnverified: { $sum: { $cond: [{ $eq: ['$locationVerified', 'Unverified'] }, 1, 0] } },
            pendingReview: { $sum: { $cond: [{ $eq: ['$gpsReviewStatus', 'PendingReview'] }, 1, 0] } },
            exceptionApproved: { $sum: { $cond: [{ $eq: ['$gpsReviewStatus', 'ExceptionApproved'] }, 1, 0] } },
            gpsRejected: { $sum: { $cond: [{ $eq: ['$gpsReviewStatus', 'Rejected'] }, 1, 0] } },
            attendancePresent: { $sum: { $cond: [{ $eq: ['$attendanceStatus', 'Present'] }, 1, 0] } },
            attendanceAbsent: { $sum: { $cond: [{ $eq: ['$attendanceStatus', 'Absent'] }, 1, 0] } },
            attendanceExcused: { $sum: { $cond: [{ $eq: ['$attendanceStatus', 'Excused'] }, 1, 0] } },
            attendanceLate: { $sum: { $cond: [{ $eq: ['$attendanceStatus', 'Late'] }, 1, 0] } },
            ratingStrong: { $sum: { $cond: [{ $gte: ['$performanceRating', 4] }, 1, 0] } },
            ratingWatch: { $sum: { $cond: [{ $and: [{ $gte: ['$performanceRating', 3] }, { $lt: ['$performanceRating', 4] }] }, 1, 0] } },
            ratingAtRisk: { $sum: { $cond: [{ $lt: ['$performanceRating', 3] }, 1, 0] } },
          }}
        ]) : Promise.resolve(null),
        usePagination ? MonitoringVisit.aggregate([
          { $match: visitFilter },
          {
            $group: {
              _id: { $ifNull: ['$institution', 'Unspecified'] },
              count: { $sum: 1 },
              avgRating: { $avg: '$performanceRating' },
              exceptions: {
                $sum: {
                  $cond: [
                    { $or: [
                      { $eq: ['$gpsReviewStatus', 'PendingReview'] },
                      { $eq: ['$gpsReviewStatus', 'Rejected'] },
                      { $lt: ['$performanceRating', 3] },
                    ] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
          { $sort: { count: -1, _id: 1 } },
          { $limit: 8 },
          { $project: { _id: 0, institution: '$_id', count: 1, avgRating: 1, exceptions: 1 } },
        ]) : Promise.resolve([]),
      ]);
      const mappedVisits = visits.map((visit) => ({
        ...visit,
        learner: visit.learner ? {
          ...visit.learner,
          name: buildLearnerDisplayName(visit.learner) || visit.learner.name || 'Learner',
        } : visit.learner,
      }));

      if (usePagination) {
        const safeTotal = total || 0;
        const s = stats?.[0] || {};
        return res.json({
          items: mappedVisits,
          total: safeTotal,
          page,
          pageSize,
          totalPages: safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0,
          stats: {
            avgRating: s.avgRating ? Number(s.avgRating.toFixed(1)) : 0,
            byType: { Routine: s.totalRoutine || 0, Urgent: s.totalUrgent || 0, Emergency: s.totalEmergency || 0, 'Follow-up': s.totalFollowUp || 0 },
            gpsVerified: s.gpsVerified || 0,
            gpsUnverified: s.gpsUnverified || 0,
            pendingReview: s.pendingReview || 0,
            exceptionApproved: s.exceptionApproved || 0,
            gpsRejected: s.gpsRejected || 0,
            byAttendance: {
              Present: s.attendancePresent || 0,
              Absent: s.attendanceAbsent || 0,
              Excused: s.attendanceExcused || 0,
              Late: s.attendanceLate || 0,
            },
            byRating: {
              Strong: s.ratingStrong || 0,
              Watch: s.ratingWatch || 0,
              'At risk': s.ratingAtRisk || 0,
            },
            institutionRanking: institutionRanking.map((item) => ({
              ...item,
              avgRating: item.avgRating ? Number(item.avgRating.toFixed(1)) : 0,
            })),
          },
        });
      }

      res.json(mappedVisits);
    } catch (error) {
      res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/monitoring-visits/due', async (req, res) => {
    try {
      const filter = await getPlacementScope(req.user);
      const settings = await getOrCreateSystemSettings();
      const now = new Date();

      const activePlacements = await Placement.find({ ...filter, status: 'Active', archivedAt: null })
        .select('_id learner companyName location startDate endDate createdAt institution')
        .populate('learner', 'firstName middleName lastName name trackingId program year')
        .sort({ startDate: 1 })
        .lean();

      const placementIds = activePlacements.map(placement => placement._id);
      const visits = placementIds.length ? await MonitoringVisit.find({ placement: { $in: placementIds } }).select('placement visitDate visitType performanceRating').lean() : [];
      const latestVisitByPlacement = latestPlacementActivity(activePlacements, visits, 'visitDate', { now });
      const unvisitedIds = req.query.exception === 'unvisited-placement'
        ? new Set((await Placement.aggregate([...unvisitedPlacementPipeline(filter, now), { $project: { _id: 1 } }])).map(row => String(row._id))) : null;

      const cadenceDays = settings.monitoringVisitCadenceDays || 30;
      const cadenceMs = cadenceDays * 24 * 60 * 60 * 1000;
      const dueVisits = activePlacements
        .map((placement) => {
          const learnerId = placement.learner?._id?.toString();
          const latestVisit = latestVisitByPlacement.get(String(placement._id));
          const baseline = latestVisit?.visitDate || placement.startDate || placement.createdAt;
          const dueAt = baseline ? new Date(new Date(baseline).getTime() + cadenceMs) : null;
          const overdueDays = dueAt ? Math.max(0, Math.floor((now.getTime() - dueAt.getTime()) / (24 * 60 * 60 * 1000))) : 0;
          return {
            placementId: placement._id,
            learner: placement.learner ? {
              _id: placement.learner._id,
              name: buildLearnerDisplayName(placement.learner) || placement.learner.name || 'Learner',
              trackingId: placement.learner.trackingId,
              program: placement.learner.program,
              year: placement.learner.year,
            } : null,
            companyName: placement.companyName,
            location: placement.location,
            cadenceDays,
            lastVisitAt: latestVisit?.visitDate || null,
            lastVisitType: latestVisit?.visitType || null,
            dueAt,
            overdue: Boolean(dueAt && dueAt < now),
            overdueDays,
          };
        })
        .filter((item) => unvisitedIds ? unvisitedIds.has(String(item.placementId)) : item.overdue)
        .sort((a, b) => b.overdueDays - a.overdueDays);

      res.json({ items: dueVisits, total: dueVisits.length, cadenceDays });
    } catch (error) {
      console.error('Error fetching due monitoring visits:', error);
      res.status(500).json({ message: 'Server Error' });
    }
});

const canMutateMonitoringVisit = (user, visit, action = 'update') => {
    if (!visit) return false;
    if (isHQRole(user.role)) return false;
    if (['RegionalAdmin', 'Admin'].includes(user.role) && user.institution === visit.institution) return true;

    const isOwner = visit.submittedBy?.toString() === user._id.toString();
    if (!isOwner) return false;

    const ageMs = Date.now() - new Date(visit.createdAt).getTime();
    const withinEditableWindow = ageMs <= 24 * 60 * 60 * 1000;
    if (!withinEditableWindow) return false;

    if (['Verified', 'ExceptionApproved', 'Rejected'].includes(visit.gpsReviewStatus || '')) {
        return false;
    }

    if (action === 'delete' && visit.locationVerified === 'Verified') {
        return false;
    }

    return true;
};

const determineMonitoringVisitVerification = async ({ learnerId, placementId, delegateId, submittedLocation, gpsExceptionReason = '', requireExplanation = true, allowHistorical = false }) => {
    if (typeof gpsExceptionReason !== 'string' || gpsExceptionReason.length > 3000) return { error: 'Provide a location explanation of up to 3000 characters.' };
    if (submittedLocation != null && (!hasCoordinates(submittedLocation) || (submittedLocation.accuracy != null && (!Number.isFinite(submittedLocation.accuracy) || submittedLocation.accuracy < 0)))) return { error: 'Provide a valid captured GPS location.' };
    if (submittedLocation?.capturedAt != null && !Number.isFinite(new Date(submittedLocation.capturedAt).getTime())) return { error: 'Provide a valid GPS capture time.' };
    if (placementId && !mongoose.isObjectIdOrHexString(placementId)) return { error: 'Select a valid placement.' };
    const placement = await Placement.findOne({ learner: learnerId, ...(placementId ? { _id: placementId } : {}), ...(!allowHistorical || !placementId ? { status: 'Active', archivedAt: null } : {}), ...(delegateId ? { delegate: delegateId, status: 'Active' } : {}) }).select('coordinates worksiteMode locationVerificationStatus partner').populate('partner', 'coordinates approximateLocation');
    if (!placement && !allowHistorical) return { error: 'This learner does not have an active placement available for monitoring.' };
    if (placement && !hasCoordinates(placement.coordinates)) placement.coordinates = registeredCoordinates(placement.partner);
    if (delegateId && !placement) return { error: 'No active delegated placement is available for this learner.' };
    const result = monitoringLocationCheck(submittedLocation, placement);
    if (!placement && hasCoordinates(submittedLocation)) result.locationVerified = 'No Placement';
    if (requireExplanation && !hasCoordinates(submittedLocation) && !gpsExceptionReason?.trim()) return { error: 'A GPS exception reason is required when GPS is unavailable.' };
    if (requireExplanation && ['Unverified', 'Site coordinates missing', 'No Placement'].includes(result.locationVerified) && !gpsExceptionReason?.trim()) return { error: 'Explain why the visit is outside the selected location or why no location reference is available. It can then be saved for review.' };
    return { ...result, placement: placement?._id, gpsCapturedAt: hasCoordinates(submittedLocation) && Number.isFinite(new Date(submittedLocation.capturedAt).getTime()) ? new Date(submittedLocation.capturedAt) : undefined };
};

router.post('/monitoring-visits/location-check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        if (!canLogMonitoringVisit(req.user)) return res.status(403).json({ message: 'Only institution monitoring teams can check a visit location.' });
        if (!mongoose.isObjectIdOrHexString(req.body.learner)) return res.status(400).json({ message: 'Select a valid learner.' });
        const learner = await Learner.findOne({ $and: [{ _id: req.body.learner }, await getMonitoringFilter(req.user, true)] }).select('institution');
        if (!learner) return res.status(404).json({ message: 'Learner not found or outside your active monitoring scope.' });
        const result = await determineMonitoringVisitVerification({ learnerId: req.body.learner, placementId: req.body.placement,
            delegateId: req.user.institution !== learner.institution ? req.user._id : undefined,
            submittedLocation: req.body.submittedLocation, requireExplanation: false });
        if (result.error) return res.status(400).json({ message: result.error });
        res.json(result);
    } catch { res.status(500).json({ message: 'Unable to check the visit location. Try again.' }); }
});

router.post('/monitoring-visits', userAssignmentMutation(async (req, res) => {
    try {
        if (!canLogMonitoringVisit(req.user)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for monitoring visits.' });
        }
        const { submittedLocation, ...visitData } = req.body;
        if (!mongoose.isValidObjectId(visitData.learner)) return res.status(400).json({ message: 'Select a valid learner.' });
        const learnerScope = await getMonitoringFilter(req.user, true);
        const learnerRecord = await Learner.findOne({ $and: [{ _id: visitData.learner }, learnerScope] }).select('institution');
        if (!learnerRecord) {
            return res.status(404).json({ message: 'Learner not found or outside your institution and active delegations.' });
        }

        const verification = await determineMonitoringVisitVerification({
            learnerId: visitData.learner,
            placementId: visitData.placement,
            delegateId: req.user.institution !== learnerRecord.institution ? req.user._id : undefined,
            submittedLocation,
            gpsExceptionReason: visitData.gpsExceptionReason,
        });
        if (verification.error) {
            return res.status(400).json({ message: verification.error });
        }

        // Detect if this is a delegated visit
        let delegationFields = {};
        if (req.user.institution !== learnerRecord.institution) {
            const activePlacement = await Placement.findOne({
                _id: verification.placement,
                learner: visitData.learner,
                delegate: req.user._id,
                status: 'Active',
            }).select('institution owner');

            if (activePlacement) {
                delegationFields = {
                    isDelegatedVisit: true,
                    delegatedFromInstitution: activePlacement.institution,
                    delegatedFromOfficer: activePlacement.owner || undefined,
                };
            }
        }

        const newVisit = new MonitoringVisit({
          ...Object.fromEntries(['learner', 'visitDate', 'visitorPosition', 'visitType', 'attendanceStatus', 'performanceRating', 'keyObservations', 'issuesIdentified', 'actionRequired', 'gpsExceptionReason'].filter(key => Object.hasOwn(visitData, key)).map(key => [key, visitData[key]])),
          submittedLocation: submittedLocation || undefined,
          verificationLocationType: verification.verificationLocationType,
          verificationRadiusMetres: verification.verificationRadiusMetres,
          verificationTownName: verification.verificationTownName,
          referenceCoordinates: verification.referenceCoordinates,
          locationVerified: verification.locationVerified,
          distanceFromSite: verification.distanceFromSite,
          gpsReviewStatus: verification.gpsReviewStatus,
          gpsCapturedAt: verification.gpsCapturedAt,
          placement: verification.placement,
          submittedBy: req.user._id,
          institution: learnerRecord.institution || req.user.institution,
          ...delegationFields,
        });
        await newVisit.save();

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'MonitoringVisit',
            entityId: newVisit._id,
            summary: `Logged monitoring visit for learner ${visitData.learner}${delegationFields.isDelegatedVisit ? ' (delegated visit)' : ''}`,
            after: newVisit,
        });

        if (visitData.industryPartner) {
            await notifyUsers({
                partnerId: visitData.industryPartner,
                sender: req.user._id,
                type: 'visit',
                title: 'Monitoring Visit Logged',
                message: `A monitoring visit report was submitted for your organization.`,
                link: '/partner-dashboard?view=mine'
            });
        }

        // Notify the originating officer if this is a delegated visit
        if (delegationFields.isDelegatedVisit && delegationFields.delegatedFromOfficer) {
            await notifyUsers({
                recipientIds: [delegationFields.delegatedFromOfficer.toString()],
                sender: req.user._id,
                type: 'visit',
                title: 'Delegate Visit Completed',
                message: `${req.user.name || 'A delegate'} has completed a monitoring visit for your learner at ${learnerRecord.institution}.`,
                link: '/monitoring-visits',
            });
        }

        await notifyGuardianUpdates({ type: 'visit', records: [newVisit], sender: req.user._id });
        res.status(201).json(newVisit);
    } catch (error) {
        console.error("Error creating visit:", error);
        res.status(500).json({ message: 'Error creating visit' });
    }
}));

// Haversine formula: returns distance in metres between two GPS points
function haversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // Earth radius in metres
    const toRad = (deg) => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ==================== ANOMALY DETECTION ====================

router.get('/monitoring-visits/anomalies', async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const recentVisits = await MonitoringVisit.find({
            ...filter,
            createdAt: { $gte: thirtyDaysAgo },
        })
            .populate('learner', 'name trackingId program')
            .populate('submittedBy', 'name email')
            .sort({ createdAt: -1 });

        const anomalies = [];

        // Group visits by submitter
        const bySubmitter = {};
        for (const v of recentVisits) {
            const key = v.submittedBy?._id?.toString() || 'unknown';
            if (!bySubmitter[key]) bySubmitter[key] = [];
            bySubmitter[key].push(v);
        }

        for (const [, visits] of Object.entries(bySubmitter)) {
            // 1. Bulk submissions: >3 in 30 minutes
            for (let i = 0; i < visits.length; i++) {
                const window = visits.filter(v2 => {
                    const diff = Math.abs(new Date(v2.createdAt) - new Date(visits[i].createdAt));
                    return diff <= 30 * 60 * 1000 && v2._id.toString() !== visits[i]._id.toString();
                });
                if (window.length >= 3) {
                    anomalies.push({
                        type: 'bulk_submission',
                        severity: 'high',
                        message: `${visits[i].submittedBy?.name || 'Unknown'} submitted ${window.length + 1} visits within 30 minutes`,
                        visit: visits[i],
                        date: visits[i].createdAt,
                    });
                    break; // one flag per submitter
                }
            }

            // 2. Off-hours submissions (9PM – 5AM)
            for (const v of visits) {
                const hour = new Date(v.createdAt).getHours();
                if (hour >= 21 || hour < 5) {
                    anomalies.push({
                        type: 'off_hours',
                        severity: 'medium',
                        message: `Visit submitted at ${new Date(v.createdAt).toLocaleTimeString()} (outside working hours)`,
                        visit: v,
                        date: v.createdAt,
                    });
                }
            }

            // 3. Consistently no GPS
            const noGpsCount = visits.filter(v => v.locationVerified === 'No GPS').length;
            if (noGpsCount > 3 && noGpsCount / visits.length >= 0.8) {
                anomalies.push({
                    type: 'no_gps',
                    severity: 'medium',
                    message: `${visits[0].submittedBy?.name || 'Unknown'} has no GPS on ${noGpsCount}/${visits.length} recent visits`,
                    visit: visits[0],
                    date: visits[0].createdAt,
                });
            }
        }

        // 4. All unverified visits (submitted but far from site)
        const unverified = recentVisits
            .filter(v => v.locationVerified === 'Unverified')
            .map(v => ({
                type: 'location_mismatch',
                severity: 'high',
                message: `Visit submitted ${((v.distanceFromSite || 0) / 1000).toFixed(1)}km from ${v.verificationLocationType === 'Town' ? 'selected town' : 'workplace'} reference point`,
                visit: v,
                date: v.createdAt,
            }));

        anomalies.push(...unverified);

        // Sort by date descending
        anomalies.sort((a, b) => new Date(b.date) - new Date(a.date));

        res.json(anomalies);
    } catch (error) {
        console.error("Error fetching anomalies:", error);
        res.status(500).json({ message: 'Server Error' });
    }
});

router.put('/monitoring-visits/:id', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for monitoring visits.' });
        }
        const filter = await getMonitoringFilter(req.user);
        const existingVisit = await MonitoringVisit.findOne({ _id: req.params.id, ...filter });
        if (!existingVisit) {
            return res.status(404).json({ message: 'Visit not found or unauthorized' });
        }
        const { clientUpdatedAt, ...requestBody } = req.body;
        if (!canMutateMonitoringVisit(req.user, existingVisit, 'update')) {
            return res.status(403).json({ message: 'This visit can no longer be edited without administrator review.' });
        }
        if (clientUpdatedAt && existingVisit.updatedAt && new Date(existingVisit.updatedAt) > new Date(clientUpdatedAt)) {
            return res.status(409).json(buildStaleUpdateConflict({
                entityType: 'MonitoringVisit',
                currentRecord: existingVisit.toObject(),
                clientPayload: requestBody,
                clientUpdatedAt,
                fields: ['visitDate', 'visitType', 'attendanceStatus', 'performanceRating', 'keyObservations', 'issuesIdentified', 'actionRequired', 'gpsExceptionReason'],
            }));
        }
        const before = existingVisit.toObject();

        // Visit edits change report content only. GPS evidence and review decisions are immutable here.
        const nextPayload = { ...existingVisit.toObject(), ...requestBody };
        if (typeof (nextPayload.gpsExceptionReason ?? '') !== 'string' || (nextPayload.gpsExceptionReason || '').length > 3000) return res.status(400).json({ message: 'Provide a location explanation of up to 3000 characters.' });
        if (['No GPS', 'Unverified', 'Site coordinates missing', 'No Placement'].includes(existingVisit.locationVerified) && !nextPayload.gpsExceptionReason?.trim()) return res.status(400).json({ message: 'Keep an explanation for this visit’s location exception.' });
        if (Object.hasOwn(requestBody, 'submittedLocation')) return res.status(400).json({ message: 'The GPS evidence captured with a visit cannot be replaced by editing the report.' });
        for (const key of ['visitDate', 'visitorPosition', 'visitType', 'attendanceStatus', 'performanceRating', 'keyObservations', 'issuesIdentified', 'actionRequired', 'gpsExceptionReason']) {
            existingVisit[key] = nextPayload[key];
        }

        await existingVisit.save();

        if (existingVisit) {
            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'MonitoringVisit',
                entityId: existingVisit._id,
                summary: `Updated monitoring visit ${existingVisit._id}`,
                before,
                after: existingVisit,
            });
        }
        res.json(existingVisit);
    } catch (error) {
        console.error('Error updating visit:', error);
        res.status(500).json({ message: 'Error updating visit' });
    }
});

router.put('/monitoring-visits/:id/gps-review', requireRole('Admin'), async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const visit = await MonitoringVisit.findOne({ _id: req.params.id, ...filter });
        if (!visit) {
            return res.status(404).json({ message: 'Visit not found or unauthorized' });
        }

        const { decision, comment = '' } = req.body;
        if (!['approve_exception', 'reject', 'mark_verified'].includes(decision)) {
            return res.status(400).json({ message: 'Invalid GPS review decision' });
        }

        if (decision === 'approve_exception') {
            const evidenceCount = await Document.countDocuments({ monitoringVisit: visit._id });
            if (!visit.gpsExceptionReason?.trim()) {
                return res.status(400).json({ message: 'A GPS exception reason is required before approving an exception.' });
            }
            if (evidenceCount === 0) {
                return res.status(400).json({ message: 'Upload supporting evidence before approving a GPS exception.' });
            }
            visit.gpsReviewStatus = 'ExceptionApproved';
        } else if (decision === 'reject') {
            if (!comment.trim()) {
                return res.status(400).json({ message: 'A review comment is required when rejecting GPS verification.' });
            }
            visit.gpsReviewStatus = 'Rejected';
        } else {
            if (visit.locationVerified !== 'Verified') {
                return res.status(400).json({ message: 'Only GPS-verified visits can be marked as verified.' });
            }
            visit.gpsReviewStatus = 'Verified';
        }

        visit.gpsReviewComment = comment;
        visit.gpsReviewedAt = new Date();
        visit.gpsReviewedBy = req.user._id;
        await visit.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'MonitoringVisit',
            entityId: visit._id,
            summary: `GPS review updated for monitoring visit ${visit._id}`,
            after: visit,
            changedFields: ['gpsReviewStatus', 'gpsReviewComment', 'gpsReviewedAt', 'gpsReviewedBy'],
        });

        res.json(visit);
    } catch (error) {
        console.error('Error reviewing monitoring visit GPS:', error);
        res.status(500).json({ message: 'Error reviewing monitoring visit GPS' });
    }
});

router.post('/monitoring-visits/gps-review/bulk', requireRole('Admin'), async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const { visitIds = [], decision, comment = '' } = req.body;
        const ids = Array.isArray(visitIds) ? visitIds.filter(Boolean) : [];

        if (!ids.length) {
            return res.status(400).json({ message: 'Select at least one visit to review.' });
        }
        if (!['approve_exception', 'reject', 'mark_verified'].includes(decision)) {
            return res.status(400).json({ message: 'Invalid GPS review decision' });
        }
        if (decision === 'reject' && !comment.trim()) {
            return res.status(400).json({ message: 'A review comment is required when rejecting GPS verification.' });
        }

        const visits = await MonitoringVisit.find({ _id: { $in: ids }, ...filter });
        const foundIds = new Set(visits.map((visit) => visit._id.toString()));
        const notFound = ids.filter((id) => !foundIds.has(id.toString()));
        const results = { updated: [], skipped: [] };

        for (const visit of visits) {
            if (decision === 'approve_exception') {
                const evidenceCount = await Document.countDocuments({ monitoringVisit: visit._id });
                if (!visit.gpsExceptionReason?.trim()) {
                    results.skipped.push({ id: visit._id, reason: 'Missing GPS exception reason' });
                    continue;
                }
                if (evidenceCount === 0) {
                    results.skipped.push({ id: visit._id, reason: 'Missing supporting evidence' });
                    continue;
                }
                visit.gpsReviewStatus = 'ExceptionApproved';
            } else if (decision === 'reject') {
                visit.gpsReviewStatus = 'Rejected';
            } else {
                if (visit.locationVerified !== 'Verified') {
                    results.skipped.push({ id: visit._id, reason: 'Visit is not GPS verified' });
                    continue;
                }
                visit.gpsReviewStatus = 'Verified';
            }

            visit.gpsReviewComment = comment;
            visit.gpsReviewedAt = new Date();
            visit.gpsReviewedBy = req.user._id;
            await visit.save();
            results.updated.push(visit._id);
        }

        notFound.forEach((id) => results.skipped.push({ id, reason: 'Visit not found or unauthorized' }));

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'MonitoringVisit',
            entityId: results.updated.map((id) => id.toString()).join(','),
            summary: `Bulk GPS review updated ${results.updated.length} monitoring visit(s)`,
            metadata: { decision, skipped: results.skipped.length },
            changedFields: ['gpsReviewStatus', 'gpsReviewComment', 'gpsReviewedAt', 'gpsReviewedBy'],
        });

        res.json(results);
    } catch (error) {
        console.error('Error bulk reviewing monitoring visit GPS:', error);
        res.status(500).json({ message: 'Error bulk reviewing monitoring visit GPS' });
    }
});

router.delete('/monitoring-visits/:id', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for monitoring visits.' });
        }
        const filter = await getMonitoringFilter(req.user);
        const visit = await MonitoringVisit.findOne({ _id: req.params.id, ...filter });
        if (!visit) {
            return res.status(404).json({ message: 'Visit not found or unauthorized' });
        }
        if (!canMutateMonitoringVisit(req.user, visit, 'delete')) {
            return res.status(403).json({ message: 'This visit can no longer be deleted without administrator action.' });
        }
        const deletedVisit = await MonitoringVisit.findByIdAndDelete(req.params.id);
        if (deletedVisit) {
            await logAuditEvent({
                req,
                action: 'DELETE',
                entityType: 'MonitoringVisit',
                entityId: deletedVisit._id,
                summary: `Deleted monitoring visit ${deletedVisit._id}`,
                before: deletedVisit,
            });
        }
        res.json({ message: 'Visit deleted' });
    } catch (error) {
        res.status(500).json({ message: 'Error deleting visit' });
    }
});

// ==================== DASHBOARD STATS ====================

// Aggregated HQ partner intelligence; all operational counts retain the user's scope.
router.get('/hq/partner-insights', requireRole('SuperAdmin', 'HQManager', 'HQStaff'), async (req, res) => {
  try {
    if (isScopedHQRole(req.user.role) &&
        ((req.user.hqScopeType === 'Region' && !req.user.region) ||
         (req.user.hqScopeType === 'Institution' && !req.user.institution))) {
      return res.status(403).json({ message: 'Your HQ scope is incomplete.' });
    }
    const partnerScope = await getHQPartnerFilter(req.user);
    const operationalScope = await getFilter(req.user);
    const countIf = expression => ({ $sum: { $cond: [expression, 1, 0] } });
    const missing = field => ({ $eq: [{ $ifNull: [`$${field}`, ''] }, ''] });
    const [partners, placements, requests] = await Promise.all([
      IndustryPartner.aggregate([{ $match: partnerScope }, { $facet: {
        summary: [{ $group: { _id: null, total: { $sum: 1 },
          reportedSlots: { $sum: '$totalSlots' }, recordedUsedSlots: { $sum: '$usedSlots' },
          missingEmail: countIf(missing('contactEmail')), missingDistrict: countIf(missing('district')),
          missingMou: countIf(missing('mouDocumentUrl')),
          missingPrograms: countIf({ $eq: [{ $size: { $ifNull: ['$programs', []] } }, 0] }),
          pendingApproval: countIf({ $eq: ['$approvalStatus', 'PendingHQApproval'] })
        } }],
        engagement: [{ $lookup: { from: 'placements', let: { partnerId: '$_id' }, pipeline: [{ $match: { ...operationalScope, archivedAt: null, $expr: { $eq: ['$partner', '$$partnerId'] } } }, { $limit: 1 }], as: 'activity' } }, { $match: { 'activity.0': { $exists: true } } }, { $count: 'count' }],
        regions: [{ $group: { _id: '$region', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }],
        sectors: [{ $group: { _id: '$sector', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]
      } }]),
      Placement.aggregate([{ $match: { ...operationalScope, archivedAt: null } }, { $group: {
        _id: '$status', count: { $sum: 1 }
      } }]),
      PlacementRequest.aggregate([{ $match: { ...operationalScope, archivedAt: null } }, { $group: {
        _id: '$status', count: { $sum: 1 }, requestedSlots: { $sum: '$requestedSlots' },
        oldestCreatedAt: { $min: '$createdAt' }
      } }, { $sort: { count: -1, _id: 1 } }])
    ]);
    res.set('Cache-Control', 'no-store').json({ generatedAt: new Date(),
      scope: req.user.role === 'SuperAdmin' ? 'National' : (req.user.hqScopeType || 'National'),
      scopeName: req.user.hqScopeType === 'Region' ? req.user.region : req.user.hqScopeType === 'Institution' ? req.user.institution : '',
      summary: { ...(partners[0]?.summary[0] || {}), partnersWithPlacements: partners[0]?.engagement?.[0]?.count || 0 }, regions: partners[0]?.regions || [],
      sectors: partners[0]?.sectors || [], placements, requests
    });
  } catch (error) {
    console.error('Partner insights failed:', error);
    res.status(500).json({ message: 'Unable to load partner insights' });
  }
});

router.get('/dashboard/stats', async (req, res) => {
  try {
    await runAutomaticLearnerProgression(req.user);
    const cacheKey = getScopedCacheKey('dashboard-stats', req.user);
    if (req.query.refresh !== 'true') {
      const cached = readScopedCache(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const filter = await getFilter(req.user);
    const systemSettings = await getOrCreateSystemSettings();

    const totalLearners = await Learner.countDocuments(filter);
    const placedLearners = await Learner.countDocuments({ ...filter, status: { $in: ['Placed', 'Completed'] } });
    const pendingLearners = await Learner.countDocuments({ ...filter, status: 'Pending' });
    const [academicActiveLearners, academicGraduatingLearners, academicGraduatedLearners, academicDroppedLearners] = await Promise.all([
      Learner.countDocuments({ ...filter, academicStatus: 'Active' }),
      Learner.countDocuments({ ...filter, academicStatus: 'Graduating' }),
      Learner.countDocuments({ ...filter, academicStatus: 'Graduated' }),
      Learner.countDocuments({ ...filter, academicStatus: 'Dropped' }),
    ]);
    const totalVisits = await MonitoringVisit.countDocuments(filter);
    const genderDistributionRaw = await Learner.aggregate([
      { $match: filter },
      { $group: { _id: { $ifNull: ['$gender', 'Unspecified'] }, count: { $sum: 1 } } },
      { $project: { _id: 0, gender: '$_id', count: 1 } },
      { $sort: { count: -1, gender: 1 } },
    ]);
    const intakeCohorts = await Learner.aggregate([
      { $match: filter },
      {
        $group: {
          _id: { $ifNull: ['$intakeAcademicYear', 'Unspecified'] },
          totalLearners: { $sum: 1 },
          currentEnrolled: {
            $sum: {
              $cond: [
                { $in: ['$academicStatus', ['Active', 'Graduating']] },
                1,
                0,
              ],
            },
          },
          graduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
          graduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
          dropped: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Dropped'] }, 1, 0] } },
          placed: { $sum: { $cond: [{ $eq: ['$status', 'Placed'] }, 1, 0] } },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
        },
      },
      { $sort: { _id: -1 } },
    ]);
    
    const recentPlacements = await Learner.find({ ...filter, status: 'Placed' })
      .sort({ updatedAt: -1 })
      .limit(5)
      .populate('placement');

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);

    const learnerTrend = await Learner.aggregate([
        { $match: { ...filter, createdAt: { $gte: sixMonthsAgo } } },
        { $group: {
            _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
            total: { $sum: 1 }
        }},
        { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const now = new Date();
    const monthlyStats = [];
    for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const year = d.getFullYear();
        const month = d.getMonth() + 1;
        const found = learnerTrend.find(l => l._id.year === year && l._id.month === month);
        monthlyStats.push({
            name: monthNames[month - 1],
            total: found ? found.total : 0
        });
    }

    const activePlacements = await Placement.find({ ...filter, status: 'Active' }).select('_id learner startDate endDate');
    const activePlacementIds = activePlacements.map((placement) => placement._id);
    const activeLearnerIds = activePlacements.map((placement) => placement.learner);

    let institutionPerformance = {
      placementCoverageRate: totalLearners > 0 ? Math.round((placedLearners / totalLearners) * 100) : 0,
      activeLearnerCount: activePlacements.length,
      overdueAttendanceRate: 0,
      monitoringCoverageRate: 0,
      assessmentCompletionRate: 0,
      supportBacklog: 0,
      slaBreachCount: 0,
    };

    if (activePlacements.length > 0) {
      const [attendanceLogs, visits, assessments, supportScope] = await Promise.all([
        AttendanceLog.find({ placement: { $in: activePlacementIds } }).select('placement periodEnd status'),
        MonitoringVisit.find({ learner: { $in: activeLearnerIds } }).select('learner visitDate'),
        CompetencyAssessment.find({ learner: { $in: activeLearnerIds } }).select('learner assessmentDate'),
        getSupportTicketScope(req.user),
      ]);

      const supportTickets = await SupportTicket.find({
        ...supportScope,
        status: { $in: ['Open', 'InProgress'] },
      }).select('firstRespondedAt firstResponseDueAt resolutionDueAt status');

      const latestAttendanceByPlacement = new Map();
      attendanceLogs.forEach((log) => {
        const key = log.placement.toString();
        const current = latestAttendanceByPlacement.get(key);
        if (!current || new Date(log.periodEnd) > new Date(current.periodEnd)) {
          latestAttendanceByPlacement.set(key, log);
        }
      });

      const latestVisitByLearner = new Map();
      visits.forEach((visit) => {
        const key = visit.learner.toString();
        const current = latestVisitByLearner.get(key);
        if (!current || new Date(visit.visitDate) > new Date(current.visitDate)) {
          latestVisitByLearner.set(key, visit);
        }
      });

      const assessmentCountByLearner = new Map();
      assessments.forEach((assessment) => {
        const key = assessment.learner.toString();
        assessmentCountByLearner.set(key, (assessmentCountByLearner.get(key) || 0) + 1);
      });

      const nowTime = Date.now();
      let overdueAttendanceCount = 0;
      let monitoringCoveredCount = 0;
      let assessmentCompleteCount = 0;

      activePlacements.forEach((placement) => {
        const learnerId = placement.learner.toString();
        const latestAttendance = latestAttendanceByPlacement.get(placement._id.toString());
        const latestVisit = latestVisitByLearner.get(learnerId);
        const attendanceDueAt = latestAttendance
          ? new Date(new Date(latestAttendance.periodEnd).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
          : placement.startDate
            ? new Date(new Date(placement.startDate).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
            : null;
        const monitoringDueAt = latestVisit
          ? new Date(new Date(latestVisit.visitDate).getTime() + systemSettings.monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
          : placement.startDate
            ? new Date(new Date(placement.startDate).getTime() + systemSettings.monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
            : null;

        if (attendanceDueAt && attendanceDueAt.getTime() < nowTime) overdueAttendanceCount += 1;
        if (!monitoringDueAt || monitoringDueAt.getTime() >= nowTime) monitoringCoveredCount += 1;
        if ((assessmentCountByLearner.get(learnerId) || 0) > 0) assessmentCompleteCount += 1;
      });

      institutionPerformance = {
        placementCoverageRate: totalLearners > 0 ? Math.round((placedLearners / totalLearners) * 100) : 0,
        activeLearnerCount: activePlacements.length,
        overdueAttendanceRate: Math.round((overdueAttendanceCount / activePlacements.length) * 100),
        monitoringCoverageRate: Math.round((monitoringCoveredCount / activePlacements.length) * 100),
        assessmentCompletionRate: Math.round((assessmentCompleteCount / activePlacements.length) * 100),
        supportBacklog: supportTickets.length,
        slaBreachCount: supportTickets.filter((ticket) => computeSlaStatus(ticket).hasBreach).length,
      };
    }

    const response = {
      totalLearners,
      placed: placedLearners,
      pending: pendingLearners,
      academicSummary: {
        currentEnrolled: academicActiveLearners + academicGraduatingLearners,
        active: academicActiveLearners,
        graduating: academicGraduatingLearners,
        graduated: academicGraduatedLearners,
        dropped: academicDroppedLearners,
      },
      intakeCohorts: intakeCohorts.map((cohort) => withCohortRiskMeta({
        intakeAcademicYear: cohort._id,
        totalLearners: cohort.totalLearners,
        currentEnrolled: cohort.currentEnrolled,
        graduating: cohort.graduating,
        graduated: cohort.graduated,
        dropped: cohort.dropped,
        placed: cohort.placed,
        completed: cohort.completed,
      })),
      recentPlacements,
      monthlyStats,
      totalVisits,
      institutionPerformance,
      genderDistribution: genderDistributionRaw,
    };

    writeScopedCache(cacheKey, response);
    res.json(response);
  } catch (error) {
    res.status(500).json({ message: 'Server Error', error });
  }
});

router.get('/dashboard/action-alerts', async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const alerts = [];
        const systemSettings = await getOrCreateSystemSettings();
        const requestedScope = req.query.scope === 'institution' ? 'institution' : 'my';
        const currentUserId = req.user._id.toString();
        const ownerPayload = (owner, fallback = 'Unassigned') => owner ? {
          id: owner._id?.toString?.() || owner.toString?.(),
          name: owner.name || fallback,
          role: owner.role || '',
        } : { id: null, name: fallback, role: '' };
        const addAlert = (alert) => {
          const owner = alert.owner || ownerPayload(null);
          const isRoleOwned = Array.isArray(alert.eligibleRoles) && alert.eligibleRoles.includes(req.user.role);
          if (requestedScope === 'my' && owner.id !== currentUserId && !isRoleOwned) return;
          alerts.push({ ...alert, owner, eligibleRoles: undefined });
        };

        // 1. Pending Learners (Needs Placement)
        const pendingLearners = await Learner.find({ ...filter, status: 'Pending' })
          .select('name trackingId owner')
          .populate('owner', 'name role');
        pendingLearners.forEach(l => {
            addAlert({
                id: `placement:${l._id}`,
                type: 'Needs Placement',
                learnerId: l._id,
                learnerName: l.name,
                trackingId: l.trackingId,
                message: 'Learner is registered but not placed in industry.',
                actionUrl: `/learners/${l._id}?action=placement`,
                actionLabel: 'Open learner',
                workflowStage: 'Pre-placement',
                priority: 'Medium',
                blockedBy: 'Placement not initiated',
                dueAt: null,
                owner: ownerPayload(l.owner),
            });
        });

        // 2. Active placements missing supervisor completeness
        const placementsNeedingSetup = await Placement.find({
            ...filter,
            status: 'Active',
            $or: [
              { supervisorName: { $in: [null, ''] } },
              {
                $and: [
                  { supervisorPhone: { $in: [null, ''] } },
                  { supervisorEmail: { $in: [null, ''] } },
                ],
              },
            ],
        })
          .populate('learner', 'name trackingId owner')
          .populate('owner', 'name role');

        placementsNeedingSetup.forEach((placement) => {
          if (!placement.learner) return;
          addAlert({
            id: `setup:${placement._id}`,
            type: 'Setup Required',
            learnerId: placement.learner._id,
            learnerName: placement.learner.name,
            trackingId: placement.learner.trackingId,
            message: 'Placement is active but supervisor details are incomplete.',
            actionUrl: `/placements?search=${encodeURIComponent(placement.learner.trackingId || placement.companyName)}`,
            actionLabel: 'Complete placement setup',
            workflowStage: 'Placement setup',
            priority: 'High',
            blockedBy: 'Supervisor details incomplete',
            dueAt: placement.startDate || null,
            owner: ownerPayload(placement.owner, 'Placement owner unassigned'),
          });
        });

        // 3. Placed learners with no visits by configured cadence
        const recentVisitCutoff = new Date();
        recentVisitCutoff.setDate(recentVisitCutoff.getDate() - systemSettings.monitoringVisitCadenceDays);

        const recentVisits = await MonitoringVisit.find({ visitDate: { $gte: recentVisitCutoff } }).select('learner');
        const recentlyVisitedLearnerIds = recentVisits.map(v => v.learner);

        // Query learners who are "Placed" but their ID is NOT in the recent visits list
        const needsVisitLearners = await Learner.find({
            ...filter,
            status: 'Placed',
            _id: { $nin: recentlyVisitedLearnerIds }
        }).select('name trackingId owner').populate('owner', 'name role');

        needsVisitLearners.forEach(l => {
             addAlert({
                id: `visit:${l._id}`,
                type: 'Needs Visit',
                learnerId: l._id,
                learnerName: l.name,
                trackingId: l.trackingId,
                message: `No monitoring visit logged in the last ${systemSettings.monitoringVisitCadenceDays} days.`,
                actionUrl: `/monitoring-visits?learnerId=${l._id}`,
                actionLabel: 'Log monitoring visit',
                workflowStage: 'Active placement',
                priority: 'High',
                blockedBy: 'Monitoring cadence overdue',
                dueAt: recentVisitCutoff,
                owner: ownerPayload(l.owner),
             });
        });

        // 4. Attendance overdue by configured cadence
        const activePlacements = await Placement.find({ ...filter, status: 'Active' })
          .populate('learner', 'firstName middleName lastName trackingId dateOfBirth owner')
          .populate('owner', 'name role');
        const placementIds = activePlacements.map((placement) => placement._id);
        const attendanceLogs = await AttendanceLog.find({ placement: { $in: placementIds } }).select('placement periodEnd').sort({ periodEnd: -1 });
        const attendanceByPlacement = new Map();
        attendanceLogs.forEach((log) => {
          const key = log.placement.toString();
          if (!attendanceByPlacement.has(key)) attendanceByPlacement.set(key, log);
        });

        activePlacements.forEach((placement) => {
          const latestAttendance = attendanceByPlacement.get(placement._id.toString());
          const dueAt = latestAttendance
            ? new Date(new Date(latestAttendance.periodEnd).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
            : placement.startDate
              ? new Date(new Date(placement.startDate).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
              : null;
          if (dueAt && dueAt < new Date() && placement.learner) {
            addAlert({
              id: `attendance:${placement._id}`,
              type: 'Attendance Overdue',
              learnerId: placement.learner._id,
              learnerName: buildLearnerDisplayName(placement.learner) || placement.learner.trackingId,
              trackingId: placement.learner.trackingId,
              message: `Attendance is overdue. Expected by ${dueAt.toLocaleDateString()}.`,
              actionUrl: `/attendance-logs?learnerId=${placement.learner._id}`,
              actionLabel: 'Review attendance',
              workflowStage: 'Active placement',
              priority: 'High',
              blockedBy: 'Attendance cadence overdue',
              dueAt,
              owner: ownerPayload(placement.owner, 'Placement owner unassigned'),
            });
          }
        });

        // 5. Placed Learners close to completion (endDate < 14 days) without Competency Assessment
        const fourteenDaysFromNow = new Date();
        fourteenDaysFromNow.setDate(fourteenDaysFromNow.getDate() + 14);

        // Find all active placements ending within the next 14 days
        const endingSoonPlacements = await Placement.find({
            status: 'Active',
            endDate: { $lte: fourteenDaysFromNow }
        }).select('learner endDate');

        const endingSoonLearnerIds = endingSoonPlacements.map(p => p.learner);

        // If there are placements ending soon, check which ones lack an assessment
        if (endingSoonLearnerIds.length > 0) {
            // Find all assessments for these specific learners
            const existingAssessments = await CompetencyAssessment.find({
                learner: { $in: endingSoonLearnerIds }
            }).select('learner');
            const assessedLearnerIds = existingAssessments.map(a => a.learner.toString());

            // Filter down to the learners who do NOT have an assessment
            const unassessedLearnerIds = endingSoonLearnerIds.filter(id => !assessedLearnerIds.includes(id.toString()));

            if (unassessedLearnerIds.length > 0) {
                 const unassessedLearners = await Learner.find({ ...filter, _id: { $in: unassessedLearnerIds } })
                   .select('name trackingId owner')
                   .populate('owner', 'name role');
                 
                 unassessedLearners.forEach(l => {
                     addAlert({
                        id: `assessment:${l._id}`,
                        type: 'Needs Assessment',
                        learnerId: l._id,
                        learnerName: l.name,
                        trackingId: l.trackingId,
                        message: 'Placement ending soon. Final assessment required.',
                        actionUrl: `/learners/${l._id}`,
                        actionLabel: 'Review learner',
                        workflowStage: 'Placement closure',
                        priority: 'High',
                        blockedBy: 'Final assessment missing',
                        dueAt: endingSoonPlacements.find((placement) => placement.learner.toString() === l._id.toString())?.endDate || null,
                        owner: ownerPayload(l.owner),
                    });
                 });
            }
        }

        // 6. Under-18 consent handoffs and uploaded forms awaiting institution review
        const under18Placements = activePlacements.filter((placement) => placement.learner && isLearnerUnder18(placement.learner));
        if (under18Placements.length > 0) {
          const under18LearnerIds = under18Placements.map((placement) => placement.learner._id);
          const [consentForms, linkedGuardianUsers] = await Promise.all([
            GuardianConsent.find({ placement: { $in: under18Placements.map((placement) => placement._id) } })
              .sort({ signedAt: -1, createdAt: -1 }),
            User.find({ role: 'Guardian', linkedLearners: { $in: under18LearnerIds }, status: 'Active' }).select('linkedLearners'),
          ]);
          const consentByPlacement = new Map();
          consentForms.forEach((consent) => {
            const key = consent.placement.toString();
            if (!consentByPlacement.has(key)) consentByPlacement.set(key, consent);
          });
          const learnersWithGuardians = new Set();
          linkedGuardianUsers.forEach((guardian) => {
            (guardian.linkedLearners || []).forEach((learnerId) => learnersWithGuardians.add(learnerId.toString()));
          });

          under18Placements.forEach((placement) => {
            const learner = placement.learner;
            const consent = consentByPlacement.get(placement._id.toString());
            const reviewStatus = consent?.submissionMethod === 'Uploaded' && (!consent?.reviewStatus || consent.reviewStatus === 'NotRequired')
              ? 'PendingReview'
              : consent?.reviewStatus || (consent ? 'Accepted' : null);
            const owner = ownerPayload(placement.owner, 'Placement owner unassigned');

            if (!consent || reviewStatus === 'Rejected') {
              const hasGuardianAccount = learnersWithGuardians.has(learner._id.toString());
              addAlert({
                id: `consent-signature:${placement._id}`,
                type: 'Guardian Consent',
                learnerId: learner._id,
                learnerName: learner.name,
                trackingId: learner.trackingId,
                message: reviewStatus === 'Rejected'
                  ? 'The uploaded guardian consent was rejected and must be resubmitted.'
                  : hasGuardianAccount
                    ? 'Guardian signature is required before the under-18 placement can proceed.'
                    : 'No active guardian portal account is linked to this under-18 learner.',
                actionUrl: `/learners/${learner._id}?action=guardian-consent`,
                actionLabel: hasGuardianAccount ? 'Review consent status' : 'Link guardian account',
                workflowStage: 'Pre-placement compliance',
                priority: 'Critical',
                blockedBy: reviewStatus === 'Rejected' ? consent.reviewComment || 'Guardian resubmission required' : hasGuardianAccount ? 'Guardian signature pending' : 'Guardian account missing',
                dueAt: placement.startDate || null,
                owner,
              });
              return;
            }

            if (reviewStatus === 'PendingReview') {
              addAlert({
                id: `consent-review:${consent._id}`,
                type: 'Consent Review',
                learnerId: learner._id,
                learnerName: learner.name,
                trackingId: learner.trackingId,
                message: 'A signed paper consent form is waiting for institution review.',
                actionUrl: `/learners/${learner._id}?action=review-consent`,
                actionLabel: 'Review uploaded form',
                workflowStage: 'Pre-placement compliance',
                priority: 'Critical',
                blockedBy: 'Institution acceptance pending',
                dueAt: placement.startDate || null,
                owner: ownerPayload(null, 'Institution reviewer'),
                eligibleRoles: ['Admin', 'Manager'],
              });
            }
          });
        }

        const supportScope = await getSupportTicketScope(req.user);
        const blockerTickets = await SupportTicket.find({
          ...supportScope,
          status: { $in: ['Open', 'InProgress'] },
          $or: [
            { escalationLevel: { $ne: 'None' } },
            { resolutionDueAt: { $lt: new Date() } },
          ],
        })
          .populate('learner', 'firstName middleName lastName trackingId')
          .populate('assignedTo', 'name role')
          .sort({ updatedAt: -1 })
          .limit(10);

        blockerTickets.forEach((ticket) => {
          if (!ticket.learner) return;
          addAlert({
            id: `support:${ticket._id}`,
            type: 'Support Blocker',
            learnerId: ticket.learner._id,
            learnerName: ticket.learner.name,
            trackingId: ticket.learner.trackingId,
            message: `Support blocker: ${ticket.subject}`,
            actionUrl: `/support-center?ticket=${ticket._id}`,
            actionLabel: 'Resolve blocker',
            workflowStage: 'Exception management',
            priority: ticket.resolutionDueAt && ticket.resolutionDueAt < new Date() ? 'Critical' : 'High',
            blockedBy: ticket.escalationLevel !== 'None' ? `Escalated: ${ticket.escalationLevel}` : 'Resolution SLA overdue',
            dueAt: ticket.resolutionDueAt || null,
            owner: ownerPayload(ticket.assignedTo, 'Support owner unassigned'),
          });
        });

        const priorityRank = { Critical: 0, High: 1, Medium: 2, Low: 3 };
        alerts.sort((a, b) => {
          const priorityDifference = (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9);
          if (priorityDifference !== 0) return priorityDifference;
          if (!a.dueAt) return 1;
          if (!b.dueAt) return -1;
          return new Date(a.dueAt) - new Date(b.dueAt);
        });

        res.json({ scope: requestedScope, alerts, total: alerts.length });
    } catch (error) {
        console.error("Error fetching action alerts:", error);
        res.status(500).json({ message: 'Server Error', error });
    }
});

router.post('/dashboard/bulk-reminders', async (req, res) => {
    try {
        if (!INSTITUTION_NOTIFICATION_ROLES.includes(req.user.role) || !req.user.institution) {
            return res.status(403).json({ message: 'Only institution users can send bulk reminders' });
        }

        const requestedTypes = Array.isArray(req.body?.types) && req.body.types.length > 0
          ? req.body.types
          : ['attendanceOverdue', 'monitoringOverdue', 'assessmentMidpointOverdue', 'assessmentFinalOverdue'];

        const validTypes = new Set(['attendanceOverdue', 'monitoringOverdue', 'assessmentMidpointOverdue', 'assessmentFinalOverdue']);
        const selectedTypes = requestedTypes.filter((type) => validTypes.has(type));

        const exceptionData = await getPlacementExceptionData(req.user.institution);
        const signals = getPlacementExceptionSignals(exceptionData).filter((signal) => selectedTypes.includes(signal.type));
        let remindersCreated = 0;

        for (const signal of signals) {
            const recipientIds = [
              signal.placement?.owner?._id?.toString?.(),
              signal.placement?.learner?.owner?.toString?.(),
            ].filter(Boolean);

            const beforeCount = await Notification.countDocuments({ dedupeKey: `bulk-reminder:${signal.dedupeKey}:${new Date().toISOString().slice(0, 10)}` });

            await notifyUsers({
              recipientIds,
              ...(recipientIds.length === 0 ? { institution: req.user.institution, roles: INSTITUTION_NOTIFICATION_ROLES } : {}),
              sender: req.user._id,
              type: signal.type.startsWith('assessment') ? 'assessment' : signal.type === 'monitoringOverdue' ? 'visit' : 'report',
              title: `Reminder: ${signal.title}`,
              message: signal.message,
              link: signal.link,
              dedupeKey: `bulk-reminder:${signal.dedupeKey}:${new Date().toISOString().slice(0, 10)}`,
            });

            const afterCount = await Notification.countDocuments({ dedupeKey: `bulk-reminder:${signal.dedupeKey}:${new Date().toISOString().slice(0, 10)}` });
            if (afterCount > beforeCount) remindersCreated += afterCount - beforeCount;
        }

        res.json({
          remindersCreated,
          targetCount: signals.length,
        });
    } catch (error) {
        console.error('Error sending bulk reminders:', error);
        res.status(500).json({ message: 'Error sending bulk reminders' });
    }
});

router.get('/dashboard/map-data', async (req, res) => {
    try {
        const filter = await getFilter(req.user);

        // Map region names to approximate latitude/longitude
        const regionCoordinates = {
            "Greater Accra": [5.6037, -0.1870],
            "Ashanti": [6.6885, -1.6244],
            "Central": [5.1053, -1.2466],
            "Eastern": [6.0945, -0.2590],
            "Western": [5.1581, -2.2514],
            "Western North": [6.2575, -2.7667],
            "Volta": [6.6101, 0.4786],
            "Oti": [7.8860, 0.3541],
            "Northern": [9.4075, -0.8530],
            "Savannah": [9.0827, -1.8152],
            "North East": [10.5186, -0.3701],
            "Upper East": [10.7850, -0.8393],
            "Upper West": [10.0601, -2.5019],
            "Bono": [7.5855, -2.5517],
            "Bono East": [7.7854, -1.0425],
            "Ahafo": [6.9587, -2.4862]
        };

        // Find all active placements for calculating counts
        const placements = await Placement.find({ ...filter, status: 'Active' }).populate('learner', 'region');
        
        const countsByRegion = {};
        
        placements.forEach(p => {
             if (p.learner && p.learner.region) {
                 const region = p.learner.region;
                 countsByRegion[region] = (countsByRegion[region] || 0) + 1;
             }
        });

        // Format data for Leaflet
        const mapData = Object.keys(countsByRegion).map(region => ({
             region,
             count: countsByRegion[region],
             coordinates: regionCoordinates[region] || [7.9465, -1.0232] // Default broadly to center of Ghana
        }));

        res.json(mapData);
    } catch (error) {
        console.error("Error fetching map data:", error);
        res.status(500).json({ message: 'Server Error', error });
    }
});

// ==================== GLOBAL SEARCH ====================

router.get('/search', async (req, res) => {
    try {
        if (!['Admin', 'Manager', 'Staff', 'SuperAdmin', 'HQManager', 'HQStaff', 'RegionalAdmin'].includes(req.user.role)) return res.status(403).json({ message: 'Search is not available for this portal.' });
        const institutionPortal = ['Admin', 'Manager', 'Staff'].includes(req.user.role);
        if (institutionPortal && !req.user.institution) return res.status(403).json({ message: 'An institution is required to search.' });
        const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        if (rawQuery.length > 100) return res.status(400).json({ message: 'Search must be 100 characters or fewer.' });
        if (!rawQuery || rawQuery.length < 2) {
            return res.json({ learners: [], placements: [], institutions: [] });
        }

        const filter = await getFilter(req.user);
        const escapedSearch = escapeRegex(rawQuery);
        if (!escapedSearch) {
            return res.json({ learners: [], placements: [], institutions: [] });
        }
        const searchRegex = new RegExp(escapedSearch, 'i');

        // Search Learners
        const learners = await Learner.find({
            $and: [filter, learnerSearchFilter(rawQuery)],
        }).sort({ lastName: 1, firstName: 1, _id: 1 }).limit(5).select('firstName middleName lastName name trackingId indexNumber').lean();

        // Search Placements (distinct companies or individual placements)
        const placements = institutionPortal ? [] : await Placement.find({
            ...filter,
            archivedAt: null,
            companyName: searchRegex
        }).limit(5).select('companyName location');

        // Search Institutions (SuperAdmin only)
        let institutions = [];
        if (isHQRole(req.user.role)) {
            const hqScope = await getHQInstitutionFilter(req.user);
            institutions = await Institution.find({
                ...(hqScope.institution ? { name: hqScope.institution } : {}),
                $or: [
                    { name: searchRegex },
                    { code: searchRegex }
                ]
            }).limit(5).select('name code');
        }

        res.json({
            learners: learners.map(learner => ({ ...learner, name: buildLearnerDisplayName(learner) || learner.name || 'Learner' })),
            placements,
            institutions
        });
    } catch (error) {
        console.error("Search error:", error);
        res.status(500).json({ message: 'Search failed' });
    }
});

router.get('/institutions/:id/summary', requireRole('HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const institutionId = String(req.params.id || '').trim();
        if (!mongoose.Types.ObjectId.isValid(institutionId)) {
            return res.status(400).json({ message: 'Invalid institution id' });
        }

        const institution = await Institution.findById(institutionId)
            .select('name code region district location category status gender calendarType programs createdAt updatedAt')
            .lean();

        if (!institution) {
            return res.status(404).json({ message: 'Institution not found' });
        }

        const hqInstitutionDenied = isScopedHQRole(req.user.role)
          && req.user.hqScopeType === 'Institution'
          && institution.name !== req.user.institution;
        const hqRegionDenied = isScopedHQRole(req.user.role)
          && req.user.hqScopeType === 'Region'
          && institution.region !== req.user.region;
        if ((req.user.role === 'RegionalAdmin' && institution.region !== req.user.region) || hqInstitutionDenied || hqRegionDenied) {
            return res.status(403).json({ message: 'Access denied' });
        }

        const institutionName = institution.name;
        const fourteenDaysAgo = new Date();
        fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);
        const threeDaysAgo = new Date();
        threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

        const [
            learnerCounts,
            activePlacements,
            monitoringVisitCount,
            assessmentCount,
            reportCount,
            pendingReportCount,
            latestReport,
            userCounts,
            topPrograms,
            linkedPartners,
            stalePendingLearners,
            pendingAttendanceSignOff,
            activePlacementsWithoutVisitsAgg,
        ] = await Promise.all([
            Learner.aggregate([
                { $match: { institution: institutionName } },
                {
                    $group: {
                        _id: null,
                        totalLearners: { $sum: 1 },
                        currentEnrolled: {
                            $sum: {
                                $cond: [
                                    { $in: ['$academicStatus', ['Active', 'Graduating']] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        graduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
                        graduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
                        placed: { $sum: { $cond: [{ $eq: ['$status', 'Placed'] }, 1, 0] } },
                        completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
                        dropped: { $sum: { $cond: [{ $eq: ['$status', 'Dropped'] }, 1, 0] } },
                    },
                },
            ]),
            Placement.find({ institution: institutionName, status: 'Active' })
                .select('_id learner companyName startDate endDate')
                .lean(),
            MonitoringVisit.countDocuments({ institution: institutionName }),
            CompetencyAssessment.countDocuments({ institution: institutionName }),
            SemesterReport.countDocuments({ institution: institutionName }),
            SemesterReport.countDocuments({ institution: institutionName, status: { $in: ['Submitted', 'Regional_Approved'] } }),
            SemesterReport.findOne({ institution: institutionName })
                .sort({ updatedAt: -1 })
                .select('semester academicYear status updatedAt')
                .lean(),
            User.aggregate([
                { $match: { institution: institutionName } },
                {
                    $group: {
                        _id: null,
                        totalUsers: { $sum: 1 },
                        activeUsers: { $sum: { $cond: [{ $eq: ['$status', 'Active'] }, 1, 0] } },
                        admins: { $sum: { $cond: [{ $eq: ['$role', 'Admin'] }, 1, 0] } },
                        managers: { $sum: { $cond: [{ $eq: ['$role', 'Manager'] }, 1, 0] } },
                        staff: { $sum: { $cond: [{ $eq: ['$role', 'Staff'] }, 1, 0] } },
                    },
                },
            ]),
            Learner.aggregate([
                { $match: { institution: institutionName } },
                { $group: { _id: { $ifNull: ['$program', 'Unspecified'] }, count: { $sum: 1 } } },
                { $project: { _id: 0, program: '$_id', count: 1 } },
                { $sort: { count: -1, program: 1 } },
                { $limit: 5 },
            ]),
            IndustryPartner.countDocuments({
                status: 'Active',
                $and: [
                    {
                        $or: [
                            { linkedInstitutions: institutionName },
                            { region: partnerRegionMatch(institution.region) },
                        ],
                    },
                    {
                        $or: [
                            { approvalStatus: 'Approved' },
                            { approvalStatus: { $exists: false } },
                        ],
                    },
                ],
            }),
            Learner.countDocuments({
                institution: institutionName,
                status: 'Pending',
                createdAt: { $lte: fourteenDaysAgo },
            }),
            AttendanceLog.countDocuments({
                institution: institutionName,
                status: 'Pending',
                createdAt: { $lte: threeDaysAgo },
            }),
            Placement.aggregate([
                { $match: { institution: institutionName, status: 'Active', startDate: { $lte: fourteenDaysAgo } } },
                {
                    $lookup: {
                        from: 'monitoringvisits',
                        localField: 'learner',
                        foreignField: 'learner',
                        as: 'visits',
                    },
                },
                { $match: { visits: { $eq: [] } } },
                { $count: 'count' },
            ]),
        ]);

        const learnerIds = activePlacements
            .map((placement) => placement.learner)
            .filter(Boolean);

        const employerEvaluationCount = learnerIds.length > 0
            ? await EmployerEvaluation.countDocuments({ learner: { $in: learnerIds } })
            : 0;

        const learnerSummary = learnerCounts[0] || {
            totalLearners: 0,
            currentEnrolled: 0,
            graduating: 0,
            graduated: 0,
            placed: 0,
            completed: 0,
            dropped: 0,
        };
        const userSummary = userCounts[0] || {
            totalUsers: 0,
            activeUsers: 0,
            admins: 0,
            managers: 0,
            staff: 0,
        };

        res.json({
            institution,
            summary: {
                ...learnerSummary,
                activePlacements: activePlacements.length,
                monitoringVisits: monitoringVisitCount,
                assessments: assessmentCount,
                employerEvaluations: employerEvaluationCount,
                linkedPartners,
                totalUsers: userSummary.totalUsers,
                activeUsers: userSummary.activeUsers,
                admins: userSummary.admins,
                managers: userSummary.managers,
                staff: userSummary.staff,
                totalReports: reportCount,
                pendingReports: pendingReportCount,
            },
            topPrograms,
            latestReport: latestReport
                ? {
                    semester: latestReport.semester,
                    academicYear: latestReport.academicYear,
                    status: latestReport.status,
                    updatedAt: latestReport.updatedAt,
                }
                : null,
            alerts: {
                stalePendingLearners,
                pendingAttendanceSignOff,
                activePlacementsWithoutVisits: activePlacementsWithoutVisitsAgg[0]?.count || 0,
            },
        });
    } catch (error) {
        console.error('Error fetching institution summary:', error);
        res.status(500).json({ message: 'Failed to fetch institution summary' });
    }
});

// ==================== CALENDAR SYSTEM ====================

router.get('/calendar/events', async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const now = new Date();
        const defaultStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const defaultEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        const rangeStart = req.query.start ? new Date(req.query.start) : defaultStart;
        const rangeEnd = req.query.end ? new Date(req.query.end) : defaultEnd;

        if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime()) || rangeStart > rangeEnd) {
            return res.status(400).json({ message: 'Invalid calendar date range' });
        }
        
        // 1. Learner Completions (from Placements)
        const completions = await Placement.find({
            ...filter,
            endDate: { $gte: rangeStart, $lte: rangeEnd },
        })
            .populate('learner', 'firstName middleName lastName name')
            .select('endDate companyName learner');

        const completionEvents = completions.map(c => {
            const learnerName = buildLearnerDisplayName(c.learner) || 'Learner';
            return {
                id: `comp-${c._id}`,
                title: `Completion: ${learnerName}`,
                start: c.endDate,
                type: 'completion',
                learnerName,
                description: `At ${c.companyName}`,
                color: '#10B981'
            };
        });

        // 2. Monitoring Visits
        const visits = await MonitoringVisit.find({
            ...filter,
            visitDate: { $gte: rangeStart, $lte: rangeEnd },
        })
            .populate('learner', 'name')
            .select('visitDate learner visitType');

        const visitEvents = visits.map(v => ({
            id: `visit-${v._id}`,
            title: `Visit: ${v.learner?.name || 'Learner'}`,
            start: v.visitDate,
            type: 'visit',
            description: `${v.visitType} Visit`,
            color: '#3B82F6'
        }));

        // 3. Academic Calendar Events (from HQ)
        const institutionCalendarType = req.user?.institution
          ? await getInstitutionCalendarType(req.user.institution)
          : null;
        const academicEvents = await AcademicCalendar.find({
          isActive: true,
          startDate: { $lte: rangeEnd },
          endDate: { $gte: rangeStart },
        });
        const visibleAcademicEvents = academicEvents.filter((event) => {
          if (event.eventType !== 'WEL Window') return true;
          if (!institutionCalendarType) return true;
          return !event.institutionCalendarType || event.institutionCalendarType === 'All' || event.institutionCalendarType === institutionCalendarType;
        });
        const hqEvents = visibleAcademicEvents.map(e => ({
            id: `acad-${e._id}`,
            title: e.title,
            start: e.startDate,
            end: e.endDate,
            type: 'academic',
            eventType: e.eventType,
            description: e.description || (e.eventType === 'WEL Window'
              ? `${e.targetYearGroup} · ${e.institutionCalendarType} · ${e.semester} · ${e.academicYear}`
              : `${e.semester} — ${e.academicYear}`),
            color: e.eventType === 'Semester Start' ? '#8B5CF6' :
                   e.eventType === 'Semester End' ? '#EC4899' :
                   e.eventType === 'Exam Period' ? '#EF4444' :
                   e.eventType === 'Holiday' ? '#10B981' :
                   e.eventType === 'Deadline' ? '#F59E0B' :
                   e.eventType === 'WEL Window' ? '#2563EB' : '#6B7280'
        }));

        const terms = await AcademicTerm.find({ archived: { $ne: true }, startDate: { $lte: rangeEnd }, endDate: { $gte: rangeStart } }).lean();
        const boundaries = termCalendarEvents(terms).filter(event => new Date(event.start) >= rangeStart && new Date(event.start) <= rangeEnd);
        res.json([...completionEvents, ...visitEvents, ...hqEvents, ...boundaries]);
    } catch (error) {
        console.error("Calendar fetch error:", error);
        res.status(500).json({ message: 'Failed to fetch calendar events' });
    }
});

// ==================== ACADEMIC CALENDAR CRUD (HQ Only) ====================

router.get('/academic-terms', requireRole('HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager', 'Staff'), async (req, res) => {
    try {
        const state = await getAcademicState();
        const terms = await AcademicTerm.find({ archived: { $ne: true } })
            .populate('createdBy', 'name email')
            .sort({ startDate: -1 });
        res.json(terms.map(term => effectiveTerm(term, state)));
    } catch (error) {
        console.error('Error fetching academic terms:', error);
        res.status(500).json({ message: 'Error fetching academic terms' });
    }
});

async function saveAcademicTerm(req, id = null) {
    return withAcademicLock(async state => {
        const term = id ? await AcademicTerm.findById(id) : new AcademicTerm({ createdBy: req.user._id });
        if (!term || term.archived) throw academicError('Academic term not found', 404);
        const before = id ? effectiveTerm(term, state) : null;
        const fields = pickFields(req.body, termFields);
        if (!Object.hasOwn(fields, 'yearGroupSchedules') && (Object.hasOwn(fields, 'startDate') || Object.hasOwn(fields, 'endDate'))) {
            fields.yearGroupSchedules = termYearGroupSchedules(term).map(schedule => ({
                ...schedule,
                startDate: fields.startDate || schedule.startDate,
                endDate: fields.endDate || schedule.endDate,
            }));
        }
        if (Object.hasOwn(fields, 'isCurrent') && typeof fields.isCurrent !== 'boolean') throw academicError('Current term must be true or false.', 400);
        const wantsCurrent = fields.isCurrent === true || fields.status === 'Active';
        if ((fields.isCurrent === true && fields.status && fields.status !== 'Active') || (fields.isCurrent === false && fields.status === 'Active')) throw academicError('Active status and current term must agree.', 400);
        if (before?.isCurrent && (fields.isCurrent === false || (fields.status && fields.status !== 'Active'))) throw academicError('Use semester rollover to complete or replace the current term.');
        if (wantsCurrent && state.currentTerm && !before?.isCurrent) throw academicError('Use semester rollover to activate the next term.');
        if (before?.status === 'Completed' && wantsCurrent) throw academicError('A completed term cannot be reactivated.');
        term.set(fields);
        // The singleton pointer is authoritative; never persist a second active flag.
        term.isCurrent = false;
        term.status = before?.status === 'Completed' ? 'Completed' : term.status === 'Active' ? 'Planned' : term.status;
        await term.validate();
        if (id) {
            if ((term.academicYear !== before.academicYear || term.termType !== before.termType) && await SemesterReport.exists({ academicTerm: id })) {
                throw academicError('The academic year and term type are locked once closure reports exist.');
            }
            const beforeSchedules = termYearGroupSchedules(before);
            const afterSchedules = termYearGroupSchedules(term);
            const changedYearGroups = YEAR_GROUPS.filter(yearGroup => {
                const previous = beforeSchedules.find(schedule => schedule.yearGroup === yearGroup);
                const next = afterSchedules.find(schedule => schedule.yearGroup === yearGroup);
                return new Date(previous.startDate).getTime() !== new Date(next.startDate).getTime()
                    || new Date(previous.endDate).getTime() !== new Date(next.endDate).getTime();
            });
            if (changedYearGroups.length && await SemesterReport.exists({
                academicTerm: id,
                $or: [
                    { yearGroup: { $in: changedYearGroups } },
                    { yearGroup: 'All' },
                    { yearGroup: { $exists: false } },
                ],
            })) throw academicError('A year-group schedule is locked once its closure report exists.');
        }
        if (term.termType !== 'Custom' && await AcademicTerm.exists({ _id: { $ne: term._id }, archived: { $ne: true }, academicYear: term.academicYear, termType: term.termType })) throw academicError('This academic year already has that term type.');
        await term.save();
        const after = wantsCurrent && !before?.isCurrent ? await activateTerm(term.toObject(), state) : effectiveTerm(term, state);
        await logAuditEvent({ req, action: id ? 'UPDATE' : 'CREATE', entityType: 'AcademicTerm', entityId: term._id, summary: `Saved academic term ${term.name}`, before, after });
        return after;
    });
}

router.post('/academic-terms', requireRole('SuperAdmin'), async (req, res) => {
    try { res.status(201).json(await saveAcademicTerm(req)); }
    catch (error) { res.status(academicErrorStatus(error)).json({ message: error.message }); }
});

router.put('/academic-terms/:id', requireRole('SuperAdmin'), async (req, res) => {
    try { res.json(await saveAcademicTerm(req, req.params.id)); }
    catch (error) { res.status(academicErrorStatus(error)).json({ message: error.message }); }
});

router.delete('/academic-terms/:id', requireRole('SuperAdmin'), async (req, res) => {
    try {
        await withAcademicLock(async state => {
            const term = await AcademicTerm.findById(req.params.id);
            if (!term || term.archived) throw academicError('Academic term not found', 404);
            if (effectiveTerm(term, state).isCurrent) throw academicError('The current term cannot be deleted. Use semester rollover.');
            if (await SemesterReport.exists({ academicTerm: term._id })) throw academicError('This term is used by closure reports and cannot be deleted.');
            const before = term.toObject();
            term.archived = true;
            await term.save();
            await logAuditEvent({ req, action: 'DELETE', entityType: 'AcademicTerm', entityId: term._id, summary: `Archived academic term ${term.name}`, before });
        });
        res.json({ message: 'Academic term archived' });
    } catch (error) { res.status(academicErrorStatus(error)).json({ message: error.message }); }
});

// List all academic calendar events
router.get('/academic-calendar', async (req, res) => {
    try {
        const institutionCalendarType = req.user?.institution
          ? await getInstitutionCalendarType(req.user.institution)
          : null;
        const events = await AcademicCalendar.find(isHQRole(req.user.role) ? {} : { isActive: true })
            .populate('createdBy', 'name email')
            .sort({ startDate: 1 });
        if (isHQRole(req.user.role) || req.user.role === 'RegionalAdmin' || !institutionCalendarType) {
          return res.json(events);
        }
        res.json(events.filter((event) => (
          event.eventType !== 'WEL Window'
          || !event.institutionCalendarType
          || event.institutionCalendarType === 'All'
          || event.institutionCalendarType === institutionCalendarType
        )));
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// Create academic calendar event
router.post('/academic-calendar', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const event = new AcademicCalendar({
            ...pickFields(req.body, calendarFields),
            createdBy: req.user._id,
        });
        await withAcademicLock(async () => {
            await event.validate();
            await event.save();
        });
        await logAuditEvent({ req, action: 'CREATE', entityType: 'AcademicCalendar', entityId: event._id, summary: `Created calendar event ${event.title}`, after: event });
        res.status(201).json(event);
    } catch (error) {
        console.error('Error creating academic event:', error);
        res.status(academicErrorStatus(error)).json({ message: error.message });
    }
});

// Update academic calendar event
router.put('/academic-calendar/:id', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const event = await withAcademicLock(async () => {
            const record = await AcademicCalendar.findById(req.params.id);
            if (!record) throw academicError('Event not found', 404);
            const before = record.toObject();
            record.set(pickFields(req.body, calendarFields));
            await record.validate();
            await record.save();
            await logAuditEvent({ req, action: 'UPDATE', entityType: 'AcademicCalendar', entityId: record._id, summary: `Updated calendar event ${record.title}`, before, after: record });
            return record;
        });
        res.json(event);
    } catch (error) {
        res.status(academicErrorStatus(error)).json({ message: error.message });
    }
});

// Delete academic calendar event
router.delete('/academic-calendar/:id', requireRole('SuperAdmin'), async (req, res) => {
    try {
        await withAcademicLock(async () => {
            const event = await AcademicCalendar.findByIdAndDelete(req.params.id);
            if (!event) throw academicError('Event not found', 404);
            await logAuditEvent({ req, action: 'DELETE', entityType: 'AcademicCalendar', entityId: event._id, summary: `Deleted calendar event ${event.title}`, before: event });
        });
        res.json({ message: 'Event deleted' });
    } catch (error) {
        res.status(academicErrorStatus(error)).json({ message: error.message });
    }
});

router.post('/academic-calendar/bootstrap-wel-template', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const academicYear = req.body.academicYear || await resolveCurrentAcademicYear();
        if (!validAcademicYear(academicYear)) return res.status(400).json({ message: 'Use consecutive academic years, for example 2026/2027.' });
        const templateWindows = [
            {
                title: 'Single Track Year 3 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for single track institutions.',
                startDate: new Date('2025-09-07'),
                endDate: new Date('2025-12-12'),
                eventType: 'WEL Window',
                semester: 'Semester 1',
                academicYear,
                institutionCalendarType: 'Single Track',
                targetYearGroup: 'Year 3',
                totalWeeks: 11,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
            {
                title: 'Single Track Year 2 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for single track institutions.',
                startDate: new Date('2026-03-16'),
                endDate: new Date('2026-06-05'),
                eventType: 'WEL Window',
                semester: 'Semester 2',
                academicYear,
                institutionCalendarType: 'Single Track',
                targetYearGroup: 'Year 2',
                totalWeeks: 11,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
            {
                title: 'Single Track Year 1 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for single track institutions.',
                startDate: new Date('2026-06-08'),
                endDate: new Date('2026-07-31'),
                eventType: 'WEL Window',
                semester: 'Semester 2',
                academicYear,
                institutionCalendarType: 'Single Track',
                targetYearGroup: 'Year 1',
                totalWeeks: 10,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
            {
                title: 'Transitional Year 2 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for transitional institutions.',
                startDate: new Date('2025-10-27'),
                endDate: new Date('2026-01-30'),
                eventType: 'WEL Window',
                semester: 'Semester 1',
                academicYear,
                institutionCalendarType: 'Transitional',
                targetYearGroup: 'Year 2',
                totalWeeks: 12,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
            {
                title: 'Transitional Year 3 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for transitional institutions.',
                startDate: new Date('2026-02-07'),
                endDate: new Date('2026-03-30'),
                eventType: 'WEL Window',
                semester: 'Semester 1',
                academicYear,
                institutionCalendarType: 'Transitional',
                targetYearGroup: 'Year 3',
                totalWeeks: 7,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
            {
                title: 'Transitional Year 1 WEL Window',
                description: 'Derived from the revised 2025/2026 academic calendar for transitional institutions.',
                startDate: new Date('2026-05-25'),
                endDate: new Date('2026-08-14'),
                eventType: 'WEL Window',
                semester: 'Semester 2',
                academicYear,
                institutionCalendarType: 'Transitional',
                targetYearGroup: 'Year 1',
                totalWeeks: 12,
                hoursPerDay: 5,
                sourceLabel: 'Revised 2025-2026 Academic Calendar',
            },
        ];

        const offset = Number(academicYear.slice(0, 4)) - 2025;
        for (const window of templateWindows) {
            window.startDate.setUTCFullYear(window.startDate.getUTCFullYear() + offset);
            window.endDate.setUTCFullYear(window.endDate.getUTCFullYear() + offset);
            window.description = 'Draft based on the 2025/2026 template. Review dates and duration against the approved calendar before activating.';
            window.sourceLabel = 'Draft template — dates require HQ review';
        }
        const savedEvents = await withAcademicLock(async () => Promise.all(templateWindows.map(async (window) => AcademicCalendar.findOneAndUpdate(
            {
                academicYear: window.academicYear,
                eventType: window.eventType,
                institutionCalendarType: window.institutionCalendarType,
                targetYearGroup: window.targetYearGroup,
            },
            {
                $setOnInsert: { ...window, createdBy: req.user._id, isActive: false },
            },
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        ))));

        await logAuditEvent({ req, action: 'CREATE', entityType: 'AcademicCalendar', summary: `Prepared WEL drafts for ${academicYear}; existing windows preserved`, metadata: { academicYear } });

        res.json({
            message: `Prepared WEL drafts for ${academicYear}. Existing windows were preserved. Review new drafts before activating.`,
            events: savedEvents,
        });
    } catch (error) {
        console.error('Error seeding WEL calendar template:', error);
        res.status(academicErrorStatus(error)).json({ message: error.message });
    }
});

// ==================== TERM CLOSURE REPORTS ====================

// Helper: Build metrics, summary, and exceptions for a term closure report
const reportMutationError = (res, error, message) => res.status(error?.name === 'VersionError' ? 409 : 500)
    .json({ message: error?.name === 'VersionError' ? 'Report changed during this request. Refresh and retry.' : message });

const activityWindowSignature = windows => JSON.stringify((windows || []).map(window => [
    new Date(window.startDate).toISOString(), new Date(window.endDate).toISOString(), window.label,
]));

const closureActivityWindows = async (institution, academicYear, semester, yearGroup, start, end) => {
    const periodEnd = new Date(end);
    periodEnd.setUTCHours(23, 59, 59, 999);
    const windows = [{ startDate: new Date(start), endDate: periodEnd, label: 'Academic term' }];
    if (!academicYear || !semester) return windows;
    const institutionCalendarType = await getInstitutionCalendarType(institution);
    const welWindows = await AcademicCalendar.find({
        isActive: true,
        eventType: 'WEL Window',
        academicYear,
        semester,
        institutionCalendarType,
        targetYearGroup: yearGroup || { $in: YEAR_GROUPS },
    }).select('startDate endDate title').lean();
    for (const window of welWindows) {
        const windowEnd = new Date(window.endDate);
        windowEnd.setUTCHours(23, 59, 59, 999);
        windows.push({ startDate: new Date(window.startDate), endDate: windowEnd, label: window.title || 'WEL window' });
    }
    return windows.sort((a, b) => a.startDate - b.startDate);
};

const activityDateFilter = (field, windows) => ({ $or: windows.map(window => ({
    [field]: { $gte: window.startDate, $lte: window.endDate },
})) });

const currentClosureWindows = report => closureActivityWindows(
    report.institution, report.academicYear, report.semester,
    report.yearGroup === 'All' ? null : report.yearGroup,
    report.periodStart, report.periodEnd,
);

const closureWindowsAreCurrent = async report => activityWindowSignature(await currentClosureWindows(report))
    === activityWindowSignature(report.activityWindows);

export const buildTermClosureData = async (institution, start, end, yearGroup = null, capturedCohort = null, cycle = null) => {
    const cutoff = new Date(end);
    cutoff.setUTCHours(23, 59, 59, 999);
    const learnerFilter = { institution, createdAt: { $lte: cutoff } };
    const candidates = await Learner.find(learnerFilter);
    const snapshotById = capturedCohort && new Map(capturedCohort.map(item => [String(item.learner), item]));
    const learners = candidates.filter(learner => {
        const historicalYear = snapshotById?.get(String(learner._id))?.yearGroup || learnerYearAt(learner, cutoff);
        return !yearGroup || normalizeStudyYear(historicalYear) === yearGroup;
    });
    const cohortLearners = learners.map(learner => ({
        learner: learner._id,
        yearGroup: snapshotById?.get(String(learner._id))?.yearGroup || learnerYearAt(learner, cutoff),
        academicStatus: snapshotById?.get(String(learner._id))?.academicStatus || learnerAcademicStatusAt(learner, cutoff),
        program: snapshotById?.get(String(learner._id))?.program || learnerProgramAt(learner, cutoff),
    }));
    const academicActive = cohortLearners.filter(item => item.academicStatus === 'Active').length;
    const academicGraduating = cohortLearners.filter(item => item.academicStatus === 'Graduating').length;
    const academicGraduated = cohortLearners.filter(item => item.academicStatus === 'Graduated').length;
    const academicDropped = cohortLearners.filter(item => item.academicStatus === 'Dropped').length;
    const currentEnrolled = academicActive + academicGraduating;

    // Program breakdown
    const programMap = {};
    cohortLearners.forEach(item => {
        programMap[item.program] = (programMap[item.program] || 0) + 1;
    });
    const programBreakdown = Object.entries(programMap).map(([program, count]) => ({ program, count }));

    const learnerIds = learners.map(l => l._id);
    const activityWindows = await closureActivityWindows(institution, cycle?.academicYear, cycle?.semester, yearGroup, start, end);
    const activityEnd = new Date(Math.max(...activityWindows.map(window => window.endDate.getTime())));
    const visitDates = activityDateFilter('visitDate', activityWindows);
    const assessmentDates = activityDateFilter('assessmentDate', activityWindows);
    const attendanceDates = activityDateFilter('periodEnd', activityWindows);
    const ticketOpenedDates = activityDateFilter('createdAt', activityWindows);
    const ticketResolvedDates = activityDateFilter('resolvedAt', activityWindows);

    // Bulk-fetch related data in parallel
    const [
        monitoringVisits,
        assessments,
        attendanceLogs,
        ticketsOpened,
        ticketsResolved,
        placements,
    ] = await Promise.all([
        MonitoringVisit.find({ institution, learner: { $in: learnerIds }, ...visitDates }).select('learner visitDate').lean(),
        CompetencyAssessment.find({ institution, learner: { $in: learnerIds }, ...assessmentDates }).select('learner assessmentDate').lean(),
        AttendanceLog.find({ institution, learner: { $in: learnerIds }, status: 'SignedOff', ...attendanceDates }).select('learner placement hoursWorked').lean(),
        SupportTicket.countDocuments({ institution, learner: { $in: learnerIds }, ...ticketOpenedDates }),
        SupportTicket.countDocuments({ institution, learner: { $in: learnerIds }, $and: [ticketOpenedDates, ticketResolvedDates] }),
        Placement.find({ institution, learner: { $in: learnerIds }, $or: [{ startDate: { $lte: activityEnd } }, { startDate: null, createdAt: { $lte: activityEnd } }] }).select('learner status startDate endDate createdAt closedAt').lean(),
    ]);

    // Index by learner for exception building
    const visitsByLearner = new Set(monitoringVisits.map(v => v.learner.toString()));
    const assessmentsByLearner = new Set(assessments.map(a => a.learner.toString()));
    const attendanceByLearner = new Set(attendanceLogs.map(a => a.learner.toString()));
    const periodPlacements = placements.filter(placement => activityWindows.some(window => placementOverlapsPeriod(placement, window.startDate, window.endDate)));
    const placedLearnerIds = new Set(periodPlacements.map(p => p.learner.toString()));
    const completedLearnerIds = new Set(periodPlacements.filter(p => p.status === 'Completed' && p.closedAt && new Date(p.closedAt) <= activityEnd).map(p => p.learner.toString()));
    const placed = placedLearnerIds.size - completedLearnerIds.size;
    const completed = completedLearnerIds.size;
    const dropped = academicDropped;
    const pending = Math.max(0, learners.length - placedLearnerIds.size - dropped);

    // Health scores: compute avg for placed learners
    const placedLearnerCount = placedLearnerIds.size;
    const learnersWithVisits = [...placedLearnerIds].filter(id => visitsByLearner.has(id)).length;
    const learnersWithAssessments = [...placedLearnerIds].filter(id => assessmentsByLearner.has(id)).length;

    const totalHoursLogged = attendanceLogs.reduce((sum, a) => sum + (a.hoursWorked || 0), 0);
    const placementRate = learners.length > 0 ? Math.round((placedLearnerCount / learners.length) * 100) : 0;
    const visitCoverage = placedLearnerCount > 0 ? Math.round((learnersWithVisits / placedLearnerCount) * 100) : 0;
    const assessmentCoverage = placedLearnerCount > 0 ? Math.round((learnersWithAssessments / placedLearnerCount) * 100) : 0;
    const ticketResolutionRate = ticketsOpened > 0 ? Math.round((ticketsResolved / ticketsOpened) * 100) : 100;

    // Build exception list (only for placed/active learners)
    const exceptions = [];
    for (const learner of learners) {
        const lid = learner._id.toString();
        if (!placedLearnerIds.has(lid)) continue;

        const reasons = [];
        if (!attendanceByLearner.has(lid)) reasons.push('No attendance logs');
        if (!visitsByLearner.has(lid)) reasons.push('No monitoring visits');
        if (!assessmentsByLearner.has(lid)) reasons.push('No competency assessments');

        if (reasons.length > 0) {
            exceptions.push({
                learnerId: learner._id,
                learnerName: `${learner.firstName || ''} ${learner.lastName || ''}`.trim() || learner.name || 'Unknown',
                trackingId: learner.trackingId || '',
                reasons,
            });
        }
    }

    // Avg health score placeholder (derived from dimension coverage)
    const avgHealthScore = Math.round(
        ((placementRate > 0 ? 20 : 0) +
        (visitCoverage >= 80 ? 20 : visitCoverage >= 40 ? 10 : 0) +
        (assessmentCoverage >= 80 ? 20 : assessmentCoverage >= 40 ? 10 : 0) +
        (ticketResolutionRate >= 80 ? 20 : ticketResolutionRate >= 40 ? 10 : 0) +
        (attendanceLogs.length > 0 ? 20 : 0))
    );

    return {
        summary: {
            totalLearners: learners.length,
            currentEnrolled,
            academicActive,
            academicGraduating,
            academicGraduated,
            academicDropped,
            placed,
            pending,
            completed,
            dropped,
            totalMonitoringVisits: monitoringVisits.length,
            totalCompetencyAssessments: assessments.length,
            programBreakdown,
        },
        metrics: {
            placementRate,
            avgHealthScore,
            attendanceLogCount: attendanceLogs.length,
            totalHoursLogged,
            avgHoursPerLearner: placedLearnerCount > 0 ? Math.round(totalHoursLogged / placedLearnerCount) : 0,
            visitCoverage,
            assessmentCoverage,
            ticketsOpened,
            ticketsResolved,
            ticketResolutionRate,
        },
        exceptions,
        cohortLearners,
        activityWindows,
    };
};

// Initiate term closure (replaces manual generate)
router.post('/semester-reports/initiate', requireRole(...INSTITUTION_MANAGEMENT_ROLES), userAssignmentMutation(async (req, res) => {
    try {
        const { termId, yearGroup } = req.body;
        const institution = req.user.institution;

        if (!termId || !YEAR_GROUPS.includes(yearGroup)) {
            return res.status(400).json({ message: 'termId and a valid yearGroup are required.' });
        }

        const term = await AcademicTerm.findById(termId);
        if (!term || term.archived) {
            return res.status(404).json({ message: 'Academic term not found.' });
        }

        // Check for duplicate
        const exists = await SemesterReport.findOne({ institution, academicTerm: term._id, yearGroup });
        if (exists) {
            return res.status(409).json({ message: `A ${yearGroup} closure report for this term already exists.`, existingId: exists._id });
        }

        const schedule = termScheduleForYearGroup(term, yearGroup);
        if (!schedule?.startDate || !schedule?.endDate) return res.status(409).json({ message: `Configure ${yearGroup} semester dates before initiating closure.` });
        const start = new Date(schedule.startDate);
        const end = new Date(schedule.endDate);

        const { summary, metrics, exceptions, cohortLearners, activityWindows } = await buildTermClosureData(institution, start, end, yearGroup, null, { academicYear: term.academicYear, semester: term.termType || term.name });

        const report = new SemesterReport({
            institution,
            semester: term.termType || term.name,
            academicYear: term.academicYear,
            yearGroup,
            periodStart: start,
            periodEnd: end,
            activityWindows,
            generatedBy: req.user._id,
            academicTerm: term._id,
            status: 'Draft',
            summary,
            metrics,
            exceptions,
            cohortLearners,
            cohortCapturedAt: new Date(),
            commentary: { challenges: '', highlights: '', recommendations: '' },
        });

        await report.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Initiated ${yearGroup} term closure for ${institution} — ${term.name} (${term.academicYear})`,
            after: report,
        });

        const populated = await SemesterReport.findById(report._id)
            .populate('generatedBy', 'name email')
            .populate('academicTerm');
        res.status(201).json(populated);
    } catch (error) {
        console.error('Error initiating term closure:', error);
        res.status(error?.code === 11000 ? 409 : academicErrorStatus(error)).json({ message: error?.code === 11000 ? 'That year-group closure report already exists.' : error.message || 'Failed to initiate term closure' });
    }
}));

// Keep legacy generate endpoint for backward compat
router.post('/semester-reports/generate', requireRole(...INSTITUTION_MANAGEMENT_ROLES), userAssignmentMutation(async (req, res) => {
    try {
        const { semester, academicYear, periodStart, periodEnd, yearGroup = 'All' } = req.body;
        const institution = req.user.institution;

        if (!semester || !academicYear || !periodStart || !periodEnd) {
            return res.status(400).json({ message: 'semester, academicYear, periodStart, and periodEnd are required.' });
        }

        const start = new Date(periodStart);
        const end = new Date(periodEnd);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
            return res.status(400).json({ message: 'Provide a valid reporting period with the end after the start.' });
        }

        if (![...YEAR_GROUPS, 'All'].includes(yearGroup)) return res.status(400).json({ message: 'Invalid yearGroup.' });
        const exists = await SemesterReport.findOne({
            institution,
            semester,
            academicYear,
            ...(yearGroup === 'All'
                ? { $or: [{ yearGroup: 'All' }, { yearGroup: { $exists: false } }] }
                : { yearGroup }),
        });
        if (exists) {
            return res.status(409).json({ message: 'A report for this semester and academic year already exists.' });
        }

        const { summary, metrics, exceptions, cohortLearners, activityWindows } = await buildTermClosureData(institution, start, end, yearGroup === 'All' ? null : yearGroup, null, { academicYear, semester });

        const report = new SemesterReport({
            institution,
            semester,
            academicYear,
            yearGroup,
            periodStart: start,
            periodEnd: end,
            activityWindows,
            generatedBy: req.user._id,
            status: 'Draft',
            summary,
            metrics,
            exceptions,
            cohortLearners,
            cohortCapturedAt: new Date(),
            commentary: { challenges: '', highlights: '', recommendations: '' },
        });

        await report.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Generated semester report for ${report.institution}`,
            after: report,
        });
        res.status(201).json(report);
    } catch (error) {
        console.error('Error generating semester report:', error);
        res.status(500).json({ message: 'Failed to generate semester report' });
    }
}));

// List semester reports
router.get('/semester-reports', requireRole('HQManager', 'HQStaff', ...MANAGEMENT_ROLES), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        let filter = { ...scopeFilter };
        const { status, institution, academicYear, semester, yearGroup, page: requestedPage, pageSize: requestedPageSize } = req.query;
        if (status) filter.status = status;
        if (institution) filter = { $and: [filter, { institution }] };
        if (academicYear) filter.academicYear = academicYear;
        if (semester) filter.semester = semester;
        if (yearGroup && yearGroup !== 'All') filter.$and = [...(filter.$and || []), { $or: [{ yearGroup }, { yearGroup: 'All' }, { yearGroup: { $exists: false } }] }];
        const cycleFilter = { $and: [scopeFilter, ...(institution ? [{ institution }] : []), ...(academicYear ? [{ academicYear }] : []), ...(semester ? [{ semester }] : []), ...(yearGroup && yearGroup !== 'All' ? [{ $or: [{ yearGroup }, { yearGroup: 'All' }, { yearGroup: { $exists: false } }] }] : [])] };
        const cycleReportCount = req.query.deadlineView ? await SemesterReport.countDocuments(cycleFilter) : null;
        let deadlineRiskActive = false;
        if (['overdue', 'at-risk'].includes(req.query.deadlineView)) {
            if (req.query.deadlineId && !mongoose.isValidObjectId(req.query.deadlineId)) return res.status(400).json({ message: 'Invalid deadline identifier' });
            const schoolScope = Object.keys(scopeFilter).length ? { name: scopeFilter.institution } : {};
            const schools = await Institution.find({ $and: [schoolScope, ...(institution ? [{ name: institution }] : [])] }).select('_id name region code calendarType').lean();
            const events = await AcademicCalendar.find({ isActive: true, eventType: 'Deadline', ...(academicYear ? { academicYear } : {}), ...(semester ? { semester } : {}), ...(req.query.deadlineId ? { _id: req.query.deadlineId } : {}) }).lean();
            const allCycleReports = await SemesterReport.find({ institution: { $in: schools.map(school => school.name) } }).select('institution semester academicYear yearGroup status').lean();
            const risk = buildDeadlineRisk(events, schools, allCycleReports);
            const obligations = (req.query.deadlineView === 'overdue' ? risk.overdueInstitutionSubmissions : risk.atRiskInstitutions)
                .filter(item => !yearGroup || yearGroup === 'All' || item.yearGroup === 'All' || item.yearGroup === yearGroup);
            deadlineRiskActive = obligations.length > 0;
            const clauses = obligations.map(item => ({ institution: item.institution, semester: item.semester, academicYear: item.academicYear,
                ...(item.yearGroup !== 'All' ? { $or: [{ yearGroup: item.yearGroup }, { yearGroup: 'All' }, { yearGroup: { $exists: false } }] } : {}),
            }));
            filter.$and = [...(filter.$and || []), clauses.length ? { $or: clauses } : { _id: { $in: [] } }];
            filter.$and.push({ status: { $nin: ['Submitted', 'Regional_Approved', 'HQ_Approved'] } });
        }

        const parsedPage = Number.parseInt(String(requestedPage || ''), 10);
        const parsedPageSize = Number.parseInt(String(requestedPageSize || ''), 10);
        const usePagination = Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
            ? Math.min(parsedPageSize, 100)
            : 25;

        const reportsQuery = SemesterReport.find(filter)
            .select('institution semester academicYear yearGroup periodStart periodEnd status generatedBy certifiedBy academicTerm createdAt metrics exceptions summary')
            .populate('generatedBy', 'name email')
            .populate('certifiedBy', 'name email')
            .populate('academicTerm')
            .sort({ createdAt: -1 });

        if (usePagination) {
            reportsQuery.skip((page - 1) * pageSize).limit(pageSize);
        }

        const academicYearOptionFilter = { ...filter };
        delete academicYearOptionFilter.academicYear;

        const [reports, total, allAcademicYears, statusCounts, existingClosures, lifecycleTotals] = await Promise.all([
            reportsQuery.lean(),
            usePagination ? SemesterReport.countDocuments(filter) : Promise.resolve(null),
            usePagination ? SemesterReport.distinct('academicYear', academicYearOptionFilter) : Promise.resolve(null),
            usePagination ? SemesterReport.aggregate([
                { $match: filter },
                { $group: { _id: '$status', count: { $sum: 1 } } },
            ]) : Promise.resolve(null),
            usePagination ? SemesterReport.find(scopeFilter).select('academicTerm yearGroup').lean() : Promise.resolve(null),
            usePagination ? SemesterReport.aggregate([
                { $match: filter },
                {
                    $group: {
                        _id: null,
                        currentEnrolled: { $sum: { $ifNull: ['$summary.currentEnrolled', 0] } },
                        graduated: { $sum: { $ifNull: ['$summary.academicGraduated', 0] } },
                    },
                },
            ]) : Promise.resolve(null),
        ]);

        if (usePagination) {
            const countsByStatus = (statusCounts || []).reduce((acc, entry) => {
                acc[entry._id] = entry.count;
                return acc;
            }, {});
            const lifecycle = lifecycleTotals?.[0] || { currentEnrolled: 0, graduated: 0 };
            const safeTotal = total || 0;
            return res.json({
                cycleReportCount, deadlineRiskActive,
                items: reports,
                total: safeTotal,
                page,
                pageSize,
                totalPages: safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0,
                academicYearOptions: (allAcademicYears || []).filter(Boolean).sort((a, b) => b.localeCompare(a)),
                existingClosureKeys: (existingClosures || [])
                    .filter(report => report.academicTerm)
                    .map(report => `${report.academicTerm}:${report.yearGroup || 'All'}`),
                stats: {
                    draftCount: countsByStatus.Draft || 0,
                    certifiedCount: countsByStatus.Certified || 0,
                    submittedCount: countsByStatus.Submitted || 0,
                    approvedCount: countsByStatus.HQ_Approved || 0,
                    currentEnrolled: lifecycle.currentEnrolled || 0,
                    graduated: lifecycle.graduated || 0,
                },
            });
        }

        res.json(reports);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// Get single semester report
router.get('/semester-reports/:id', requireRole('HQManager', 'HQStaff', ...MANAGEMENT_ROLES), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter })
            .populate('generatedBy', 'name email')
            .populate('reviewedByRegional', 'name email')
            .populate('reviewedByHQ', 'name email')
            .populate('reviewHistory.reviewer', 'name email')
            .populate('certifiedBy', 'name email')
            .populate('academicTerm');
        if (!report) return res.status(404).json({ message: 'Report not found' });
        res.json(report);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// Refresh metrics (only in Draft status)
router.put('/semester-reports/:id/refresh-metrics', requireRole(...INSTITUTION_MANAGEMENT_ROLES), userAssignmentMutation(async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        if (!['Draft', 'Rejected', 'Generated', 'Certified'].includes(report.status)) {
            return res.status(400).json({ message: 'Metrics can only be refreshed while preparing or correcting a report.' });
        }

        const start = new Date(report.periodStart);
        const end = new Date(report.periodEnd);
        const periodEnd = new Date(end);
        periodEnd.setUTCHours(23, 59, 59, 999);
        const previousCohort = report.cohortCapturedAt && new Date(report.cohortCapturedAt) > periodEnd
            ? report.cohortLearners : null;
        const { summary, metrics, exceptions, cohortLearners, activityWindows } = await buildTermClosureData(report.institution, start, end, report.yearGroup && report.yearGroup !== 'All' ? report.yearGroup : null, previousCohort, { academicYear: report.academicYear, semester: report.semester });

        report.summary = summary;
        report.metrics = metrics;
        report.exceptions = exceptions;
        report.cohortLearners = cohortLearners;
        report.activityWindows = activityWindows;
        report.cohortCapturedAt = new Date();
        if (report.status === 'Generated' || report.status === 'Certified') {
            report.status = 'Draft';
            report.certifiedBy = undefined;
            report.certifiedAt = undefined;
        }
        await report.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Refreshed ${report.yearGroup || 'all-year'} term closure metrics — ${report.institution}`,
        });

        const populated = await SemesterReport.findById(report._id)
            .populate('generatedBy', 'name email')
            .populate('certifiedBy', 'name email')
            .populate('reviewHistory.reviewer', 'name email')
            .populate('academicTerm');
        res.json(populated);
    } catch (error) {
        console.error('Error refreshing metrics:', error);
        reportMutationError(res, error, 'Failed to refresh metrics');
    }
}));

// Certify report (saves commentary, marks as certified)
router.put('/semester-reports/:id/certify', requireRole(...INSTITUTION_MANAGEMENT_ROLES), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        if (report.status !== 'Draft' && report.status !== 'Rejected') {
            return res.status(400).json({ message: 'Report can only be certified from Draft or Rejected status.' });
        }
        const currentActivityWindows = await currentClosureWindows(report);
        if (activityWindowSignature(currentActivityWindows) !== activityWindowSignature(report.activityWindows)) {
            return res.status(409).json({ message: 'The reporting windows changed. Refresh metrics before certification.' });
        }
        if (currentActivityWindows.some(window => window.endDate > new Date())) {
            return res.status(409).json({ message: 'The academic term and WEL activity windows must end before the closure report can be certified.' });
        }

        const { commentary } = req.body;
        if (commentary) {
            report.commentary = {
                challenges: commentary.challenges || '',
                highlights: commentary.highlights || '',
                recommendations: commentary.recommendations || '',
            };
        }
        report.certifiedBy = req.user._id;
        report.certifiedAt = new Date();
        report.status = 'Certified';
        if (!report.reviewHistory.length) {
            if (report.reviewedByRegional) report.reviewHistory.push({
                stage: 'Regional', decision: report.reviewedByHQ ? 'Approved' : 'Rejected',
                reviewer: report.reviewedByRegional, comment: report.regionalComment || '',
            });
            if (report.reviewedByHQ) report.reviewHistory.push({
                stage: 'HQ', decision: 'Rejected', reviewer: report.reviewedByHQ, comment: report.hqComment || '',
            });
        }
        report.reviewedByRegional = undefined;
        report.reviewedByHQ = undefined;
        report.regionalComment = '';
        report.hqComment = '';
        await report.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Certified ${report.yearGroup || 'all-year'} term closure report for ${report.institution}`,
            changedFields: ['status', 'certifiedBy', 'certifiedAt', 'commentary'],
            after: report,
        });

        const populated = await SemesterReport.findById(report._id)
            .populate('generatedBy', 'name email')
            .populate('certifiedBy', 'name email')
            .populate('reviewHistory.reviewer', 'name email')
            .populate('academicTerm');
        res.json(populated);
    } catch (error) {
        console.error('Error certifying report:', error);
        reportMutationError(res, error, 'Failed to certify report');
    }
});

// Submit report to Regional Office (only from Certified)
router.put('/semester-reports/:id/submit', requireRole(...INSTITUTION_MANAGEMENT_ROLES), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        if (report.status !== 'Certified') {
            return res.status(400).json({ message: 'Report must be certified before submission.' });
        }
        if (!await closureWindowsAreCurrent(report)) {
            return res.status(409).json({ message: 'Reporting windows changed. Refresh metrics and certify again before submission.' });
        }
        report.status = 'Submitted';
        report.submittedAt = new Date();
        report.hqReviewStartedAt = undefined;
        await report.save();
        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Submitted ${report.yearGroup || 'all-year'} term closure report for ${report.institution}`,
            changedFields: ['status'],
            after: report,
        });

        const reportRegion = await getInstitutionRegion(report.institution);
        await notifyUsers({
            roles: ['RegionalAdmin'],
            region: reportRegion || '__unassigned__',
            sender: req.user._id,
            type: 'report',
            title: 'Term Closure Report Submitted',
            message: `${report.institution} has submitted its ${report.yearGroup || 'all-year'} term closure report for review.`,
            link: `/semester-reports/${report._id}`
        });

        res.json(report);
    } catch (error) {
        reportMutationError(res, error, 'Failed to submit report');
    }
});

// Regional Office approves
router.put('/semester-reports/:id/regional-approve', requireRole('RegionalAdmin'), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        if (report.status !== 'Submitted') {
            return res.status(400).json({ message: 'Report must be in Submitted status to approve regionally.' });
        }
        if (!await closureWindowsAreCurrent(report)) {
            return res.status(409).json({ message: 'Reporting windows changed. Return this report to the institution for a metric refresh.' });
        }
        const before = report.toObject();
        report.status = 'Regional_Approved';
        report.hqReviewStartedAt = new Date();
        report.reviewedByRegional = req.user._id;
        report.regionalComment = req.body.comment || '';
        report.reviewHistory.push({ stage: 'Regional', decision: 'Approved', reviewer: req.user._id, comment: report.regionalComment, reviewedAt: new Date() });
        await report.save();
        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Regionally approved ${report.yearGroup || 'all-year'} term closure report for ${report.institution}`,
            before,
            after: report,
        });

        const hqRecipients = await getScopedHQRecipients({ institution: report.institution, region: await getInstitutionRegion(report.institution) });
        await notifyUsers({
            recipientIds: hqRecipients.map((user) => user._id),
            sender: req.user._id,
            type: 'report',
            title: 'Report Endorsed Regionally',
            message: `The ${report.yearGroup || 'all-year'} report from ${report.institution} was regionally endorsed and requires HQ approval.`,
            link: `/semester-reports/${report._id}`
        });

        await report.populate('reviewHistory.reviewer', 'name email');
        res.json(report);
    } catch (error) {
        reportMutationError(res, error, 'Failed to approve report');
    }
});

// HQ approves
router.put('/semester-reports/:id/hq-approve', requireRole('HQManager', 'SuperAdmin'), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        if (report.status !== 'Regional_Approved') {
            return res.status(400).json({ message: 'Report must be Regional_Approved before HQ approval.' });
        }
        if (!await closureWindowsAreCurrent(report)) {
            return res.status(409).json({ message: 'Reporting windows changed. Return this report to the institution for a metric refresh.' });
        }
        const before = report.toObject();
        report.status = 'HQ_Approved';
        report.reviewedByHQ = req.user._id;
        report.hqComment = req.body.comment || '';
        report.reviewHistory.push({ stage: 'HQ', decision: 'Approved', reviewer: req.user._id, comment: report.hqComment, reviewedAt: new Date() });
        await report.save();
        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `HQ approved ${report.yearGroup || 'all-year'} term closure report for ${report.institution}`,
            before,
            after: report,
        });
        
        // Notify
        await notifyInstitutionAdmins(report.institution, sendReportStatusEmail, `${report.semester}${report.yearGroup && report.yearGroup !== 'All' ? ` · ${report.yearGroup}` : ''}`, report.academicYear, 'HQ_Approved');
        
        const regionalAdmins = await User.find({ role: 'RegionalAdmin', region: await getInstitutionRegion(report.institution) || '__unassigned__', status: 'Active' }).select('_id');
        await notifyUsers({
            recipientIds: regionalAdmins.map((user) => user._id),
            institution: report.institution,
            roles: ['Admin'],
            sender: req.user._id,
            type: 'report',
            title: 'Report Approved by HQ',
            message: `The ${report.yearGroup || 'all-year'} term closure report for ${report.institution} has been officially approved by HQ.`,
            link: `/semester-reports/${report._id}`
        });

        await report.populate('reviewHistory.reviewer', 'name email');
        res.json(report);
    } catch (error) {
        reportMutationError(res, error, 'Failed to approve report');
    }
});

// Reject report
router.put('/semester-reports/:id/reject', requireRole('HQManager', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const scopeFilter = await getFilter(req.user);
        const report = await SemesterReport.findOne({ _id: req.params.id, ...scopeFilter });
        if (!report) return res.status(404).json({ message: 'Report not found' });
        const expectedStatus = req.user.role === 'RegionalAdmin' ? 'Submitted' : 'Regional_Approved';
        if (report.status !== expectedStatus) {
            return res.status(409).json({ message: `Only ${expectedStatus} reports can be rejected at this review stage.` });
        }
        const before = report.toObject();
        report.status = 'Rejected';
        if (isHQRole(req.user.role)) {
            report.reviewedByHQ = req.user._id;
            report.hqComment = req.body.comment || 'Rejected by HQ';
            report.reviewHistory.push({ stage: 'HQ', decision: 'Rejected', reviewer: req.user._id, comment: report.hqComment, reviewedAt: new Date() });
        } else {
            report.reviewedByRegional = req.user._id;
            report.regionalComment = req.body.comment || 'Rejected by Regional';
            report.reviewHistory.push({ stage: 'Regional', decision: 'Rejected', reviewer: req.user._id, comment: report.regionalComment, reviewedAt: new Date() });
        }
        await report.save();
        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'SemesterReport',
            entityId: report._id,
            summary: `Rejected ${report.yearGroup || 'all-year'} term closure report for ${report.institution}`,
            before,
            after: report,
        });

        await notifyInstitutionAdmins(report.institution, sendReportStatusEmail, `${report.semester}${report.yearGroup && report.yearGroup !== 'All' ? ` · ${report.yearGroup}` : ''}`, report.academicYear, 'Rejected');

        const regionalAdmins = await User.find({ role: 'RegionalAdmin', region: await getInstitutionRegion(report.institution) || '__unassigned__', status: 'Active' }).select('_id');
        await notifyUsers({
            recipientIds: regionalAdmins.map((user) => user._id),
            institution: report.institution,
            roles: ['Admin', 'Manager'],
            sender: req.user._id,
            type: 'report',
            title: 'Report Rejected',
            message: `The ${report.yearGroup || 'all-year'} term closure report for ${report.institution} was rejected. Reason: ${req.body.comment || 'N/A'}.`,
            link: `/semester-reports/${report._id}`
        });

        await report.populate('reviewHistory.reviewer', 'name email');
        res.json(report);
    } catch (error) {
        reportMutationError(res, error, 'Failed to reject report');
    }
});

// ==================== COMPETENCY ASSESSMENTS ====================

const getAssessmentFilter = async (user, query = {}) => {
    const filter = user.role === 'IndustryPartner'
        ? { partner: getPartnerId(user) }
        : await getFilter(user);
    if (user.role === 'IndustryPartner' && getPartnerPortalRole(user) === 'Supervisor') {
        filter.placement = { $in: await Placement.find({ partner: getPartnerId(user), partnerSupervisor: user._id }).distinct('_id') };
    }
    const search = String(query.search || '').trim();
    if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        const learnerScope = user.role === 'IndustryPartner'
            ? { _id: { $in: await Placement.find({ partner: getPartnerId(user), ...(filter.placement ? { _id: filter.placement } : {}) }).distinct('learner') } }
            : filter;
        const learners = await Learner.find({ ...learnerScope, $or: ['trackingId', 'firstName', 'middleName', 'lastName'].map(field => ({ [field]: regex })) }).select('_id').lean();
        filter.learner = { $in: learners.map(learner => learner._id) };
    }
    if (query.assessmentType) filter.assessmentType = String(query.assessmentType);
    if (query.scoreBand === 'low') filter.overallScore = { $lt: 40 };
    if (query.scoreBand === 'mid') filter.overallScore = { $gte: 40, $lt: 70 };
    if (query.scoreBand === 'high') filter.overallScore = { $gte: 70 };
    return filter;
};

router.get('/assessments/export', async (req, res) => {
    if (!canReadAssessment(req.user)) return res.status(403).json({ message: 'Access denied' });
    try {
        const filter = await getAssessmentFilter(req.user, req.query);
        const assessments = await CompetencyAssessment.find(filter).populate('learner', assessmentLearnerFields).sort({ assessmentDate: -1, createdAt: -1 }).lean();
        const fields = ['Learner', 'Tracking ID', 'Institution', 'Program', 'Date', 'Type', 'Score', 'Assessor', 'Technical Skills', 'Soft Skills', 'Professionalism', 'Problem Solving', 'Recommendations'];
        const rows = assessments.map(serializeAssessment).map(a => Object.fromEntries(Object.entries({
            Learner: a.learner?.name || 'Learner unavailable', 'Tracking ID': a.trackingId, Institution: a.institution,
            Program: a.learner?.program || '', Date: a.assessmentDate ? new Date(a.assessmentDate).toISOString().slice(0, 10) : '',
            Type: a.assessmentType, Score: a.overallScore, Assessor: a.assessorName,
            'Technical Skills': a.technicalSkills, 'Soft Skills': a.softSkills,
            Professionalism: a.professionalism, 'Problem Solving': a.problemSolving, Recommendations: a.recommendations || '',
        }).map(([key, value]) => [key, safeAssessmentCsvCell(value)])));
        res.type('text/csv');
        res.attachment('competency-assessments.csv');
        return res.send(new Parser({ fields }).parse(rows));
    } catch (error) {
        return res.status(500).json({ message: 'Failed to export assessments' });
    }
});

router.get('/assessments', async (req, res) => {
    try {
        if (!canReadAssessment(req.user)) return res.status(403).json({ message: 'Access denied' });
        const parsedPage = Number.parseInt(String(req.query.page || ''), 10);
        const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
        const usePagination = Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
            ? Math.min(parsedPageSize, 100)
            : 25;

        const assessmentFilter = await getAssessmentFilter(req.user, req.query);

        const query = CompetencyAssessment.find(assessmentFilter)
            .populate('learner', assessmentLearnerFields)
            .sort(req.query.scoreBand === 'low'
                ? { overallScore: 1, assessmentDate: -1, createdAt: -1 }
                : { assessmentDate: -1, createdAt: -1 });

        if (usePagination) {
            query.skip((page - 1) * pageSize).limit(pageSize);
        }

        const [assessments, total, stats, programRanking, institutionRanking] = await Promise.all([
            query.lean(),
            usePagination ? CompetencyAssessment.countDocuments(assessmentFilter) : Promise.resolve(null),
            usePagination ? CompetencyAssessment.aggregate([
                { $match: assessmentFilter },
                { $group: {
                    _id: null,
                    avgScore: { $avg: '$overallScore' },
                    totalPractical: { $sum: { $cond: [{ $eq: ['$assessmentType', 'Practical'] }, 1, 0] } },
                    totalTheoretical: { $sum: { $cond: [{ $eq: ['$assessmentType', 'Theoretical'] }, 1, 0] } },
                    totalCombined: { $sum: { $cond: [{ $eq: ['$assessmentType', 'Combined'] }, 1, 0] } },
                    totalOnTheJob: { $sum: { $cond: [{ $eq: ['$assessmentType', 'On-the-job'] }, 1, 0] } },
                    totalOral: { $sum: { $cond: [{ $eq: ['$assessmentType', 'Oral'] }, 1, 0] } },
                    scoreHigh: { $sum: { $cond: [{ $gte: ['$overallScore', 70] }, 1, 0] } },
                    scoreMid: { $sum: { $cond: [{ $and: [{ $gte: ['$overallScore', 40] }, { $lt: ['$overallScore', 70] }] }, 1, 0] } },
                    scoreLow: { $sum: { $cond: [{ $lt: ['$overallScore', 40] }, 1, 0] } },
                }}
            ]) : Promise.resolve(null),
            usePagination ? CompetencyAssessment.aggregate([
                { $match: assessmentFilter },
                { $lookup: { from: 'learners', localField: 'learner', foreignField: '_id', as: 'learnerRecord' } },
                { $unwind: { path: '$learnerRecord', preserveNullAndEmptyArrays: true } },
                {
                    $group: {
                        _id: { $ifNull: ['$learnerRecord.program', 'Unspecified'] },
                        count: { $sum: 1 },
                        avgScore: { $avg: '$overallScore' },
                    },
                },
                { $sort: { count: -1, _id: 1 } },
                { $limit: 8 },
                { $project: { _id: 0, program: '$_id', count: 1, avgScore: 1 } },
            ]) : Promise.resolve([]),
            usePagination ? CompetencyAssessment.aggregate([
                { $match: assessmentFilter },
                {
                    $group: {
                        _id: { $ifNull: ['$institution', 'Unspecified'] },
                        count: { $sum: 1 },
                        avgScore: { $avg: '$overallScore' },
                        lowScoreCount: { $sum: { $cond: [{ $lt: ['$overallScore', 40] }, 1, 0] } },
                    },
                },
                { $sort: { avgScore: 1, count: -1 } },
                { $limit: 8 },
                { $project: { _id: 0, institution: '$_id', count: 1, avgScore: 1, lowScoreCount: 1 } },
            ]) : Promise.resolve([]),
        ]);

        if (usePagination) {
            const safeTotal = total || 0;
            const s = stats?.[0] || {};
            return res.json({
                items: assessments.map(serializeAssessment),
                total: safeTotal,
                page,
                pageSize,
                totalPages: safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0,
                stats: {
                    avgScore: s.avgScore ? Number(s.avgScore.toFixed(1)) : 0,
                    byType: { Practical: s.totalPractical || 0, Theoretical: s.totalTheoretical || 0, Combined: s.totalCombined || 0, 'On-the-job': s.totalOnTheJob || 0, Oral: s.totalOral || 0 },
                    scoreHigh: s.scoreHigh || 0,
                    scoreMid: s.scoreMid || 0,
                    scoreLow: s.scoreLow || 0,
                    programRanking: programRanking.map((item) => ({
                        ...item,
                        avgScore: item.avgScore ? Number(item.avgScore.toFixed(1)) : 0,
                    })),
                    institutionRanking: institutionRanking.map((item) => ({
                        ...item,
                        avgScore: item.avgScore ? Number(item.avgScore.toFixed(1)) : 0,
                    })),
                },
            });
        }

        res.json(assessments.map(serializeAssessment));
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

router.post('/assessments', async (req, res) => {
    try {
        if (!canWriteAssessment(req.user)) {
            return res.status(403).json({ message: 'Only industry partners can record assessments.' });
        }
        if (!mongoose.isObjectIdOrHexString(req.body?.learner)) return res.status(400).json({ message: 'A valid learner is required' });
        const inputError = validateAssessmentInput(req.body);
        if (inputError) return res.status(400).json({ message: inputError });
        const partner = getPartnerId(req.user);
        const placement = await Placement.findOne({ learner: req.body.learner, partner, status: 'Active', ...(getPartnerPortalRole(req.user) === 'Supervisor' ? { partnerSupervisor: req.user._id } : {}) });
        if (!placement) return res.status(404).json({ message: 'Active learner placement not found for your partner account' });
        const learner = await Learner.findById(placement.learner).select(assessmentLearnerFields);
        if (!learner) return res.status(404).json({ message: 'Learner not found' });
        const newAssessment = new CompetencyAssessment({
            ...assessmentInput(req.body),
            learner: learner._id,
            trackingId: learner.trackingId,
            institution: placement.institution,
            partner,
            placement: placement._id,
        });
        await newAssessment.save();
        // Recording evidence does not complete a learner or their placement.
        const learnerName = learner.name || learner.trackingId || 'A learner';

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'CompetencyAssessment',
            entityId: newAssessment._id,
            summary: `Created competency assessment for ${learnerName}`,
            after: newAssessment,
        });

        await notifyUsers({
            institution: placement.institution,
            roles: ['Admin', 'Manager'],
            sender: req.user._id,
            type: 'assessment',
            title: 'Competency Assessment Logged',
            message: `A competency assessment was completed for ${learnerName}.`,
            link: `/learners/${learner._id}`
        });

        await notifyGuardianUpdates({ type: 'assessment', records: [newAssessment], sender: req.user._id });
        res.status(201).json(serializeAssessment({ ...newAssessment.toObject(), learner: learner.toObject() }));
    } catch (error) {
        console.error("Error creating assessment:", error);
        const invalid = ['ValidationError', 'CastError'].includes(error.name);
        res.status(invalid ? 400 : 500).json({ message: invalid ? error.message : 'Error creating assessment' });
    }
});

router.put('/assessments/:id', async (req, res) => {
    try {
        if (!canWriteAssessment(req.user)) {
            return res.status(403).json({ message: 'Only industry partners can edit assessments.' });
        }
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid assessment ID' });
        const inputError = validateAssessmentInput(req.body);
        if (inputError) return res.status(400).json({ message: inputError });
        const filter = await getAssessmentFilter(req.user);
        const existingAssessment = await CompetencyAssessment.findOne({ _id: req.params.id, ...filter });
        if (!existingAssessment) return res.status(404).json({ message: 'Assessment not found or unauthorized' });
        if ((req.body.learner !== undefined && String(req.body.learner) !== String(existingAssessment.learner))
            || (req.body.institution !== undefined && req.body.institution !== existingAssessment.institution)
            || (req.body.trackingId !== undefined && req.body.trackingId !== existingAssessment.trackingId)) {
            return res.status(400).json({ message: 'Assessment learner, tracking ID and institution cannot be changed' });
        }
        const placement = await Placement.findOne({ _id: existingAssessment.placement, partner: getPartnerId(req.user), ...(getPartnerPortalRole(req.user) === 'Supervisor' ? { partnerSupervisor: req.user._id } : {}) });
        if (!placement) return res.status(404).json({ message: 'Assessment placement not found or unauthorized' });
        const learner = await Learner.findById(existingAssessment.learner).select(assessmentLearnerFields).lean();
        if (!learner) return res.status(404).json({ message: 'Learner not found' });
        const updatedAssessment = await CompetencyAssessment.findOneAndUpdate(
            { _id: req.params.id, ...filter }, 
            { $set: assessmentInput(req.body) },
            { returnDocument: 'after', runValidators: true }
        );
        if (!updatedAssessment) return res.status(404).json({ message: 'Assessment not found or unauthorized' });
        if (existingAssessment) {
            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'CompetencyAssessment',
                entityId: updatedAssessment._id,
                summary: `Updated competency assessment ${updatedAssessment._id}`,
                before: existingAssessment,
                after: updatedAssessment,
            });
        }
        res.json(serializeAssessment({ ...updatedAssessment.toObject(), learner }));
    } catch (error) {
        const invalid = ['ValidationError', 'CastError'].includes(error.name);
        res.status(invalid ? 400 : 500).json({ message: invalid ? error.message : 'Error updating assessment' });
    }
});

router.delete('/assessments/:id', async (req, res) => {
    try {
        if (!canWriteAssessment(req.user) || getPartnerPortalRole(req.user) !== 'Coordinator') {
            return res.status(403).json({ message: 'Only partner coordinators can delete assessments.' });
        }
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid assessment ID' });
        const filter = await getAssessmentFilter(req.user);
        const deletedAssessment = await CompetencyAssessment.findOneAndDelete({ _id: req.params.id, ...filter });
        if (!deletedAssessment) return res.status(404).json({ message: 'Assessment not found or unauthorized' });
        await logAuditEvent({
            req,
            action: 'DELETE',
            entityType: 'CompetencyAssessment',
            entityId: deletedAssessment._id,
            summary: `Deleted competency assessment ${deletedAssessment._id}`,
            before: deletedAssessment,
        });
        res.json({ message: 'Assessment deleted' });
    } catch (error) {
        res.status(500).json({ message: 'Error deleting assessment' });
    }
});

// ==================== LEARNERS ====================

const buildLearnerDisplayName = (learner) => (
  [learner?.lastName, learner?.middleName, learner?.firstName]
    .filter(Boolean)
    .join(' ')
    .trim()
  || learner?.name
  || ''
);

router.get('/learners', async (req, res) => {
  try {
    await runAutomaticLearnerProgression(req.user);
    const filter = await getFilter(req.user);
    const query = { ...filter };
    const {
      status,
      academicStatus,
      year,
      program,
      intakeAcademicYear,
      availableForPlacement,
      institution,
      page: requestedPage,
      pageSize: requestedPageSize,
      search,
    } = req.query;

    if (req.query.exception === 'stale-pending') query.$and = [...(query.$and || []), stalePendingFilter(new Date())];
    if (status) query.status = status;
    if (academicStatus === 'CurrentEnrolled') query.academicStatus = { $in: ['Active', 'Graduating'] };
    else if (academicStatus) query.academicStatus = academicStatus;
    if (year) query.year = year;
    if (program) query.program = program;
    if (institution && (isHQRole(req.user.role) || req.user.role === 'RegionalAdmin')) {
      const allowedInstitutions = filter.institution?.$in;
      if ((Array.isArray(allowedInstitutions) && !allowedInstitutions.includes(institution))
        || (typeof filter.institution === 'string' && filter.institution !== institution)) {
        return res.status(403).json({ message: 'Institution is outside your assigned scope' });
      }
      query.institution = institution;
    }
    Object.assign(query, intakeFilter(intakeAcademicYear));
    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escapedSearch) {
        query.$and = [...(query.$and || []), learnerSearchFilter(search)];
      }
    }

    const parsedPage = Number.parseInt(String(requestedPage || ''), 10);
    const parsedPageSize = Number.parseInt(String(requestedPageSize || ''), 10);
    const usePagination = (Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize)) && availableForPlacement !== 'true';
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
      ? Math.min(parsedPageSize, 100)
      : 25;

    const learnersQuery = Learner.find(query)
      .select('trackingId indexNumber name lastName firstName middleName gender dateOfBirth phone guardianContact program region year intakeAcademicYear graduationAcademicYear graduatedAt academicStatus status institution placement owner idmsLearnerId idmsProgrammeId idmsAcademicStatus recordSource idmsUpdatedAt lastIdmsSyncAt idmsSyncStatus')
      .sort(status === 'Pending' ? { createdAt: 1 } : { createdAt: -1 });

    if (usePagination) {
      learnersQuery.skip((page - 1) * pageSize).limit(pageSize);
    }

    let learners = await learnersQuery.lean();
    const learnerIds = learners.map((learner) => learner._id);
    let activePlacementLearnerIds = new Set();
    const learnerInstitutions = [...new Set(learners.map((learner) => learner.institution).filter(Boolean))];
    const welWindowsByInstitution = new Map();

    await Promise.all(learnerInstitutions.map(async (institutionName) => {
      welWindowsByInstitution.set(
        institutionName,
        await getInstitutionWELWindows({ institutionName })
      );
    }));

    if (learnerIds.length > 0) {
      const activePlacements = await Placement.find({
        learner: { $in: learnerIds },
        status: 'Active',
      }).select('learner');

      activePlacementLearnerIds = new Set(activePlacements.map((placement) => placement.learner.toString()));
    }

    if (availableForPlacement === 'true' && learnerIds.length > 0) {
      learners = learners.filter((learner) => {
        const eligibility = buildPlacementEligibility({
          learner,
          hasActivePlacement: activePlacementLearnerIds.has(learner._id.toString()),
          welWindows: welWindowsByInstitution.get(learner.institution) || [],
        });
        return eligibility.isEligible;
      });
    }

    const documents = await Document.find({ learner: { $in: learnerIds } }).select('learner category institution');
    const documentsByLearner = new Map();
    documents.forEach((doc) => {
      const key = doc.learner?.toString();
      if (!documentsByLearner.has(key)) documentsByLearner.set(key, []);
      documentsByLearner.get(key).push(doc);
    });

    const items = learners.map((learner) => ({
      ...learner,
      name: buildLearnerDisplayName(learner),
      readiness: buildLearnerReadiness(learner, documentsByLearner.get(learner._id.toString()) || []),
      placementEligibility: buildPlacementEligibility({
        learner,
        hasActivePlacement: activePlacementLearnerIds.has(learner._id.toString()),
        welWindows: welWindowsByInstitution.get(learner.institution) || [],
      }),
      hasActivePlacement: activePlacementLearnerIds.has(learner._id.toString()),
    }));

    if (usePagination) {
      const [total, summaryCounts, analyticsResults, intakeYearValues, programValues, institutionValues] = await Promise.all([
        Learner.countDocuments(query),
        Learner.aggregate([
          { $match: query },
          {
            $group: {
              _id: null,
              year1: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ['$year', 'Year 1'] },
                        { $ne: ['$academicStatus', 'Graduated'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              year2: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ['$year', 'Year 2'] },
                        { $ne: ['$academicStatus', 'Graduated'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              year3: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ['$year', 'Year 3'] },
                        { $ne: ['$academicStatus', 'Graduated'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              graduated: {
                $sum: {
                  $cond: [
                    { $eq: ['$academicStatus', 'Graduated'] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ]),
        Learner.aggregate([
          { $match: query },
          {
            $facet: {
              gender: [
                { $group: { _id: { $ifNull: ['$gender', 'Unspecified'] }, count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
                { $project: { _id: 0, name: '$_id', value: '$count' } },
              ],
              welStatus: [
                { $group: { _id: { $ifNull: ['$status', 'Unspecified'] }, count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
                { $project: { _id: 0, name: '$_id', value: '$count' } },
              ],
              programs: [
                { $group: { _id: { $ifNull: ['$program', 'Unspecified'] }, count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
                { $limit: 8 },
                { $project: { _id: 0, name: '$_id', value: '$count' } },
              ],
              institutions: [
                { $group: { _id: { $ifNull: ['$institution', 'Unspecified'] }, count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
                { $limit: 8 },
                { $project: { _id: 0, name: '$_id', value: '$count' } },
              ],
            },
          },
        ]),
        Learner.distinct('intakeAcademicYear', {
          ...filter,
          ...(query.$and ? { $and: query.$and } : {}),
          ...(status ? { status } : {}),
          ...(academicStatus === 'CurrentEnrolled'
            ? { academicStatus: { $in: ['Active', 'Graduating'] } }
            : academicStatus
              ? { academicStatus }
              : {}),
          ...(year ? { year } : {}),
          ...(program ? { program } : {}),
        }),
        Learner.distinct('program', filter),
        Learner.distinct('institution', filter),
      ]);

      const summary = summaryCounts[0] || { year1: 0, year2: 0, year3: 0, graduated: 0 };
      const availableIntakeYears = [...new Set(intakeYearValues.map(intakeKey))].sort((a, b) => b.localeCompare(a));
      if (req.query.intakeAcademicYear === '__missing_intake__' && !availableIntakeYears.includes('__missing_intake__')) availableIntakeYears.push('__missing_intake__');
      const programOptions = programValues.filter(Boolean).sort((a, b) => a.localeCompare(b));
      const institutionOptions = institutionValues.filter(Boolean).sort((a, b) => a.localeCompare(b));
      const analytics = analyticsResults[0] || { gender: [], welStatus: [], programs: [], institutions: [] };

      return res.json({
        items,
        total,
        page,
        pageSize,
        totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
        summary,
        analytics,
        availableIntakeYears,
        programOptions,
        institutionOptions,
      });
    }

    res.json(items);
  } catch (error) {
    res.status(500).json({ message: 'Server Error' });
  }
});

router.get('/learners/options', async (req, res) => {
  try {
    let filter;
    if (req.query.purpose === 'assessment' && req.user.role === 'IndustryPartner') {
      const placementFilter = { partner: getPartnerId(req.user), status: 'Active' };
      if (getPartnerPortalRole(req.user) === 'Supervisor') placementFilter.partnerSupervisor = req.user._id;
      filter = { _id: { $in: await Placement.find(placementFilter).distinct('learner') } };
    } else {
      filter = req.query.purpose === 'monitoring'
        ? await getMonitoringFilter(req.user, true)
        : await getFilter(req.user);
    }
    const query = { $and: [filter] };
    if (req.query.purpose === 'monitoring') {
      const activePlacementScope = { $and: [await getPlacementScope(req.user), { status: 'Active', archivedAt: null }] };
      query.$and.push({ _id: { $in: await Placement.find(activePlacementScope).distinct('learner') } });
    }
    const { status, academicStatus, year, program, search, institution, limit: requestedLimit } = req.query;

    if (status) query.status = status;
    if (academicStatus === 'CurrentEnrolled') query.academicStatus = { $in: ['Active', 'Graduating'] };
    else if (academicStatus) query.academicStatus = academicStatus;
    if (year) query.year = year;
    if (program) query.program = program;
    if (institution && (isHQRole(req.user.role) || req.user.role === 'RegionalAdmin')) {
      query.institution = institution;
    }
    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escapedSearch) {
        const searchRegex = new RegExp(escapedSearch, 'i');
        query.$or = [
          { firstName: searchRegex },
          { lastName: searchRegex },
          { middleName: searchRegex },
          { trackingId: searchRegex },
          { indexNumber: searchRegex },
          { program: searchRegex },
        ];
      }
    }

    const parsedLimit = Number.parseInt(String(requestedLimit || ''), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 1000)
      : 500;

    const learners = await Learner.find(query)
      .select('firstName lastName middleName trackingId institution region program year status academicStatus')
      .sort({ lastName: 1, firstName: 1, middleName: 1, trackingId: 1 })
      .limit(limit)
      .lean();

    const monitoringPlacements = req.query.purpose === 'monitoring' && learners.length
      ? await Placement.find({ $and: [await getPlacementScope(req.user), { learner: { $in: learners.map(learner => learner._id) }, status: 'Active', archivedAt: null }] })
        .select('learner coordinates worksiteMode companyName location partner').populate('partner', 'coordinates approximateLocation').lean()
      : [];
    const monitoringLocations = new Map(monitoringPlacements.map(placement => [String(placement.learner), {
      placementId: placement._id,
      coordinates: hasCoordinates(placement.coordinates) ? placement.coordinates : registeredCoordinates(placement.partner),
      worksiteMode: placement.worksiteMode, companyName: placement.companyName, location: placement.location,
    }]));
    res.json(learners.map((learner) => ({
      ...learner,
      name: buildLearnerDisplayName(learner),
      ...(req.query.purpose === 'monitoring' ? { monitoringLocation: monitoringLocations.get(String(learner._id)) || null } : {}),
    })));
  } catch (error) {
    res.status(500).json({ message: 'Server Error' });
  }
});

router.get('/learners/placement-options', async (req, res) => {
  try {
    const filter = await getFilter(req.user);
    const query = {
      ...filter,
      academicStatus: { $in: ['Active', 'Graduating'] },
      status: { $ne: 'Dropped' },
    };
    const { search, limit: requestedLimit } = req.query;

    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escapedSearch) {
        const searchRegex = new RegExp(escapedSearch, 'i');
        query.$or = [
          { name: searchRegex },
          { trackingId: searchRegex },
          { indexNumber: searchRegex },
          { program: searchRegex },
        ];
      }
    }

    const parsedLimit = Number.parseInt(String(requestedLimit || ''), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 1000)
      : 500;

    const learners = await Learner.find(query)
      .select('firstName lastName name trackingId phone program year academicStatus status institution region')
      .sort({ program: 1, name: 1 })
      .limit(limit)
      .lean();

    const learnerIds = learners.map((learner) => learner._id);
    const learnerInstitutions = [...new Set(learners.map((learner) => learner.institution).filter(Boolean))];
    const welWindowsByInstitution = new Map();

    await Promise.all(learnerInstitutions.map(async (institutionName) => {
      welWindowsByInstitution.set(
        institutionName,
        await getInstitutionWELWindows({ institutionName })
      );
    }));

    let activePlacementLearnerIds = new Set();
    if (learnerIds.length > 0) {
      const activePlacements = await Placement.find({
        learner: { $in: learnerIds },
        status: 'Active',
      }).select('learner').lean();

      activePlacementLearnerIds = new Set(activePlacements.map((placement) => placement.learner.toString()));
    }

    const items = learners
      .map((learner) => {
        const placementEligibility = buildPlacementEligibility({
          learner,
          hasActivePlacement: activePlacementLearnerIds.has(learner._id.toString()),
          welWindows: welWindowsByInstitution.get(learner.institution) || [],
        });

        return {
          ...learner,
          readiness: buildLearnerReadiness(learner),
          placementEligibility,
          hasActivePlacement: activePlacementLearnerIds.has(learner._id.toString()),
        };
      })
      .filter((learner) => learner.placementEligibility?.isEligible
        || (req.user.role === 'Admin' && learner.placementEligibility?.windowOverrideAllowed));

    res.json(items);
  } catch (error) {
    res.status(500).json({ message: 'Server Error' });
  }
});

router.post('/learners', userAssignmentMutation(async (req, res) => {
  try {
    if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Oversight portal access is read-only for learners.' });
    }
    const inst = await Institution.findOne({ name: req.user.institution });
    const region = inst ? inst.region : 'Unknown';
    const academicYear = req.body.intakeAcademicYear || await resolveCurrentAcademicYear();

    if (req.body.owner && !(await User.exists({ _id: req.body.owner, institution: req.user.institution, status: 'Active', role: { $in: ['Admin', 'Manager', 'Staff'] } }))) {
      return res.status(400).json({ message: 'Selected owner must be active and belong to this institution.' });
    }

    const newLearner = new Learner({
      ...req.body,
      idmsLearnerId: '',
      idmsProgrammeId: '',
      idmsAcademicStatus: '',
      recordSource: 'Manual',
      idmsUpdatedAt: undefined,
      lastIdmsSyncAt: undefined,
      idmsSyncStatus: undefined,
      dateOfBirth: req.body.dateOfBirth || null,
      intakeAcademicYear: academicYear,
      academicStatus: req.body.status === 'Dropped' ? 'Dropped' : (req.body.academicStatus || 'Active'),
      institution: req.user.institution,
      region: region,
      progressionHistory: [{
        academicYear,
        action: 'Intake',
        fromYear: '',
        toYear: req.body.year,
        note: 'Learner registered into institution intake',
        changedBy: req.user._id,
      }],
    });
    await newLearner.save();
    await logAuditEvent({
      req,
      action: 'CREATE',
      entityType: 'Learner',
      entityId: newLearner._id,
      summary: `Created learner ${newLearner.name}`,
      after: newLearner,
    });
    res.status(201).json(newLearner);
  } catch (error) {
    res.status(500).json({ message: 'Error creating learner' });
  }
}));

// Bulk CSV upload
router.post('/learners/bulk', userAssignmentMutation(async (req, res) => {
  try {
    if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Oversight portal access is read-only for learners.' });
    }
    const { learners } = req.body;
    if (!Array.isArray(learners) || learners.length === 0) {
      return res.status(400).json({ message: 'No learner data provided' });
    }

    const inst = await Institution.findOne({ name: req.user.institution });
    const region = inst ? inst.region : 'Unknown';
    const academicYear = await resolveCurrentAcademicYear();

    const results = { created: 0, errors: [] };

    for (let i = 0; i < learners.length; i++) {
      try {
        const row = learners[i];
        const learner = new Learner({
          lastName: row.lastName || row['Last Name'] || '',
          firstName: row.firstName || row['First Name'] || '',
          middleName: row.middleName || row['Middle Name'] || '',
          gender: row.gender || row['Gender'] || '',
          dateOfBirth: row.dateOfBirth || row['Date of Birth'] || null,
          phone: row.phone || row['Phone'] || '',
          guardianContact: row.guardianContact || row['Guardian Contact'] || '',
          indexNumber: row.indexNumber || row['Index Number'] || '',
          program: row.program || row['Program'] || '',
          year: row.year || row['Year'] || '',
          intakeAcademicYear: row.intakeAcademicYear || row['Intake Academic Year'] || academicYear,
          institution: req.user.institution,
          region: region,
          recordSource: 'CSV',
          status: 'Pending',
          academicStatus: 'Active',
          progressionHistory: [{
            academicYear: row.intakeAcademicYear || row['Intake Academic Year'] || academicYear,
            action: 'Intake',
            fromYear: '',
            toYear: row.year || row['Year'] || '',
            note: 'Learner imported through bulk intake',
            changedBy: req.user._id,
          }],
        });
        await learner.save();
        results.created++;
      } catch (err) {
        results.errors.push({ row: i + 1, message: err.message });
      }
    }

    await logAuditEvent({
      req,
      action: 'CREATE',
      entityType: 'LearnerBulkImport',
      entityId: `${req.user._id}-${Date.now()}`,
      summary: `Bulk imported ${results.created} learners`,
      metadata: results,
    });
    res.status(201).json(results);
  } catch (error) {
    console.error('Bulk upload error:', error);
    res.status(500).json({ message: 'Bulk upload failed' });
  }
}));

router.get('/learners/:id', async (req, res) => {
  try {
    const filter = await getFilter(req.user);
    const learner = await Learner.findOne({ _id: req.params.id, ...filter }).populate('placement');

    if (!learner) {
      return res.status(404).json({ message: 'Learner not found or unauthorized' });
    }

    const documents = await Document.find({ learner: learner._id }).select('category');
    const hasActivePlacement = await Placement.exists({ learner: learner._id, status: 'Active' });
    const welWindows = await getInstitutionWELWindows({ institutionName: learner.institution });
    res.json({
      ...learner.toObject(),
      readiness: buildLearnerReadiness(learner, documents),
      placementEligibility: buildPlacementEligibility({
        learner,
        hasActivePlacement: Boolean(hasActivePlacement),
        welWindows,
      }),
      age: calculateAgeYears(learner.dateOfBirth),
      isUnder18: isLearnerUnder18(learner),
    });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching learner' });
  }
});

router.put('/learners/:id', userAssignmentMutation(async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for learners.' });
        }
        const filter = await getFilter(req.user);
        const existingLearner = await Learner.findOne({ _id: req.params.id, ...filter });
        if (!existingLearner) {
            return res.status(404).json({ message: 'Learner not found' });
        }

        const payload = { ...req.body };
        if (payload.owner && !(await User.exists({ _id: payload.owner, institution: existingLearner.institution, status: 'Active', role: { $in: ['Admin', 'Manager', 'Staff'] } }))) {
            return res.status(400).json({ message: 'Selected owner must be active and belong to this institution.' });
        }
        ['idmsLearnerId', 'idmsProgrammeId', 'idmsAcademicStatus', 'recordSource', 'idmsUpdatedAt', 'lastIdmsSyncAt', 'idmsSyncStatus', 'progressionHistory']
            .forEach((field) => delete payload[field]);
        if (payload.dateOfBirth === '') {
            payload.dateOfBirth = null;
        }
        if (payload.status === 'Dropped') {
            payload.academicStatus = 'Dropped';
        }
        if (payload.academicStatus === 'Dropped') {
            payload.status = 'Dropped';
        }
        if (payload.academicStatus === 'Graduated' && !payload.graduationAcademicYear) {
            payload.graduationAcademicYear = await resolveCurrentAcademicYear();
            payload.graduatedAt = payload.graduatedAt || new Date();
        }

        const yearChanged = payload.year && payload.year !== existingLearner.year;
        const statusChanged = payload.academicStatus && payload.academicStatus !== existingLearner.academicStatus;
        const programChanged = payload.program && payload.program !== existingLearner.program;
        const progressionEntry = yearChanged || statusChanged || programChanged ? {
            academicYear: await resolveCurrentAcademicYear(),
            action: yearChanged ? 'Promoted' : payload.academicStatus === 'Graduated' ? 'Graduated' : payload.academicStatus === 'Dropped' ? 'Dropped' : 'StatusAdjusted',
            fromYear: existingLearner.year,
            toYear: payload.year || existingLearner.year,
            fromAcademicStatus: existingLearner.academicStatus,
            fromProgram: existingLearner.program,
            note: 'Updated from learner registry',
            changedBy: req.user._id,
            changedAt: new Date(),
        } : null;
        const update = progressionEntry ? { $set: payload, $push: { progressionHistory: progressionEntry } } : payload;
        const updatedLearner = await Learner.findOneAndUpdate({ _id: req.params.id, ...filter }, update, { returnDocument: 'after' });
        if (updatedLearner && existingLearner) {
            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'Learner',
                entityId: updatedLearner._id,
                summary: `Updated learner ${updatedLearner.name}`,
                before: existingLearner,
                after: updatedLearner,
            });
        }
        res.json(updatedLearner);
    } catch (error) {
        res.status(500).json({ message: 'Error updating learner' });
    }
}));

router.post('/learners/promote-year', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for learner progression.' });
        }
        const filter = await getFilter(req.user);
        const { fromYear, learnerIds } = req.body;
        const toYear = nextStudyYear(fromYear);

        if (!toYear) {
            return res.status(400).json({ message: 'Only Year 1 and Year 2 learners can be promoted.' });
        }

        const academicYear = await resolveCurrentAcademicYear();
        const query = {
            ...filter,
            year: fromYear,
            academicStatus: { $in: ['Active', 'Graduating'] },
        };
        if (Array.isArray(learnerIds) && learnerIds.length) {
            query._id = { $in: learnerIds };
        }

        const learners = await Learner.find(query);
        if (!learners.length) {
            return res.status(404).json({ message: `No eligible ${fromYear} learners found for promotion.` });
        }

        for (const learner of learners) {
            const fromAcademicStatus = learner.academicStatus;
            learner.year = toYear;
            learner.academicStatus = 'Active';
            learner.progressionHistory.push({
                academicYear,
                action: 'Promoted',
                fromYear,
                toYear,
                fromAcademicStatus,
                note: `Promoted from ${fromYear} to ${toYear}`,
                changedBy: req.user._id,
            });
            await learner.save();
        }

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'LearnerBulkProgression',
            entityId: `${req.user._id}-${Date.now()}`,
            summary: `Promoted ${learners.length} learner(s) from ${fromYear} to ${toYear}`,
            metadata: { learnerIds: learners.map((learner) => learner._id), fromYear, toYear, academicYear },
        });

        res.json({ promoted: learners.length, fromYear, toYear, academicYear });
    } catch (error) {
        console.error('Error promoting learners:', error);
        res.status(500).json({ message: 'Error promoting learners' });
    }
});

router.post('/learners/graduate', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for learner progression.' });
        }
        const filter = await getFilter(req.user);
        const { learnerIds } = req.body;
        const academicYear = await resolveCurrentAcademicYear();
        const query = {
            ...filter,
            year: 'Year 3',
            academicStatus: { $ne: 'Graduated' },
        };
        if (Array.isArray(learnerIds) && learnerIds.length) {
            query._id = { $in: learnerIds };
        }

        const learners = await Learner.find(query);
        if (!learners.length) {
            return res.status(404).json({ message: 'No eligible Year 3 learners found for graduation.' });
        }

        for (const learner of learners) {
            const fromAcademicStatus = learner.academicStatus;
            learner.academicStatus = 'Graduated';
            learner.graduationAcademicYear = academicYear;
            learner.graduatedAt = new Date();
            learner.progressionHistory.push({
                academicYear,
                action: 'Graduated',
                fromYear: learner.year,
                toYear: learner.year,
                fromAcademicStatus,
                note: 'Marked as graduated after completing final year',
                changedBy: req.user._id,
            });
            await learner.save();
        }

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'LearnerGraduation',
            entityId: `${req.user._id}-${Date.now()}`,
            summary: `Graduated ${learners.length} Year 3 learner(s)`,
            metadata: { learnerIds: learners.map((learner) => learner._id), academicYear },
        });

        res.json({ graduated: learners.length, academicYear });
    } catch (error) {
        console.error('Error graduating learners:', error);
        res.status(500).json({ message: 'Error graduating learners' });
    }
});

router.put('/learners/:id/owner', userAssignmentMutation(async (req, res) => {
    try {
        if (!canManageOperationalOwnership(req.user)) {
            return res.status(403).json({ message: 'You do not have permission to assign learner owners' });
        }

        const filter = await getFilter(req.user);
        const learner = await Learner.findOne({ _id: req.params.id, ...filter });
        if (!learner) {
            return res.status(404).json({ message: 'Learner not found or unauthorized' });
        }

        const { ownerId } = req.body;
        let owner = null;
        if (ownerId) {
            owner = await User.findOne({ _id: ownerId, institution: learner.institution, status: 'Active', role: { $in: ['Admin', 'Manager', 'Staff'] } }).select('_id name role institution');
            if (!owner) {
                return res.status(400).json({ message: 'Selected owner is invalid for this learner' });
            }
        }

        const before = learner.toObject();
        learner.owner = owner?._id || undefined;
        await learner.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'Learner',
            entityId: learner._id,
            summary: `Updated operational owner for learner ${learner.name}`,
            before,
            after: learner,
            changedFields: ['owner'],
        });

        const populatedLearner = await Learner.findById(learner._id)
            .populate('owner', 'name role institution');

        res.json(populatedLearner);
    } catch (error) {
        console.error('Error updating learner owner:', error);
        res.status(500).json({ message: 'Error updating learner owner' });
    }
}));

router.post('/learners/bulk-delete', userAssignmentMutation(async (req, res, assertLease) => {
    if (req.user.role !== 'SuperAdmin' && (!['Admin', 'Manager', 'Staff'].includes(req.user.role) || !req.user.institution)) {
        return res.status(403).json({ message: 'Only SuperAdmins and institution teams can bulk delete learners.' });
    }
    const error = validateBulkLearnerIds(req.body?.learnerIds);
    if (error) return res.status(400).json({ message: error });
    res.json(await bulkDeleteLearners(req, assertLease));
}));

router.delete('/learners/:id', userAssignmentMutation(async (req, res, assertLease) => {
    if (!['Admin', 'Manager', 'Staff'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Only institution teams can delete learners in their registry.' });
    const error = validateBulkLearnerIds([req.params.id]);
    if (error) return res.status(400).json({ message: 'Invalid learner ID.' });
    const result = await bulkDeleteLearners(req, assertLease, { bulk: false, learnerIds: [req.params.id] });
    if (!result.deletedCount) return res.status(result.skipped[0]?.name ? 409 : 404).json({ message: result.skipped[0]?.reason || 'Learner not found.' });
    res.json({ message: 'Learner deleted' });
}));

// ==================== LEARNER PROFILE ====================

router.get('/learners/:id/profile', async (req, res) => {
  try {
    const filter = await getFilter(req.user);

    // 1. Fetch Learner
    const learner = await Learner.findOne({ _id: req.params.id, ...filter })
      .populate('placement')
      .populate('owner', 'name role institution');
    if (!learner) {
      return res.status(404).json({ message: 'Learner not found or unauthorized' });
    }

    // 2. Fetch Related Records
    const placements = await Placement.find({ learner: req.params.id, ...filter })
      .populate('partner', 'name')
      .populate('owner', 'name role institution')
      .sort({ startDate: -1 });
    const documents = await Document.find({ learner: req.params.id }).sort({ createdAt: -1 });
    const visits = await MonitoringVisit.find({ learner: req.params.id, ...filter }).sort({ visitDate: -1 });
    const learnerYearGroup = normalizeStudyYear(learner.year);
    const reports = await SemesterReport.find({
      institution: learner.institution,
      $or: [{ yearGroup: learnerYearGroup }, { yearGroup: 'All' }, { yearGroup: { $exists: false } }],
    }).sort({ createdAt: -1 });
    const assessments = await CompetencyAssessment.find({ learner: req.params.id, ...filter }).sort({ assessmentDate: -1 });
    const evaluations = await EmployerEvaluation.find({ learner: req.params.id }).populate('partner', 'name').sort({ evaluationDate: -1 });
    const linkedGuardians = await User.find({ role: 'Guardian', linkedLearners: learner._id })
      .select('name email phone status')
      .sort({ name: 1 })
      .lean();
    const placementAgreements = await PlacementAgreement.find({ learner: learner._id }).lean();
    const consentRecords = await GuardianConsent.find({ learner: learner._id })
      .populate('signedDocument', 'url fileName fileType')
      .populate('reviewedBy', 'name')
      .sort({ signedAt: -1, createdAt: -1 })
      .lean();
    const supportScope = await getSupportTicketScope(req.user);
    const learnerSupportTickets = await SupportTicket.find({
      ...supportScope,
      $or: [
        { learner: learner._id },
        { placement: { $in: placements.map((placement) => placement._id) } },
      ],
    })
      .select('_id subject ticketType incidentType placement learner createdAt updatedAt')
      .lean();
    const evidenceDocuments = await Document.find({
      $or: [
        { learner: learner._id },
        { placement: { $in: placements.map((placement) => placement._id) } },
        { supportTicket: { $in: learnerSupportTickets.map((ticket) => ticket._id) } },
        { employerEvaluation: { $in: evaluations.map((evaluation) => evaluation._id) } },
      ],
    })
      .populate('uploadedBy', 'name')
      .sort({ createdAt: -1 })
      .lean();
    const activePlacement = placements.find((placement) => placement.status === 'Active') || placements[0] || null;
    const activeConsentRecord = activePlacement
      ? consentRecords.find((record) => record.placement?.toString() === activePlacement._id.toString()) || null
      : consentRecords[0] || null;
    let activePlacementManagement = null;

    if (activePlacement) {
      try {
        const systemSettings = await getOrCreateSystemSettings();
        const attendanceLogs = await AttendanceLog.find({ learner: req.params.id, placement: activePlacement._id }).sort({ periodEnd: -1 });
        const linkedSupportTickets = await SupportTicket.find({
          ...supportScope,
          $or: [
            { learner: learner._id },
            { placement: activePlacement._id },
          ],
          status: { $in: ['Open', 'InProgress'] },
        })
          .populate('requester', 'name email role institution')
          .populate('assignedTo', 'name email role institution')
          .populate('escalatedTo', 'name email role institution')
          .sort({ updatedAt: -1 });

        activePlacementManagement = calculatePlacementManagementSummary({
          placement: activePlacement,
          attendanceLogs,
          visits,
          assessments,
          evaluations,
          supportTickets: linkedSupportTickets,
          cadenceSettings: systemSettings,
        });
      } catch (managementError) {
        console.error('Error building active placement management summary:', managementError);
      }
    }

    const placementsById = new Map(placements.map((placement) => [placement._id.toString(), placement]));
    const agreementsByPlacementId = new Map(
      placementAgreements.map((agreement) => [agreement.placement.toString(), agreement])
    );
    const supportTicketsById = new Map(learnerSupportTickets.map((ticket) => [ticket._id.toString(), ticket]));
    const evaluationsById = new Map(evaluations.map((evaluation) => [evaluation._id.toString(), evaluation]));
    const evidenceTimeline = evidenceDocuments.map((document) => {
      const placement = document.placement ? placementsById.get(document.placement.toString()) : null;
      const supportTicket = document.supportTicket ? supportTicketsById.get(document.supportTicket.toString()) : null;
      const evaluation = document.employerEvaluation ? evaluationsById.get(document.employerEvaluation.toString()) : null;

      let sourceType = 'Learner Document';
      let sourceLabel = document.category;
      if (supportTicket) {
        sourceType = supportTicket.ticketType === 'Incident' ? 'Incident Evidence' : 'Support Evidence';
        sourceLabel = supportTicket.subject;
      } else if (evaluation) {
        sourceType = 'Evaluation Evidence';
        sourceLabel = evaluation.partner?.name ? `Employer evaluation · ${evaluation.partner.name}` : 'Employer evaluation';
      } else if (placement) {
        sourceType = 'Placement Document';
        sourceLabel = placement.companyName;
      }

      return {
        ...document,
        sourceType,
        sourceLabel,
        placementId: placement?._id || null,
        supportTicketId: supportTicket?._id || null,
        employerEvaluationId: evaluation?._id || null,
      };
    });
    const welWindows = await getInstitutionWELWindows({ institutionName: learner.institution });

    // 3. Aggregate and Return
    res.json({
      learner,
      readiness: buildLearnerReadiness(learner, documents),
      placementEligibility: buildPlacementEligibility({
        learner,
        hasActivePlacement: placements.some((placement) => placement.status === 'Active'),
        welWindows,
      }),
      placements: placements.map((placement) => ({
        ...placement.toObject(),
        operationalReadiness: buildPlacementOperationalReadiness(placement),
        agreementSummary: buildPlacementAgreementSummary({
          placement,
          learner,
          agreement: agreementsByPlacementId.get(placement._id.toString()) || null,
        }),
      })),
      placementHistory: buildPlacementHistory(placements),
      visits,
      semesterReports: reports,
      assessments,
      evaluations,
      linkedGuardians,
      guardianConsent: buildGuardianConsentSummary({
        learner,
        placement: activePlacement,
        consentRecord: activeConsentRecord,
      }),
      activePlacementManagement,
      evidenceTimeline,
    });
  } catch (error) {
    console.error("Error fetching learner profile:", error);
    res.status(500).json({ message: 'Server Error while fetching profile', detail: error.toString() });
  }
});

// ==================== GUARDIAN PORTAL ====================

router.post('/guardian-portal/consent-forms', requireRole('Guardian'), async (req, res) => {
  try {
    const learnerIds = await getGuardianLearnerIds(req.user);
    const {
      learnerId,
      learnerDeclaration,
      guardianFullName,
      contactNumber,
      relationshipToLearner,
      signatureName,
      submissionMethod,
      signedDocumentId,
    } = req.body;

    const isUploadedSubmission = submissionMethod === 'Uploaded';
    if (!learnerId || !guardianFullName || !contactNumber || !relationshipToLearner || (!isUploadedSubmission && !signatureName)) {
      return res.status(400).json({ message: 'Learner, guardian identity, relationship, contact number, and signature are required' });
    }

    const learner = await Learner.findById(learnerId).lean();
    if (!learner || !learnerIds.includes(learner._id.toString())) {
      return res.status(404).json({ message: 'Learner not found or not linked to your account' });
    }
    const learnerName = buildLearnerDisplayName(learner);

    if (!learner.dateOfBirth) {
      return res.status(400).json({ message: 'This learner has no date of birth on record, so under-18 consent cannot be processed yet' });
    }

    if (!isLearnerUnder18(learner)) {
      return res.status(400).json({ message: 'This learner is not under 18 and does not require parent or guardian consent' });
    }

    const placements = await Placement.find({ learner: learner._id })
      .sort({ startDate: -1, createdAt: -1 })
      .lean();
    const placement = placements.find((entry) => entry.status === 'Active') || placements[0] || null;

    if (!placement) {
      return res.status(400).json({ message: 'A placement must exist before consent can be signed' });
    }

    const normalizedDeclaration = {
      understandsProgram: Boolean(learnerDeclaration?.understandsProgram),
      followRules: Boolean(learnerDeclaration?.followRules),
      respectfulResponsible: Boolean(learnerDeclaration?.respectfulResponsible),
      reportProblems: Boolean(learnerDeclaration?.reportProblems),
    };

    if (!isUploadedSubmission && !Object.values(normalizedDeclaration).every(Boolean)) {
      return res.status(400).json({ message: 'All learner declaration acknowledgements must be confirmed before signing' });
    }

    let signedDocument = null;
    if (isUploadedSubmission) {
      if (!signedDocumentId) {
        return res.status(400).json({ message: 'Upload the signed consent form before submitting it' });
      }
      signedDocument = await Document.findOne({
        _id: signedDocumentId,
        uploadedBy: req.user._id,
        learner: learner._id,
        placement: placement._id,
        category: 'Guardian Consent Form',
      });
      if (!signedDocument) {
        return res.status(400).json({ message: 'The uploaded consent form could not be verified for this learner and placement' });
      }
      const allowedSignedFormTypes = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
      if (!allowedSignedFormTypes.includes(signedDocument.fileType)) {
        return res.status(400).json({ message: 'Signed consent forms must be PDF, JPG, PNG, or WebP files' });
      }
    }

    const consentPayload = {
      learner: learner._id,
      placement: placement._id,
      institution: learner.institution,
      academicYear: placement.academicYear || resolveAcademicYearFromDate(placement.startDate),
      learnerSnapshot: {
        fullName: learnerName,
        dateOfBirth: learner.dateOfBirth,
        program: learner.program || '',
      },
      placementSnapshot: {
        industryName: placement.companyName,
        startDate: placement.startDate || null,
        endDate: placement.endDate || null,
      },
      learnerDeclaration: normalizedDeclaration,
      guardianDetails: {
        fullName: guardianFullName.trim(),
        contactNumber: contactNumber.trim(),
        relationshipToLearner: relationshipToLearner.trim(),
        signatureName: (signatureName || guardianFullName).trim(),
      },
      submissionMethod: isUploadedSubmission ? 'Uploaded' : 'Electronic',
      signedDocument: signedDocument?._id || null,
      reviewStatus: isUploadedSubmission ? 'PendingReview' : 'Accepted',
      reviewedBy: isUploadedSubmission ? null : req.user._id,
      reviewedAt: isUploadedSubmission ? null : new Date(),
      reviewComment: '',
      signedAt: new Date(),
      signedByUser: req.user._id,
    };

    const existing = await GuardianConsent.findOne({ learner: learner._id, placement: placement._id });
    let consentRecord;
    if (existing) {
      const before = existing.toObject();
      Object.assign(existing, consentPayload);
      await existing.save();
      consentRecord = existing;
      await logAuditEvent({
        req,
        action: 'UPDATE',
        entityType: 'GuardianConsent',
        entityId: consentRecord._id,
        summary: `Updated guardian consent for ${learnerName}`,
        before,
        after: consentRecord,
      });
    } else {
      consentRecord = await GuardianConsent.create(consentPayload);
      await logAuditEvent({
        req,
        action: 'CREATE',
        entityType: 'GuardianConsent',
        entityId: consentRecord._id,
        summary: `Signed guardian consent for ${learnerName}`,
        after: consentRecord,
      });
    }

    await notifyUsers({
      institution: learner.institution,
      roles: ['Admin', 'Manager', 'Staff'],
      sender: req.user._id,
      type: 'report',
      title: isUploadedSubmission ? 'Guardian Consent Awaiting Review' : 'Guardian Consent Signed',
      message: `${req.user.name} ${isUploadedSubmission ? 'uploaded a signed' : 'signed the'} under-18 WEL consent form for ${learnerName}.`,
      link: `/learners/${learner._id}`,
    });

    res.status(existing ? 200 : 201).json(consentRecord);
  } catch (error) {
    console.error('Error signing guardian consent form:', error);
    res.status(500).json({ message: 'Error signing guardian consent form' });
  }
});

router.put('/guardian-consents/:id/review', requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const decision = req.body?.decision;
    const comment = String(req.body?.comment || '').trim();
    if (!['Accepted', 'Rejected'].includes(decision)) {
      return res.status(400).json({ message: 'Choose Accepted or Rejected' });
    }
    if (decision === 'Rejected' && !comment) {
      return res.status(400).json({ message: 'Explain what the guardian must correct before rejecting the form' });
    }

    const consent = await GuardianConsent.findById(req.params.id).populate('signedDocument', 'url fileName fileType');
    if (!consent || consent.institution !== req.user.institution) {
      return res.status(404).json({ message: 'Consent form not found or outside your institution' });
    }
    if (consent.submissionMethod !== 'Uploaded' || !consent.signedDocument) {
      return res.status(400).json({ message: 'Only uploaded signed forms require institution review' });
    }

    const before = consent.toObject();
    consent.reviewStatus = decision;
    consent.reviewedBy = req.user._id;
    consent.reviewedAt = new Date();
    consent.reviewComment = comment;
    await consent.save();

    const learner = await Learner.findById(consent.learner).select('name');
    const guardians = await User.find({ role: 'Guardian', linkedLearners: consent.learner, status: 'Active' }).select('_id');
    await notifyUsers({
      recipientIds: guardians.map((guardian) => guardian._id),
      sender: req.user._id,
      type: 'report',
      title: decision === 'Accepted' ? 'Consent Form Accepted' : 'Consent Form Needs Correction',
      message: decision === 'Accepted'
        ? `The institution accepted the signed consent form for ${learner?.name || 'your learner'}.`
        : `The signed consent form for ${learner?.name || 'your learner'} needs correction: ${comment}`,
      link: '/guardian-dashboard',
    });

    await logAuditEvent({
      req,
      action: 'STATUS_CHANGE',
      entityType: 'GuardianConsent',
      entityId: consent._id,
      summary: `${decision} uploaded guardian consent for ${learner?.name || consent.learner}`,
      before,
      after: consent,
      changedFields: ['reviewStatus', 'reviewedBy', 'reviewedAt', 'reviewComment'],
    });

    res.json(consent);
  } catch (error) {
    console.error('Error reviewing guardian consent:', error);
    res.status(500).json({ message: 'Error reviewing guardian consent form' });
  }
});

router.get('/guardian-portal/dashboard', requireRole('Guardian'), async (req, res) => {
  try {
    const learnerIds = await getGuardianLearnerIds(req.user);

    const [learners, placements, attendanceLogs, visits, assessments, evaluations, consentForms, notifications, tickets] = await Promise.all([
      Learner.find({ _id: { $in: learnerIds } })
        .select('firstName lastName middleName trackingId institution program year academicStatus status guardianContact dateOfBirth')
        .sort({ lastName: 1, firstName: 1 })
        .lean(),
      Placement.find({ learner: { $in: learnerIds } })
        .populate('partner', 'name')
        .sort({ startDate: -1, createdAt: -1 })
        .lean(),
      AttendanceLog.find({ learner: { $in: learnerIds } })
        .populate('placement', 'companyName')
        .sort({ periodEnd: -1, createdAt: -1 })
        .lean(),
      MonitoringVisit.find({ learner: { $in: learnerIds } })
        .sort({ visitDate: -1 })
        .lean(),
      CompetencyAssessment.find({ learner: { $in: learnerIds } })
        .sort({ assessmentDate: -1 })
        .lean(),
      EmployerEvaluation.find({ learner: { $in: learnerIds } })
        .populate('partner', 'name')
        .sort({ evaluationDate: -1 })
        .lean(),
      GuardianConsent.find({ learner: { $in: learnerIds } })
        .populate('signedDocument', 'url fileName fileType')
        .populate('reviewedBy', 'name')
        .sort({ signedAt: -1, createdAt: -1 })
        .lean(),
      Notification.find({ recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      SupportTicket.find({ requester: req.user._id })
        .populate('learner', 'firstName middleName lastName trackingId')
        .populate('placement', 'companyName status')
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

    const placementsByLearner = new Map();
    placements.forEach((placement) => {
      const key = placement.learner?.toString();
      if (!key) return;
      const existing = placementsByLearner.get(key) || [];
      existing.push(placement);
      placementsByLearner.set(key, existing);
    });

    const attendanceByLearner = new Map();
    attendanceLogs.forEach((log) => {
      const key = log.learner?.toString();
      if (!key) return;
      const existing = attendanceByLearner.get(key) || [];
      existing.push(log);
      attendanceByLearner.set(key, existing);
    });

    const visitsByLearner = new Map();
    visits.forEach((visit) => {
      const key = visit.learner?.toString();
      if (!key) return;
      const existing = visitsByLearner.get(key) || [];
      existing.push(visit);
      visitsByLearner.set(key, existing);
    });

    const assessmentsByLearner = new Map();
    assessments.forEach((assessment) => {
      const key = assessment.learner?.toString();
      if (!key) return;
      const existing = assessmentsByLearner.get(key) || [];
      existing.push(assessment);
      assessmentsByLearner.set(key, existing);
    });

    const evaluationsByLearner = new Map();
    evaluations.forEach((evaluation) => {
      const key = evaluation.learner?.toString();
      if (!key) return;
      const existing = evaluationsByLearner.get(key) || [];
      existing.push(evaluation);
      evaluationsByLearner.set(key, existing);
    });

    const consentByLearner = new Map();
    consentForms.forEach((consent) => {
      const key = consent.learner?.toString();
      if (!key) return;
      const existing = consentByLearner.get(key) || [];
      existing.push(consent);
      consentByLearner.set(key, existing);
    });

    const learnerCards = learners.map((learner) => {
      const learnerName = [learner.firstName, learner.middleName, learner.lastName]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim() || learner.name || 'Unknown Learner';
      const learnerPlacements = placementsByLearner.get(learner._id.toString()) || [];
      const currentPlacement = learnerPlacements.find((placement) => placement.status === 'Active') || learnerPlacements[0] || null;
      const learnerConsentForms = consentByLearner.get(learner._id.toString()) || [];
      const currentConsent = currentPlacement
        ? learnerConsentForms.find((consent) => consent.placement?.toString() === currentPlacement._id.toString()) || null
        : learnerConsentForms[0] || null;
      const learnerAttendance = attendanceByLearner.get(learner._id.toString()) || [];
      const latestAttendance = learnerAttendance[0] || null;
      const learnerVisits = visitsByLearner.get(learner._id.toString()) || [];
      const latestVisit = learnerVisits[0] || null;
      const learnerAssessments = assessmentsByLearner.get(learner._id.toString()) || [];
      const latestAssessment = learnerAssessments[0] || null;
      const learnerEvaluations = evaluationsByLearner.get(learner._id.toString()) || [];
      const latestEvaluation = learnerEvaluations[0] || null;

      return {
        learner: {
          ...learner,
          name: learnerName,
        },
        age: calculateAgeYears(learner.dateOfBirth),
        requiresGuardianConsent: isLearnerUnder18(learner),
        consentForm: buildGuardianConsentSummary({
          learner,
          placement: currentPlacement,
          consentRecord: currentConsent,
        }),
        currentPlacement,
        placementHistory: buildPlacementHistory(learnerPlacements),
        attendanceSummary: {
          totalHours: learnerAttendance.reduce((sum, log) => sum + (log.hoursWorked || 0), 0),
          latestEntry: latestAttendance,
          pendingEntries: learnerAttendance.filter((log) => log.status === 'Pending').length,
          rejectedEntries: learnerAttendance.filter((log) => log.status === 'Rejected').length,
          signedOffEntries: learnerAttendance.filter((log) => log.status === 'SignedOff').length,
        },
        monitoringSummary: {
          latestVisit,
          totalVisits: learnerVisits.length,
        },
        assessmentSummary: {
          latestAssessment,
          totalAssessments: learnerAssessments.length,
        },
        employerEvaluationSummary: {
          latestEvaluation,
          totalEvaluations: learnerEvaluations.length,
        },
      };
    });

    res.json({
      user: {
        _id: req.user._id,
        name: req.user.name,
        email: req.user.email,
        phone: req.user.phone || '',
      },
      learners: learnerCards,
      notifications,
      tickets,
      unreadNotificationCount: await Notification.countDocuments({ recipient: req.user._id, visibleInApp: { $ne: false }, archivedAt: null, read: false }),
    });
  } catch (error) {
    console.error('Error fetching guardian portal dashboard:', error);
    res.status(500).json({ message: 'Error fetching guardian dashboard' });
  }
});

// ==================== LEARNER PROGRESS TRACKING ====================

// Progress milestone weights
const PROGRESS_MILESTONES = {
  REGISTERED: { weight: 10, key: 'registered', label: 'Registered' },
  PLACED: { weight: 15, key: 'placed', label: 'Placed' },
  FIRST_MONITORING_VISIT: { weight: 10, key: 'firstVisit', label: 'First Monitoring Visit' },
  FIRST_COMPETENCY_ASSESSMENT: { weight: 15, key: 'firstAssessment', label: 'Competency Assessment' },
  EMPLOYER_EVALUATION: { weight: 15, key: 'employerEval', label: 'Employer Evaluation' },
  MIDPOINT_CHECK: { weight: 10, key: 'midpoint', label: 'Midpoint Check' },
  FINAL_ASSESSMENT: { weight: 15, key: 'finalAssessment', label: 'Final Assessment' },
  COMPLETED: { weight: 10, key: 'completed', label: 'Completed' },
};

// Helper: Calculate progress for a single learner
export const calculateLearnerProgress = (learner, placements, visits, assessments, evaluations, semesterReports, settings) => {
  const progress = {
    overall: 0,
    completedMilestones: [],
    pendingMilestones: [],
    categoryBreakdown: {
      placement: 0,
      assessment: 0,
      monitoring: 0,
      documentation: 0,
    },
    atRisk: false,
    atRiskReasons: [],
    placementProgress: null,
  };

  let totalWeight = 0;
  let earnedWeight = 0;

  // Milestone 1: Registered (always completed if learner exists)
  progress.completedMilestones.push({
    ...PROGRESS_MILESTONES.REGISTERED,
    completedAt: learner.createdAt,
  });
  earnedWeight += PROGRESS_MILESTONES.REGISTERED.weight;
  totalWeight += PROGRESS_MILESTONES.REGISTERED.weight;

  // Milestone 2: Placed
  if (learner.status === 'Placed' || learner.status === 'Completed' || placements.length > 0) {
    const placement = placements[0];
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.PLACED,
      completedAt: placement?.startDate || learner.updatedAt,
      details: { companyName: placement?.companyName, sector: placement?.sector },
    });
    earnedWeight += PROGRESS_MILESTONES.PLACED.weight;
    progress.categoryBreakdown.placement = 100;
  } else {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.PLACED);
  }
  totalWeight += PROGRESS_MILESTONES.PLACED.weight;

  // Milestone 3: First Monitoring Visit
  if (visits.length > 0) {
    const firstVisit = visits.reduce((min, v) => v.visitDate < min.visitDate ? v : min, visits[0]);
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.FIRST_MONITORING_VISIT,
      completedAt: firstVisit.visitDate,
      details: { visitType: firstVisit.visitType, performanceRating: firstVisit.performanceRating },
    });
    earnedWeight += PROGRESS_MILESTONES.FIRST_MONITORING_VISIT.weight;
    progress.categoryBreakdown.monitoring = Math.min(100, (visits.length / 2) * 100); // Assume 2 visits expected
  } else if (learner.status === 'Placed' || learner.status === 'Completed') {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.FIRST_MONITORING_VISIT);
  }
  totalWeight += PROGRESS_MILESTONES.FIRST_MONITORING_VISIT.weight;

  // Milestone 4: First Competency Assessment
  if (assessments.length > 0) {
    const firstAssessment = assessments.reduce((min, a) => a.assessmentDate < min.assessmentDate ? a : min, assessments[0]);
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.FIRST_COMPETENCY_ASSESSMENT,
      completedAt: firstAssessment.assessmentDate,
      details: { overallScore: firstAssessment.overallScore, assessmentType: firstAssessment.assessmentType },
    });
    earnedWeight += PROGRESS_MILESTONES.FIRST_COMPETENCY_ASSESSMENT.weight;
    progress.categoryBreakdown.assessment = Math.min(100, (assessments.length / 2) * 100); // Assume 2 assessments expected
  } else if (learner.status === 'Placed' || learner.status === 'Completed') {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.FIRST_COMPETENCY_ASSESSMENT);
  }
  totalWeight += PROGRESS_MILESTONES.FIRST_COMPETENCY_ASSESSMENT.weight;

  // Milestone 5: Employer Evaluation
  if (evaluations.length > 0) {
    const firstEval = evaluations.reduce((min, e) => e.evaluationDate < min.evaluationDate ? e : min, evaluations[0]);
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.EMPLOYER_EVALUATION,
      completedAt: firstEval.evaluationDate,
      details: { overallScore: firstEval.overallScore, wouldHire: firstEval.wouldHire },
    });
    earnedWeight += PROGRESS_MILESTONES.EMPLOYER_EVALUATION.weight;
  } else if (learner.status === 'Placed' || learner.status === 'Completed') {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.EMPLOYER_EVALUATION);
  }
  totalWeight += PROGRESS_MILESTONES.EMPLOYER_EVALUATION.weight;

  // Milestone 6: Midpoint Check (based on placement duration)
  const currentPlacement = placements.find(p => p.status === 'Active');
  if (currentPlacement && currentPlacement.startDate) {
    const startDate = new Date(currentPlacement.startDate);
    const endDate = currentPlacement.endDate ? new Date(currentPlacement.endDate) : null;
    const today = new Date();
    const totalDuration = endDate ? endDate - startDate : 90 * 24 * 60 * 60 * 1000; // Default 90 days
    const elapsed = today - startDate;
    const progress_percent = Math.min(100, (elapsed / totalDuration) * 100);

    progress.placementProgress = {
      startDate: startDate,
      endDate: endDate,
      elapsedDays: Math.floor(elapsed / (1000 * 60 * 60 * 24)),
      totalDays: Math.floor(totalDuration / (1000 * 60 * 60 * 24)),
      remainingDays: Math.max(0, Math.floor((totalDuration - elapsed) / (1000 * 60 * 60 * 24))),
      percent: Math.round(progress_percent),
    };

    if (progress_percent >= 50) {
      progress.completedMilestones.push({
        ...PROGRESS_MILESTONES.MIDPOINT_CHECK,
        completedAt: new Date(startDate.getTime() + (totalDuration * 0.5)),
      });
      earnedWeight += PROGRESS_MILESTONES.MIDPOINT_CHECK.weight;
    } else {
      progress.pendingMilestones.push(PROGRESS_MILESTONES.MIDPOINT_CHECK);
    }
  }
  totalWeight += PROGRESS_MILESTONES.MIDPOINT_CHECK.weight;

  // Milestone 7: Final Assessment
  if (learner.status === 'Completed' && assessments.length > 1) {
    const finalAssessment = assessments.reduce((max, a) => a.assessmentDate > max.assessmentDate ? a : max, assessments[0]);
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.FINAL_ASSESSMENT,
      completedAt: finalAssessment.assessmentDate,
      details: { overallScore: finalAssessment.overallScore },
    });
    earnedWeight += PROGRESS_MILESTONES.FINAL_ASSESSMENT.weight;
  } else if (learner.status === 'Completed') {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.FINAL_ASSESSMENT);
  } else if (progress.placementProgress && progress.placementProgress.percent >= 80) {
    progress.pendingMilestones.push(PROGRESS_MILESTONES.FINAL_ASSESSMENT);
  }
  totalWeight += PROGRESS_MILESTONES.FINAL_ASSESSMENT.weight;

  // Milestone 8: Completed
  if (learner.status === 'Completed') {
    progress.completedMilestones.push({
      ...PROGRESS_MILESTONES.COMPLETED,
      completedAt: learner.updatedAt,
    });
    earnedWeight += PROGRESS_MILESTONES.COMPLETED.weight;
  }
  totalWeight += PROGRESS_MILESTONES.COMPLETED.weight;

  // Documentation progress (semester reports)
  progress.categoryBreakdown.documentation = semesterReports.length > 0 ? Math.min(100, semesterReports.length * 50) : 0;

  // Calculate overall progress percentage
  progress.overall = Math.round((earnedWeight / totalWeight) * 100);

  progress.atRiskReasons = learnerAttentionReasons(learner, placements, visits, assessments, evaluations, settings);
  progress.atRisk = progress.atRiskReasons.length > 0;

  return progress;
};

// GET /api/learners/:id/progress - Get progress for a single learner
router.get('/learners/:id/progress', async (req, res) => {
  try {
    const filter = await getFilter(req.user);

    // Fetch learner
    const learner = await Learner.findOne({ _id: req.params.id, ...filter });
    if (!learner) {
      return res.status(404).json({ message: 'Learner not found or unauthorized' });
    }

    // Fetch related records
    const placements = await Placement.find({ learner: req.params.id }).sort({ startDate: -1 });
    const visits = await MonitoringVisit.find({ learner: req.params.id }).sort({ visitDate: -1 });
    const assessments = await CompetencyAssessment.find({ learner: req.params.id }).sort({ assessmentDate: -1 });
    const evaluations = await EmployerEvaluation.find({ learner: req.params.id }).sort({ evaluationDate: -1 });
    const learnerYearGroup = normalizeStudyYear(learner.year);
    const semesterReports = await SemesterReport.find({
      institution: learner.institution,
      $or: [{ yearGroup: learnerYearGroup }, { yearGroup: 'All' }, { yearGroup: { $exists: false } }],
    }).sort({ createdAt: -1 });

    // Calculate progress
    const progress = calculateLearnerProgress(learner, placements, visits, assessments, evaluations, semesterReports, await getOrCreateSystemSettings());

    res.json({
      learner: {
        _id: learner._id,
        name: learner.name,
        trackingId: learner.trackingId,
        status: learner.status,
        program: learner.program,
        year: learner.year,
      },
      progress,
    });
  } catch (error) {
    console.error("Error fetching learner progress:", error);
    res.status(500).json({ message: 'Server Error while fetching progress', detail: error.toString() });
  }
});

// GET /api/learners/progress/bulk - Get progress summary for multiple learners
router.get('/learners/progress/bulk', requireRole('HQManager', 'HQStaff', ...ADMIN_ROLES), async (req, res) => {
  try {
    const filter = await getFilter(req.user);
    const settings = await getOrCreateSystemSettings();
    const {
      program,
      year,
      status,
      academicStatus,
      intakeAcademicYear,
      search,
      risk,
      page: requestedPage,
      pageSize: requestedPageSize,
    } = req.query;

    // Build query
    const query = { ...filter };
    if (program) query.program = program;
    if (year) query.year = year;
    if (status) query.status = status;
    if (academicStatus === 'CurrentEnrolled') query.academicStatus = { $in: ['Active', 'Graduating'] };
    else if (academicStatus) query.academicStatus = academicStatus;
    Object.assign(query, intakeFilter(intakeAcademicYear));
    if (search) {
      const escapedSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escapedSearch) {
        const searchRegex = new RegExp(escapedSearch, 'i');
        query.$or = [
          { name: searchRegex },
          { trackingId: searchRegex },
          { program: searchRegex },
        ];
      }
    }

    const parsedPage = Number.parseInt(String(requestedPage || ''), 10);
    const parsedPageSize = Number.parseInt(String(requestedPageSize || ''), 10);
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
      ? Math.min(parsedPageSize, 100)
      : 25;

    // Fetch learners
    const learners = await Learner.find(query)
      .populate('owner', 'name role institution')
      .sort({ createdAt: -1 });

    // Fetch all related data in bulk
    const learnerIds = learners.map(l => l._id);
    const placements = await Placement.find({ learner: { $in: learnerIds } });
    const visits = await MonitoringVisit.find({ learner: { $in: learnerIds } });
    const assessments = await CompetencyAssessment.find({ learner: { $in: learnerIds } });
    const evaluations = await EmployerEvaluation.find({ learner: { $in: learnerIds } });

    // Get unique institutions for semester reports
    const institutions = [...new Set(learners.map(l => l.institution))];
    const semesterReports = await SemesterReport.find({ institution: { $in: institutions } });

    const placementsByLearner = new Map();
    placements.forEach((placement) => {
      const key = placement.learner?.toString();
      if (!key) return;
      if (!placementsByLearner.has(key)) placementsByLearner.set(key, []);
      placementsByLearner.get(key).push(placement);
    });

    const visitsByLearner = new Map();
    visits.forEach((visit) => {
      const key = visit.learner?.toString();
      if (!key) return;
      if (!visitsByLearner.has(key)) visitsByLearner.set(key, []);
      visitsByLearner.get(key).push(visit);
    });

    const assessmentsByLearner = new Map();
    assessments.forEach((assessment) => {
      const key = assessment.learner?.toString();
      if (!key) return;
      if (!assessmentsByLearner.has(key)) assessmentsByLearner.set(key, []);
      assessmentsByLearner.get(key).push(assessment);
    });

    const evaluationsByLearner = new Map();
    evaluations.forEach((evaluation) => {
      const key = evaluation.learner?.toString();
      if (!key) return;
      if (!evaluationsByLearner.has(key)) evaluationsByLearner.set(key, []);
      evaluationsByLearner.get(key).push(evaluation);
    });

    const reportsByInstitution = new Map();
    semesterReports.forEach((report) => {
      const key = report.institution;
      if (!key) return;
      if (!reportsByInstitution.has(key)) reportsByInstitution.set(key, []);
      reportsByInstitution.get(key).push(report);
    });

    // Calculate progress for each learner
    let progressSummary = learners.map(learner => {
      const learnerPlacements = placementsByLearner.get(learner._id.toString()) || [];
      const learnerVisits = visitsByLearner.get(learner._id.toString()) || [];
      const learnerAssessments = assessmentsByLearner.get(learner._id.toString()) || [];
      const learnerEvaluations = evaluationsByLearner.get(learner._id.toString()) || [];
      const learnerReports = reportsByInstitution.get(learner.institution) || [];

      const progress = calculateLearnerProgress(
        learner,
        learnerPlacements,
        learnerVisits,
        learnerAssessments,
        learnerEvaluations,
        learnerReports,
        settings
      );

      return {
        learner: {
          _id: learner._id,
          name: learner.name,
          trackingId: learner.trackingId,
          status: learner.status,
          academicStatus: learner.academicStatus || 'Active',
          program: learner.program,
          year: learner.year,
          intakeAcademicYear: intakeKey(learner.intakeAcademicYear),
          owner: learner.owner
            ? {
                _id: learner.owner._id,
                name: learner.owner.name,
                role: learner.owner.role,
                institution: learner.owner.institution,
              }
            : null,
        },
        progress: {
          overall: progress.overall,
          atRisk: progress.atRisk,
          atRiskReasons: progress.atRiskReasons,
          categoryBreakdown: progress.categoryBreakdown,
        },
      };
    });

    const intakeCohorts = buildCohortComparison(progressSummary);

    if (risk === 'at-risk') {
      progressSummary = progressSummary.filter((item) => item.progress.atRisk);
    }

    // Aggregate statistics
    const stats = {
      totalLearners: progressSummary.length,
      averageProgress: progressSummary.length > 0
        ? Math.round(progressSummary.reduce((sum, p) => sum + p.progress.overall, 0) / progressSummary.length)
        : 0,
      atRiskCount: progressSummary.filter(p => p.progress.atRisk).length,
      completedCount: progressSummary.filter(p => p.learner.status === 'Completed').length,
      placedCount: progressSummary.filter(p => p.learner.status === 'Placed').length,
      academicSummary: {
        currentEnrolled: progressSummary.filter((p) => ['Active', 'Graduating'].includes(p.learner.academicStatus)).length,
        activeCount: progressSummary.filter((p) => p.learner.academicStatus === 'Active').length,
        graduatingCount: progressSummary.filter((p) => p.learner.academicStatus === 'Graduating').length,
        graduatedCount: progressSummary.filter((p) => p.learner.academicStatus === 'Graduated').length,
        academicDroppedCount: progressSummary.filter((p) => p.learner.academicStatus === 'Dropped').length,
      },
      intakeCohorts,
    };

    const ownershipSummary = {
      assignedCount: progressSummary.filter((item) => Boolean(item.learner.owner?._id)).length,
      unassignedCount: progressSummary.filter((item) => !item.learner.owner?._id).length,
      atRiskOwnedCount: progressSummary.filter((item) => item.progress.atRisk && item.learner.owner?._id).length,
    };

    const intakeAcademicYearOptions = Array.from(
      new Set(progressSummary.map((item) => item.learner.intakeAcademicYear).filter(Boolean))
    ).sort((a, b) => b.localeCompare(a));

    const programOptions = Array.from(
      new Set(learners.map((l) => l.program).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const total = progressSummary.length;
    const pagedLearners = progressSummary.slice((page - 1) * pageSize, page * pageSize);

    res.json({
      learners: pagedLearners,
      total,
      page,
      pageSize,
      totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
      intakeAcademicYearOptions,
      programOptions,
      ownershipSummary,
      stats,
    });
  } catch (error) {
    console.error("Error fetching bulk progress:", error);
    res.status(500).json({ message: 'Server Error while fetching bulk progress', detail: error.toString() });
  }
});

// ==================== PLACEMENTS ====================

router.get('/learners/graduated/export', requireRole('Admin', 'Staff'), async (req, res) => {
  try {
    const filter = await getFilter(req.user);
    const query = {
      ...filter,
      academicStatus: 'Graduated',
    };

    Object.assign(query, intakeFilter(req.query.intakeAcademicYear));
    if (req.query.program) query.program = req.query.program;
    if (req.query.search) {
      const searchRegex = new RegExp(req.query.search, 'i');
      query.$or = [
        { firstName: searchRegex },
        { lastName: searchRegex },
        { middleName: searchRegex },
        { trackingId: searchRegex },
        { indexNumber: searchRegex },
        { program: searchRegex },
        { graduationAcademicYear: searchRegex },
      ];
    }

    const learners = await Learner.find(query).sort({ graduatedAt: -1, updatedAt: -1 });
    const learnerIds = learners.map((learner) => learner._id);

    const [placements, assessments, evaluations, visits] = await Promise.all([
      Placement.find({ learner: { $in: learnerIds } }).select('learner status companyName startDate endDate closureReason').lean(),
      CompetencyAssessment.find({ learner: { $in: learnerIds } }).select('learner overallScore assessmentDate').lean(),
      EmployerEvaluation.find({ learner: { $in: learnerIds } }).select('learner overallScore evaluationDate wouldHire').lean(),
      MonitoringVisit.find({ learner: { $in: learnerIds } }).select('learner visitDate').lean(),
    ]);

    const placementsByLearner = new Map();
    placements.forEach((placement) => {
      const key = placement.learner?.toString();
      if (!key) return;
      if (!placementsByLearner.has(key)) placementsByLearner.set(key, []);
      placementsByLearner.get(key).push(placement);
    });

    const assessmentsByLearner = new Map();
    assessments.forEach((assessment) => {
      const key = assessment.learner?.toString();
      if (!key) return;
      if (!assessmentsByLearner.has(key)) assessmentsByLearner.set(key, []);
      assessmentsByLearner.get(key).push(assessment);
    });

    const evaluationsByLearner = new Map();
    evaluations.forEach((evaluation) => {
      const key = evaluation.learner?.toString();
      if (!key) return;
      if (!evaluationsByLearner.has(key)) evaluationsByLearner.set(key, []);
      evaluationsByLearner.get(key).push(evaluation);
    });

    const visitsByLearner = new Map();
    visits.forEach((visit) => {
      const key = visit.learner?.toString();
      if (!key) return;
      visitsByLearner.set(key, (visitsByLearner.get(key) || 0) + 1);
    });

    const mappedData = learners.map((learner) => {
      const learnerPlacements = placementsByLearner.get(learner._id.toString()) || [];
      const learnerAssessments = assessmentsByLearner.get(learner._id.toString()) || [];
      const learnerEvaluations = evaluationsByLearner.get(learner._id.toString()) || [];
      const latestPlacement = learnerPlacements
        .slice()
        .sort((a, b) => new Date(b.endDate || b.startDate || 0).getTime() - new Date(a.endDate || a.startDate || 0).getTime())[0] || null;
      const latestEvaluation = learnerEvaluations
        .slice()
        .sort((a, b) => new Date(b.evaluationDate || 0).getTime() - new Date(a.evaluationDate || 0).getTime())[0] || null;
      const avgAssessmentScore = learnerAssessments.length > 0
        ? (learnerAssessments.reduce((sum, assessment) => sum + (assessment.overallScore || 0), 0) / learnerAssessments.length).toFixed(2)
        : 'N/A';

      return {
        'Learner Name': learner.name,
        'Tracking ID': learner.trackingId || 'N/A',
        'Index Number': learner.indexNumber || 'N/A',
        'Institution': learner.institution || 'N/A',
        'Program': learner.program || 'N/A',
        'Final Study Year': learner.year || 'N/A',
        'Intake Academic Year': learner.intakeAcademicYear || 'N/A',
        'Academic Status': learner.academicStatus || 'Graduated',
        'WEL Status': learner.status || 'Pending',
        'Graduation Academic Year': learner.graduationAcademicYear || 'N/A',
        'Graduated At': learner.graduatedAt ? new Date(learner.graduatedAt).toLocaleDateString() : 'Not recorded',
        'Placement Episodes': learnerPlacements.length,
        'Completed Placements': learnerPlacements.filter((placement) => placement.status === 'Completed').length,
        'Terminated Placements': learnerPlacements.filter((placement) => placement.status === 'Terminated' && placement.closureReason !== 'Transferred').length,
        'Workplace Transfers': learnerPlacements.filter((placement) => placement.closureReason === 'Transferred').length,
        'Latest Placement Company': latestPlacement?.companyName || 'N/A',
        'Latest Placement Status': latestPlacement?.status || 'N/A',
        'Assessments Recorded': learnerAssessments.length,
        'Average Assessment Score': avgAssessmentScore,
        'Employer Evaluations': learnerEvaluations.length,
        'Latest Employer Score': latestEvaluation?.overallScore ?? 'N/A',
        'Latest Employer Hire Decision': latestEvaluation ? (latestEvaluation.wouldHire ? 'Would Hire' : 'Would Not Hire') : 'N/A',
        'Monitoring Visits Logged': visitsByLearner.get(learner._id.toString()) || 0,
      };
    });

    const json2csvParser = new Parser();
    const csv = json2csvParser.parse(mappedData);

    res.header('Content-Type', 'text/csv');
    res.attachment('Graduated_Learners_Archive_Export.csv');
    return res.send(csv);
  } catch (error) {
    console.error('Graduated learner export error:', error);
    res.status(500).json({ message: 'Error exporting graduated learners', error: error.message });
  }
});

router.get('/learners/graduated/annual-report', requireRole('Admin', 'Staff'), async (req, res) => {
  try {
    const filter = await getFilter(req.user);
    const query = {
      ...filter,
      academicStatus: 'Graduated',
    };

    if (req.query.graduationAcademicYear) query.graduationAcademicYear = req.query.graduationAcademicYear;
    if (req.query.program) query.program = req.query.program;

    const learners = await Learner.find(query).select(
      'program graduationAcademicYear status graduatedAt institution'
    ).lean();

    const learnerIds = learners.map((learner) => learner._id);
    const [placements, assessments, evaluations] = await Promise.all([
      Placement.find({ learner: { $in: learnerIds } }).select('learner status closureReason').lean(),
      CompetencyAssessment.find({ learner: { $in: learnerIds } }).select('learner overallScore').lean(),
      EmployerEvaluation.find({ learner: { $in: learnerIds } }).select('learner overallScore wouldHire').lean(),
    ]);

    const placementsByLearner = new Map();
    placements.forEach((placement) => {
      const key = placement.learner?.toString();
      if (!key) return;
      if (!placementsByLearner.has(key)) placementsByLearner.set(key, []);
      placementsByLearner.get(key).push(placement);
    });

    const assessmentsByLearner = new Map();
    assessments.forEach((assessment) => {
      const key = assessment.learner?.toString();
      if (!key) return;
      if (!assessmentsByLearner.has(key)) assessmentsByLearner.set(key, []);
      assessmentsByLearner.get(key).push(assessment);
    });

    const evaluationsByLearner = new Map();
    evaluations.forEach((evaluation) => {
      const key = evaluation.learner?.toString();
      if (!key) return;
      if (!evaluationsByLearner.has(key)) evaluationsByLearner.set(key, []);
      evaluationsByLearner.get(key).push(evaluation);
    });

    const grouped = new Map();
    learners.forEach((learner) => {
      const graduationYear = learner.graduationAcademicYear || 'Unspecified';
      const program = learner.program || 'Unspecified';
      const key = `${graduationYear}::${program}`;
      const learnerPlacements = placementsByLearner.get(learner._id.toString()) || [];
      const learnerAssessments = assessmentsByLearner.get(learner._id.toString()) || [];
      const learnerEvaluations = evaluationsByLearner.get(learner._id.toString()) || [];

      if (!grouped.has(key)) {
        grouped.set(key, {
          graduationYear,
          program,
          totalGraduates: 0,
          completedWEL: 0,
          terminatedPlacements: 0,
          assessedLearners: 0,
          totalAssessmentScore: 0,
          evaluatedLearners: 0,
          hirePositiveCount: 0,
        });
      }

      const row = grouped.get(key);
      row.totalGraduates += 1;
      if (learner.status === 'Completed') row.completedWEL += 1;
      if (learnerPlacements.some((placement) => placement.status === 'Terminated' && placement.closureReason !== 'Transferred')) row.terminatedPlacements += 1;
      if (learnerAssessments.length > 0) {
        row.assessedLearners += 1;
        row.totalAssessmentScore += learnerAssessments.reduce((sum, assessment) => sum + (assessment.overallScore || 0), 0) / learnerAssessments.length;
      }
      if (learnerEvaluations.length > 0) {
        row.evaluatedLearners += 1;
        const latestEvaluation = learnerEvaluations[learnerEvaluations.length - 1];
        if (latestEvaluation?.wouldHire) row.hirePositiveCount += 1;
      }
    });

    const mappedData = Array.from(grouped.values())
      .sort((a, b) => b.graduationYear.localeCompare(a.graduationYear) || a.program.localeCompare(b.program))
      .map((row) => ({
        'Graduation Academic Year': row.graduationYear,
        'Program': row.program,
        'Total Graduates': row.totalGraduates,
        'Completed WEL': row.completedWEL,
        'Completed WEL Rate (%)': row.totalGraduates > 0 ? Math.round((row.completedWEL / row.totalGraduates) * 100) : 0,
        'Graduates With Terminated Placement History': row.terminatedPlacements,
        'Assessed Graduates': row.assessedLearners,
        'Average Assessment Score': row.assessedLearners > 0 ? (row.totalAssessmentScore / row.assessedLearners).toFixed(2) : 'N/A',
        'Evaluated Graduates': row.evaluatedLearners,
        'Would Hire Count': row.hirePositiveCount,
        'Would Hire Rate (%)': row.evaluatedLearners > 0 ? Math.round((row.hirePositiveCount / row.evaluatedLearners) * 100) : 0,
      }));

    const json2csvParser = new Parser();
    const csv = json2csvParser.parse(mappedData);

    res.header('Content-Type', 'text/csv');
    res.attachment('Graduated_Learners_Annual_Report.csv');
    return res.send(csv);
  } catch (error) {
    console.error('Graduated learner annual report error:', error);
    res.status(500).json({ message: 'Error exporting graduated learner annual report', error: error.message });
  }
});

router.get('/placements/export', async (req, res) => {
  try {
    const filter = await getPlacementScope(req.user);
    filter.archivedAt = null;
    const placements = await Placement.find(filter)
        .populate('learner')
        .sort({ startDate: -1 });

    const mappedData = placements.map(p => ({
        'Learner Name': p.learner?.name || 'Unknown',
        'Tracking ID': p.learner?.trackingId || 'N/A',
        'Program': p.learner?.program || 'N/A',
        'Study Year': p.learner?.year || 'N/A',
        'Intake Academic Year': p.learner?.intakeAcademicYear || 'N/A',
        'Academic Status': p.learner?.academicStatus || 'Active',
        'WEL Status': p.learner?.status || 'Pending',
        'Institution': p.institution || 'N/A',
        'Company Name': p.companyName,
        'Sector': p.sector,
        'Location': p.location,
        'Supervisor Name': p.supervisorName,
        'Supervisor Email': p.supervisorEmail || 'N/A',
        'Start Date': new Date(p.startDate).toLocaleDateString(),
        'End Date': new Date(p.endDate).toLocaleDateString(),
        'Placement Status': p.status
    }));

    const json2csvParser = new Parser();
    const csv = json2csvParser.parse(mappedData);

    res.header('Content-Type', 'text/csv');
    res.attachment('Placements_Export.csv');
    return res.send(csv);
  } catch (error) {
    console.error("Export Error:", error);
    res.status(500).json({ message: 'Error exporting placements', error: error.message });
  }
});

router.get('/placements', async (req, res) => {
  try {
    const { sourceType } = req.query;
    if (sourceType !== undefined && !['LearnerFound', 'InstitutionFound'].includes(sourceType)) {
      return res.status(400).json({ message: 'Select a valid placement source.' });
    }
    const filter = await getPlacementScope(req.user);
    filter.archivedAt = null;
    const parsedPage = Number.parseInt(String(req.query.page || ''), 10);
    const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
    const usePagination = Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize);
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
      ? Math.min(parsedPageSize, 100)
      : 25;

    if (req.query.exception === 'missing-supervisor') filter.$and = [...(filter.$and || []), { status: 'Active', archivedAt: null }, missingSupervisorFilter];
    // Status filter
    if (req.query.missingCoordinates === '1') {
      filter.$and = [...(filter.$and || []), {
        $or: [
          { locationVerificationStatus: { $in: ['PendingGPS', 'Provisional'] } },
          {
            locationVerificationStatus: { $exists: false },
            worksiteMode: { $nin: ['MobileField', 'NoFixedPremises'] },
            $nor: [{ 'coordinates.lat': { $type: 'number', $gte: -90, $lte: 90 }, 'coordinates.lng': { $type: 'number', $gte: -180, $lte: 180 } }],
          },
        ],
      }];
    }
    if (req.query.status && ['Active', 'Completed', 'Terminated'].includes(req.query.status)) {
      filter.status = req.query.status;
    }

    if (sourceType) {
      // Conversion (including transfers from an approved learner lead) records the exact placement IDs.
      // Direct placements have no originating request and belong to the institution-found workflow.
      const learnerFoundIds = await PlacementRequest.distinct('convertedPlacementIds', { sourceType: 'LearnerFound' });
      filter.$and = [...(filter.$and || []), {
        _id: sourceType === 'LearnerFound' ? { $in: learnerFoundIds } : { $nin: learnerFoundIds },
      }];
    }

    // Search filter — match learner name/trackingId or company name
    if (req.query.search && typeof req.query.search === 'string' && req.query.search.trim()) {
      const searchRegex = new RegExp(escapeRegex(req.query.search.trim()), 'i');
      const matchingLearnerIds = await Learner.find({
        $or: [
          { firstName: searchRegex },
          { lastName: searchRegex },
          { name: searchRegex },
          { trackingId: searchRegex },
        ],
      }).select('_id').lean();

      const learnerIdList = matchingLearnerIds.map((l) => l._id);

      filter.$and = [...(filter.$and || []), { $or: [
        { companyName: searchRegex },
        { location: searchRegex },
        ...(learnerIdList.length > 0 ? [{ learner: { $in: learnerIdList } }] : []),
      ] }];
    }

    const placementsQuery = Placement.find(filter)
      .select('learner trackingId academicYear companyName partner sector location supervisorName supervisorPhone supervisorEmail startDate endDate status closedAt closedBy closureReason closureNote owner institution coordinates placementRegion worksiteMode locationVerificationStatus locationVerificationNotes expectedOperatingArea locationVerificationDueDate locationExceptionApprovedBy locationExceptionApprovedAt delegate delegatedAt delegatedBy delegateInstitution createdAt updatedAt workflowVersion previousPlacement replacementPlacement')
      .populate('learner', 'firstName middleName lastName trackingId')
      .populate('owner', 'name role institution')
      .populate('partner', 'name')
      .populate('delegate', 'name role institution')
      .populate('closedBy', 'name role')
      .sort({ startDate: -1, createdAt: -1 });

    if (usePagination) {
      placementsQuery.skip((page - 1) * pageSize).limit(pageSize);
    }


    const [placements, total] = await Promise.all([
      placementsQuery.lean(),
      usePagination ? Placement.countDocuments(filter) : Promise.resolve(null),
    ]);

    const placementIds = placements.map((placement) => placement._id);
    const learnerIds = placements.map((p) => p.learner?._id).filter(Boolean);
    const partnerIds = [...new Set(placements.map((p) => p.partner?._id?.toString()).filter(Boolean))];
    const institutions = [...new Set(placements.map((p) => p.institution).filter(Boolean))];

    // Bulk-fetch all related data for health scoring in parallel
    const [messages, allAttendance, allVisits, allAssessments, openTickets, supportTickets, evaluations, directDocuments] = await Promise.all([
      PlacementMessage.find({ placement: { $in: placementIds } }).select('placement createdAt senderUser readBy').lean(),
      AttendanceLog.find({ placement: { $in: placementIds } }).select('placement learner periodEnd status').lean(),
      MonitoringVisit.find({ learner: { $in: learnerIds } }).select('learner visitDate').lean(),
      CompetencyAssessment.find({ learner: { $in: learnerIds } }).select('learner assessmentDate').lean(),
      (partnerIds.length > 0 || institutions.length > 0)
        ? SupportTicket.find({
            status: { $in: ['Open', 'InProgress'] },
            $or: [
              ...(partnerIds.length > 0 ? [{ partnerId: { $in: partnerIds } }] : []),
              ...(institutions.length > 0 ? [{ institution: { $in: institutions } }] : []),
            ],
          }).select('partnerId institution').lean()
        : Promise.resolve([]),
      SupportTicket.find({ placement: { $in: placementIds } }).select('_id placement').lean(),
      EmployerEvaluation.find({ learner: { $in: learnerIds } }).select('_id learner').lean(),
      Document.find({
        $or: [
          { placement: { $in: placementIds } },
          { learner: { $in: learnerIds } },
        ],
      }).select('_id placement learner supportTicket employerEvaluation').lean(),

    ]);

    const msgStatsMap = new Map();
    messages.forEach((message) => {
      const key = message.placement.toString();
      const current = msgStatsMap.get(key) || { messageCount: 0, lastMessageAt: null, unreadCount: 0 };
      current.messageCount += 1;
      if (!current.lastMessageAt || new Date(message.createdAt) > new Date(current.lastMessageAt)) {
        current.lastMessageAt = message.createdAt;
      }

      const hasRead = (message.readBy || []).some((readerId) => readerId.toString() === req.user._id.toString());
      const isOwnMessage = message.senderUser?.toString() === req.user._id.toString();
      if (!isOwnMessage && !hasRead) {
        current.unreadCount += 1;
      }

      msgStatsMap.set(key, current);
    });

    // Index related data by placement/learner for O(1) lookups
    const attendanceByPlacement = new Map();
    allAttendance.forEach((log) => {
      const key = log.placement.toString();
      if (!attendanceByPlacement.has(key)) attendanceByPlacement.set(key, []);
      attendanceByPlacement.get(key).push(log);
    });

    const visitsByLearner = new Map();
    allVisits.forEach((v) => {
      const key = v.learner.toString();
      if (!visitsByLearner.has(key)) visitsByLearner.set(key, []);
      visitsByLearner.get(key).push(v);
    });

    const assessmentsByLearner = new Map();
    allAssessments.forEach((a) => {
      const key = a.learner.toString();
      if (!assessmentsByLearner.has(key)) assessmentsByLearner.set(key, []);
      assessmentsByLearner.get(key).push(a);
    });

    const supportTicketsByPlacement = new Map();
    supportTickets.forEach((ticket) => {
      const key = ticket.placement?.toString();
      if (!key) return;
      if (!supportTicketsByPlacement.has(key)) supportTicketsByPlacement.set(key, []);
      supportTicketsByPlacement.get(key).push(ticket._id.toString());
    });

    const evaluationsByLearner = new Map();
    evaluations.forEach((evaluation) => {
      const key = evaluation.learner?.toString();
      if (!key) return;
      if (!evaluationsByLearner.has(key)) evaluationsByLearner.set(key, []);
      evaluationsByLearner.get(key).push(evaluation._id.toString());
    });

    const directPlacementDocCounts = new Map();
    const learnerDocCounts = new Map();
    const supportDocCounts = new Map();
    const evaluationDocCounts = new Map();
    const evidenceIdsByPlacement = new Map();
    const placementIdsByLearner = new Map();
    placements.forEach((placement) => {
      if (!placement.learner?._id) return;
      const key = placement.learner._id.toString();
      if (!placementIdsByLearner.has(key)) placementIdsByLearner.set(key, []);
      placementIdsByLearner.get(key).push(placement._id.toString());
    });

    directDocuments.forEach((doc) => {
      if (doc.placement) {
        const key = doc.placement.toString();
        directPlacementDocCounts.set(key, (directPlacementDocCounts.get(key) || 0) + 1);
        if (!evidenceIdsByPlacement.has(key)) evidenceIdsByPlacement.set(key, new Set());
        evidenceIdsByPlacement.get(key).add(doc._id.toString());
      }
      if (doc.learner) {
        const key = doc.learner.toString();
        learnerDocCounts.set(key, (learnerDocCounts.get(key) || 0) + 1);
        const linkedPlacements = placementIdsByLearner.get(key) || [];
        linkedPlacements.forEach((placementId) => {
          if (!evidenceIdsByPlacement.has(placementId)) evidenceIdsByPlacement.set(placementId, new Set());
          evidenceIdsByPlacement.get(placementId).add(doc._id.toString());
        });
      }
      if (doc.supportTicket) {
        const key = doc.supportTicket.toString();
        supportDocCounts.set(key, (supportDocCounts.get(key) || 0) + 1);
      }
      if (doc.employerEvaluation) {
        const key = doc.employerEvaluation.toString();
        evaluationDocCounts.set(key, (evaluationDocCounts.get(key) || 0) + 1);
      }
    });

    // Count open tickets per partner and institution
    const ticketsByPartner = new Map();
    const ticketsByInstitution = new Map();
    openTickets.forEach((t) => {
      if (t.partnerId) {
        const key = t.partnerId.toString();
        ticketsByPartner.set(key, (ticketsByPartner.get(key) || 0) + 1);
      }
      if (t.institution) {
        ticketsByInstitution.set(t.institution, (ticketsByInstitution.get(t.institution) || 0) + 1);
      }
    });

    const items = placements.map((placement) => {
        const pid = placement._id.toString();
        const lid = placement.learner?._id?.toString();
        const partnerId = placement.partner?._id?.toString();
        const stats = msgStatsMap.get(pid);

        const openTicketCount = (partnerId ? (ticketsByPartner.get(partnerId) || 0) : 0)
          + (placement.institution ? (ticketsByInstitution.get(placement.institution) || 0) : 0);
        const placementSupportTickets = supportTicketsByPlacement.get(pid) || [];
        const placementEvaluations = lid ? (evaluationsByLearner.get(lid) || []) : [];
        const supportEvidenceCount = placementSupportTickets.reduce((sum, ticketId) => sum + (supportDocCounts.get(ticketId) || 0), 0);
        const evaluationEvidenceCount = placementEvaluations.reduce((sum, evaluationId) => sum + (evaluationDocCounts.get(evaluationId) || 0), 0);
        const learnerEvidenceCount = lid ? (learnerDocCounts.get(lid) || 0) : 0;
        const placementEvidenceCount = directPlacementDocCounts.get(pid) || 0;
        const uniqueEvidenceIds = evidenceIdsByPlacement.get(pid) || new Set();

        const healthScore = calculatePlacementHealth(placement, {
          attendanceLogs: attendanceByPlacement.get(pid) || [],
          visits: lid ? (visitsByLearner.get(lid) || []) : [],
          assessments: lid ? (assessmentsByLearner.get(lid) || []) : [],
          openTicketCount,
        });

        return {
          ...placement,
          learner: placement.learner
            ? { ...placement.learner, name: buildLearnerDisplayName(placement.learner) }
            : placement.learner,
          messageCount: stats?.messageCount || 0,
          lastMessageAt: stats?.lastMessageAt || null,
          unreadMessageCount: stats?.unreadCount || 0,
          operationalReadiness: buildPlacementOperationalReadiness(placement),
          evidenceCount: uniqueEvidenceIds.size,
          evidenceBreakdown: {
            placement: placementEvidenceCount,
            learner: learnerEvidenceCount,
            support: supportEvidenceCount,
            evaluation: evaluationEvidenceCount,
          },
          healthScore,
        };
      });

    if (usePagination) {
      const safeTotal = total || 0;
      return res.json({
        items,
        total: safeTotal,
        page,
        pageSize,
        totalPages: safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0,
      });
    }

    res.json(items);
  } catch (error) {
    console.error('Error fetching placements:', error);
    res.status(500).json({ message: 'Server Error' });
  }
});

router.get('/placements/:id/evidence', async (req, res) => {
  try {
    const placement = await findPlacementForUser(req.user, req.params.id);

    if (!placement) {
      return res.status(404).json({ message: 'Placement not found or unauthorized' });
    }

    const supportTickets = await SupportTicket.find({ placement: placement._id }).select('_id subject ticketType incidentType').lean();
    const evaluations = placement.learner?._id
      ? await EmployerEvaluation.find({ learner: placement.learner._id }).populate('partner', 'name').select('_id partner evaluationDate').lean()
      : [];

    const documents = await Document.find({
      $or: [
        { placement: placement._id },
        ...(placement.learner?._id ? [{ learner: placement.learner._id }] : []),
        { supportTicket: { $in: supportTickets.map((ticket) => ticket._id) } },
        { employerEvaluation: { $in: evaluations.map((evaluation) => evaluation._id) } },
      ],
    })
      .populate('uploadedBy', 'name')
      .sort({ createdAt: -1 })
      .lean();

    const supportTicketsById = new Map(supportTickets.map((ticket) => [ticket._id.toString(), ticket]));
    const evaluationsById = new Map(evaluations.map((evaluation) => [evaluation._id.toString(), evaluation]));

    const evidence = documents.map((document) => {
      const supportTicket = document.supportTicket ? supportTicketsById.get(document.supportTicket.toString()) : null;
      const evaluation = document.employerEvaluation ? evaluationsById.get(document.employerEvaluation.toString()) : null;

      let sourceType = 'Placement Document';
      let sourceLabel = placement.companyName;
      if (supportTicket) {
        sourceType = supportTicket.ticketType === 'Incident' ? 'Incident Evidence' : 'Support Evidence';
        sourceLabel = supportTicket.subject;
      } else if (evaluation) {
        sourceType = 'Evaluation Evidence';
        sourceLabel = evaluation.partner?.name ? `Employer evaluation · ${evaluation.partner.name}` : 'Employer evaluation';
      } else if (document.learner) {
        sourceType = 'Learner Document';
        sourceLabel = placement.learner?.name || 'Learner record';
      }

      return {
        ...document,
        sourceType,
        sourceLabel,
      };
    });

    res.json({
      placement: {
        _id: placement._id,
        companyName: placement.companyName,
        learner: placement.learner,
      },
      evidence,
    });
  } catch (error) {
    console.error('Error fetching placement evidence:', error);
    res.status(500).json({ message: 'Error fetching placement evidence' });
  }
});


router.get('/placements/:id/messages', async (req, res) => {
  try {
    const placement = await findPlacementForUser(req.user, req.params.id);

    if (!placement) {
      return res.status(404).json({ message: 'Placement not found or unauthorized' });
    }

    if (!req.inspectionActor) await PlacementMessage.updateMany(
      {
        placement: placement._id,
        senderUser: { $ne: req.user._id },
        readBy: { $ne: req.user._id },
      },
      { $addToSet: { readBy: req.user._id } }
    );

    const messages = await PlacementMessage.find({ placement: placement._id })
      .populate('senderUser', 'name role institution profilePicture partnerId')
      .populate('replyTo', 'message senderName createdAt')
      .sort({ createdAt: 1 });

    res.json({
      placement,
      messages,
    });
  } catch (error) {
    console.error('Error fetching placement messages:', error);
    res.status(500).json({ message: 'Error fetching placement messages' });
  }
});

router.post('/placements/:id/learner-agreement-sign', async (req, res) => {
  try {
    if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Oversight portal access is read-only for placement agreements.' });
    }
    const placement = await findPlacementForUser(req.user, req.params.id);

    if (!placement) {
      return res.status(404).json({ message: 'Placement not found or unauthorized' });
    }

    if (!['Admin', 'Manager', 'Staff', 'SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only institution users can record learner agreement signatures' });
    }

    const { learnerName, signatureName } = req.body;
    if (!learnerName?.trim() || !signatureName?.trim()) {
      return res.status(400).json({ message: 'Learner name and signature are required' });
    }

    let agreement = await PlacementAgreement.findOne({ placement: placement._id });
    if (!agreement) {
      agreement = new PlacementAgreement({
        placement: placement._id,
        learner: placement.learner?._id || placement.learner,
        partner: placement.partner?._id || placement.partner || null,
        institution: placement.institution,
      });
    }

    const before = agreement.toObject();
    agreement.learnerAgreement = {
      signed: true,
      learnerName: learnerName.trim(),
      signatureName: signatureName.trim(),
      signedAt: new Date(),
      witnessedByUser: req.user._id,
    };
    await agreement.save();

    await logAuditEvent({
      req,
      action: before?._id ? 'UPDATE' : 'CREATE',
      entityType: 'PlacementAgreement',
      entityId: agreement._id,
      summary: `Recorded learner agreement signature for placement ${placement._id}`,
      before,
      after: agreement,
    });

    res.json({
      agreement,
      agreementSummary: buildPlacementAgreementSummary({
        placement,
        learner: placement.learner,
        agreement,
      }),
    });
  } catch (error) {
    console.error('Error signing learner agreement:', error);
    res.status(500).json({ message: 'Error signing learner agreement' });
  }
});

router.post('/placements/:id/messages', async (req, res) => {
  try {
    if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Oversight portal access is read-only for placement conversations.' });
    }
    const placement = await findPlacementForUser(req.user, req.params.id);

    if (!placement) {
      return res.status(404).json({ message: 'Placement not found or unauthorized' });
    }

    const { message, replyTo } = req.body;
    const trimmedMessage = message?.trim();

    if (!trimmedMessage) {
      return res.status(400).json({ message: 'Message is required' });
    }

    let parentMessage = null;
    if (replyTo) {
      parentMessage = await PlacementMessage.findOne({ _id: replyTo, placement: placement._id });
      if (!parentMessage) {
        return res.status(400).json({ message: 'Reply target is invalid' });
      }
    }

    const placementMessage = await PlacementMessage.create({
      placement: placement._id,
      senderUser: req.user._id,
      senderName: req.user.name,
      senderRole: req.user.role,
      senderInstitution: req.user.institution || '',
      senderPartnerId: getPartnerId(req.user) || undefined,
      message: trimmedMessage,
      replyTo: parentMessage?._id || null,
      readBy: [req.user._id],
    });

    await logAuditEvent({
      req,
      action: 'CREATE',
      entityType: 'PlacementMessage',
      entityId: placementMessage._id,
      summary: `Added a placement message for placement ${placement._id}`,
      metadata: { placementId: placement._id, replyTo: parentMessage?._id || null },
      after: placementMessage,
    });

    const recipientQuery = [{ institution: placement.institution }];
    if (placement.partner?._id) {
      recipientQuery.push({ partnerId: placement.partner._id });
    }

    const recipients = await User.find({
      $or: recipientQuery,
      status: 'Active',
    }).select('_id');

    await notifyUsers({
      recipientIds: recipients.map((user) => user._id.toString()),
      sender: req.user._id,
      type: 'placement',
      title: 'New placement message',
      message: `${req.user.name} sent a message about ${placement.learner?.name || 'a learner'}'s placement at ${placement.companyName}.`,
      link: '/placements',
    });

    const populatedMessage = await PlacementMessage.findById(placementMessage._id)
      .populate('senderUser', 'name role institution profilePicture partnerId')
      .populate('replyTo', 'message senderName createdAt');

    res.status(201).json(populatedMessage);
  } catch (error) {
    console.error('Error creating placement message:', error);
    res.status(500).json({ message: 'Error creating placement message' });
  }
});

async function preparePlacementActivation(req, input, ids, excludeId = null) {
    if (!['Admin', 'Manager'].includes(req.user.role) || !req.user.institution) throw placementError('Only institution administrators and managers can activate placements.', 403);
    const learnerIds = placementLearnerIds(ids);
    if (!await Placement.collection.indexExists('one_active_placement_per_learner')) throw placementError('Placement activation is awaiting the duplicate-index preflight. Contact the system administrator.', 503);
    const data = placementInput(input);
    validatePlacementDates(data.startDate, data.endDate);
    data.worksiteMode = data.worksiteMode || 'FixedSite';
    delete data.locationExceptionApprovedBy;
    delete data.locationExceptionApprovedAt;
    const flexibleWorksite = isFlexibleWorksite(data.worksiteMode);
    const coordinates = normalizeCoordinates(data.coordinates);
    const adminLocationApproval = req.user.role === 'Admin' && input.approveLocationException === true;
    if (coordinates) {
        data.coordinates = coordinates;
        data.locationVerificationStatus = coordinateStatus(coordinates);
        data.locationVerificationDueDate = undefined;
    } else if (adminLocationApproval && flexibleWorksite) {
        data.coordinates = undefined;
        data.locationVerificationStatus = 'NotApplicableMobile';
        data.locationVerificationDueDate = undefined;
        data.locationExceptionApprovedBy = req.user._id;
        data.locationExceptionApprovedAt = new Date();
    } else if (adminLocationApproval) {
        data.coordinates = undefined;
        data.locationVerificationStatus = 'Provisional';
        data.locationVerificationDueDate = input.locationVerificationDueDate
            ? new Date(input.locationVerificationDueDate)
            : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
        data.locationExceptionApprovedBy = req.user._id;
        data.locationExceptionApprovedAt = new Date();
    } else {
        throw placementError(flexibleWorksite
            ? 'An Institution Admin must approve the alternative location evidence before activating a mobile or no-premises placement.'
            : 'Workplace coordinates are required, or an Institution Admin must approve provisional GPS verification.', 400);
    }
    if (flexibleWorksite) {
        if (!data.expectedOperatingArea?.trim()) throw placementError('Describe the expected operating area for a mobile or no-premises placement.', 400);
        if (!data.locationVerificationNotes?.trim()) throw placementError('Describe the alternative location evidence and supervision arrangements.', 400);
        if (!data.supervisorName?.trim() || !data.supervisorPhone?.trim()) throw placementError('Supervisor name and phone are required for mobile or no-premises placements.', 400);
    }
    if (!data.placementRegion?.trim()) throw placementError('Placement region is required.', 400);
    data.placementRegion = data.placementRegion.trim();
    data.academicYear = data.academicYear || await resolveCurrentAcademicYear();
    if (!validAcademicYear(data.academicYear)) throw placementError('Use a valid academic year.', 400);
    if (await PlacementOperation.exists({ _id: `year-close:${data.academicYear}`, completed: true }) || await SystemSetting.exists({ key: `academic-year-rollover:${data.academicYear}` })) throw placementError('This academic year has already been closed. Select an open academic year.');
    const readiness = await assertLearnersReadyForPlacement(learnerIds, req.user.institution);
    if (!readiness.ok) throw placementError(`Learner readiness check failed: ${readiness.message}`, 400);
    const activeFilter = { learner: { $in: learnerIds }, status: 'Active', ...(excludeId ? { _id: { $ne: excludeId } } : {}) };
    if (await Placement.exists(activeFilter)) throw placementError('A selected learner already has an active placement.');
    const windows = await getInstitutionWELWindows({ institutionName: req.user.institution, academicYear: data.academicYear });
    const override = req.user.role === 'Admin' && input.overrideWelWindow === true;
    for (const learner of readiness.learners) {
        const eligible = buildPlacementEligibility({ learner, welWindows: windows });
        if (!eligible.isEligible && !(override && eligible.windowOverrideAllowed)) throw placementError(eligible.reason, 400);
        const containing = windows.some(window => normalizeStudyYear(window.targetYearGroup) === normalizeStudyYear(learner.year)
          && new Date(data.startDate) >= new Date(window.startDate) && new Date(data.endDate) <= new Date(window.endDate));
        if (!containing && !override) throw placementError('Placement dates must fit the learner’s published WEL window. An institution Admin may explicitly override the window.', 400);
    }
    if (data.partner) {
        const partner = await IndustryPartner.findOne({ $and: [{ _id: data.partner, status: 'Active', approvalStatus: 'Approved' }, await partnerVisibilityFilter(req.user)] });
        if (!partner) throw placementError('Select an approved, active partner visible to your institution.', 400);
        const capacity = await partnerCapacityAt({ partner, institution: req.user.institution, date: data.startDate, excludePlacementId: excludeId });
        if (!Number.isFinite(partner.totalSlots) || learnerIds.length > capacity.availableSlots) throw placementError(`Partner has ${capacity.availableSlots} slot(s) available to your institution: ${capacity.reservedAvailable} reserved and ${capacity.sharedAvailable} shared.`);
        data.companyName = partner.name;
        data.sector = partner.sector;
        data.location = data.location?.trim() || partner.location || partner.region;
    }
    const documents = learnerIds.map(learner => new Placement({ ...data, learner, institution: req.user.institution, status: 'Active' }));
    await Promise.all(documents.map(doc => doc.validate()));
    return { documents, override };
}

async function notifyPlacementActivation(req, plan) {
    // Event identities make retries safe while allowing a missed guardian dispatch to retry.
    await notifyGuardianUpdates({ type: 'placement', records: plan.placements.map(item => ({ ...item.values, _id: item.id })), sender: req.user._id });
    if (plan.replayed) return;
    const count = plan.placements.length;
    for (const partnerId of [...new Set(plan.partnerIds.map(String))]) await notifyUsers({ partnerId, sender: req.user._id, type: 'placement', title: 'New Learners Placed', message: `${count} learner(s) from ${req.user.institution} have been placed with your organization.`, link: '/partner-dashboard?view=mine' });
    await notifyUsers({ institution: req.user.institution, roles: ['Admin', 'Manager'], sender: req.user._id, type: 'placement', title: 'Placement Activated', message: `${count} learner placement(s) activated successfully.`, link: '/placements' });
    if (plan.request) await notifyInstitutionAdmins(req.user.institution, sendPlacementApprovalEmail, `${count} selected learner(s)`, plan.placements[0]?.values?.companyName || 'Host organization', 'See Placement Requests');
}

router.post('/placements', userAssignmentMutation(async (req, res) => {
    try {
        if (!['Admin', 'Manager'].includes(req.user.role)) return res.status(403).json({ message: 'Only institution management can activate placements. Staff may submit placement requests.' });
        try { normalizeCoordinates(req.body.coordinates, req.user.role !== 'Admin' || req.body.approveLocationException !== true
            ? worksiteRequiresCoordinates({ status: 'Active', worksiteMode: req.body.worksiteMode, locationVerificationStatus: req.body.locationVerificationStatus })
            : false); }
        catch (error) { return res.status(400).json({ message: error.message }); }
        const ids = placementLearnerIds(req.body.learners || (req.body.learner ? [req.body.learner] : []));
        const key = placementOperationKey(req.user, 'activate', { ...placementInput(req.body), learners: ids.sort(), overrideWelWindow: req.body.overrideWelWindow === true });
        const plan = await runPlacementOperation(key, async () => {
            const { documents, override } = await preparePlacementActivation(req, req.body, ids);
            return {
                placements: documents.map(doc => ({ id: doc._id, insert: true, values: doc.toObject() })),
                learnerIds: ids, partnerIds: documents.map(doc => doc.partner).filter(Boolean), override, actor: { id: req.user._id, institution: req.user.institution, role: req.user.role },
            };
        });
        const placements = await Placement.find({ _id: { $in: plan.placements.map(item => item.id) }, institution: req.user.institution });
        await notifyPlacementActivation(req, plan);
        await logAuditEvent({ req, action: 'CREATE', entityType: 'Placement', entityId: plan.placements.map(item => item.id).join(','), summary: 'Activated placement batch', metadata: { operationKey: key, replayed: !!plan.replayed, welWindowOverride: plan.override }, after: placements });
        res.status(plan.replayed ? 200 : 201).json(placements);
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
}));

function applyPlacementClosureMetadata(existingPlacement, payload, user) {
    const nextPayload = { ...payload };
    const previousStatus = existingPlacement?.status;
    const nextStatus = nextPayload.status ?? previousStatus;
    const isClosingTransition = previousStatus === 'Active' && ['Completed', 'Terminated'].includes(nextStatus);
    const isStatusSwitchBetweenClosedStates = ['Completed', 'Terminated'].includes(previousStatus) && ['Completed', 'Terminated'].includes(nextStatus) && previousStatus !== nextStatus;
    const isReopening = ['Completed', 'Terminated'].includes(previousStatus) && nextStatus === 'Active';

    if (isClosingTransition || isStatusSwitchBetweenClosedStates) {
        nextPayload.closedAt = nextPayload.closedAt || new Date();
        nextPayload.closedBy = nextPayload.closedBy || user?._id;
        if (!Object.prototype.hasOwnProperty.call(nextPayload, 'closureReason')) {
            nextPayload.closureReason = nextStatus === 'Completed' ? 'Placement completed' : 'Placement terminated';
        }
    }

    if (isReopening) {
        nextPayload.closedAt = null;
        nextPayload.closedBy = null;
        nextPayload.closureReason = '';
        nextPayload.closureNote = '';
    }

    return nextPayload;
}

export async function recheckPendingPlacementVisits(placement, req) {
    const association = [{ placement: placement._id }];
    // Legacy visits have no placement reference; only associate within known placement dates.
    if (placement.status === 'Active' && placement.startDate && placement.endDate) {
        association.push({ placement: null, visitDate: { $gte: placement.startDate, $lte: placement.endDate } });
    }
    const visits = await MonitoringVisit.find({ learner: placement.learner, institution: placement.institution,
        gpsReviewStatus: 'PendingReview', $or: association });
    for (const visit of visits) {
        const verification = monitoringLocationCheck(visit.submittedLocation, placement);
        const before = { locationVerified: visit.locationVerified, gpsReviewStatus: visit.gpsReviewStatus, distanceFromSite: visit.distanceFromSite };
        const unset = Object.fromEntries(Object.entries(verification).filter(([, value]) => value === undefined).map(([key]) => [key, 1]));
        const fields = Object.fromEntries(Object.entries(verification).filter(([, value]) => value !== undefined));
        const updated = await MonitoringVisit.findOneAndUpdate({ _id: visit._id, gpsReviewStatus: 'PendingReview' },
            { $set: { ...fields, placement: placement._id }, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: 'after' });
        if (updated) await logAuditEvent({ req, action: 'UPDATE', entityType: 'MonitoringVisit', entityId: visit._id,
            summary: 'Rechecked pending visit against updated workplace coordinates', before, after: verification,
            metadata: { placementId: placement._id, coordinates: placement.coordinates } });
    }
}

router.put('/placements/:id', userAssignmentMutation(async (req, res) => {
    try {
        if (!['Admin', 'Manager', 'Staff'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Access denied' });
        const filter = { _id: req.params.id, institution: req.user.institution };
        const initial = await Placement.findOne(filter);
        if (!initial) return res.status(404).json({ message: 'Placement not found' });
        const initialValue = initial.toObject ? initial.toObject() : initial;
        const nextLocation = { ...initialValue, ...req.body, status: req.body.status || initial.status };
        let nextCoordinates;
        const locationChange = Object.hasOwn(req.body, 'coordinates') || Object.hasOwn(req.body, 'worksiteMode');
        const adminLocationApproval = req.user.role === 'Admin' && req.body.approveLocationException === true;
        try {
            nextCoordinates = normalizeCoordinates(req.body.coordinates ?? initial.coordinates);
            normalizeCoordinates(nextCoordinates, !adminLocationApproval && worksiteRequiresCoordinates(nextLocation));
        }
        catch (error) { return res.status(400).json({ message: error.message }); }
        if (locationChange && !nextCoordinates && !isFlexibleWorksite(nextLocation.worksiteMode) && !adminLocationApproval) {
            return res.status(400).json({ message: 'Workplace coordinates are required, or an Institution Admin must approve provisional GPS verification.' });
        }
        if (req.body.status && req.body.status !== initial.status && req.user.role === 'Staff') return res.status(403).json({ message: 'Only institution management may change placement status.' });
        const key = placementOperationKey(req.user, 'edit', { id: req.params.id, command: crypto.randomUUID() });
        const plan = await runPlacementOperation(key, async () => {
            const existing = await Placement.findOne(filter);
            if (!existing || existing.archivedAt) throw placementError('Archived or missing placements cannot be edited.');
            if (existing.replacementPlacement) throw placementError('Transferred placements are historical records and cannot be edited.');
            if (Number(req.body.sourceVersion) !== (existing.workflowVersion || 0)) throw placementError('Placement changed. Close and reopen the form before saving.');
            if (await PlacementTransfer.exists({ placement: existing._id, status: { $in: ['Pending', 'Scheduled'] } })) throw placementError('Cancel the pending workplace change before editing placement details.');
            if (req.body.companyName !== undefined && req.body.companyName !== existing.companyName) throw placementError('Use Change workplace to change the employer.', 400);
            if (req.user.role === 'Staff' && req.body.status && req.body.status !== existing.status) throw placementError('Only institution management may change placement status.', 403);
            const fields = { ...placementInput(req.body) };
            delete fields.partner;
            for (const field of ['locationVerificationStatus', 'locationVerificationDueDate', 'locationExceptionApprovedBy', 'locationExceptionApprovedAt']) delete fields[field];
            if (locationChange) {
                if (nextCoordinates) {
                    fields.coordinates = nextCoordinates;
                    fields.locationVerificationStatus = coordinateStatus(nextCoordinates);
                    fields.locationVerificationDueDate = undefined;
                } else if (adminLocationApproval) {
                    fields.coordinates = undefined;
                    fields.locationVerificationStatus = isFlexibleWorksite(nextLocation.worksiteMode) ? 'NotApplicableMobile' : 'Provisional';
                    fields.locationVerificationDueDate = isFlexibleWorksite(nextLocation.worksiteMode) ? undefined : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
                    fields.locationExceptionApprovedBy = req.user._id;
                    fields.locationExceptionApprovedAt = new Date();
                }
            }
            for (const field of ['status', 'closureReason', 'closureNote']) if (Object.hasOwn(req.body, field)) fields[field] = req.body[field];
            if (Object.hasOwn(fields, 'placementRegion')) {
                Object.assign(fields, await delegationChangesForRegion(existing, fields.placementRegion));
            }
            const payload = applyPlacementClosureMetadata(existing, fields, req.user);
            const merged = new Placement({ ...existing.toObject(), ...payload });
            validatePlacementDates(merged.startDate, merged.endDate);
            await merged.validate();
            const activatesOrReschedules = merged.status === 'Active' && (existing.status !== 'Active' || ['startDate', 'endDate', 'academicYear'].some(field => Object.hasOwn(req.body, field) && (field.endsWith('Date') ? new Date(req.body[field]).getTime() !== new Date(existing[field]).getTime() : req.body[field] !== existing[field])));
            if (activatesOrReschedules) await preparePlacementActivation(req, { ...merged.toObject(), overrideWelWindow: req.body.overrideWelWindow }, [String(existing.learner)], existing._id);
            return { placements: [{ id: existing._id, insert: false, values: payload }], learnerIds: [existing.learner], partnerIds: [existing.partner].filter(Boolean), before: existing.toObject(), actor: { id: req.user._id, institution: req.user.institution, role: req.user.role }, override: req.user.role === 'Admin' && req.body.overrideWelWindow === true };
        });
        const updated = await Placement.findOne(filter);
        if (Object.hasOwn(req.body, 'coordinates') && hasCoordinates(updated.coordinates)) await recheckPendingPlacementVisits(updated, req);
        await notifyPreviousDelegate(plan.before, updated, req.user);
        if (plan.before.status !== 'Active' && updated.status === 'Active') {
            await notifyGuardianUpdates({ type: 'placement', records: [{ ...updated.toObject(), _id: `${updated._id}:activation:${updated.workflowVersion}` }], sender: req.user._id });
        }
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'Placement', entityId: req.params.id, summary: 'Updated placement and reconciled operational links', before: plan.before, after: updated, metadata: { operationKey: key } });
        res.json(updated);
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
}));

router.put('/placements/:id/owner', userAssignmentMutation(async (req, res) => {
    try {
        if (!canManageOperationalOwnership(req.user)) {
            return res.status(403).json({ message: 'You do not have permission to assign placement owners' });
        }

        const filter = await getFilter(req.user);
        const placement = await Placement.findOne({ _id: req.params.id, ...filter });
        if (!placement) {
            return res.status(404).json({ message: 'Placement not found or unauthorized' });
        }

        const { ownerId } = req.body;
        let owner = null;
        if (ownerId) {
            owner = await User.findOne({ _id: ownerId, institution: placement.institution, status: 'Active', role: { $in: ['Admin', 'Manager', 'Staff'] } }).select('_id name role institution');
            if (!owner) {
                return res.status(400).json({ message: 'Selected owner is invalid for this placement' });
            }
        }

        const before = placement.toObject();
        placement.owner = owner?._id || undefined;
        await placement.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'Placement',
            entityId: placement._id,
            summary: `Updated operational owner for placement ${placement._id}`,
            before,
            after: placement,
            changedFields: ['owner'],
        });

        const populatedPlacement = await Placement.findById(placement._id)
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('partner', 'name')
            .populate('owner', 'name role institution');

        res.json(populatedPlacement);
    } catch (error) {
        console.error('Error updating placement owner:', error);
        res.status(500).json({ message: 'Error updating placement owner' });
    }
}));

router.put('/placements/:id/partner-supervisor', requireRole('SuperAdmin'), userAssignmentMutation(async (req, res) => {
    try {
        const placement = await Placement.findById(req.params.id).populate('partner', 'name');
        if (!placement) {
            return res.status(404).json({ message: 'Placement not found' });
        }

        const { supervisorId } = req.body;
        let supervisor = null;
        if (supervisorId) {
            supervisor = await User.findOne({
                _id: supervisorId,
                role: 'IndustryPartner',
                partnerId: placement.partner,
                status: 'Active',
            }).select('_id name email');

            if (!supervisor) {
                return res.status(400).json({ message: 'Selected supervisor is invalid for this placement' });
            }
        }

        const before = placement.toObject();
        placement.partnerSupervisor = supervisor?._id || null;
        await placement.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'Placement',
            entityId: placement._id,
            summary: `Updated partner supervisor for placement ${placement._id}`,
            before,
            after: placement,
            changedFields: ['partnerSupervisor'],
        });

        res.json(placement);
    } catch (error) {
        console.error('Error updating admin partner supervisor assignment:', error);
        res.status(500).json({ message: 'Error updating partner supervisor assignment' });
    }
}));

// ==================== CROSS-REGION DELEGATION ====================
const notifyPreviousDelegate = async (before, placement, user) => {
    const previous = before.delegate?._id || before.delegate;
    if (!previous || previous.toString() === placement.delegate?.toString()) return;
    await notifyUsers({ recipientIds: [previous.toString()], sender: user._id, type: 'visit',
        title: 'Delegation ended', message: `Your monitoring assignment at ${placement.companyName} has ended.`,
        link: '/placements?view=delegated' });
};

// Assign or remove a delegate on a placement
router.put('/placements/:id/delegate', userAssignmentMutation(async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for placement delegation.' });
        }
        const filter = await getFilter(req.user);
        const placement = await Placement.findOne({ _id: req.params.id, ...filter })
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('owner', 'name institution');
        if (!placement) {
            return res.status(404).json({ message: 'Placement not found or unauthorized' });
        }

        // Only Admin, Manager, or RegionalAdmin can assign delegates
        if (!['Admin', 'Manager', 'SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'You do not have permission to assign delegates' });
        }

        const { delegateId } = req.body;
        const sourceVersion = Number(req.body.sourceVersion);
        if (!Number.isInteger(sourceVersion) || sourceVersion < 0) {
            return res.status(400).json({ message: 'Placement version is required. Refresh the placement list and try again.' });
        }
        if (sourceVersion !== (placement.workflowVersion || 0)) {
            return res.status(409).json({ message: 'Placement changed. Refresh the placement list before updating its delegate.' });
        }
        const before = placement.toObject();
        if (delegateId && placement.status !== 'Active') return res.status(400).json({ message: 'Only active placements can be delegated.' });

        if (!delegateId) {
            const updatedPlacement = await Placement.findOneAndUpdate(
                { _id: placement._id, ...filter, ...delegationVersionFilter(sourceVersion) },
                { $unset: { delegate: 1, delegatedAt: 1, delegatedBy: 1, delegateInstitution: 1 }, $inc: { workflowVersion: 1 } },
                { returnDocument: 'after', runValidators: true }
            );
            if (!updatedPlacement) return res.status(409).json({ message: 'Placement changed. Refresh the placement list before updating its delegate.' });

            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'Placement',
                entityId: placement._id,
                summary: `Removed delegate from placement ${placement._id}`,
                before,
                after: updatedPlacement,
                changedFields: ['delegate', 'delegatedAt', 'delegatedBy', 'delegateInstitution'],
            });

            await notifyPreviousDelegate(before, updatedPlacement, req.user);
            return res.json(updatedPlacement);
        }

        // Validate delegate is a Staff/Manager/Admin at an institution in the placement region
        const placementRegion = placement.placementRegion;
        if (!placementRegion) {
            return res.status(400).json({ message: 'Placement region must be set before assigning a delegate. Please edit the placement and set the placement region.' });
        }

        const delegateUser = await findEligibleDelegate(delegateId, placementRegion);

        if (!delegateUser) {
            return res.status(400).json({ message: 'Selected delegate must be an active staff member at an institution in the placement region' });
        }

        const updatedPlacement = await Placement.findOneAndUpdate(
            { _id: placement._id, ...filter, ...delegationVersionFilter(sourceVersion) },
            { $set: { delegate: delegateUser._id, delegatedAt: new Date(), delegatedBy: req.user._id, delegateInstitution: delegateUser.institution }, $inc: { workflowVersion: 1 } },
            { returnDocument: 'after', runValidators: true }
        );
        if (!updatedPlacement) return res.status(409).json({ message: 'Placement changed. Refresh the placement list before updating its delegate.' });

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'Placement',
            entityId: placement._id,
            summary: `Assigned delegate ${delegateUser.name} for placement ${placement._id}`,
            before,
            after: updatedPlacement,
            changedFields: ['delegate', 'delegatedAt', 'delegatedBy', 'delegateInstitution'],
        });

        // Notify the delegate
        await notifyPreviousDelegate(before, updatedPlacement, req.user);
        await notifyUsers({
            recipientIds: [delegateUser._id.toString()],
            sender: req.user._id,
            type: 'visit',
            title: 'Cross-Region Delegation Assignment',
            message: `You have been assigned as the delegate supervisor for ${placement.learner?.name || 'a learner'} (${placement.learner?.trackingId || ''}) from ${placement.institution}. Please conduct monitoring visits at ${placement.companyName}.`,
            link: '/placements?view=delegated',
        });

        const regionalAdminIds = await regionalAdminIdsForRegion(placementRegion).catch(error => {
            console.error('Unable to resolve Regional Admin delegation recipients:', error);
            return [];
        });
        await notifyUsers({
            recipientIds: regionalAdminIds,
            sender: req.user._id,
            type: 'placement',
            title: `Cross-Region Delegation in ${placementRegion}`,
            message: `${placement.learner?.name || 'A learner'} (${placement.learner?.trackingId || 'tracking ID unavailable'}) from ${placement.institution} has been assigned to ${delegateUser.name} at ${delegateUser.institution} for monitoring at ${placement.companyName}.`,
            link: '/activity-log',
            dedupeKey: `cross-region-delegation:${placement._id}:${updatedPlacement.workflowVersion}`,
        });
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'CrossRegionDelegation',
            entityId: placement._id,
            summary: `Assigned ${delegateUser.name} to monitor ${placement.learner?.name || 'a learner'} in ${placementRegion}`,
            after: {
                placement: placement._id,
                learner: placement.learner?._id || placement.learner,
                learnerName: placement.learner?.name || '',
                trackingId: placement.learner?.trackingId || '',
                workplace: placement.companyName,
                originatingInstitution: placement.institution,
                placementRegion,
                delegate: delegateUser._id,
                delegateName: delegateUser.name,
                delegateInstitution: delegateUser.institution,
                assignedAt: updatedPlacement.delegatedAt,
            },
            metadata: {
                regionalAdminRecipientCount: regionalAdminIds.length,
                workflowVersion: updatedPlacement.workflowVersion,
            },
            changedFields: ['delegate', 'delegatedAt', 'delegatedBy', 'delegateInstitution'],
            scope: { institution: delegateUser.institution, region: placementRegion },
        });

        const populatedPlacement = await Placement.findById(placement._id)
            .populate('learner', 'name trackingId firstName lastName')
            .populate('partner', 'name sector region')
            .populate('delegate', 'name role institution')
            .populate('owner', 'name role institution');

        res.json(populatedPlacement);
    } catch (error) {
        console.error('Error updating placement delegate:', error);
        res.status(500).json({ message: 'Error updating placement delegate' });
    }
}));

// Get placements delegated to the current user
router.get('/placements/:id/delegated-learner', async (req, res) => {
    try {
        if (!canLogMonitoringVisit(req.user)) return res.status(403).json({ message: 'Access denied' });
        const placement = await Placement.findOne({ _id: req.params.id, delegate: req.user._id, status: 'Active' })
            .select('learner companyName location startDate endDate institution coordinates')
            .populate('learner', 'firstName middleName lastName trackingId program year institution');
        if (!placement?.learner) return res.status(404).json({ message: 'Active delegation not found' });
        res.json({ placement, learner: { ...placement.learner.toObject(), name: buildLearnerDisplayName(placement.learner) } });
    } catch (error) { res.status(500).json({ message: 'Unable to load delegated learner' }); }
});

router.get('/placements/delegated-to-me', async (req, res) => {
    try {
        if (!canLogMonitoringVisit(req.user)) return res.json([]);
        const placements = await Placement.find({
            delegate: req.user._id,
            status: 'Active',
        })
            .populate('learner', 'name trackingId firstName lastName program region institution')
            .populate('partner', 'name sector region')
            .populate('owner', 'name role institution')
            .populate('delegatedBy', 'name role')
            .sort({ delegatedAt: -1 });

        res.json(placements);
    } catch (error) {
        console.error('Error fetching delegated placements:', error);
        res.status(500).json({ message: 'Error fetching delegated placements' });
    }
});

// Candidate directory is derived from a placement in the manager's institution.
router.get('/placements/:id/delegate-candidates', async (req, res) => {
    try {
        if (!['Admin', 'Manager'].includes(req.user.role) || !req.user.institution) {
            return res.status(403).json({ message: 'Only originating institution management can view delegation candidates.' });
        }
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid placement ID' });
        const placement = await Placement.findOne({ _id: req.params.id, institution: req.user.institution })
            .select('placementRegion status');
        if (!placement) return res.status(404).json({ message: 'Placement not found or unauthorized' });
        if (placement.status !== 'Active') return res.status(409).json({ message: 'Only active placements can be delegated.' });
        if (!placement.placementRegion) return res.status(400).json({ message: 'Set the placement region before selecting a delegate.' });
        const institutionNames = await regionInstitutionNames(placement.placementRegion);

        const users = await User.find({
            role: { $in: delegationRoles },
            institution: { $in: institutionNames },
            status: 'Active',
        })
            .select('_id name role institution phone')
            .sort({ institution: 1, name: 1 })
            .lean();

        res.json(users.map(({ phone, ...candidate }) => ({
            ...candidate,
            ...(candidate.role === 'Manager' && phone?.trim() ? { phone: phone.trim() } : {}),
        })));
    } catch (error) {
        console.error('Error fetching delegation candidates:', error);
        res.status(500).json({ message: 'Error fetching delegation candidates' });
    }
});

router.delete('/placements/:id', async (req, res) => {
    try {
        if (!['Admin', 'Manager'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Only originating institution administrators and managers can archive placements.' });
        if (!await Placement.findOne({ _id: req.params.id, institution: req.user.institution })) return res.status(404).json({ message: 'Placement not found or unauthorized' });
        const key = placementOperationKey(req.user, 'archive', { id: req.params.id, command: crypto.randomUUID() });
        const plan = await runPlacementOperation(key, async () => {
            const placement = await Placement.findOne({ _id: req.params.id, institution: req.user.institution });
            if (!placement) throw placementError('Placement not found or unauthorized', 404);
            if (placement.status === 'Active') throw placementError('Complete or terminate the placement before archiving it.');
            return { placements: [{ id: placement._id, insert: false, values: { archivedAt: placement.archivedAt || new Date(), archivedBy: placement.archivedBy || req.user._id } }], learnerIds: [placement.learner], partnerIds: [placement.partner].filter(Boolean), before: placement.toObject() };
        });
        await logAuditEvent({ req, action: 'DELETE', entityType: 'Placement', entityId: req.params.id, summary: 'Archived placement; linked operational history retained', before: plan.before });
        res.json({ message: 'Placement archived. Linked history has been retained.' });
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
});

// ==================== ATTENDANCE LOGS ====================

router.get('/attendance-logs/learner-options', async (req, res) => {
    try {
        if (!['Admin', 'Manager', 'Staff'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Institution attendance learner options are not available for this role' });
        }

        const placementScope = await getPlacementScope(req.user);
        const activePlacements = await Placement.find({
            ...placementScope,
            status: 'Active',
        })
            .select('learner')
            .lean();

        const learnerIds = [...new Set(activePlacements
            .map((placement) => placement.learner?.toString())
            .filter(Boolean))];

        if (learnerIds.length === 0) {
            return res.json([]);
        }

        const learners = await Learner.find({
            _id: { $in: learnerIds },
            academicStatus: { $in: ['Active', 'Graduating'] },
            status: { $ne: 'Dropped' },
        })
            .select('firstName lastName middleName trackingId institution region program year status academicStatus')
            .sort({ lastName: 1, firstName: 1, middleName: 1, trackingId: 1 })
            .lean();

        return res.json(learners.map((learner) => ({
            ...learner,
            name: buildLearnerDisplayName(learner),
        })));
    } catch (error) {
        console.error('Error fetching attendance learner options:', error);
        return res.status(500).json({ message: 'Error fetching learners eligible for attendance' });
    }
});

router.get('/attendance-logs', async (req, res) => {
    try {
        const scope = await buildAttendanceScope(req.user);
        const { learnerId, placementId, status, entryType } = req.query;
        const query = { ...scope };

        if (req.query.exception === 'unsigned-overdue') query.$and = [...(query.$and || []), overdueSignOffFilter(new Date())];
        if (learnerId) query.learner = learnerId;
        if (placementId) query.placement = placementId;
        if (status) query.status = status;
        if (entryType) query.entryType = entryType;

        const logs = await AttendanceLog.find(query)
            .populate('learner', 'firstName middleName lastName trackingId program year')
            .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
            .populate('submittedBy', 'name role')
            .populate('signedOffBy', 'name role')
            .sort({ periodStart: -1, createdAt: -1 });

        res.json(logs);
    } catch (error) {
        console.error('Error fetching attendance logs:', error);
        res.status(500).json({ message: 'Error fetching attendance logs' });
    }
});

router.post('/attendance-logs', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for attendance logs.' });
        }
        const {
            learner: learnerId,
            entryType,
            periodStart,
            periodEnd,
            startTime,
            endTime,
            hoursWorked,
            tasksCompleted,
            skillsDemonstrated,
            notes,
            learnerSignatureName,
            facilitatorComment,
            facilitatorName,
            facilitatorSignatureName,
            facilitatorSignedAt,
        } = req.body;
        const validationError = validateAttendancePayload({
            entryType,
            periodStart,
            periodEnd,
            startTime,
            endTime,
            hoursWorked,
            tasksCompleted,
            skillsDemonstrated,
            learnerSignatureName,
            facilitatorName,
            facilitatorSignatureName,
            facilitatorSignedAt,
            userRole: req.user.role,
        });
        if (validationError) {
            return res.status(400).json({ message: validationError });
        }

        let learner = null;
        let placement = null;

        if (req.user.role === 'IndustryPartner') {
            placement = await Placement.findOne({
                learner: learnerId,
                partner: getPartnerId(req.user),
                status: 'Active',
            })
                .populate('partnerSupervisor', 'name')
                .sort({ startDate: -1 });

            if (!placement) {
                return res.status(404).json({ message: 'Active learner placement not found for this partner' });
            }

            if (!canActOnPartnerPlacement(req.user, placement)) {
                return res.status(403).json({ message: `This learner is assigned to ${placement.partnerSupervisor?.name || 'another supervisor'}` });
            }

            learner = await Learner.findById(learnerId);
        } else {
            if (!['Admin', 'Manager', 'Staff'].includes(req.user.role)) {
                return res.status(403).json({ message: 'You do not have permission to create attendance logs' });
            }

            const placementScope = await getPlacementScope(req.user);
            placement = await Placement.findOne({
                learner: learnerId,
                status: 'Active',
                ...placementScope,
            })
                .sort({ startDate: -1 });

            if (!placement) {
                return res.status(400).json({ message: 'Select a learner with an active placement before recording attendance' });
            }

            learner = await Learner.findById(learnerId);
        }

        if (!learner) {
            return res.status(404).json({ message: 'Learner not found or unauthorized' });
        }

        if (!placement) {
            return res.status(400).json({ message: 'Learner does not have an active placement record' });
        }

        const newLog = await AttendanceLog.create({
            learner: learner._id,
            placement: placement._id,
            partner: placement.partner,
            institution: learner.institution,
            entryType,
            periodStart,
            periodEnd,
            startTime: startTime || '',
            endTime: endTime || '',
            hoursWorked,
            tasksCompleted,
            skillsDemonstrated: skillsDemonstrated || '',
            notes: notes || '',
            learnerSignatureName: learnerSignatureName || learner.name,
            facilitatorComment: facilitatorComment || '',
            facilitatorName: req.user.role === 'IndustryPartner' ? '' : (facilitatorName || req.user.name),
            facilitatorSignatureName: req.user.role === 'IndustryPartner' ? '' : (facilitatorSignatureName || req.user.name),
            facilitatorSignedAt: req.user.role === 'IndustryPartner' ? undefined : (facilitatorSignedAt || new Date()),
            submittedBy: req.user._id,
            submittedSource: req.user.role === 'IndustryPartner' ? 'Partner' : 'Institution',
            status: req.user.role === 'IndustryPartner' ? 'SignedOff' : 'Pending',
            supervisorSignatureName: req.user.role === 'IndustryPartner' ? (req.user.name || '') : '',
            signedOffBy: req.user.role === 'IndustryPartner' ? req.user._id : undefined,
            signedOffAt: req.user.role === 'IndustryPartner' ? new Date() : undefined,
        });

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'AttendanceLog',
            entityId: newLog._id,
            summary: `Created ${entryType.toLowerCase()} attendance log for learner ${learner.name}`,
            after: newLog,
        });

        if (placement.partner && req.user.role !== 'IndustryPartner') {
            await notifyUsers({
                partnerId: placement.partner,
                sender: req.user._id,
                type: 'report',
                title: `Hours awaiting sign-off: ${learner.name}`,
                message: `${learner.name} has a new ${entryType.toLowerCase()} attendance entry ready for supervisor review.`,
                link: `/attendance-logs?learnerId=${learner._id}`,
            });
        }

        if (req.user.role === 'IndustryPartner') {
            await notifyUsers({
                institution: learner.institution,
                roles: ['Admin', 'Manager', 'Staff'],
                sender: req.user._id,
                type: 'report',
                title: `Supervisor-recorded attendance: ${learner.name}`,
                message: `${learner.name} has a new ${entryType.toLowerCase()} attendance entry recorded by the industry supervisor.`,
                link: `/attendance-logs?learnerId=${learner._id}`,
            });
        }

        const populated = await AttendanceLog.findById(newLog._id)
            .populate('learner', 'firstName middleName lastName trackingId program')
            .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
            .populate('submittedBy', 'name role')
            .populate('signedOffBy', 'name role');

        res.status(201).json(populated);
    } catch (error) {
        console.error('Error creating attendance log:', error);
        res.status(500).json({ message: 'Error creating attendance log' });
    }
});

router.put('/attendance-logs/:id', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for attendance logs.' });
        }
        const scope = await buildAttendanceScope(req.user);
        const attendanceLog = await AttendanceLog.findOne({ _id: req.params.id, ...scope });
        if (!attendanceLog) {
            return res.status(404).json({ message: 'Attendance log not found or unauthorized' });
        }
        const { clientUpdatedAt, ...requestBody } = req.body;

        if (req.user.role === 'IndustryPartner' && attendanceLog.submittedBy?.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'You can only edit attendance logs you submitted' });
        }

        if (attendanceLog.status === 'SignedOff') {
            if (req.user.role === 'IndustryPartner') {
                return res.status(400).json({ message: 'Signed-off entries cannot be edited' });
            }

            const coreFields = [
                'entryType', 'periodStart', 'periodEnd', 'startTime', 'endTime',
                'hoursWorked', 'tasksCompleted', 'skillsDemonstrated', 'notes',
                'learnerSignatureName'
            ];

            const hasCoreChanges = coreFields.some(field => {
                if (requestBody[field] === undefined) return false;
                if (field === 'periodStart' || field === 'periodEnd') {
                    return new Date(requestBody[field]).getTime() !== new Date(attendanceLog[field]).getTime();
                }
                const valA = String(requestBody[field]);
                const valB = attendanceLog[field] === undefined ? '' : String(attendanceLog[field]);
                return valA !== valB;
            });

            if (hasCoreChanges) {
                return res.status(400).json({ message: 'Core attendance fields cannot be modified on a signed-off entry' });
            }

            const {
                facilitatorComment,
                facilitatorName,
                facilitatorSignatureName,
                facilitatorSignedAt,
            } = requestBody;

            const validationError = validateAttendancePayload({
                entryType: attendanceLog.entryType,
                periodStart: attendanceLog.periodStart,
                periodEnd: attendanceLog.periodEnd,
                startTime: attendanceLog.startTime,
                endTime: attendanceLog.endTime,
                hoursWorked: attendanceLog.hoursWorked,
                tasksCompleted: attendanceLog.tasksCompleted,
                skillsDemonstrated: attendanceLog.skillsDemonstrated,
                learnerSignatureName: attendanceLog.learnerSignatureName,
                facilitatorComment,
                facilitatorName: facilitatorName || req.user.name,
                facilitatorSignatureName: facilitatorSignatureName || req.user.name,
                facilitatorSignedAt: facilitatorSignedAt || new Date(),
                userRole: req.user.role,
            });

            if (validationError) {
                return res.status(400).json({ message: validationError });
            }

            const before = attendanceLog.toObject();
            attendanceLog.facilitatorComment = facilitatorComment || '';
            attendanceLog.facilitatorName = facilitatorName || req.user.name || '';
            attendanceLog.facilitatorSignatureName = facilitatorSignatureName || req.user.name || '';
            attendanceLog.facilitatorSignedAt = facilitatorSignedAt || new Date();

            await attendanceLog.save();

            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'AttendanceLog',
                entityId: attendanceLog._id,
                summary: `Reviewed and signed-off attendance log ${attendanceLog._id}`,
                before,
                after: attendanceLog,
            });

            const populated = await AttendanceLog.findById(attendanceLog._id)
                .populate('learner', 'firstName middleName lastName trackingId program')
                .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
                .populate('submittedBy', 'name role')
                .populate('signedOffBy', 'name role');

            return res.json(populated);
        }

        if (clientUpdatedAt && attendanceLog.updatedAt && new Date(attendanceLog.updatedAt) > new Date(clientUpdatedAt)) {
            return res.status(409).json(buildStaleUpdateConflict({
                entityType: 'AttendanceLog',
                currentRecord: attendanceLog.toObject(),
                clientPayload: requestBody,
                clientUpdatedAt,
                fields: ['entryType', 'periodStart', 'periodEnd', 'startTime', 'endTime', 'hoursWorked', 'tasksCompleted', 'skillsDemonstrated', 'notes', 'learnerSignatureName', 'facilitatorComment', 'facilitatorName', 'facilitatorSignatureName', 'facilitatorSignedAt'],
            }));
        }

        const {
            entryType,
            periodStart,
            periodEnd,
            startTime,
            endTime,
            hoursWorked,
            tasksCompleted,
            skillsDemonstrated,
            notes,
            learnerSignatureName,
            facilitatorComment,
            facilitatorName,
            facilitatorSignatureName,
            facilitatorSignedAt,
        } = requestBody;
        const validationError = validateAttendancePayload({
            entryType,
            periodStart,
            periodEnd,
            startTime,
            endTime,
            hoursWorked,
            tasksCompleted,
            skillsDemonstrated,
            learnerSignatureName,
            facilitatorName,
            facilitatorSignatureName,
            facilitatorSignedAt,
            userRole: req.user.role,
        });
        if (validationError) {
            return res.status(400).json({ message: validationError });
        }

        const before = attendanceLog.toObject();
        attendanceLog.entryType = entryType;
        attendanceLog.periodStart = periodStart;
        attendanceLog.periodEnd = periodEnd;
        attendanceLog.startTime = startTime || '';
        attendanceLog.endTime = endTime || '';
        attendanceLog.hoursWorked = hoursWorked;
        attendanceLog.tasksCompleted = tasksCompleted;
        attendanceLog.skillsDemonstrated = skillsDemonstrated || '';
        attendanceLog.notes = notes || '';
        attendanceLog.learnerSignatureName = learnerSignatureName || attendanceLog.learnerSignatureName || '';
        attendanceLog.facilitatorComment = facilitatorComment || '';
        attendanceLog.facilitatorName = req.user.role === 'IndustryPartner' ? '' : (facilitatorName || attendanceLog.facilitatorName || req.user.name || '');
        attendanceLog.facilitatorSignatureName = req.user.role === 'IndustryPartner' ? '' : (facilitatorSignatureName || attendanceLog.facilitatorSignatureName || req.user.name || '');
        attendanceLog.facilitatorSignedAt = req.user.role === 'IndustryPartner' ? undefined : (facilitatorSignedAt || attendanceLog.facilitatorSignedAt || new Date());
        attendanceLog.status = 'Pending';
        attendanceLog.supervisorComment = '';
        attendanceLog.supervisorSignatureName = '';
        attendanceLog.signedOffAt = undefined;
        attendanceLog.signedOffBy = undefined;
        if (req.user.role === 'IndustryPartner') {
            attendanceLog.submittedSource = 'Partner';
        }
        await attendanceLog.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'AttendanceLog',
            entityId: attendanceLog._id,
            summary: `Updated attendance log ${attendanceLog._id}`,
            before,
            after: attendanceLog,
        });

        const populated = await AttendanceLog.findById(attendanceLog._id)
            .populate('learner', 'firstName middleName lastName trackingId program')
            .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
            .populate('submittedBy', 'name role')
            .populate('signedOffBy', 'name role');

        res.json(populated);
    } catch (error) {
        console.error('Error updating attendance log:', error);
        res.status(500).json({ message: 'Error updating attendance log' });
    }
});

router.delete('/attendance-logs/:id', async (req, res) => {
    try {
        if (['SuperAdmin', 'RegionalAdmin'].includes(req.user.role)) {
            return res.status(403).json({ message: 'Oversight portal access is read-only for attendance logs.' });
        }
        const scope = await buildAttendanceScope(req.user);
        const attendanceLog = await AttendanceLog.findOne({ _id: req.params.id, ...scope });
        if (!attendanceLog) {
            return res.status(404).json({ message: 'Attendance log not found or unauthorized' });
        }

        if (req.user.role === 'IndustryPartner' && attendanceLog.submittedBy?.toString() !== req.user._id.toString()) {
            return res.status(403).json({ message: 'You can only delete attendance logs you submitted' });
        }

        if (attendanceLog.status === 'SignedOff') {
            return res.status(400).json({ message: 'Signed-off entries cannot be deleted' });
        }

        await AttendanceLog.deleteOne({ _id: attendanceLog._id });
        await logAuditEvent({
            req,
            action: 'DELETE',
            entityType: 'AttendanceLog',
            entityId: attendanceLog._id,
            summary: `Deleted attendance log ${attendanceLog._id}`,
            before: attendanceLog,
        });
        res.json({ message: 'Attendance log deleted' });
    } catch (error) {
        console.error('Error deleting attendance log:', error);
        res.status(500).json({ message: 'Error deleting attendance log' });
    }
});

router.post('/attendance-logs/bulk-action', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const { logIds, action } = req.body;
        const supervisorComment = (req.body.supervisorComment || '').trim();
        const supervisorSignatureName = (req.body.supervisorSignatureName || req.user.name || '').trim();

        if (!Array.isArray(logIds) || logIds.length === 0) {
            return res.status(400).json({ message: 'Select at least one attendance entry' });
        }
        if (!['sign-off', 'reject'].includes(action)) {
            return res.status(400).json({ message: 'Invalid attendance action' });
        }
        if (action === 'reject' && !supervisorComment) {
            return res.status(400).json({ message: 'A reason is required when returning an attendance entry' });
        }
        if (!supervisorSignatureName) {
            return res.status(400).json({ message: 'Supervisor signature name is required' });
        }

        const validLogIds = [...new Set(logIds.map(id => id?.toString()).filter(id => mongoose.Types.ObjectId.isValid(id)))];
        if (validLogIds.length === 0) {
            return res.status(400).json({ message: 'No valid attendance entries selected' });
        }

        const logs = await AttendanceLog.find({
            _id: { $in: validLogIds },
            partner: getPartnerId(req.user),
        })
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'partner partnerSupervisor');

        const foundIds = new Set(logs.map(log => log._id.toString()));
        const skipped = validLogIds
            .filter(id => !foundIds.has(id))
            .map(id => ({ id, reason: 'not_found' }));
        const updatedIds = [];

        for (const attendanceLog of logs) {
            if (!canActOnPartnerPlacement(req.user, attendanceLog.placement)) {
                skipped.push({ id: attendanceLog._id.toString(), reason: 'unauthorized_supervisor' });
                continue;
            }
            if (attendanceLog.status !== 'Pending' || attendanceLog.submittedSource === 'Partner') {
                skipped.push({ id: attendanceLog._id.toString(), reason: 'not_pending_partner_review' });
                continue;
            }

            const before = attendanceLog.toObject();
            attendanceLog.status = action === 'sign-off' ? 'SignedOff' : 'Rejected';
            attendanceLog.supervisorComment = supervisorComment;
            attendanceLog.supervisorSignatureName = supervisorSignatureName;
            attendanceLog.signedOffAt = new Date();
            attendanceLog.signedOffBy = req.user._id;
            await attendanceLog.save();
            updatedIds.push(attendanceLog._id.toString());

            await logAuditEvent({
                req,
                action: 'STATUS_CHANGE',
                entityType: 'AttendanceLog',
                entityId: attendanceLog._id,
                summary: `${action === 'sign-off' ? 'Signed off' : 'Rejected'} attendance log ${attendanceLog._id}`,
                before,
                after: attendanceLog,
            });

            const learnerName = buildLearnerDisplayName(attendanceLog.learner) || attendanceLog.learner?.trackingId || 'Learner unavailable';
            await notifyUsers({
                institution: attendanceLog.institution,
                sender: req.user._id,
                type: 'report',
                title: `${action === 'sign-off' ? 'Hours signed off' : 'Hours returned for review'}: ${learnerName}`,
                message: action === 'sign-off'
                    ? `${learnerName}'s attendance hours were signed off by the supervisor.`
                    : `${learnerName}'s attendance entry was returned by the supervisor.`,
                link: attendanceLog.learner?._id ? `/attendance-logs?learnerId=${attendanceLog.learner._id}` : '/attendance-logs',
            });
        }

        res.json({
            updatedCount: updatedIds.length,
            updatedIds,
            skipped,
        });
    } catch (error) {
        console.error('Error applying bulk attendance action:', error);
        res.status(500).json({ message: 'Error applying bulk attendance action' });
    }
});

router.put('/attendance-logs/:id/sign-off', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const attendanceLog = await AttendanceLog.findOne({
            _id: req.params.id,
            partner: getPartnerId(req.user),
        })
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'partner partnerSupervisor');

        if (!attendanceLog) {
            return res.status(404).json({ message: 'Attendance log not found' });
        }

        if (!canActOnPartnerPlacement(req.user, attendanceLog.placement)) {
            return res.status(403).json({ message: 'This placement is assigned to another supervisor' });
        }
        if (attendanceLog.status !== 'Pending' || attendanceLog.submittedSource === 'Partner') {
            return res.status(400).json({ message: 'Only pending institution-submitted entries can be signed off' });
        }

        const supervisorSignatureName = (req.body.supervisorSignatureName || req.user.name || '').trim();
        if (!supervisorSignatureName) {
            return res.status(400).json({ message: 'Supervisor signature name is required' });
        }

        const before = attendanceLog.toObject();
        attendanceLog.status = 'SignedOff';
        attendanceLog.supervisorComment = req.body.supervisorComment || '';
        attendanceLog.supervisorSignatureName = supervisorSignatureName;
        attendanceLog.signedOffAt = new Date();
        attendanceLog.signedOffBy = req.user._id;
        await attendanceLog.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'AttendanceLog',
            entityId: attendanceLog._id,
            summary: `Signed off attendance log ${attendanceLog._id}`,
            before,
            after: attendanceLog,
        });

        const learnerName = buildLearnerDisplayName(attendanceLog.learner) || attendanceLog.learner?.trackingId || 'Learner unavailable';
        await notifyUsers({
            institution: attendanceLog.institution,
            sender: req.user._id,
            type: 'report',
            title: `Hours signed off: ${learnerName}`,
            message: `${learnerName}'s attendance hours were signed off by the supervisor.`,
            link: attendanceLog.learner?._id ? `/attendance-logs?learnerId=${attendanceLog.learner._id}` : '/attendance-logs',
        });

        const populated = await AttendanceLog.findById(attendanceLog._id)
            .populate('learner', 'firstName middleName lastName trackingId program')
            .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
            .populate('submittedBy', 'name role')
            .populate('signedOffBy', 'name role');

        res.json(populated);
    } catch (error) {
        console.error('Error signing off attendance log:', error);
        res.status(500).json({ message: 'Error signing off attendance log' });
    }
});

router.put('/attendance-logs/:id/reject', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const attendanceLog = await AttendanceLog.findOne({
            _id: req.params.id,
            partner: getPartnerId(req.user),
        })
            .populate('learner', 'firstName middleName lastName trackingId')
            .populate('placement', 'partner partnerSupervisor');

        if (!attendanceLog) {
            return res.status(404).json({ message: 'Attendance log not found' });
        }

        if (!canActOnPartnerPlacement(req.user, attendanceLog.placement)) {
            return res.status(403).json({ message: 'This placement is assigned to another supervisor' });
        }
        if (attendanceLog.status !== 'Pending' || attendanceLog.submittedSource === 'Partner') {
            return res.status(400).json({ message: 'Only pending institution-submitted entries can be returned for review' });
        }

        const supervisorComment = (req.body.supervisorComment || '').trim();
        const supervisorSignatureName = (req.body.supervisorSignatureName || req.user.name || '').trim();
        if (!supervisorComment) {
            return res.status(400).json({ message: 'A reason is required when returning an attendance entry' });
        }
        if (!supervisorSignatureName) {
            return res.status(400).json({ message: 'Supervisor signature name is required' });
        }

        const before = attendanceLog.toObject();
        attendanceLog.status = 'Rejected';
        attendanceLog.supervisorComment = supervisorComment;
        attendanceLog.supervisorSignatureName = supervisorSignatureName;
        attendanceLog.signedOffAt = new Date();
        attendanceLog.signedOffBy = req.user._id;
        await attendanceLog.save();

        await logAuditEvent({
            req,
            action: 'STATUS_CHANGE',
            entityType: 'AttendanceLog',
            entityId: attendanceLog._id,
            summary: `Rejected attendance log ${attendanceLog._id}`,
            before,
            after: attendanceLog,
        });

        const learnerName = buildLearnerDisplayName(attendanceLog.learner) || attendanceLog.learner?.trackingId || 'Learner unavailable';
        await notifyUsers({
            institution: attendanceLog.institution,
            sender: req.user._id,
            type: 'report',
            title: `Hours returned for review: ${learnerName}`,
            message: `${learnerName}'s attendance entry was returned by the supervisor.`,
            link: attendanceLog.learner?._id ? `/attendance-logs?learnerId=${attendanceLog.learner._id}` : '/attendance-logs',
        });

        const populated = await AttendanceLog.findById(attendanceLog._id)
            .populate('learner', 'firstName middleName lastName trackingId program')
            .populate('placement', 'companyName supervisorName supervisorEmail startDate endDate status')
            .populate('submittedBy', 'name role')
            .populate('signedOffBy', 'name role');

        res.json(populated);
    } catch (error) {
        console.error('Error rejecting attendance log:', error);
        res.status(500).json({ message: 'Error rejecting attendance log' });
    }
});

// ==================== USERS (Admin/SuperAdmin only) ====================

router.get('/users/registry', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const sort = userRegistrySort(req.query);
        const filter = await getUserManagementFilter(req.user);
        const {
            role,
            status,
            institution,
            region,
            q,
            page: requestedPage,
            pageSize: requestedPageSize,
        } = req.query;

        if (role) filter.role = role;
        if (status) filter.status = status;

        // Optional filters may narrow the caller's scope, but must never replace it.
        if (institution) {
            if (req.user.role === 'SuperAdmin') {
                filter.institution = institution;
            } else if (req.user.role === 'Admin') {
                if (institution !== req.user.institution) {
                    return res.status(403).json({ message: 'Forbidden: Institution is outside your scope' });
                }
                filter.institution = req.user.institution;
            } else {
                const institutionInRegion = await Institution.exists({ name: institution, region: req.user.region });
                if (!institutionInRegion) {
                    return res.status(403).json({ message: 'Forbidden: Institution is outside your region' });
                }
                delete filter.$or;
                filter.institution = institution;
            }
        }

        if (region) {
            if (req.user.role === 'SuperAdmin') {
                filter.region = region;
            } else if (req.user.role === 'RegionalAdmin') {
                if (region !== req.user.region) {
                    return res.status(403).json({ message: 'Forbidden: Region is outside your scope' });
                }
            } else {
                return res.status(403).json({ message: 'Forbidden: Regional filtering is unavailable at institution scope' });
            }
        }
        if (q) {
            const escapedSearch = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (escapedSearch) {
                const searchRegex = new RegExp(escapedSearch, 'i');
                filter.$and = [{
                    $or: [
                        { name: searchRegex },
                        { email: searchRegex },
                        { institution: searchRegex },
                        { region: searchRegex },
                    ],
                }];
            }
        }

        const parsedPage = Number.parseInt(String(requestedPage || ''), 10);
        const parsedPageSize = Number.parseInt(String(requestedPageSize || ''), 10);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
            ? Math.min(parsedPageSize, 50)
            : 12;

        const [total, users] = await Promise.all([
            User.countDocuments(filter),
            User.find(filter)
                .populate('partnerId', 'name')
                .populate('linkedLearners', 'firstName middleName lastName trackingId institution')
                .sort(sort)
                .skip((page - 1) * pageSize)
                .limit(pageSize),
        ]);

        const items = await attachUserAuditSummaries(users);
        res.json({
            items,
            total,
            page,
            pageSize,
            totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
        });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error('Error fetching user registry:', error);
        res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/users/governance/overview', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const parsedAnomalyPage = Number.parseInt(String(req.query.anomalyPage || ''), 10);
        const parsedDormantPage = Number.parseInt(String(req.query.dormantPage || ''), 10);
        const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
        const anomalyPage = Number.isFinite(parsedAnomalyPage) && parsedAnomalyPage > 0 ? parsedAnomalyPage : 1;
        const dormantPage = Number.isFinite(parsedDormantPage) && parsedDormantPage > 0 ? parsedDormantPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0 ? Math.min(parsedPageSize, 25) : 6;

        const users = await User.find({})
            .populate('partnerId', 'name')
            .populate('linkedLearners', 'firstName middleName lastName trackingId institution');
        const enrichedUsers = await attachUserAuditSummaries(users);

        const roleCounts = enrichedUsers.reduce((acc, entry) => {
            acc[entry.role] = (acc[entry.role] || 0) + 1;
            return acc;
        }, {});

        const riskyAccounts = enrichedUsers.filter((entry) =>
            (entry.auditSummary?.failedLoginCount ?? 0) >= 5
            || (PRIVILEGED_USER_ROLES.includes(entry.role) && entry.status === 'Inactive')
            || (entry.auditSummary?.recentSensitiveActions?.length ?? 0) >= 3
        );

        const dormantPrivilegedAccounts = enrichedUsers
            .filter((entry) => PRIVILEGED_USER_ROLES.includes(entry.role) && entry.status === 'Active')
            .filter((entry) => {
                if (!entry.lastLoginAt) return true;
                return (Date.now() - new Date(entry.lastLoginAt).getTime()) / (1000 * 60 * 60 * 24) >= 45;
            })
            .sort((a, b) => {
                const aTime = a.lastLoginAt ? new Date(a.lastLoginAt).getTime() : 0;
                const bTime = b.lastLoginAt ? new Date(b.lastLoginAt).getTime() : 0;
                return aTime - bTime;
            });

        const regionStats = Object.values(enrichedUsers.reduce((acc, entry) => {
            const region = entry.effectiveRegion || 'Unassigned';
            if (!acc[region]) {
                acc[region] = { region, totalUsers: 0, privilegedUsers: 0, invitedUsers: 0 };
            }
            acc[region].totalUsers += 1;
            if (PRIVILEGED_USER_ROLES.includes(entry.role)) acc[region].privilegedUsers += 1;
            if (entry.lifecycleStatus?.code === 'Invited') acc[region].invitedUsers += 1;
            return acc;
        }, {})).sort((a, b) => b.totalUsers - a.totalUsers);

        const anomalyStart = (anomalyPage - 1) * pageSize;
        const dormantStart = (dormantPage - 1) * pageSize;

        res.json({
            totalUsers: enrichedUsers.length,
            roleCounts,
            regionStats,
            riskyAccounts: {
                items: riskyAccounts.slice(anomalyStart, anomalyStart + pageSize),
                total: riskyAccounts.length,
                page: anomalyPage,
                totalPages: riskyAccounts.length > 0 ? Math.ceil(riskyAccounts.length / pageSize) : 0,
            },
            dormantPrivilegedAccounts: {
                items: dormantPrivilegedAccounts.slice(dormantStart, dormantStart + pageSize),
                total: dormantPrivilegedAccounts.length,
                page: dormantPage,
                totalPages: dormantPrivilegedAccounts.length > 0 ? Math.ceil(dormantPrivilegedAccounts.length / pageSize) : 0,
            },
        });
    } catch (error) {
        console.error('Error fetching user governance overview:', error);
        res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/users/regional-oversight', requireRole('RegionalAdmin'), async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const users = await User.find(filter).select('name email role status institution region invitationSentAt inviteAcceptedAt lastLoginAt passwordChangeRequired resetPasswordExpires');
        const enrichedUsers = users.map((entry) => withUserLifecycleMeta(entry)).map((entry) => ({
            ...entry,
            effectiveRegion: entry.region || '',
        }));

        const grouped = new Map();
        enrichedUsers.forEach((entry) => {
            const institution = entry.institution || 'Unassigned';
            const current = grouped.get(institution) || {
                institution,
                totalUsers: 0,
                activeUsers: 0,
                admins: 0,
                invited: 0,
                passwordResetsPending: 0,
                adminDetails: [],
            };

            current.totalUsers += 1;
            if (entry.status === 'Active') current.activeUsers += 1;
            if (entry.role === 'Admin') {
                if (entry.status === 'Active') current.admins += 1;
                current.adminDetails.push({
                    _id: entry._id,
                    name: entry.name,
                    email: entry.email,
                    status: entry.status,
                });
            }
            if (entry.lifecycleStatus?.code === 'Invited') current.invited += 1;
            if (entry.lifecycleStatus?.code === 'ResetPending' || entry.lifecycleStatus?.code === 'PasswordChangeRequired') {
                current.passwordResetsPending += 1;
            }

            grouped.set(institution, current);
        });

        const institutions = Array.from(grouped.values()).sort((a, b) => a.institution.localeCompare(b.institution));
        res.json({
            visibleUsers: enrichedUsers.length,
            institutions,
            summary: {
                institutions: institutions.length,
                institutionsMissingAdmin: institutions.filter((entry) => entry.admins === 0).length,
                invitedUsers: institutions.reduce((sum, entry) => sum + entry.invited, 0),
                passwordResetsPending: institutions.reduce((sum, entry) => sum + entry.passwordResetsPending, 0),
            },
        });
    } catch (error) {
        console.error('Error fetching regional user oversight:', error);
        res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/users/institution-team-overview', requireRole('Admin'), async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const users = await User.find(filter)
            .populate('partnerId', 'name')
            .populate('linkedLearners', 'firstName middleName lastName trackingId institution');
        const enrichedUsers = await attachUserAuditSummaries(users);
        const teamUsers = enrichedUsers.filter((entry) => ['Admin', 'Manager', 'Staff', 'Guardian'].includes(entry.role));
        const managers = teamUsers.filter((entry) => entry.role === 'Manager');
        const guardians = teamUsers.filter((entry) => entry.role === 'Guardian');
        const pendingInvites = teamUsers.filter((entry) => ['Invited', 'ResetPending', 'PasswordChangeRequired'].includes(entry.lifecycleStatus?.code || ''));
        const suspended = teamUsers.filter((entry) => entry.status === 'Inactive');
        const workloadOwners = teamUsers
            .filter((entry) => entry.role !== 'Admin' && entry.role !== 'Guardian')
            .map((entry) => ({
                ...entry,
                totalAssigned: (entry.workloadSummary?.learnersOwned ?? 0) + (entry.workloadSummary?.activePlacementsOwned ?? 0),
            }))
            .sort((a, b) => b.totalAssigned - a.totalAssigned);

        const suspendCandidates = teamUsers.filter((entry) => entry.status === 'Active' && ['Manager', 'Staff', 'Guardian'].includes(entry.role));
        const reassignmentCandidates = teamUsers
            .filter((entry) => ['Manager', 'Staff'].includes(entry.role))
            .filter((entry) =>
                (entry.workloadSummary?.learnersOwned ?? 0) > 0
                || (entry.workloadSummary?.activePlacementsOwned ?? 0) > 0
                || entry.role === 'Manager'
                || entry.role === 'Staff'
            )
            .sort((a, b) => {
                const aAssignments = (a.workloadSummary?.learnersOwned ?? 0) + (a.workloadSummary?.activePlacementsOwned ?? 0);
                const bAssignments = (b.workloadSummary?.learnersOwned ?? 0) + (b.workloadSummary?.activePlacementsOwned ?? 0);
                return bAssignments - aAssignments || a.name.localeCompare(b.name);
            });

        res.json({
            summary: {
                teamMembers: teamUsers.length,
                managers: managers.length,
                guardians: guardians.length,
                pendingInvites: pendingInvites.length,
                suspended: suspended.length,
            },
            teamUsers,
            workloadOwners: workloadOwners.slice(0, 8),
            suspendCandidates,
            reassignmentCandidates,
        });
    } catch (error) {
        console.error('Error fetching institution team overview:', error);
        res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/users', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const filter = await getUserManagementFilter(req.user);
        const users = await User.find(filter)
            .populate('partnerId', 'name')
            .populate('linkedLearners', 'firstName middleName lastName trackingId institution');
        const enrichedUsers = await attachUserAuditSummaries(users);
        res.json(enrichedUsers);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

router.post('/users', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), userAssignmentMutation(async (req, res) => {
    try {
        const privilegedConfirmation = requirePrivilegedRoleConfirmation(req.user, req.body);
        if (privilegedConfirmation) {
            return res.status(privilegedConfirmation.status).json(privilegedConfirmation);
        }

        const { password } = req.body;
        if (password && (typeof password !== 'string' || password.length < 6)) return res.status(400).json({ message: 'Password must be at least 6 characters' });
        const validation = await normalizeUserPayloadForRole(req.user, userInput(req.body));
        if (validation.message) {
            return res.status(validation.status || 400).json({ message: validation.message });
        }

        req.body = validation.normalized;
        const { role } = req.body;

        if (!password) {
            if (!isMailerConfigured()) {
                return res.status(503).json({ message: 'SMTP must be configured to create users without an explicit password' });
            }
            if (!req.body.email) {
                return res.status(400).json({ message: 'Email is required to send an account setup link' });
            }
            req.body.password = crypto.randomBytes(24).toString('hex');
        }

        const newUser = new User(req.body);
        await newUser.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'User',
            entityId: newUser._id,
            summary: `Created user ${newUser.name}`,
            after: newUser,
        });
        
        let emailDelivery = password ? 'not_requested' : 'sent';
        if (!password) {
            try {
                await issueSetupLink(newUser);
            } catch (mailError) {
                console.error('Account created but setup email delivery failed:', { userId: String(newUser._id), code: mailError?.code || 'MAIL_DELIVERY_FAILED' });
                emailDelivery = 'failed';
            }
        }

        const populatedUser = await User.findById(newUser._id)
          .populate('partnerId', 'name')
          .populate('linkedLearners', 'firstName middleName lastName trackingId institution');

        res.status(201).json({ ...withUserLifecycleMeta(populatedUser), emailDelivery });
    } catch (error) {
        console.error("Error creating user:", error);
        if (error.code === 11000) {
            return res.status(400).json({ message: 'Email already exists' });
        }
        res.status(500).json({ message: 'Error creating user', error: error.message });
    }
}));

router.put('/users/:id', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), userManagementMutation(async (req, res, assertLease) => {
    try {
        const userToUpdate = await User.findById(req.params.id).select('+sessionVersion');
        if (!userToUpdate) return res.status(404).json({ message: 'User not found' });

        // Scoping checks
        if (req.user.role === 'SuperAdmin') {
            // SuperAdmin can update any user
        } else if (req.user.role === 'RegionalAdmin') {
            // RegionalAdmin can only update users in institutions within their region
            const institutionMatches = userToUpdate.institution && (await Institution.exists({ name: userToUpdate.institution, region: req.user.region }));
            if (!(institutionMatches || userToUpdate.region === req.user.region)) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        } else {
            if (userToUpdate.institution !== req.user.institution) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        }

        // If password is provided, it will be hashed by the pre-save hook
        // We use save() instead of findByIdAndUpdate to trigger hooks
        const mergedPayload = {
            ...userToUpdate.toObject(),
            ...userInput(req.body),
            privilegedRoleConfirmed: req.body.privilegedRoleConfirmed === true,
        };
        if (req.body.password && (typeof req.body.password !== 'string' || req.body.password.length < 6)) return res.status(400).json({ message: 'Password must be at least 6 characters' });
        const privilegedConfirmation = requirePrivilegedRoleConfirmation(req.user, mergedPayload, userToUpdate);
        if (privilegedConfirmation) {
            return res.status(privilegedConfirmation.status).json(privilegedConfirmation);
        }
        const validation = await normalizeUserPayloadForRole(req.user, mergedPayload, userToUpdate);
        if (validation.message) {
            return res.status(validation.status || 400).json({ message: validation.message });
        }

        const before = userToUpdate.toObject();
        const updatePayload = userInput(validation.normalized);
        if (!updatePayload.password) {
            delete updatePayload.password;
        }

        const statusBeingDeactivated = before.status === 'Active' && updatePayload.status === 'Inactive';
        const scopeFields = ['role', 'institution', 'region', 'hqScopeType', 'partnerId', 'partnerPortalRole'];
        const scopeChanged = scopeFields.some(field => String(before[field] || '') !== String(updatePayload[field] || ''));
        if (String(req.user._id) === String(userToUpdate._id) && (updatePayload.status === 'Inactive' || updatePayload.role !== before.role)) {
            return res.status(409).json({ message: 'Ask another administrator to suspend or change the role of your own account.' });
        }
        if (before.role === 'SuperAdmin' && before.status === 'Active' && (updatePayload.role !== 'SuperAdmin' || updatePayload.status !== 'Active')
            && !(await User.exists({ _id: { $ne: userToUpdate._id }, role: 'SuperAdmin', status: 'Active' }))) {
            return res.status(409).json({ message: 'At least one active SuperAdmin must remain. Add another active SuperAdmin before changing this account.' });
        }
        if (statusBeingDeactivated || scopeChanged) {
            const impact = await getUserDeactivationImpact(userToUpdate._id);
            if (hasDeactivationBlockers(impact)) {
                return res.status(409).json({
                    message: 'Reassign this user’s work and release monitoring delegations before suspending the account or changing its role or scope.',
                    blockers: impact,
                });
            }
        }

        Object.assign(userToUpdate, updatePayload);
        const credentialsChanged = [...scopeFields, 'status', 'password', 'linkedLearners'].some(field => userToUpdate.isModified(field));
        if (credentialsChanged) userToUpdate.sessionVersion = (userToUpdate.sessionVersion || 0) + 1;
        await assertLease();
        await userToUpdate.save();
        if (credentialsChanged) await AuthSession.updateMany({ userId: userToUpdate._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.user._id, reason: 'Account access changed' } });
        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'User',
            entityId: userToUpdate._id,
            summary: `Updated user ${userToUpdate.name}`,
            before,
            after: userToUpdate,
        });
        const populatedUser = await User.findById(userToUpdate._id)
            .populate('partnerId')
            .populate('linkedLearners', 'firstName middleName lastName trackingId institution');
        res.json(withUserLifecycleMeta(populatedUser));
    } catch (error) {
        console.error("Error updating user:", error);
        res.status(error.status || (['ValidationError', 'CastError'].includes(error.name) ? 400 : error.code === 11000 ? 409 : 500)).json({ message: error.status ? error.message : error.code === 11000 ? 'Email already exists' : 'Error updating user' });
    }
}));

router.post('/users/:id/send-setup-link', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const targetUser = await User.findById(req.params.id).populate('partnerId', 'name');
        if (!targetUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        const manageableRoles = getManageableUserRoles(req.user.role);
        if (!manageableRoles.includes(targetUser.role)) {
            return res.status(403).json({ message: 'Forbidden: You cannot manage this user account' });
        }

        if (req.user.role === 'RegionalAdmin') {
            const institutionMatches = targetUser.institution && (await Institution.exists({ name: targetUser.institution, region: req.user.region }));
            if (!(institutionMatches || targetUser.region === req.user.region)) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        } else if (req.user.role === 'Admin' && targetUser.institution !== req.user.institution) {
            return res.status(403).json({ message: 'Forbidden: Access denied' });
        }

        if (!isMailerConfigured()) {
            return res.status(503).json({ message: 'SMTP must be configured before setup links can be sent' });
        }
        await issueSetupLink(targetUser);

        await logAuditEvent({
            req,
            action: 'AUTH',
            entityType: 'User',
            entityId: targetUser._id,
            summary: `Sent access setup/reset link to ${targetUser.email}`,
            metadata: { lifecycleAction: 'SEND_SETUP_LINK' },
            changedFields: ['resetPasswordToken', 'resetPasswordExpires', 'passwordChangeRequired', 'invitationSentAt'],
        });

        res.json(withUserLifecycleMeta(targetUser));
    } catch (error) {
        console.error('Error sending setup/reset link:', error);
        res.status(500).json({ message: 'Error sending setup/reset link' });
    }
});

router.get('/users/:id/deactivation-impact', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const targetUser = await User.findById(req.params.id).select('_id role institution region');
        if (!targetUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        const manageableRoles = getManageableUserRoles(req.user.role);
        if (!manageableRoles.includes(targetUser.role)) {
            return res.status(403).json({ message: 'Forbidden: You cannot manage this user account' });
        }

        if (req.user.role === 'RegionalAdmin') {
            const institutionMatches = targetUser.institution && (await Institution.exists({ name: targetUser.institution, region: req.user.region }));
            if (!(institutionMatches || targetUser.region === req.user.region)) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        } else if (req.user.role === 'Admin' && targetUser.institution !== req.user.institution) {
            return res.status(403).json({ message: 'Forbidden: Access denied' });
        }

        const impact = await getUserDeactivationImpact(targetUser._id);
        res.json({
            message: hasDeactivationBlockers(impact)
                ? 'This user still owns active work that should be reassigned before deactivation.'
                : 'This user has no active blockers and can be deactivated.',
            blockers: impact,
        });
    } catch (error) {
        console.error('Error fetching deactivation impact:', error);
        res.status(500).json({ message: 'Error fetching deactivation impact' });
    }
});

router.get('/users/:id/reassignment-options', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const targetUser = await User.findById(req.params.id).select('_id role institution region partnerId');
        if (!targetUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        const manageableRoles = getManageableUserRoles(req.user.role);
        if (!manageableRoles.includes(targetUser.role)) {
            return res.status(403).json({ message: 'Forbidden: You cannot manage this user account' });
        }

        if (req.user.role === 'RegionalAdmin') {
            const institutionMatches = targetUser.institution && (await Institution.exists({ name: targetUser.institution, region: req.user.region }));
            if (!(institutionMatches || targetUser.region === req.user.region)) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        } else if (req.user.role === 'Admin' && targetUser.institution !== req.user.institution) {
            return res.status(403).json({ message: 'Forbidden: Access denied' });
        }

        const [ownerCandidates, supportAssignees, partnerSupervisors] = await Promise.all([
            getOperationalOwnerCandidates(req.user),
            canManageSupportAssignments(req.user) ? getVisibleSupportAssignees(req.user) : Promise.resolve([]),
            req.user.role === 'SuperAdmin' && targetUser.role === 'IndustryPartner' && targetUser.partnerId
              ? User.find({
                    partnerId: targetUser.partnerId,
                    role: 'IndustryPartner',
                    status: 'Active',
                    _id: { $ne: targetUser._id },
                }).select('_id name email')
              : Promise.resolve([]),
        ]);

        res.json({
            ownerCandidates,
            supportAssignees,
            partnerSupervisors,
        });
    } catch (error) {
        console.error('Error fetching reassignment options:', error);
        res.status(500).json({ message: 'Error fetching reassignment options' });
    }
});

router.put('/users/:id/delegations/:placementId/release', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), userManagementMutation(async (req, res, assertLease) => {
    const target = await User.findOne({ _id: req.params.id, ...await getUserManagementFilter(req.user) }).select('_id role');
    if (!target || !getManageableUserRoles(req.user.role).includes(target.role)) return res.status(404).json({ message: 'User not found in your management scope.' });
    await assertLease();
    const placement = await Placement.findOneAndUpdate({ _id: req.params.placementId, delegate: target._id, status: 'Active' }, {
        $unset: { delegate: 1, delegatedAt: 1, delegatedBy: 1, delegateInstitution: 1 }, $inc: { workflowVersion: 1 },
    }, { returnDocument: 'before' });
    if (!placement) return res.status(409).json({ message: 'This monitoring delegation has changed. Refresh the workload.' });
    await logAuditEvent({ req, action: 'UPDATE', entityType: 'Placement', entityId: placement._id,
        summary: 'Released monitoring delegation during account reassignment', before: placement,
        after: { ...placement.toObject(), delegate: null, delegatedAt: null, delegatedBy: null, delegateInstitution: '' },
        changedFields: ['delegate', 'delegatedAt', 'delegatedBy', 'delegateInstitution'], scope: { institution: placement.institution } });
    await notifyUsers({ recipientIds: [placement.owner, target._id], institution: placement.institution, roles: ['Admin', 'Manager'], sender: req.user._id, type: 'visit',
        title: 'Monitoring delegation released', message: `The monitoring delegation at ${placement.companyName} was released during an account update. The originating institution should assign a replacement officer.`, link: '/placements',
        dedupeKey: `delegate-release:${placement._id}:${placement.workflowVersion || 0}` });
    res.json({ message: 'Monitoring delegation released.' });
}));

router.delete('/users/:id', requireRole('Admin', 'SuperAdmin', 'RegionalAdmin'), userManagementMutation(async (req, res, assertLease) => {
    try {
        const userToDelete = await User.findById(req.params.id);
        if (!userToDelete) return res.status(404).json({ message: 'User not found' });
        if (!getManageableUserRoles(req.user.role).includes(userToDelete.role)) {
            return res.status(403).json({ message: 'Forbidden: You cannot manage this user role' });
        }

        if (req.user.role === 'SuperAdmin') {
            // SuperAdmin can delete any user
        } else if (req.user.role === 'RegionalAdmin') {
            const institutionMatches = userToDelete.institution && (await Institution.exists({ name: userToDelete.institution, region: req.user.region }));
            if (!(institutionMatches || userToDelete.region === req.user.region)) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        } else {
            // Regular Admin/Manager can only delete users from their own institution
            if (userToDelete.institution !== req.user.institution) {
                return res.status(403).json({ message: 'Forbidden: Access denied' });
            }
        }

        if (String(req.user._id) === String(userToDelete._id)) return res.status(409).json({ message: 'Ask another administrator to delete your account.' });
        if (userToDelete.role === 'SuperAdmin' && userToDelete.status === 'Active'
            && !(await User.exists({ _id: { $ne: userToDelete._id }, role: 'SuperAdmin', status: 'Active' }))) {
            return res.status(409).json({ message: 'At least one active SuperAdmin must remain.' });
        }
        const impact = await getUserDeactivationImpact(userToDelete._id);
        if (hasDeactivationBlockers(impact)) return res.status(409).json({ message: 'Reassign this user’s work and release monitoring delegations before deleting the account.', blockers: impact });
        await assertLease();
        await User.findByIdAndDelete(req.params.id);
        await AuthSession.updateMany({ userId: userToDelete._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.user._id, reason: 'Account deleted' } });
        await logAuditEvent({
            req,
            action: 'DELETE',
            entityType: 'User',
            entityId: userToDelete._id,
            summary: `Deleted user ${userToDelete.name}`,
            before: userToDelete,
        });
        res.json({ message: 'User deleted' });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Error deleting user' });
    }
}));

// ==================== MY INSTITUTION ====================

router.get('/my-institution', async (req, res) => {
    try {
        const inst = await Institution.findOne({ name: req.user.institution });
        if (!inst) return res.status(404).json({ message: 'Institution not found' });
        res.json(inst);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// ==================== INSTITUTIONS (SuperAdmin only) ====================

router.get('/institutions', requireRole('HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const filter = {};
        if (req.user.role === 'RegionalAdmin') {
            filter.region = req.user.region;
        } else if (isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Institution') {
            filter.name = req.user.institution;
        } else if (isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Region') {
            filter.region = req.user.region;
        }
        if (req.query.region && !filter.region) {
            filter.region = req.query.region;
        } else if (req.query.region && filter.region !== req.query.region) {
            return res.json([]);
        }
        const institutions = await Institution.find(filter).sort({ name: 1 }).lean();
        res.json(institutions);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

const institutionConflict = async (name, code, excludeId) => Institution.findOne({
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    $or: [
        { name: new RegExp(`^${escapeRegex(name)}$`, 'i') },
        { code: new RegExp(`^${escapeRegex(code)}$`, 'i') },
    ],
}).select('_id');

const institutionInputError = (error, res, fallback) => {
    if (error?.code === 11000) return res.status(409).json({ message: 'Institution name, code, or IDMS mapping is already in use' });
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
        return res.status(400).json({ message: Object.values(error.errors || {})[0]?.message || error.message });
    }
    console.error(fallback, error);
    return res.status(500).json({ message: fallback });
};

const institutionProgramsInput = (input, required = false) => {
    if (!Array.isArray(input) || input.length > 50) {
        return { message: 'Programmes must be a list of no more than 50 names' };
    }
    const programs = [];
    const seen = new Set();
    for (const value of input) {
        if (typeof value !== 'string' || value.trim().length < 2 || value.trim().length > 200) {
            return { message: 'Each programme must be a name between 2 and 200 characters' };
        }
        const program = value.trim();
        const key = program.toLocaleLowerCase('en');
        if (seen.has(key)) return { message: `Duplicate programme: ${program}` };
        seen.add(key);
        programs.push(program);
    }
    if (required && programs.length === 0) return { message: 'Select or add at least one programme' };
    return { programs };
};

router.post('/institutions', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const parsedPrograms = institutionProgramsInput(req.body.programs, true);
        if (parsedPrograms.message) return res.status(400).json({ message: parsedPrograms.message });
        const newInstitution = new Institution({ ...req.body, programs: parsedPrograms.programs });
        await newInstitution.validate();
        if (await institutionConflict(newInstitution.name, newInstitution.code)) {
            return res.status(409).json({ message: 'Institution name or code already exists' });
        }
        await newInstitution.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'Institution',
            entityId: newInstitution._id,
            summary: `Created institution ${newInstitution.name}`,
            after: newInstitution,
        });
        res.status(201).json(newInstitution);
    } catch (error) {
        return institutionInputError(error, res, 'Error creating institution');
    }
});

const parseInstitutionCsv = (csvText = '') => {
    const rows = [];
    let current = '';
    let row = [];
    let inQuotes = false;

    for (let i = 0; i < csvText.length; i += 1) {
        const char = csvText[i];
        const nextChar = csvText[i + 1];

        if (char === '"' && inQuotes && nextChar === '"') {
            current += '"';
            i += 1;
        } else if (char === '"') {
            inQuotes = !inQuotes;
        } else if (char === ',' && !inQuotes) {
            row.push(current.trim());
            current = '';
        } else if ((char === '\n' || char === '\r') && !inQuotes) {
            if (char === '\r' && nextChar === '\n') i += 1;
            row.push(current.trim());
            if (row.some((value) => value)) rows.push(row);
            row = [];
            current = '';
        } else {
            current += char;
        }
    }

    row.push(current.trim());
    if (row.some((value) => value)) rows.push(row);
    if (rows.length < 2) return [];

    const aliases = { institution: 'name', 'inst. code': 'code', 'institution code': 'code', 'programs (code - name)': 'programs' };
    const headers = rows[0].map((header) => {
        const normalized = header.replace(/^\uFEFF/, '').trim().toLowerCase();
        return aliases[normalized] || normalized;
    });
    return rows.slice(1).map((values) => {
        const record = {};
        headers.forEach((header, index) => {
            record[header] = values[index] || '';
        });
        return record;
    });
};

router.post('/institutions/import-csv', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const csvText = String(req.body.csv || '');
        if (!csvText.trim()) {
            return res.status(400).json({ message: 'CSV content is required' });
        }

        const records = parseInstitutionCsv(csvText);
        if (records.length === 0) {
            return res.status(400).json({ message: 'CSV must include a header row and at least one institution row' });
        }
        const headers = Object.keys(records[0]);
        const requiredFields = ['name', 'code', 'region', 'district', 'location'];
        const missingHeaders = requiredFields.filter((field) => !headers.includes(field));
        if (missingHeaders.length) {
            return res.status(400).json({ message: `CSV is missing columns: ${missingHeaders.join(', ')}` });
        }

        let createdCount = 0;
        const skipped = [];

        for (const [index, record] of records.entries()) {
            const missingFields = requiredFields.filter((field) => !record[field]);
            if (missingFields.length > 0) {
                skipped.push({ row: index + 2, reason: `Missing ${missingFields.join(', ')}` });
                continue;
            }

            const institution = new Institution({
                name: record.name,
                code: record.code,
                region: record.region === 'G. Accra' ? 'Greater Accra' : record.region,
                district: record.district,
                location: record.location,
                category: record.category || 'B',
                status: record.status?.toLowerCase().replace(/\s*\/\s*/g, '/') === 'day/boarding'
                    ? 'Day/Boarding' : (record.status || 'Day'),
                gender: record.gender || 'Mixed',
                calendarType: record.calendartype || record.calendar_type || 'Single Track',
                programs: (record.programs || '').split(/\r?\n|[|;]/).map((program) => program.trim()).filter(Boolean),
            });
            const validationError = institution.validateSync();
            if (validationError) {
                skipped.push({ row: index + 2, reason: Object.values(validationError.errors)[0]?.message || 'Invalid row' });
                continue;
            }
            try {
                if (await institutionConflict(institution.name, institution.code)) {
                    skipped.push({ row: index + 2, reason: 'Institution name or code already exists' });
                    continue;
                }
                await institution.save();
            } catch (error) {
                if (error?.code === 11000) {
                    skipped.push({ row: index + 2, reason: 'Institution name, code, or IDMS mapping already exists' });
                    continue;
                }
                console.error('Institution CSV import stopped:', error);
                return res.status(createdCount ? 207 : 500).json({
                    message: 'Import stopped after a database error; rows already created were retained',
                    createdCount,
                    skippedCount: skipped.length,
                    skipped,
                    failedRow: index + 2,
                });
            }
            createdCount += 1;

            await logAuditEvent({
                req,
                action: 'CREATE',
                entityType: 'Institution',
                entityId: institution._id,
                summary: `Imported institution ${institution.name} from CSV`,
                after: institution,
            });
        }

        res.status(201).json({
            createdCount,
            skippedCount: skipped.length,
            skipped,
        });
    } catch (error) {
        console.error('Error importing institutions CSV:', error);
        res.status(500).json({ message: 'Error importing institutions CSV' });
    }
});

router.put('/institutions/:id', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const existingInstitution = await Institution.findById(req.params.id);
        if (!existingInstitution) return res.status(404).json({ message: 'Institution not found' });
        if (req.body.name !== undefined && req.body.name !== existingInstitution.name) {
            return res.status(409).json({ message: 'Institution name cannot be changed because existing records reference it by name' });
        }
        const before = existingInstitution.toObject();
        if (Object.hasOwn(req.body, 'programs')) {
            const parsedPrograms = institutionProgramsInput(req.body.programs);
            if (parsedPrograms.message) return res.status(400).json({ message: parsedPrograms.message });
            existingInstitution.programs = parsedPrograms.programs;
        }
        const editable = ['code', 'region', 'district', 'location', 'category', 'status', 'gender', 'calendarType', 'idmsInstitutionId', 'idmsInstitutionName', 'idmsSyncEnabled'];
        for (const field of editable) if (Object.hasOwn(req.body, field)) existingInstitution[field] = req.body[field];
        await existingInstitution.validate();
        if (await institutionConflict(existingInstitution.name, existingInstitution.code, existingInstitution._id)) {
            return res.status(409).json({ message: 'Institution name or code already exists' });
        }
        await existingInstitution.save();
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'Institution', entityId: existingInstitution._id,
            summary: `Updated institution ${existingInstitution.name}`, before, after: existingInstitution });
        res.json(existingInstitution);
    } catch (error) {
        return institutionInputError(error, res, 'Error updating institution');
    }
});

router.delete('/institutions/:id', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const institution = await Institution.findById(req.params.id).select('_id');
        if (!institution) return res.status(404).json({ message: 'Institution not found' });
        return res.status(409).json({ message: 'Institutions cannot be deleted while records use their names as identifiers' });
    } catch (error) {
        return institutionInputError(error, res, 'Error deleting institution');
    }
});

// ==================== SUPER ADMIN OVERVIEW ====================

router.get('/admin/overview', requireRole('HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const cacheKey = getScopedCacheKey('admin-overview', req.user);
        if (req.query.refresh !== 'true') {
            const cached = readScopedCache(cacheKey);
            if (cached) {
                return res.json(actionCentreResponse(cached, req.query));
            }
        }

	        const filter = await getFilter(req.user);
	        const systemSettings = await getOrCreateSystemSettings();
	        const instFilter = Object.keys(filter).length > 0 ? { name: filter.institution } : {};
	        const supportScope = await getSupportTicketScope(req.user);
        const auditScope = await getAuditLogScope(req.user);
        const attendanceScope = await buildAttendanceScope(req.user);
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const now = new Date();
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const getSemesterNumber = (date) => (date.getMonth() < 6 ? 1 : 2);
        const getSemesterKey = (date) => `${date.getFullYear()}-S${getSemesterNumber(date)}`;
        const getSemesterLabel = (date) => `S${getSemesterNumber(date)} ${date.getFullYear()}`;
        const shiftSemester = (date, offset) => {
            const currentSemesterIndex = date.getFullYear() * 2 + (getSemesterNumber(date) - 1);
            const targetSemesterIndex = currentSemesterIndex + offset;
            const year = Math.floor(targetSemesterIndex / 2);
            const semester = (targetSemesterIndex % 2) + 1;
            return new Date(year, semester === 1 ? 0 : 6, 1);
        };

        // Aggregate stats per institution
        const institutionStats = await Learner.aggregate([
            { $match: filter },
            { $group: { 
                _id: '$institution', 
                totalLearners: { $sum: 1 },
                currentEnrolled: {
                    $sum: {
                        $cond: [
                            { $in: ['$academicStatus', ['Active', 'Graduating']] },
                            1,
                            0,
                        ],
                    },
                },
                academicActive: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Active'] }, 1, 0] } },
                academicGraduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
                academicGraduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
                placed: { $sum: { $cond: [{ $eq: ['$status', 'Placed'] }, 1, 0] } },
                pending: { $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] } },
                completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
                dropped: { $sum: { $cond: [{ $eq: ['$status', 'Dropped'] }, 1, 0] } },
            }},
            { $sort: { totalLearners: -1 } }
        ]);

        // Aggregate stats by region
        const regionalStatsBase = await Learner.aggregate([
            { $match: filter },
            { $group: { 
                _id: '$region', 
                totalLearners: { $sum: 1 },
                currentEnrolled: {
                    $sum: {
                        $cond: [
                            { $in: ['$academicStatus', ['Active', 'Graduating']] },
                            1,
                            0,
                        ],
                    },
                },
                academicGraduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
                academicGraduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
                placed: { $sum: { $cond: [{ $eq: ['$status', 'Placed'] }, 1, 0] } },
                completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
                institutions: { $addToSet: '$institution' }
            }},
            { $project: {
                region: '$_id',
                totalLearners: 1,
                currentEnrolled: 1,
                academicGraduating: 1,
                academicGraduated: 1,
                placed: 1,
                completed: 1,
                institutionCount: { $size: '$institutions' },
                placementRate: { 
                    $cond: [
                        { $gt: ['$totalLearners', 0] },
                        { $multiply: [{ $divide: ['$placed', '$totalLearners'] }, 100] },
                        0
                    ]
                },
                completionRate: {
                    $cond: [
                        { $gt: ['$totalLearners', 0] },
                        { $multiply: [{ $divide: ['$completed', '$totalLearners'] }, 100] },
                        0
                    ]
                }
            }},
            { $sort: { totalLearners: -1 } }
        ]);

        const currentSemesterStart = new Date(now.getFullYear(), now.getMonth() < 6 ? 0 : 6, 1);
        const nextSemesterStart = shiftSemester(currentSemesterStart, 1);
        const previousSemesterStart = shiftSemester(currentSemesterStart, -1);
        const sparklineSemesterStart = shiftSemester(currentSemesterStart, -3);

        const semesterRegionalPlacements = await Placement.aggregate([
            { $match: { ...filter, createdAt: { $gte: previousSemesterStart, $lt: nextSemesterStart } } },
            {
                $lookup: {
                    from: 'learners',
                    localField: 'learner',
                    foreignField: '_id',
                    as: 'learnerDoc'
                }
            },
            { $unwind: '$learnerDoc' },
            {
                $project: {
                    region: '$learnerDoc.region',
                    semesterBucket: {
                        $switch: {
                            branches: [
                                {
                                    case: {
                                        $and: [
                                            { $gte: ['$createdAt', currentSemesterStart] },
                                            { $lt: ['$createdAt', nextSemesterStart] }
                                        ]
                                    },
                                    then: 'current'
                                },
                                {
                                    case: {
                                        $and: [
                                            { $gte: ['$createdAt', previousSemesterStart] },
                                            { $lt: ['$createdAt', currentSemesterStart] }
                                        ]
                                    },
                                    then: 'previous'
                                }
                            ],
                            default: 'outside'
                        }
                    }
                }
            },
            { $match: { semesterBucket: { $ne: 'outside' } } },
            {
                $group: {
                    _id: { region: '$region', semesterBucket: '$semesterBucket' },
                    count: { $sum: 1 }
                }
            }
        ]);

        const regionalPlacementMovement = semesterRegionalPlacements.reduce((acc, item) => {
            const region = item._id.region || 'Unknown';
            if (!acc[region]) {
                acc[region] = { currentSemesterPlacements: 0, previousSemesterPlacements: 0 };
            }
            if (item._id.semesterBucket === 'current') {
                acc[region].currentSemesterPlacements = item.count;
            } else {
                acc[region].previousSemesterPlacements = item.count;
            }
            return acc;
        }, {});

        const regionalPlacementTrendRaw = await Placement.aggregate([
            { $match: { ...filter, createdAt: { $gte: sparklineSemesterStart, $lt: nextSemesterStart } } },
            {
                $lookup: {
                    from: 'learners',
                    localField: 'learner',
                    foreignField: '_id',
                    as: 'learnerDoc'
                }
            },
            { $unwind: '$learnerDoc' },
            {
                $group: {
                    _id: {
                        region: '$learnerDoc.region',
                        year: { $year: '$createdAt' },
                        semester: {
                            $cond: [
                                { $lte: [{ $month: '$createdAt' }, 6] },
                                1,
                                2
                            ]
                        }
                    },
                    count: { $sum: 1 }
                }
            }
        ]);

        const regionalPlacementTrend = regionalPlacementTrendRaw.reduce((acc, item) => {
            const region = item._id.region || 'Unknown';
            if (!acc[region]) {
                acc[region] = {};
            }
            acc[region][`${item._id.year}-S${item._id.semester}`] = item.count;
            return acc;
        }, {});

        const regionalStats = regionalStatsBase
            .map((regionStat) => {
                const movement = regionalPlacementMovement[regionStat.region || 'Unknown'] || {
                    currentSemesterPlacements: 0,
                    previousSemesterPlacements: 0,
                };
                const semesterOverSemesterDelta = movement.currentSemesterPlacements - movement.previousSemesterPlacements;
                const semesterOverSemesterPercent = movement.previousSemesterPlacements > 0
                    ? Math.round((semesterOverSemesterDelta / movement.previousSemesterPlacements) * 100)
                    : (movement.currentSemesterPlacements > 0 ? 100 : 0);
                const needsIntervention = regionStat.placementRate < 45 || regionStat.completionRate < 20 || semesterOverSemesterDelta < 0;
                const interventionReasons = [];
                if (regionStat.placementRate < 45) interventionReasons.push('Low placement rate');
                if (regionStat.completionRate < 20) interventionReasons.push('Low completion rate');
                if (semesterOverSemesterDelta < 0) interventionReasons.push('Placements falling semester-on-semester');

                return {
                    ...regionStat,
                    currentSemesterPlacements: movement.currentSemesterPlacements,
                    previousSemesterPlacements: movement.previousSemesterPlacements,
                    semesterOverSemesterDelta,
                    semesterOverSemesterPercent,
                    movementDirection: semesterOverSemesterDelta > 0 ? 'up' : semesterOverSemesterDelta < 0 ? 'down' : 'flat',
                    needsIntervention,
                    interventionReasons,
                    sparkline: Array.from({ length: 4 }, (_, offset) => {
                        const d = shiftSemester(currentSemesterStart, offset - 3);
                        const key = getSemesterKey(d);
                        return {
                            period: getSemesterLabel(d),
                            count: regionalPlacementTrend[regionStat.region || 'Unknown']?.[key] || 0,
                        };
                    }),
                };
            })
            .sort((a, b) => {
                if (b.placementRate !== a.placementRate) return b.placementRate - a.placementRate;
                return b.completionRate - a.completionRate;
            });

        // Users: RegionalAdmin users don't have 'institution', they have 'region'
        let totalUsers;
        if (req.user.role === 'RegionalAdmin') {
            totalUsers = await User.countDocuments({ $or: [{ institution: filter.institution }, { region: req.user.region }] });
        } else if (isScopedHQRole(req.user.role) && Object.keys(filter).length > 0) {
            totalUsers = await User.countDocuments(filter);
        } else {
            totalUsers = await User.countDocuments();
        }
        const totalLearners = await Learner.countDocuments(filter);
        const totalPlacements = await Placement.countDocuments(filter);
        const totalVisits = await MonitoringVisit.countDocuments(filter);
        // Semester Report filter scoped by institution names
        const reportFilter = Object.keys(filter).length > 0 ? { institution: filter.institution } : {};
        const reportPipeline = await SemesterReport.aggregate([
            { $match: reportFilter },
            { $group: { _id: '$status', count: { $sum: 1 } } },
            { $project: { _id: 0, status: '$_id', count: 1 } },
            { $sort: { status: 1 } },
        ]);
        const totalReports = reportPipeline.reduce((total, entry) => total + entry.count, 0);
        const institutions = await Institution.find(instFilter).sort({ name: 1 });
        const partnerFilter = await partnerVisibilityFilter(req.user);
        const totalPartners = await IndustryPartner.countDocuments(partnerFilter);
        const partnersDetails = await IndustryPartner.find(partnerFilter).sort({ createdAt: -1 });

        // Pending reports needing action from this user's role
        const pendingReports = req.user.role === 'RegionalAdmin'
            ? await SemesterReport.countDocuments({ ...reportFilter, status: 'Submitted' })
            : await SemesterReport.countDocuments({ ...reportFilter, status: 'Regional_Approved' });

        const approvalQueueFilter = req.user.role === 'RegionalAdmin'
            ? { ...reportFilter, status: 'Submitted' }
            : { ...reportFilter, status: 'Regional_Approved' };
        const approvalQueue = await SemesterReport.find(approvalQueueFilter)
            .sort({ createdAt: 1, _id: 1 })
            .select('institution semester academicYear yearGroup status createdAt submittedAt hqReviewStartedAt reviewHistory');
        const overdueApprovals = approvalQueue.filter(report => { const since = reviewStartedAt(report, req.user.role); return since && since <= sevenDaysAgo; }).length;
        const recentRejectedReports = await SemesterReport.find({ ...reportFilter, status: 'Rejected' })
            .sort({ updatedAt: -1 })
            .limit(5)
            .select('institution semester academicYear updatedAt');

        const unresolvedSupportFilter = {
            ...supportScope,
            status: { $in: ['Open', 'InProgress'] },
        };
        const [supportStats, supportCategoryBreakdown, supportRegionBreakdown, supportQueue] = await Promise.all([
            SupportTicket.aggregate([
                { $match: supportScope },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        open: { $sum: { $cond: [{ $eq: ['$status', 'Open'] }, 1, 0] } },
                        inProgress: { $sum: { $cond: [{ $eq: ['$status', 'InProgress'] }, 1, 0] } },
                        urgentOpen: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $eq: ['$priority', 'Urgent'] },
                                            { $in: ['$status', ['Open', 'InProgress']] },
                                        ],
                                    },
                                    1,
                                    0,
                                ],
                            },
                        },
                    },
                },
            ]),
            SupportTicket.aggregate([
                { $match: unresolvedSupportFilter },
                { $group: { _id: '$category', count: { $sum: 1 } } },
                { $project: { _id: 0, category: '$_id', count: 1 } },
                { $sort: { count: -1 } },
            ]),
            SupportTicket.aggregate([
                { $match: unresolvedSupportFilter },
                { $group: { _id: { $ifNull: ['$region', 'Unassigned'] }, count: { $sum: 1 } } },
                { $project: { _id: 0, region: '$_id', count: 1 } },
                { $sort: { count: -1 } },
            ]),
            SupportTicket.find(unresolvedSupportFilter)
                .populate('requester', 'name')
                .populate('assignedTo', 'name role')
                .populate('escalatedTo', 'name role')
                .sort({ lastActivityAt: 1, createdAt: 1, _id: 1 })
                .select('subject priority status institution region createdAt updatedAt lastActivityAt awaitingParty firstRespondedAt replies requester assignedTo escalatedTo escalationLevel firstResponseDueAt resolutionDueAt'),
        ]);
        const oldestOpenTicket = await SupportTicket.findOne(unresolvedSupportFilter)
            .sort({ createdAt: 1 })
            .select('createdAt');
        const oldestOpenTicketAgeDays = oldestOpenTicket
            ? Math.max(0, Math.floor((Date.now() - oldestOpenTicket.createdAt.getTime()) / (1000 * 60 * 60 * 24)))
            : 0;

        const recentSensitiveEventsFilter = {
            ...auditScope,
            $or: [
                { action: 'DELETE' },
                { action: 'AUTH' },
                { action: 'STATUS_CHANGE' },
                { entityType: 'User' },
            ],
        };
        const [auditEventCount, deleteEventCount, authEventCount, statusChangeEventCount, topActors, recentSensitiveEvents] = await Promise.all([
            AuditLog.countDocuments({ ...auditScope, createdAt: { $gte: sevenDaysAgo } }),
            AuditLog.countDocuments({ ...auditScope, action: 'DELETE', createdAt: { $gte: sevenDaysAgo } }),
            AuditLog.countDocuments({ ...auditScope, action: 'AUTH', createdAt: { $gte: sevenDaysAgo } }),
            AuditLog.countDocuments({ ...auditScope, action: 'STATUS_CHANGE', createdAt: { $gte: sevenDaysAgo } }),
            AuditLog.aggregate([
                { $match: { ...auditScope, createdAt: { $gte: sevenDaysAgo } } },
                {
                    $group: {
                        _id: { actorId: '$actorId', actorName: '$actorName', actorRole: '$actorRole' },
                        count: { $sum: 1 },
                    },
                },
                {
                    $project: {
                        _id: 0,
                        actorId: '$_id.actorId',
                        actorName: '$_id.actorName',
                        actorRole: '$_id.actorRole',
                        count: 1,
                    },
                },
                { $sort: { count: -1 } },
                { $limit: 5 },
            ]),
            AuditLog.find(recentSensitiveEventsFilter)
                .sort({ createdAt: -1 })
                .limit(6)
                .select('action entityType summary actorName actorRole institution createdAt'),
        ]);

        const [stalePendingLearners, placementsMissingSupervisor, pendingAttendanceSignOff, activePlacementsWithoutVisits] = await Promise.all([
            Learner.countDocuments({ $and: [filter, stalePendingFilter(now)] }),
            Placement.countDocuments({ $and: [filter, { status: 'Active', archivedAt: null }, missingSupervisorFilter] }),
            AttendanceLog.countDocuments({ $and: [attendanceScope, overdueSignOffFilter(now)] }),
            Placement.aggregate([...unvisitedPlacementPipeline(filter, now), { $count: 'count' }]),
        ]);

        const activeCalendarEvents = await AcademicCalendar.find({ isActive: true }).sort({ startDate: 1 });
        const upcomingDeadlines = activeCalendarEvents.filter(event => event.eventType === 'Deadline' && deadlineDueAt(event) >= now)
            .sort((a, b) => deadlineDueAt(a) - deadlineDueAt(b)).slice(0, 5).map(event => ({ ...event.toObject(), endDate: deadlineDueAt(event), daysRemaining: Math.max(0, Math.ceil((deadlineDueAt(event) - now) / 86400000)) }));
        const deadlineReports = await SemesterReport.find(reportFilter).select('institution semester academicYear yearGroup status updatedAt').lean();
        const deadlineRisk = buildDeadlineRisk(activeCalendarEvents, institutions, deadlineReports, now);

        const [
            academicActiveLearners,
            academicGraduatingLearners,
            academicGraduatedLearners,
            academicDroppedLearners,
            regionalCohortBreakdown,
            institutionCohortBreakdown,
            placementTrendRaw,
            genderDistributionRaw,
            programDistribution,
            learnersForProgress,
            activePlacementsForQuality,
        ] = await Promise.all([
            Learner.countDocuments({ ...filter, academicStatus: 'Active' }),
            Learner.countDocuments({ ...filter, academicStatus: 'Graduating' }),
            Learner.countDocuments({ ...filter, academicStatus: 'Graduated' }),
            Learner.countDocuments({ ...filter, academicStatus: 'Dropped' }),
            Learner.aggregate([
                { $match: filter },
                {
                    $group: {
                        _id: { region: '$region', intakeAcademicYear: { $ifNull: ['$intakeAcademicYear', 'Unspecified'] } },
                        totalLearners: { $sum: 1 },
                        currentEnrolled: {
                            $sum: {
                                $cond: [
                                    { $in: ['$academicStatus', ['Active', 'Graduating']] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        graduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
                        graduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
                        institutions: { $addToSet: '$institution' },
                    },
                },
                {
                    $project: {
                        _id: 0,
                        region: '$_id.region',
                        intakeAcademicYear: '$_id.intakeAcademicYear',
                        totalLearners: 1,
                        currentEnrolled: 1,
                        graduating: 1,
                        graduated: 1,
                        institutionCount: { $size: '$institutions' },
                    },
                },
                { $sort: { intakeAcademicYear: -1, region: 1 } },
            ]),
            Learner.aggregate([
                { $match: filter },
                {
                    $group: {
                        _id: {
                            institution: '$institution',
                            region: '$region',
                            intakeAcademicYear: { $ifNull: ['$intakeAcademicYear', 'Unspecified'] },
                        },
                        totalLearners: { $sum: 1 },
                        currentEnrolled: {
                            $sum: {
                                $cond: [
                                    { $in: ['$academicStatus', ['Active', 'Graduating']] },
                                    1,
                                    0,
                                ],
                            },
                        },
                        graduating: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduating'] }, 1, 0] } },
                        graduated: { $sum: { $cond: [{ $eq: ['$academicStatus', 'Graduated'] }, 1, 0] } },
                    },
                },
                {
                    $project: {
                        _id: 0,
                        institution: '$_id.institution',
                        region: '$_id.region',
                        intakeAcademicYear: '$_id.intakeAcademicYear',
                        totalLearners: 1,
                        currentEnrolled: 1,
                        graduating: 1,
                        graduated: 1,
                    },
                },
                { $sort: { intakeAcademicYear: -1, institution: 1 } },
            ]),
            Placement.aggregate([
                {
                    $match: {
                        ...filter,
                        createdAt: {
                            $gte: new Date(now.getFullYear(), now.getMonth() - 11, 1),
                        },
                    },
                },
                {
                    $group: {
                        _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
                        count: { $sum: 1 },
                    },
                },
                { $sort: { '_id.year': 1, '_id.month': 1 } },
            ]),
            Learner.aggregate([
                { $match: filter },
                { $group: { _id: { $ifNull: ['$gender', 'Unspecified'] }, count: { $sum: 1 } } },
                { $project: { _id: 0, gender: '$_id', count: 1 } },
                { $sort: { count: -1, gender: 1 } },
            ]),
            Learner.aggregate([
                { $match: filter },
                { $group: { _id: { $ifNull: ['$program', 'Unspecified'] }, count: { $sum: 1 } } },
                { $project: { _id: 0, program: '$_id', count: 1 } },
                { $sort: { count: -1, program: 1 } },
                { $limit: 10 },
            ]),
            Learner.find(filter)
                .select('firstName lastName middleName trackingId status academicStatus program year intakeAcademicYear institution owner createdAt')
                .populate('owner', 'name role institution'),
            Placement.find({ ...filter, status: 'Active', archivedAt: null }).select('_id learner partner startDate endDate createdAt closedAt'),
        ]);

        const learnerIdsForProgress = learnersForProgress.map((learner) => learner._id);
        const progressInstitutions = Array.from(new Set(learnersForProgress.map((learner) => learner.institution).filter(Boolean)));
        const activePlacementIdsForQuality = activePlacementsForQuality.map((placement) => placement._id);
        const activeLearnerIdsForQuality = activePlacementsForQuality.map((placement) => placement.learner);
        const [placementsForProgress, visitsForProgress, assessmentsForProgress, evaluationsForProgress, reportsForProgress] = learnerIdsForProgress.length > 0
            ? await Promise.all([
                Placement.find({ learner: { $in: learnerIdsForProgress } }).select('learner trackingId companyName partner sector location supervisorName supervisorPhone supervisorEmail startDate endDate status institution coordinates createdAt'),
                MonitoringVisit.find({ learner: { $in: learnerIdsForProgress } }).select('learner visitDate performanceRating attendanceStatus locationVerified gpsReviewStatus createdAt'),
                CompetencyAssessment.find({ learner: { $in: learnerIdsForProgress } }).select('learner assessmentDate overallScore institution createdAt'),
                EmployerEvaluation.find({ learner: { $in: learnerIdsForProgress } }).select('learner overallScore wouldHire evaluationDate createdAt'),
                SemesterReport.find({ institution: { $in: progressInstitutions } }).select('institution semester academicYear status createdAt'),
            ])
            : [[], [], [], [], []];

        const learnerProgressSummary = buildLearnerProgressSummary(
            learnersForProgress,
            placementsForProgress,
            visitsForProgress,
            assessmentsForProgress,
            evaluationsForProgress,
            reportsForProgress,
            systemSettings
        );

        const intakeCohorts = learnerProgressSummary.intakeCohorts;

        const placementTrend = [];
        for (let i = 11; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const year = d.getFullYear();
            const month = d.getMonth() + 1;
            const found = placementTrendRaw.find((entry) => entry._id.year === year && entry._id.month === month);
            placementTrend.push({
                name: monthNames[month - 1],
                year,
                month,
                count: found ? found.count : 0,
            });
        }

        const overallPlacementRate = totalLearners > 0
            ? Math.round((((institutionStats.reduce((sum, item) => sum + item.placed + item.completed, 0)) / totalLearners) * 100))
            : 0;
        const academicSummary = {
            currentEnrolled: academicActiveLearners + academicGraduatingLearners,
            active: academicActiveLearners,
            graduating: academicGraduatingLearners,
            graduated: academicGraduatedLearners,
            dropped: academicDroppedLearners,
        };
        let learnerQualitySummary = {
            activeLearnerCount: activePlacementsForQuality.length,
            overdueAttendanceRate: 0,
            monitoringCoverageRate: 0,
            gpsVerifiedRate: 0,
            avgVisitRating: 0,
            assessmentCompletionRate: 0,
            avgAssessmentScore: 0,
            employerEvaluationCoverageRate: 0,
            avgEmployerScore: 0,
            wouldHireRate: 0,
            assessmentScoreTrend: [],
            employerOutcomeTrend: [],
        };

        if (activePlacementsForQuality.length > 0) {
            const [
                attendanceLogsForQuality,
                visitsForQuality,
                assessmentsForQuality,
                evaluationsForQuality,
            ] = await Promise.all([
                AttendanceLog.find({ placement: { $in: activePlacementIdsForQuality } }).select('placement periodEnd status'),
                MonitoringVisit.find({ placement: { $in: activePlacementIdsForQuality } }).select('learner placement visitDate performanceRating locationVerified gpsReviewStatus'),
                CompetencyAssessment.find({ placement: { $in: activePlacementIdsForQuality } }).select('learner placement assessmentDate overallScore'),
                EmployerEvaluation.find({ learner: { $in: activeLearnerIdsForQuality } }).select('learner partner isCurrent evaluationDate overallScore wouldHire'),
            ]);

            const latestAttendanceByPlacement = new Map();
            attendanceLogsForQuality.forEach((log) => {
                const key = log.placement?.toString();
                if (!key) return;
                const current = latestAttendanceByPlacement.get(key);
                if (!current || new Date(log.periodEnd) > new Date(current.periodEnd)) {
                    latestAttendanceByPlacement.set(key, log);
                }
            });

            const latestVisitByPlacement = latestPlacementActivity(activePlacementsForQuality, visitsForQuality, 'visitDate', { now });
            const latestAssessmentByPlacement = latestPlacementActivity(activePlacementsForQuality, assessmentsForQuality, 'assessmentDate', { now });
            const latestEvaluationByPlacement = latestPlacementActivity(activePlacementsForQuality, evaluationsForQuality, 'evaluationDate', { employer: true, now });

            const nowTime = Date.now();
            let overdueAttendanceCount = 0;
            let monitoringCoveredCount = 0;
            let gpsVerifiedCount = 0;
            let visitRatingTotal = 0;
            let visitRatingCount = 0;
            let assessmentCompleteCount = 0;
            let assessmentScoreTotal = 0;
            let assessmentScoreCount = 0;
            let evaluationCompleteCount = 0;
            let evaluationScoreTotal = 0;
            let evaluationScoreCount = 0;
            let wouldHirePositiveCount = 0;

            activePlacementsForQuality.forEach((placement) => {
                const learnerId = placement.learner?.toString();
                if (!learnerId) return;

                const latestAttendance = latestAttendanceByPlacement.get(placement._id.toString());
                const latestVisit = latestVisitByPlacement.get(placement._id.toString());
                const latestAssessment = latestAssessmentByPlacement.get(placement._id.toString());
                const latestEvaluation = latestEvaluationByPlacement.get(placement._id.toString());

                const attendanceDueAt = latestAttendance
                    ? new Date(new Date(latestAttendance.periodEnd).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                    : placement.startDate
                        ? new Date(new Date(placement.startDate).getTime() + systemSettings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                        : null;
                const monitoringDueAt = latestVisit
                    ? new Date(new Date(latestVisit.visitDate).getTime() + systemSettings.monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
                    : placement.startDate
                        ? new Date(new Date(placement.startDate).getTime() + systemSettings.monitoringVisitCadenceDays * 24 * 60 * 60 * 1000)
                        : null;

                if (attendanceDueAt && attendanceDueAt.getTime() < nowTime) overdueAttendanceCount += 1;
                if (latestVisit && monitoringDueAt && monitoringDueAt.getTime() >= nowTime) monitoringCoveredCount += 1;
                if (latestVisit && ['Verified', 'ExceptionApproved'].includes(latestVisit.gpsReviewStatus || '')) gpsVerifiedCount += 1;
                if (typeof latestVisit?.performanceRating === 'number') {
                    visitRatingTotal += latestVisit.performanceRating;
                    visitRatingCount += 1;
                }
                if (latestAssessment) {
                    assessmentCompleteCount += 1;
                    assessmentScoreTotal += latestAssessment.overallScore || 0;
                    assessmentScoreCount += 1;
                }
                if (latestEvaluation) {
                    evaluationCompleteCount += 1;
                    evaluationScoreTotal += latestEvaluation.overallScore || 0;
                    evaluationScoreCount += 1;
                    if (latestEvaluation.wouldHire) wouldHirePositiveCount += 1;
                }
            });

            const trendMonthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const buildMonthlyTrend = (items, dateKey, scoreKey, extraMapper) => {
                const trend = [];
                for (let i = 5; i >= 0; i--) {
                    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
                    const year = d.getFullYear();
                    const month = d.getMonth();
                    const monthItems = items.filter((item) => {
                        const itemDate = item[dateKey] ? new Date(item[dateKey]) : null;
                        return itemDate && itemDate.getFullYear() === year && itemDate.getMonth() === month;
                    });
                    const scoreValues = monthItems
                        .map((item) => item[scoreKey])
                        .filter((value) => typeof value === 'number');
                    trend.push({
                        name: trendMonthNames[month],
                        count: monthItems.length,
                        avgScore: scoreValues.length > 0
                            ? Math.round((scoreValues.reduce((sum, value) => sum + value, 0) / scoreValues.length) * 10) / 10
                            : 0,
                        ...(extraMapper ? extraMapper(monthItems) : {}),
                    });
                }
                return trend;
            };

            learnerQualitySummary = {
                activeLearnerCount: activePlacementsForQuality.length,
                overdueAttendanceRate: Math.round((overdueAttendanceCount / activePlacementsForQuality.length) * 100),
                monitoringCoverageRate: Math.round((monitoringCoveredCount / activePlacementsForQuality.length) * 100),
                gpsVerifiedRate: Math.round((gpsVerifiedCount / activePlacementsForQuality.length) * 100),
                avgVisitRating: visitRatingCount > 0 ? Math.round((visitRatingTotal / visitRatingCount) * 10) / 10 : 0,
                assessmentCompletionRate: Math.round((assessmentCompleteCount / activePlacementsForQuality.length) * 100),
                avgAssessmentScore: assessmentScoreCount > 0 ? Math.round((assessmentScoreTotal / assessmentScoreCount) * 10) / 10 : 0,
                employerEvaluationCoverageRate: Math.round((evaluationCompleteCount / activePlacementsForQuality.length) * 100),
                avgEmployerScore: evaluationScoreCount > 0 ? Math.round((evaluationScoreTotal / evaluationScoreCount) * 10) / 10 : 0,
                wouldHireRate: evaluationCompleteCount > 0 ? Math.round((wouldHirePositiveCount / evaluationCompleteCount) * 100) : 0,
                assessmentScoreTrend: buildMonthlyTrend([...placementActivityByPlacement(activePlacementsForQuality, assessmentsForQuality, 'assessmentDate', { now }).values()].flat(), 'assessmentDate', 'overallScore'),
                employerOutcomeTrend: buildMonthlyTrend(
                    [...new Set([...placementActivityByPlacement(activePlacementsForQuality, evaluationsForQuality, 'evaluationDate', { employer: true, now }).values()].flat())],
                    'evaluationDate',
                    'overallScore',
                    (monthItems) => ({
                        wouldHireRate: monthItems.length > 0
                            ? Math.round((monthItems.filter((item) => item.wouldHire).length / monthItems.length) * 100)
                            : 0,
                    })
                ),
            };
        }

        const userScope = req.user.role === 'RegionalAdmin' || (isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Region')
            ? {
                $or: [
                    { institution: filter.institution },
                    { region: req.user.region },
                ],
            }
            : isScopedHQRole(req.user.role) && req.user.hqScopeType === 'Institution'
              ? { institution: req.user.institution }
              : {};
        const governedUsers = await User.find(userScope).select('role status institution region passwordChangeRequired');
        const roleBreakdownMap = governedUsers.reduce((acc, user) => {
            acc[user.role] = (acc[user.role] || 0) + 1;
            return acc;
        }, {});
        const inactiveUsers = governedUsers.filter((user) => user.status === 'Inactive').length;
        const pendingPasswordResets = governedUsers.filter((user) => user.passwordChangeRequired).length;

        const activeAdminsByInstitution = governedUsers.reduce((acc, user) => {
            if (user.role === 'Admin' && user.status === 'Active' && user.institution) {
                acc[user.institution] = (acc[user.institution] || 0) + 1;
            }
            return acc;
        }, {});

        const institutionsWithoutActiveAdmins = institutions
            .filter((institution) => !activeAdminsByInstitution[institution.name])
            .map((institution) => ({
                _id: institution._id,
                name: institution.name,
                region: institution.region,
                code: institution.code,
            }))
;

        const privilegedUserAnomalies = Object.values(governedUsers.reduce((acc, user) => {
            if (!user.institution || !['Admin', 'Manager'].includes(user.role)) {
                return acc;
            }

            if (!acc[user.institution]) {
                acc[user.institution] = {
                    institution: user.institution,
                    adminCount: 0,
                    managerCount: 0,
                    privilegedCount: 0,
                    activePrivilegedCount: 0,
                };
            }

            if (user.role === 'Admin') acc[user.institution].adminCount += 1;
            if (user.role === 'Manager') acc[user.institution].managerCount += 1;
            acc[user.institution].privilegedCount += 1;
            if (user.status === 'Active') {
                acc[user.institution].activePrivilegedCount += 1;
            }
            return acc;
        }, {}))
            .filter((entry) => entry.activePrivilegedCount > 3 || entry.adminCount > 1)
            .sort((a, b) => b.activePrivilegedCount - a.activePrivilegedCount)
            .map((entry) => ({
                ...entry,
                reasons: [
                    ...(entry.adminCount > 1 ? ['Multiple admins assigned'] : []),
                    ...(entry.activePrivilegedCount > 3 ? ['High privileged-user count'] : []),
                ],
            }));

        const response = {
            generatedAt: now.toISOString(),
            totalUsers,
            totalLearners,
            totalPlacements,
            totalVisits,
            totalReports,
            reportPipeline,
            totalPartners,
            overallPlacementRate,
            partnersDetails,
            totalInstitutions: institutions.length,
            institutions: institutions.map(i => i.name),
            institutionDetails: institutions,
            institutionStats,
            regionalStats,
            academicSummary,
            intakeCohorts,
            regionalCohortBreakdown,
            institutionCohortBreakdown,
            placementTrend,
            genderDistribution: genderDistributionRaw,
            programDistribution,
            learnerProgressSummary,
            learnerQualitySummary,
            approvalInbox: {
                pendingCount: pendingReports,
                overdueCount: overdueApprovals,
                recentRejectedCount: recentRejectedReports.length,
                queue: approvalQueue.map((report) => ({
                    _id: report._id,
                    institution: report.institution,
                    title: `${report.semester} ${report.academicYear}`,
                    status: report.status,
                    createdAt: report.createdAt, semester: report.semester, academicYear: report.academicYear, yearGroup: report.yearGroup,
                    submittedAt: report.submittedAt, hqReviewStartedAt: report.hqReviewStartedAt, reviewHistory: report.reviewHistory,
                    reviewStartedAt: reviewStartedAt(report, req.user.role),
                    ageDays: reviewStartedAt(report, req.user.role) ? Math.max(0, Math.floor((now - reviewStartedAt(report, req.user.role)) / 86400000)) : null,
                })),
                recentRejected: recentRejectedReports.map((report) => ({
                    _id: report._id,
                    institution: report.institution,
                    title: `${report.semester} ${report.academicYear}`,
                    updatedAt: report.updatedAt,
                })),
            },
            supportSummary: {
                total: supportStats[0]?.total || 0,
                open: supportStats[0]?.open || 0,
                inProgress: supportStats[0]?.inProgress || 0,
                urgentOpen: supportStats[0]?.urgentOpen || 0,
                oldestOpenAgeDays: oldestOpenTicketAgeDays,
                categoryBreakdown: supportCategoryBreakdown,
                regionBreakdown: supportRegionBreakdown,
                queue: supportQueue.map((ticket) => ({
                    _id: ticket._id,
                    subject: ticket.subject,
                    priority: ticket.priority,
                    status: ticket.status,
                    institution: ticket.institution,
                    region: ticket.region,
                    requesterName: ticket.requester?.name || 'Unknown',
                    assignedTo: ticket.assignedTo ? {
                        _id: ticket.assignedTo._id,
                        name: ticket.assignedTo.name,
                        role: ticket.assignedTo.role,
                    } : null,
                    escalatedTo: ticket.escalatedTo ? {
                        _id: ticket.escalatedTo._id,
                        name: ticket.escalatedTo.name,
                        role: ticket.escalatedTo.role,
                    } : null,
                    escalationLevel: ticket.escalationLevel || 'None',
                    awaitingParty: ticket.awaitingParty, firstRespondedAt: ticket.firstRespondedAt, lastActivityAt: ticket.lastActivityAt,
                    firstResponseDueAt: ticket.firstResponseDueAt || null,
                    resolutionDueAt: ticket.resolutionDueAt || null,
                    createdAt: ticket.createdAt,
                    updatedAt: ticket.updatedAt,
                    replyCount: ticket.replies?.length || 0,
                })),
            },
            auditSummary: {
                eventsLast7Days: auditEventCount,
                destructiveEventsLast7Days: deleteEventCount,
                authEventsLast7Days: authEventCount,
                statusChangesLast7Days: statusChangeEventCount,
                topActors,
                recentSensitiveEvents: recentSensitiveEvents.map((event) => ({
                    _id: event._id,
                    action: event.action,
                    entityType: event.entityType,
                    summary: event.summary,
                    actorName: event.actorName,
                    actorRole: event.actorRole,
                    institution: event.institution,
                    createdAt: event.createdAt,
                })),
            },
            dataQualityAlerts: {
                stalePendingLearners,
                placementsMissingSupervisor,
                pendingAttendanceSignOff,
                activePlacementsWithoutVisits: activePlacementsWithoutVisits[0]?.count || 0,
            },
            userGovernance: {
                inactiveUsers,
                pendingPasswordResets,
                institutionsWithoutActiveAdmins,
                privilegedUserAnomalies,
                roleBreakdown: Object.entries(roleBreakdownMap)
                    .map(([role, count]) => ({ role, count }))
                    .sort((a, b) => b.count - a.count),
            },
            deadlineRisk: {
                upcomingDeadlines,
                ...deadlineRisk,
            },
        };

        response.actionCentre = { items: buildHqActions(response, req.user.role, now) };
        response.approvalInbox.queue.sort((a, b) => (new Date(a.reviewStartedAt || '9999-01-01') - new Date(b.reviewStartedAt || '9999-01-01')) || String(a._id).localeCompare(String(b._id)));
        response.approvalInbox.queue = response.approvalInbox.queue.slice(0, 6);
        const supportOrder = new Map(response.actionCentre.items.filter(item => item.category === 'Support').map((item, index) => [item.id.slice(8), index]));
        response.supportSummary.queue.sort((a, b) => supportOrder.get(String(a._id)) - supportOrder.get(String(b._id)));
        response.supportSummary.queue = response.supportSummary.queue.slice(0, 6);
        writeScopedCache(cacheKey, response);
        res.json(actionCentreResponse(response, req.query));
    } catch (error) {
        console.error('Error fetching admin overview:', error);
        res.status(500).json({ message: 'Server Error', error });
    }
});

router.post('/admin/deadline-risk/notify', requireRole('SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const { institution, riskType, semester, academicYear, deadlineId } = req.body;
        if (!institution || !['overdue', 'at-risk'].includes(riskType)) {
            return res.status(400).json({ message: 'Institution and valid risk type are required' });
        }

        if (req.user.role === 'RegionalAdmin') {
            const institutionRecord = await Institution.findOne({ name: institution, region: req.user.region }).select('_id');
            if (!institutionRecord) {
                return res.status(403).json({ message: 'Institution is outside your region' });
            }
        }

        if (!semester || !academicYear || (deadlineId && !mongoose.isValidObjectId(deadlineId))) return res.status(400).json({ message: 'Choose a valid reporting deadline' });
        const school = await Institution.findOne({ name: institution }).select('_id name region code calendarType').lean();
        if (!school) return res.status(404).json({ message: 'Institution not found' });
        const events = await AcademicCalendar.find({ isActive: true, eventType: 'Deadline', semester, academicYear, ...(deadlineId ? { _id: deadlineId } : {}) }).lean();
        const reports = await SemesterReport.find({ institution, semester, academicYear }).select('institution semester academicYear yearGroup status').lean();
        const risk = buildDeadlineRisk(events, [school], reports);
        const obligation = (riskType === 'overdue' ? risk.overdueInstitutionSubmissions : risk.atRiskInstitutions)[0];
        if (!obligation) return res.status(409).json({ message: 'This institution no longer has the selected deadline risk. Refresh the action centre.' });
        const deadlineTitle = obligation.title;

        const admins = await User.find({
            institution,
            role: 'Admin',
            status: 'Active',
        }).select('_id');

        if (admins.length === 0) {
            return res.status(404).json({ message: 'No active institution admin found to notify' });
        }

        const title = riskType === 'overdue'
            ? 'Semester report submission overdue'
            : 'Semester report deadline approaching';
        const message = riskType === 'overdue'
            ? `${institution} has an overdue ${semester || ''} ${academicYear || ''} semester report${deadlineTitle ? ` for ${deadlineTitle}` : ''}. Please submit or update the report.`
            : `${institution} is at risk of missing the ${semester || ''} ${academicYear || ''} semester report deadline${deadlineTitle ? ` for ${deadlineTitle}` : ''}. Please review the current report status.`;

        const delivery = await notifyUsers({
            recipientIds: admins.map((admin) => admin._id),
            sender: req.user._id,
            type: 'report',
            title,
            message,
            link: `/semester-reports?institution=${encodeURIComponent(institution)}&semester=${encodeURIComponent(semester || '')}&academicYear=${encodeURIComponent(academicYear || '')}`,
            dedupeKey: `deadline-risk:${riskType}:${institution}:${obligation.deadlineId}:${obligation.yearGroup}`,
        });

        if (delivery.error) return res.status(503).json({ message: 'Reminder dispatch failed. Refresh and retry.' });
        await logAuditEvent({
            req,
            action: delivery.created ? 'CREATE' : 'UPDATE',
            entityType: 'Institution',
            entityId: institution,
            summary: `Created ${delivery.created} reminder(s) for ${riskType} deadline risk at ${institution}`,
            metadata: { institution, riskType, semester, academicYear, deadlineId: obligation.deadlineId, created: delivery.created, skipped: Math.max(0, admins.length - delivery.created) },
        });

        res.json({ notifiedCount: delivery.created, eligibleCount: admins.length, skippedCount: Math.max(0, admins.length - delivery.created) });
    } catch (error) {
        console.error('Error notifying institution admins about deadline risk:', error);
        res.status(500).json({ message: 'Error notifying institution admins' });
    }
});

// ==================== STUDENT VACANCIES ====================

const getVacancyScope = async (user) => {
    if (user.role === 'SuperAdmin') return {};
    if (isScopedHQRole(user.role)) return getHQRegionFilter(user);
    if (user.role === 'IndustryPartner') return { partner: getPartnerId(user) };
    if (user.role === 'RegionalAdmin') return { region: user.region };

    const institution = await Institution.findOne({ name: user.institution }).select('region').lean();
    return { region: institution?.region || user.region || '__unassigned__' };
};

const notifyVacancyPublished = async (vacancy, partner, senderId) => {
    const institutionNames = await Institution.find({ region: vacancy.region }).distinct('name');
    const recipients = await User.find({
        status: 'Active',
        $or: [
            { role: 'RegionalAdmin', region: vacancy.region },
            { role: { $in: ['Admin', 'Manager'] }, institution: { $in: institutionNames } },
        ],
    }).distinct('_id');

    await notifyUsers({
        recipientIds: recipients,
        sender: senderId,
        type: 'partner',
        title: `New student vacancy: ${vacancy.title}`,
        message: `${partner.name} declared ${vacancy.slots} student placement slot${vacancy.slots === 1 ? '' : 's'} in ${vacancy.region}.`,
        link: '/vacancies',
        dedupeKey: `vacancy-published:${vacancy._id}`,
    });
};

const normalizeVacancyPayload = (body, partner) => {
    const slots = Number(body.slots);
    if (!body.title?.trim() || !body.program?.trim() || !body.description?.trim()) {
        return { error: 'Title, programme/trade, and description are required' };
    }
    if (!Number.isInteger(slots) || slots < 1 || slots > 10000) {
        return { error: 'Available slots must be a whole number between 1 and 10,000' };
    }

    const parseOptionalDate = (value) => {
        if (!value) return undefined;
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    };
    const applicationDeadline = parseOptionalDate(body.applicationDeadline);
    const placementStartDate = parseOptionalDate(body.placementStartDate);
    const placementEndDate = parseOptionalDate(body.placementEndDate);
    if (applicationDeadline === null || placementStartDate === null || placementEndDate === null) {
        return { error: 'One or more vacancy dates are invalid' };
    }
    if (placementStartDate && placementEndDate && placementEndDate < placementStartDate) {
        return { error: 'Placement end date must be after the start date' };
    }

    return {
        payload: {
            title: body.title.trim(),
            program: body.program.trim(),
            tradeArea: body.tradeArea?.trim() || '',
            description: body.description.trim(),
            requirements: body.requirements?.trim() || '',
            region: partner.region,
            district: body.district?.trim() || partner.district || '',
            location: body.location?.trim() || partner.location || partner.region,
            slots,
            applicationDeadline,
            placementStartDate,
            placementEndDate,
            contactEmail: body.contactEmail?.trim() || partner.contactEmail || '',
            contactPhone: body.contactPhone?.trim() || partner.contactPhone || '',
        },
    };
};

router.get('/vacancies', requireRole('HQManager', 'HQStaff', 'SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager', 'Staff', 'IndustryPartner'), async (req, res) => {
    try {
        const scope = await getVacancyScope(req.user);
        const includeAll = req.query.includeAll === '1' || req.query.includeAll === 'true';
        const requestedStatus = typeof req.query.status === 'string' ? req.query.status : '';
        const filter = { ...scope };

        if (req.user.role === 'IndustryPartner') {
            if (['Draft', 'Published', 'Closed'].includes(requestedStatus)) filter.status = requestedStatus;
        } else if (includeAll && (isHQRole(req.user.role) || req.user.role === 'RegionalAdmin')) {
            if (['Draft', 'Published', 'Closed'].includes(requestedStatus)) filter.status = requestedStatus;
        } else {
            filter.status = 'Published';
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            filter.$and = [
                ...(filter.$and || []),
                {
                    $or: [
                        { applicationDeadline: { $gte: today } },
                        { applicationDeadline: { $exists: false } },
                        { applicationDeadline: null },
                    ],
                },
            ];
        }

        const vacancies = await Vacancy.find(filter)
            .populate('partner', 'name sector region district location contactEmail contactPhone status approvalStatus')
            .populate('postedBy', 'name role')
            .sort({ publishedAt: -1, createdAt: -1 })
            .lean();
        res.json(vacancies);
    } catch (error) {
        console.error('Error fetching vacancies:', error);
        res.status(500).json({ message: 'Error fetching vacancies' });
    }
});

router.post('/vacancies', requireRole('IndustryPartner'), async (req, res) => {
    try {
        if (!canManagePartnerAssignments(req.user)) {
            return res.status(403).json({ message: 'Only partner coordinators can declare vacancies' });
        }
        const partner = await IndustryPartner.findOne({
            _id: getPartnerId(req.user),
            status: 'Active',
            $or: [
                { approvalStatus: 'Approved' },
                { approvalStatus: { $exists: false } },
            ],
        });
        if (!partner) return res.status(409).json({ message: 'Only approved active partners can declare vacancies' });

        const normalized = normalizeVacancyPayload(req.body, partner);
        if (normalized.error) return res.status(400).json({ message: normalized.error });
        const status = req.body.status === 'Published' ? 'Published' : 'Draft';
        const vacancy = await Vacancy.create({
            ...normalized.payload,
            partner: partner._id,
            postedBy: req.user._id,
            status,
            publishedAt: status === 'Published' ? new Date() : undefined,
        });

        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'Vacancy',
            entityId: vacancy._id,
            summary: `${status === 'Published' ? 'Published' : 'Drafted'} student vacancy ${vacancy.title}`,
            after: vacancy,
        });
        if (status === 'Published') await notifyVacancyPublished(vacancy, partner, req.user._id);

        const populated = await Vacancy.findById(vacancy._id).populate('partner', 'name sector region district location contactEmail contactPhone');
        res.status(201).json(populated);
    } catch (error) {
        console.error('Error creating vacancy:', error);
        res.status(500).json({ message: 'Error creating vacancy' });
    }
});

router.put('/vacancies/:id', requireRole('IndustryPartner'), async (req, res) => {
    try {
        if (!canManagePartnerAssignments(req.user)) {
            return res.status(403).json({ message: 'Only partner coordinators can manage vacancies' });
        }
        const vacancy = await Vacancy.findOne({ _id: req.params.id, partner: getPartnerId(req.user) });
        if (!vacancy) return res.status(404).json({ message: 'Vacancy not found' });
        const partner = await IndustryPartner.findById(getPartnerId(req.user));
        if (!partner) return res.status(404).json({ message: 'Industry partner not found' });

        const normalized = normalizeVacancyPayload(req.body, partner);
        if (normalized.error) return res.status(400).json({ message: normalized.error });
        if (normalized.payload.slots < vacancy.filledSlots) {
            return res.status(400).json({ message: 'Available slots cannot be lower than already filled slots' });
        }
        const nextStatus = ['Draft', 'Published', 'Closed'].includes(req.body.status) ? req.body.status : vacancy.status;
        const isApprovedPartner = !partner.approvalStatus || partner.approvalStatus === 'Approved';
        if (nextStatus === 'Published' && (partner.status !== 'Active' || !isApprovedPartner)) {
            return res.status(409).json({ message: 'Only approved active partners can publish vacancies' });
        }
        const wasPublished = vacancy.status === 'Published';
        const before = vacancy.toObject();
        Object.assign(vacancy, normalized.payload, { status: nextStatus });
        if (!wasPublished && nextStatus === 'Published') vacancy.publishedAt = new Date();
        if (nextStatus === 'Closed') vacancy.closedAt = vacancy.closedAt || new Date();
        if (nextStatus !== 'Closed') vacancy.closedAt = undefined;
        await vacancy.save();

        await logAuditEvent({
            req,
            action: nextStatus !== before.status ? 'STATUS_CHANGE' : 'UPDATE',
            entityType: 'Vacancy',
            entityId: vacancy._id,
            summary: `Updated student vacancy ${vacancy.title}`,
            before,
            after: vacancy,
        });
        if (!wasPublished && nextStatus === 'Published') await notifyVacancyPublished(vacancy, partner, req.user._id);

        const populated = await Vacancy.findById(vacancy._id).populate('partner', 'name sector region district location contactEmail contactPhone');
        res.json(populated);
    } catch (error) {
        console.error('Error updating vacancy:', error);
        res.status(500).json({ message: 'Error updating vacancy' });
    }
});

// ==================== INDUSTRY PARTNERS ====================

router.get('/industry-partners', async (req, res) => {
    try {
        const registry = req.query.registry === '1' && isHQRole(req.user.role);
        const options = registry ? hqRegistryOptions(req.query) : { clauses: [], sort: { createdAt: -1, name: 1, _id: 1 } };
        const directory = await partnerDirectoryFilters(req.user, req.query);
        const includeAll = directory.directory ? directory.submissions : req.query.includeAll === '1' || req.query.includeAll === 'true';
        const searchQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const approvalStatus = typeof req.query.approvalStatus === 'string' ? req.query.approvalStatus.trim() : '';
        const parsedPage = Number.parseInt(String(req.query.page || ''), 10);
        const parsedPageSize = Number.parseInt(String(req.query.pageSize || ''), 10);
        const usePagination = Number.isFinite(parsedPage) || Number.isFinite(parsedPageSize);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const pageSize = Number.isFinite(parsedPageSize) && parsedPageSize > 0
            ? Math.min(parsedPageSize, 100)
            : 24;
        const scopeClauses = [await partnerVisibilityFilter(req.user), ...directory.clauses];

        const filter = { $and: [...scopeClauses, ...options.clauses] };
        const summaryFilter = { $and: registry ? [scopeClauses[0]] : [...scopeClauses] };

        if (!includeAll) {
            filter.$and = [
                ...(filter.$and || []),
                {
                    $or: [
                        { approvalStatus: 'Approved' },
                        { approvalStatus: { $exists: false } },
                    ],
                },
            ];
            filter.status = 'Active';
        }

        if (approvalStatus && includeAll) {
            if (approvalStatus === 'Approved') {
                filter.$and = [
                    ...(filter.$and || []),
                    {
                        $or: [
                            { approvalStatus: 'Approved' },
                            { approvalStatus: { $exists: false } },
                        ],
                    },
                ];
            } else {
                filter.approvalStatus = approvalStatus;
            }
        }

        if (searchQuery) {
            const escapedSearch = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const searchRegex = new RegExp(escapedSearch, 'i');
            filter.$and = [
                ...(filter.$and || []),
                {
                    $or: [
                        { name: searchRegex },
                        { sector: searchRegex },
                        { region: searchRegex },
                        { location: searchRegex },
                        { town: searchRegex },
                        { contactPerson: searchRegex },
                        { contactEmail: searchRegex },
                    ],
                },
            ];
        }

        const capacityDate = validAllocationDate(req.query.capacityDate) ? new Date(req.query.capacityDate) : new Date();
        let availablePage;
        if (req.query.availableOnly === '1') {
            if (!req.user.institution || !['Admin', 'Manager', 'Staff'].includes(req.user.role)) return res.status(400).json({ message: 'Institution capacity filtering requires an institution account.' });
            [availablePage] = await IndustryPartner.aggregate([
                { $match: filter }, ...availablePartnerPipeline(req.user.institution, capacityDate),
                { $facet: { items: [{ $sort: { createdAt: -1, name: 1, _id: 1 } }, ...(usePagination ? [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }] : []), { $project: { _id: 1 } }], total: [{ $count: 'count' }] } },
            ]);
        }
        const partnersQuery = IndustryPartner.find(availablePage ? { $and: [filter, { _id: { $in: availablePage.items.map(item => item._id) } }] } : filter)
            .populate('addedBy', 'name role institution region')
            .populate('approvalReviewedBy', 'name role')
            .sort(options.sort);

        if (usePagination && !availablePage) {
            partnersQuery.skip((page - 1) * pageSize).limit(pageSize);
        }

        const [partners, total, summaryCounts, directorySectors, registryTrades] = await Promise.all([
            partnersQuery.lean(),
            availablePage ? Promise.resolve(availablePage.total[0]?.count || 0) : usePagination ? IndustryPartner.countDocuments(filter) : Promise.resolve(null),
            usePagination && includeAll
                ? IndustryPartner.aggregate([
                    { $match: summaryFilter },
                    {
                        $group: {
                            _id: null,
                            total: { $sum: 1 },
                            pending: {
                                $sum: {
                                    $cond: [{ $eq: ['$approvalStatus', 'PendingHQApproval'] }, 1, 0],
                                },
                            },
                            approved: {
                                $sum: {
                                    $cond: [
                                        {
                                            $or: [
                                                { $eq: ['$approvalStatus', 'Approved'] },
                                                { $not: ['$approvalStatus'] },
                                            ],
                                        },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            rejected: {
                                $sum: {
                                    $cond: [{ $eq: ['$approvalStatus', 'Rejected'] }, 1, 0],
                                },
                            },
                        },
                    },
                ])
                : Promise.resolve(null),
            registry ? IndustryPartner.distinct('sector', scopeClauses[0]) : directory.directory && !directory.submissions
                ? IndustryPartner.distinct('sector', { status: 'Active', $and: [scopeClauses[0], ...directory.clauses.filter(clause => !Object.hasOwn(clause, 'sector')), { $or: [{ approvalStatus: 'Approved' }, { approvalStatus: { $exists: false } }] }] })
                : Promise.resolve(null),
            registry && usePagination
                ? Promise.all(['tradeArea', 'programs'].map(field => IndustryPartner.distinct(field, scopeClauses[0])))
                : Promise.resolve(null),
        ]);
        const capacityAwarePartners = req.user.institution && ['Admin', 'Manager', 'Staff'].includes(req.user.role)
            ? await decoratePartnerCapacities(partners, req.user.institution, capacityDate)
            : partners;
        const registryPartners = registry && usePagination ? await partnerPortalSummaries(capacityAwarePartners, { emailConflicts: req.user.role === 'SuperAdmin' }) : capacityAwarePartners;
        const partnersWithPermissions = registryPartners.map(partner => ({
            ...partner,
            canRequestChanges: canRequestPartnerChanges(req.user, partner),
            canResubmit: canResubmitPartner(req.user, partner),
        }));

        if (usePagination) {
            const summary = summaryCounts?.[0] || { total: 0, pending: 0, approved: 0, rejected: 0 };
            const safeTotal = total || 0;
            return res.json({
                items: partnersWithPermissions,
                total: safeTotal,
                page,
                pageSize,
                totalPages: safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0,
                summary,
                ...(registry ? {
                    sectors: (directorySectors || []).filter(value => typeof value === 'string' && value).sort(),
                    tradeAreas: [...new Set(registryTrades.flat().filter(value => typeof value === 'string' && value.trim()))]
                        .sort((a, b) => a.localeCompare(b)),
                } : {}),
                ...(directory.directory ? { institutionRegion: directory.institutionRegion, selectedRegion: directory.selectedRegion, sectors: directorySectors?.filter(value => typeof value === 'string' && value).sort() || [] } : {}),
            });
        }

        res.json(partnersWithPermissions);
    } catch (error) {
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Server Error' });
    }
});

router.get('/industry-partners/search', async (req, res) => {
    try {
        const query = req.query.q;
        if (!query) return res.json([]);
        
        const filter = { $and: [await partnerVisibilityFilter(req.user), { name: { $regex: escapeRegex(String(query)), $options: 'i' } }] };
        
        const partners = await IndustryPartner.find(filter)
            .select('name sector region status approvalStatus totalSlots usedSlots')
            .limit(10);
        res.json(partners);
    } catch (error) {
        res.status(500).json({ message: 'Search Error' });
    }
});

router.get('/industry-partners/:id', requireRole('SuperAdmin', 'HQManager', 'HQStaff'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid partner ID' });
    try {
        const partner = await IndustryPartner.findOne({ _id: req.params.id, ...await getHQPartnerFilter(req.user) })
            .select('+changeRequests')
            .populate('addedBy', 'name role institution region')
            .populate('approvalReviewedBy', 'name role')
            .lean();
        if (!partner) return res.status(404).json({ message: 'Partner not found' });

        const [storedDependencies, auditHistory] = await Promise.all([
            getPartnerDependencySummary(partner._id),
            AuditLog.find({ entityType: 'IndustryPartner', entityId: String(partner._id) })
                .select('action summary actorName actorRole changedFields createdAt')
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
        ]);
        const dependencies = {
            ...storedDependencies,
            linkedInstitutions: partner.linkedInstitutions?.length || 0,
            reportedUsedSlots: partner.usedSlots || 0,
        };
        const reviewHistoryCount = partner.changeRequests?.length || 0;
        const deleteBlockers = getPartnerDeletionBlockers(dependencies, reviewHistoryCount);
        delete partner.changeRequests;
        const [registryPartner] = await partnerPortalSummaries([partner], { emailConflicts: req.user.role === 'SuperAdmin' });
        return res.json({
            partner: registryPartner,
            dependencies,
            auditHistory,
            deletion: {
                allowed: req.user.role === 'SuperAdmin' && deleteBlockers.length === 0,
                blockers: deleteBlockers,
            },
        });
    } catch (error) {
        console.error('Error loading industry partner details:', error);
        return res.status(500).json({ message: 'Unable to load partner details' });
    }
});

router.post('/industry-partners/:id/link', requireRole('Admin', 'Manager'), async (req, res) => {
    try {
        if (!req.user.institution) return res.status(400).json({ message: 'User has no assigned institution' });
        
        const partner = await IndustryPartner.findById(req.params.id);
        if (!partner) return res.status(404).json({ message: 'Partner not found' });
        if ((partner.approvalStatus && partner.approvalStatus !== 'Approved') || partner.status !== 'Active') {
            return res.status(409).json({ message: 'Only approved active partners can be linked to institutions' });
        }
        
        if (!partner.linkedInstitutions.includes(req.user.institution)) {
            partner.linkedInstitutions.push(req.user.institution);
            await partner.save();
            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'IndustryPartner',
                entityId: partner._id,
                summary: `Linked institution ${req.user.institution} to partner ${partner.name}`,
                metadata: { linkedInstitution: req.user.institution },
                changedFields: ['linkedInstitutions'],
                after: partner,
            });
        }
        res.json(partner);
    } catch (error) {
        res.status(500).json({ message: 'Error linking partner' });
    }
});

const slotAllocationRoles = ['SuperAdmin', 'HQManager', 'HQStaff', 'RegionalAdmin', 'Admin', 'Manager', 'Staff', 'IndustryPartner'];
const validAllocationDate = value => value && Number.isFinite(new Date(value).getTime());

router.get('/slot-allocations/pending', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
        const filter = { status: 'Pending' };
        const [items, total] = await Promise.all([
            PartnerSlotAllocation.find(filter)
                .sort({ createdAt: 1, _id: 1 })
                .skip((page - 1) * pageSize)
                .limit(pageSize)
                .populate('partner', 'name region totalSlots status approvalStatus')
                .populate('requestedBy', 'name email institution')
                .lean(),
            PartnerSlotAllocation.countDocuments(filter),
        ]);
        res.json({ items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
    } catch (error) {
        console.error('Unable to load pending slot allocations:', error);
        res.status(500).json({ message: 'Unable to load pending slot approvals.' });
    }
});

router.get('/industry-partners/:id/slot-allocations', requireRole(...slotAllocationRoles), async (req, res) => {
    try {
        const partner = req.user.role === 'IndustryPartner'
            ? String(req.params.id) === String(getPartnerId(req.user)) ? await IndustryPartner.findById(req.params.id) : null
            : await IndustryPartner.findOne({ $and: [{ _id: req.params.id }, await partnerVisibilityFilter(req.user)] });
        if (!partner) return res.status(404).json({ message: 'Partner not found or outside your access.' });
        const filter = { partner: partner._id };
        if (['Admin', 'Manager', 'Staff'].includes(req.user.role)) filter.institution = req.user.institution;
        const allocations = await PartnerSlotAllocation.find(filter)
            .populate('requestedBy reviewedBy', 'name role institution')
            .sort({ createdAt: -1 }).lean();
        const now = Date.now();
        res.json(allocations.map(item => item.status === 'Approved' && new Date(item.endDate).getTime() < now
            ? { ...item, status: 'Expired' }
            : item));
    } catch (error) { res.status(500).json({ message: 'Unable to load slot allocations.' }); }
});

router.post('/industry-partners/:id/slot-allocations', requireRole('Admin', 'Manager'), async (req, res) => {
    try {
        if (!req.user.institution) return res.status(403).json({ message: 'An institution is required.' });
        const partner = await IndustryPartner.findOne({ $and: [{ _id: req.params.id, status: 'Active', approvalStatus: 'Approved' }, await partnerVisibilityFilter(req.user)] });
        if (!partner) return res.status(404).json({ message: 'Select an approved partner visible to your institution.' });
        const slots = Number(req.body.slots);
        if (!Number.isSafeInteger(slots) || slots < 1 || slots > partner.totalSlots) return res.status(400).json({ message: `Reserved slots must be between 1 and ${partner.totalSlots}.` });
        if (!validAllocationDate(req.body.startDate) || !validAllocationDate(req.body.endDate) || new Date(req.body.endDate) < new Date(req.body.startDate)) return res.status(400).json({ message: 'Provide valid allocation start and end dates.' });
        const notes = String(req.body.notes || '').trim();
        if (notes.length < 5) return res.status(400).json({ message: 'Describe the special placement arrangement.' });
        const overlap = { startDate: { $lte: new Date(req.body.endDate) }, endDate: { $gte: new Date(req.body.startDate) } };
        if (await PartnerSlotAllocation.exists({ partner: partner._id, institution: req.user.institution, status: 'Pending', ...overlap })) return res.status(409).json({ message: 'Your institution already has a pending allocation request for these dates.' });
        const allocation = await PartnerSlotAllocation.create({
            partner: partner._id, institution: req.user.institution, slots,
            startDate: new Date(req.body.startDate), endDate: new Date(req.body.endDate),
            academicYear: String(req.body.academicYear || '').trim(),
            notes, agreementReference: String(req.body.agreementReference || '').trim(),
            requestedBy: req.user._id,
        });
        await logAuditEvent({ req, action: 'CREATE', entityType: 'PartnerSlotAllocation', entityId: allocation._id, summary: `Requested ${slots} reserved slots with ${partner.name}`, after: allocation });
        const notification = { sender: req.user._id, type: 'partner', title: 'Reserved slot request', message: `${req.user.institution} requested ${slots} reserved slots with ${partner.name}.` };
        const hqRecipients = await getScopedHQRecipients({ institution: req.user.institution, region: partner.region, linkedInstitutions: [req.user.institution] });
        await Promise.all([
            notifyUsers({ ...notification, partnerId: partner._id, roles: ['IndustryPartner'], link: '/partner-dashboard' }),
            notifyUsers({ ...notification, recipientIds: hqRecipients.map((user) => user._id), link: '/hq-industry-partners?tab=slot-approvals' }),
        ]);
        res.status(201).json(allocation);
    } catch (error) { res.status(error.name === 'ValidationError' ? 400 : 500).json({ message: error.message || 'Unable to request reserved slots.' }); }
});

router.put('/slot-allocations/:id/:action', requireRole('SuperAdmin', 'HQManager', 'Admin', 'Manager', 'IndustryPartner'), async (req, res) => {
    try {
        let allocation = await PartnerSlotAllocation.findById(req.params.id);
        if (!allocation) return res.status(404).json({ message: 'Slot allocation request not found.' });
        const partner = await IndustryPartner.findById(allocation.partner);
        if (!partner) return res.status(404).json({ message: 'Partner not found.' });
        const action = req.params.action;
        if (!['approve', 'reject', 'cancel'].includes(action)) return res.status(400).json({ message: 'Unsupported slot allocation action.' });
        let reviewComment = '';
        if (action === 'cancel') {
            if (!['Admin', 'Manager'].includes(req.user.role) || req.user.institution !== allocation.institution || allocation.status !== 'Pending') return res.status(403).json({ message: 'Only the requesting institution may cancel a pending request.' });
        } else {
            const partnerReviewer = req.user.role === 'IndustryPartner' && canManagePartnerAssignments(req.user) && String(getPartnerId(req.user)) === String(partner._id);
            const hqReviewer = ['SuperAdmin', 'HQManager'].includes(req.user.role) && !!await IndustryPartner.exists({ $and: [{ _id: partner._id }, await partnerVisibilityFilter(req.user)] });
            if (!partnerReviewer && !hqReviewer) return res.status(403).json({ message: 'Partner coordinator or HQ Manager approval is required.' });
            if (allocation.status !== 'Pending') return res.status(409).json({ message: 'This request is no longer awaiting review.' });
            reviewComment = String(req.body.reviewComment || '').trim();
            if (action === 'reject' && reviewComment.length < 5) return res.status(400).json({ message: 'Provide a rejection reason.' });
        }
        const targetStatus = action === 'approve' ? 'Approved' : action === 'reject' ? 'Rejected' : 'Cancelled';
        await runPlacementOperation(`slot-allocation-${action}:${allocation._id}`, async () => {
            const pending = await PartnerSlotAllocation.findOne({ _id: allocation._id, status: 'Pending' }).lean();
            if (!pending) throw placementError('This request is no longer awaiting review.');
            if (action === 'approve') {
                    const currentPartner = await IndustryPartner.findById(pending.partner).lean();
                    if (!currentPartner) throw placementError('Partner not found.', 404);
                    const overlapping = await PartnerSlotAllocation.find({ _id: { $ne: pending._id }, partner: pending.partner, status: 'Approved', startDate: { $lte: pending.endDate }, endDate: { $gte: pending.startDate } }).select('institution slots').lean();
                    const reserved = new Map();
                    for (const item of [...overlapping, pending]) reserved.set(item.institution, (reserved.get(item.institution) || 0) + item.slots);
                    const active = await Placement.aggregate([{ $match: { partner: pending.partner, status: 'Active' } }, { $group: { _id: '$institution', count: { $sum: 1 } } }]);
                    const reservedTotal = [...reserved.values()].reduce((sum, value) => sum + value, 0);
                    const sharedUsed = active.reduce((sum, item) => sum + Math.max(0, item.count - (reserved.get(item._id || '') || 0)), 0);
                    if (reservedTotal > currentPartner.totalSlots || sharedUsed > currentPartner.totalSlots - reservedTotal) throw placementError('The partner does not currently have enough uncommitted capacity for this reservation.');
            }
            const values = { status: targetStatus };
            if (action !== 'cancel') Object.assign(values, { reviewedBy: req.user._id, reviewedAt: new Date(), reviewComment });
            return { placements: [], learnerIds: [], partnerIds: [], slotAllocation: { id: pending._id, values } };
        });
        allocation = await PartnerSlotAllocation.findById(allocation._id);
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'PartnerSlotAllocation', entityId: allocation._id, summary: `Slot allocation ${allocation.status.toLowerCase()}`, after: allocation });
        await notifyUsers({ institution: allocation.institution, roles: ['Admin', 'Manager'], sender: req.user._id, type: 'partner', title: `Reserved slots ${allocation.status.toLowerCase()}`, message: `${allocation.slots} slots with ${partner.name}: ${allocation.status}.`, link: '/industry-partners' });
        res.json(allocation);
    } catch (error) { res.status(error.name === 'ValidationError' ? 400 : placementErrorStatus(error)).json({ message: error.message || 'Unable to update slot allocation.' }); }
});

router.post('/industry-partners/import-csv', requireRole('SuperAdmin'), async (req, res) => {
    let rows;
    try { rows = parsePartnerCsv(req.body?.csv); }
    catch (error) { return res.status(400).json({ message: error.message }); }
    try {
        const prepared = await preparePartnerImport(rows);
        if (req.body.preview !== false) return res.json(importSummary({ rows: prepared }));
        const job = await startPartnerImport(req.body.csv, req.user, prepared);
        return res.json(importSummary(job));
    } catch (error) {
        console.error('Partner CSV import failed:', error);
        return res.status(500).json({ message: 'Unable to prepare import. Retry the same file to recover any saved batch.' });
    }
});

router.get('/industry-partners/imports', requireRole('SuperAdmin'), async (req, res) => {
    try {
        const jobs = await PartnerImport.find({ addedBy: req.user._id }).sort({ createdAt: -1 }).limit(20).lean();
        return res.json(jobs.map(importSummary));
    } catch { return res.status(500).json({ message: 'Unable to load saved imports' }); }
});

router.get('/industry-partners/imports/:id', requireRole('SuperAdmin'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid import ID' });
    try {
        const job = await PartnerImport.findOne({ _id: req.params.id, addedBy: req.user._id });
        if (!job) return res.status(404).json({ message: 'Import not found' });
        return res.json(importSummary(job));
    } catch { return res.status(500).json({ message: 'Unable to load import' }); }
});

router.post('/industry-partners/imports/:id/resume', requireRole('SuperAdmin'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid import ID' });
    try {
        const job = await PartnerImport.findOne({ _id: req.params.id, addedBy: req.user._id });
        if (!job) return res.status(404).json({ message: 'Import not found' });
        const updated = await advancePartnerImport(job, req);
        if (!req.timedout) return res.json(importSummary(updated));
    } catch {
        if (!req.timedout) return res.status(503).json({ message: 'Import paused. Saved progress is retained; use Resume to retry.' });
    }
});

router.post('/industry-partners', requireRole('SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager'), async (req, res) => {
    try {
        const name = String(req.body.name || '').trim();
        const sector = String(req.body.sector || '').trim();
        const region = String(req.body.region || '').trim();
        const tradeArea = String(req.body.tradeArea || '').trim();
        const totalSlots = Number(req.body.totalSlots ?? 0);
        if (name.length < 2 || !region) return res.status(400).json({ message: 'Company name and region are required.' });
        if (!isPartnerSector(sector)) return res.status(400).json({ message: 'Select a valid sector from the available options.' });
        if (!Number.isInteger(totalSlots) || totalSlots < 0) return res.status(400).json({ message: 'Total capacity must be a whole number of zero or more.' });
        if (req.user.role === 'RegionalAdmin' && !partnerRegionMatch(req.user.region).test(region)) {
            return res.status(403).json({ message: 'Regional administrators can register partners only in their assigned region.' });
        }
        let coordinates, approximateLocation;
        try { coordinates = normalizeCoordinates(req.body.coordinates); approximateLocation = normalizeApproximateLocation(req.body.approximateLocation); }
        catch (error) { return res.status(400).json({ message: error.message }); }
        const partnerType = req.body.partnerType || 'RegisteredCompany';
        const operatingModel = req.body.operatingModel || 'FixedSite';
        const locationVerificationNotes = String(req.body.locationVerificationNotes || '').trim();
        const locationVerificationStatus = coordinates
            ? coordinateStatus(coordinates)
            : isFlexibleWorksite(operatingModel) ? 'NotApplicableMobile' : 'PendingGPS';
        if (isFlexibleWorksite(operatingModel) && !locationVerificationNotes) {
            return res.status(400).json({ message: 'Describe the operating area and alternative location evidence for mobile or no-premises partners.' });
        }
        const approvalStatus = isHQRole(req.user.role) ? 'Approved' : 'PendingHQApproval';
        const newPartner = new IndustryPartner({
            name,
            sector,
            region,
            tradeArea,
            district: String(req.body.district || '').trim(),
            town: String(req.body.town || '').trim(),
            approximateLocation,
            location: String(req.body.location || '').trim(),
            coordinates,
            partnerType,
            operatingModel,
            locationVerificationStatus,
            locationVerificationNotes,
            ghanaPostGps: String(req.body.ghanaPostGps || '').trim(),
            contactPerson: String(req.body.contactPerson || '').trim(),
            contactPhone: String(req.body.contactPhone || '').trim(),
            contactEmail: String(req.body.contactEmail || '').trim().toLowerCase(),
            website: String(req.body.website || '').trim(),
            totalSlots,
            status: req.body.status || 'Active',
            programs: Array.isArray(req.body.programs) ? req.body.programs.map(value => String(value).trim()).filter(Boolean) : [],
            mouDocumentUrl: String(req.body.mouDocumentUrl || '').trim(),
            approvalStatus,
            approvalRequestedAt: new Date(),
            approvalReviewedAt: approvalStatus === 'Approved' ? new Date() : undefined,
            approvalReviewedBy: approvalStatus === 'Approved' ? req.user._id : undefined,
            approvalComment: approvalStatus === 'Approved' ? 'Created directly by HQ' : '',
            addedBy: req.user._id,
            submittedByInstitution: req.user.institution || '',
        });
        
        if (req.user.institution) {
            newPartner.linkedInstitutions = [req.user.institution];
        }
        
        await newPartner.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'IndustryPartner',
            entityId: newPartner._id,
            summary: approvalStatus === 'Approved'
                ? `Created and approved industry partner ${newPartner.name}`
                : `Submitted industry partner ${newPartner.name} for HQ approval`,
            after: newPartner,
            metadata: { approvalStatus },
        });

        if (approvalStatus === 'PendingHQApproval') {
            await notifyHQOfPartnerSubmission({
                partner: newPartner,
                sender: req.user,
            });
        }

        res.status(201).json(newPartner);
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ message: 'Company name already exists! Please search and link the existing partner instead.' });
        if (error.name === 'ValidationError') return res.status(400).json({ message: Object.values(error.errors || {})[0]?.message || 'Partner details are invalid.' });
        console.error('Error creating industry partner:', error);
        res.status(500).json({ message: 'Error creating industry partner' });
    }
});

const decidePartnerApproval = rejected => async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid partner ID' });
    let comment;
    try { comment = approvalComment(req.body?.approvalComment, rejected); }
    catch (error) { return res.status(400).json({ message: error.message }); }
    try {
        const partnerScope = await getHQPartnerFilter(req.user);
        const partner = await IndustryPartner.findOne({ _id: req.params.id, ...partnerScope });
        if (!partner) return res.status(404).json({ message: 'Partner not found' });
        const version = partner.approvalVersion || 0;
        if (partner.approvalStatus !== 'PendingHQApproval' || !Number.isInteger(req.body?.sourceApprovalVersion) || req.body.sourceApprovalVersion !== version) {
            return res.status(409).json({ message: 'This submission changed or has already been decided. Refresh before reviewing it.' });
        }
        const before = partner.toObject();
        const status = rejected ? 'Rejected' : 'Approved';
        const updated = await IndustryPartner.findOneAndUpdate(
            { $and: [{ _id: partner._id, ...partnerScope, approvalStatus: 'PendingHQApproval' }, approvalVersionFilter(version)] },
            { $set: { approvalStatus: status, approvalReviewedAt: new Date(), approvalReviewedBy: req.user._id, approvalComment: comment }, $inc: { approvalVersion: 1 } },
            { returnDocument: 'after', runValidators: true }
        ).populate('addedBy', 'name role institution region').populate('approvalReviewedBy', 'name role');
        if (!updated) return res.status(409).json({ message: 'This submission changed or has already been decided. Refresh before reviewing it.' });
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'IndustryPartner', entityId: updated._id,
            summary: `${status} industry partner ${updated.name}`, before, after: updated, metadata: { approvalAction: status } });
        await notifyUsers({ recipientIds: [updated.addedBy?._id], sender: req.user._id, type: 'partner',
            title: `Industry partner ${status.toLowerCase()}`, message: `${updated.name}: ${status}.${comment ? ` ${comment}` : ''}`,
            link: '/industry-partners', dedupeKey: `partner-decision:${updated._id}:${updated.approvalVersion}` });
        return res.json(updated);
    } catch (error) {
        console.error('Error deciding industry partner:', error);
        return res.status(500).json({ message: 'Error reviewing partner' });
    }
};
router.put('/industry-partners/:id/hq-approve', requireRole('HQManager', 'SuperAdmin'), decidePartnerApproval(false));
router.put('/industry-partners/:id/hq-reject', requireRole('HQManager', 'SuperAdmin'), decidePartnerApproval(true));

const updateIndustryPartner = (resubmit = false) => async (req, res) => {
    try {
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid partner ID' });
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ message: 'Provide partner details.' });
        if (Object.hasOwn(req.body, 'coordinates')) {
            try { req.body.coordinates = normalizeCoordinates(req.body.coordinates); }
            catch (error) { return res.status(400).json({ message: error.message }); }
        }
        const partnerScope = await partnerVisibilityFilter(req.user);
        const existingPartner = await IndustryPartner.findOne({ _id: req.params.id, ...partnerScope }).populate('addedBy', 'institution').lean();
        if (!existingPartner) return res.status(404).json({ message: 'Partner not found' });
        if (resubmit) {
            if (!canResubmitPartner(req.user, existingPartner)) return res.status(403).json({ message: 'Only the submitting institution or regional submitter can correct a rejected submission.' });
            if (!Number.isInteger(req.body.sourceApprovalVersion) || req.body.sourceApprovalVersion !== (existingPartner.approvalVersion || 0)) return res.status(409).json({ message: 'This submission changed. Reload before resubmitting.' });
        } else if (req.user.role === 'RegionalAdmin' && (!existingPartner.approvalStatus || existingPartner.approvalStatus === 'Approved')) {
            return res.status(409).json({ message: 'Approved partner details require HQ review. Use Request changes.' });
        }
        if (Object.hasOwn(req.body, 'sector')) {
            req.body.sector = String(req.body.sector || '').trim();
            if (req.body.sector !== existingPartner.sector && !isPartnerSector(req.body.sector)) return res.status(400).json({ message: 'Select a valid sector from the available options.' });
        }
        const allowedFields = ['name', 'sector', 'region', 'district', 'tradeArea', 'town', 'location', 'contactPerson', 'contactPhone', 'contactEmail', 'website', 'totalSlots', 'status', 'programs', 'mouDocumentUrl', 'coordinates', 'approximateLocation', 'partnerType', 'operatingModel', 'locationVerificationNotes', 'ghanaPostGps'];
        const update = Object.fromEntries(allowedFields.filter(field => Object.hasOwn(req.body, field)).map(field => [field, req.body[field]]));
        for (const field of ['name', 'sector', 'region', 'district', 'tradeArea', 'town', 'location', 'contactPerson', 'contactPhone', 'contactEmail', 'website', 'mouDocumentUrl', 'locationVerificationNotes', 'ghanaPostGps']) {
            if (Object.hasOwn(update, field)) update[field] = String(update[field] || '').trim();
        }
        try {
            if (Object.hasOwn(update, 'approximateLocation')) update.approximateLocation = normalizeApproximateLocation(update.approximateLocation);
            else if (Object.hasOwn(update, 'town') && update.town !== existingPartner.town) update.approximateLocation = null;
        } catch (error) { return res.status(400).json({ message: error.message }); }
        if (Object.hasOwn(update, 'contactEmail')) update.contactEmail = update.contactEmail.toLowerCase();
        for (const field of ['name', 'sector', 'region']) {
            if (Object.hasOwn(update, field) && !update[field]) return res.status(400).json({ message: 'Company name, sector and region cannot be empty.' });
        }
        if (Object.hasOwn(update, 'totalSlots') && (!Number.isInteger(update.totalSlots) || update.totalSlots < 0)) return res.status(400).json({ message: 'Total capacity must be a whole number of zero or more.' });
        if (Object.hasOwn(update, 'totalSlots') && update.totalSlots < (existingPartner.usedSlots || 0)) return res.status(409).json({ message: `Total capacity cannot be lower than the ${existingPartner.usedSlots || 0} slots already in use.` });
        const resolvedRegion = update.region || existingPartner.region;
        if (req.user.role === 'RegionalAdmin' && !partnerRegionMatch(req.user.region).test(String(resolvedRegion || ''))) {
            return res.status(403).json({ message: 'Regional administrators cannot move partners outside their assigned region.' });
        }
        const resolvedCoordinates = Object.hasOwn(update, 'coordinates') ? update.coordinates : existingPartner.coordinates;
        const resolvedOperatingModel = update.operatingModel || existingPartner.operatingModel || 'FixedSite';
        update.locationVerificationStatus = hasCoordinates(resolvedCoordinates)
            ? coordinateStatus(resolvedCoordinates)
            : isFlexibleWorksite(resolvedOperatingModel) ? 'NotApplicableMobile' : 'PendingGPS';
        if (isFlexibleWorksite(resolvedOperatingModel) && !(update.locationVerificationNotes ?? existingPartner.locationVerificationNotes)?.trim()) {
            return res.status(400).json({ message: 'Describe the operating area and alternative location evidence for mobile or no-premises partners.' });
        }
        if (resubmit) {
            update.approvalStatus = 'PendingHQApproval';
            update.approvalRequestedAt = new Date();
            update.approvalComment = '';
        }
        const unsetFields = resubmit ? { approvalReviewedBy: 1, approvalReviewedAt: 1 } : {};
        if (Object.hasOwn(update, 'coordinates') && !update.coordinates) { delete update.coordinates; unsetFields.coordinates = 1; }
        const updatedPartner = await IndustryPartner.findOneAndUpdate(
            { $and: [{ _id: req.params.id, ...partnerScope, approvalStatus: existingPartner.approvalStatus ?? null }, approvalVersionFilter(existingPartner.approvalVersion || 0)] },
            { $set: update, $inc: { approvalVersion: 1 }, ...(Object.keys(unsetFields).length ? { $unset: unsetFields } : {}) },
            { returnDocument: 'after', runValidators: true }
        );
        if (!updatedPartner) return res.status(409).json({ message: 'The partner changed while saving. Reload and try again.' });
        if (updatedPartner && existingPartner) {
            await logAuditEvent({
                req,
                action: 'UPDATE',
                entityType: 'IndustryPartner',
                entityId: updatedPartner._id,
                summary: `${resubmit ? 'Corrected and resubmitted' : 'Updated'} industry partner ${updatedPartner.name}`,
                before: existingPartner,
                after: updatedPartner,
            });
        }
        if (resubmit) await notifyHQOfPartnerSubmission({ partner: updatedPartner, sender: req.user });
        res.json(updatedPartner);
    } catch (error) {
        if (error.code === 11000) return res.status(409).json({ message: 'Company name already exists. Choose a different name or use the existing partner.' });
        if (error.name === 'ValidationError') return res.status(400).json({ message: Object.values(error.errors || {})[0]?.message || 'Partner details are invalid.' });
        console.error('Error updating industry partner:', error);
        res.status(500).json({ message: 'Error updating partner' });
    }
};
router.put('/industry-partners/:id', requireRole('SuperAdmin', 'RegionalAdmin'), updateIndustryPartner());
router.put('/industry-partners/:id/resubmit', requireRole('SuperAdmin', 'RegionalAdmin', 'Admin', 'Manager'), updateIndustryPartner(true));

router.delete('/industry-partners/:id', requireRole('SuperAdmin'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid partner ID' });
    try {
        const partner = await IndustryPartner.findById(req.params.id).select('+changeRequests');
        if (!partner) return res.status(404).json({ message: 'Partner not found' });
        if (String(req.body?.confirmationName || '').trim() !== partner.name) {
            return res.status(400).json({ message: 'Enter the partner name exactly to confirm deletion.' });
        }
        const dependencies = {
            ...await getPartnerDependencySummary(partner._id),
            linkedInstitutions: partner.linkedInstitutions?.length || 0,
            reportedUsedSlots: partner.usedSlots || 0,
        };
        const blockers = getPartnerDeletionBlockers(dependencies, partner.changeRequests?.length || 0);
        if (blockers.length > 0) {
            return res.status(409).json({
                code: 'PARTNER_HAS_HISTORY',
                message: 'This partner has operational history and cannot be permanently deleted. Mark it inactive instead.',
                dependencies,
                blockers,
            });
        }
        const deletedPartner = await IndustryPartner.findOneAndDelete({ _id: partner._id, 'changeRequests.0': { $exists: false } });
        if (!deletedPartner) return res.status(409).json({ message: 'The partner changed while deletion was being checked. Refresh and try again.' });
        await logAuditEvent({
            req,
            action: 'DELETE',
            entityType: 'IndustryPartner',
            entityId: deletedPartner._id,
            summary: `Deleted unused industry partner ${deletedPartner.name}`,
            before: deletedPartner,
            metadata: { confirmedName: true, dependencyCheck: dependencies },
        });
        res.json({ message: 'Industry partner permanently deleted' });
    } catch (error) {
        console.error('Error deleting industry partner:', error);
        res.status(500).json({ message: 'Error deleting partner' });
    }
});

// ==================== PARTNER PORTAL ====================

router.post('/industry-partners/:id/create-account', requireRole('SuperAdmin', 'RegionalAdmin'), async (req, res) => {
    try {
        const partner = await IndustryPartner.findOne({ _id: req.params.id, ...await partnerVisibilityFilter(req.user) });
        if (!partner) return res.status(404).json({ message: 'Partner not found' });
        if (!partner.contactEmail) return res.status(400).json({ message: 'Partner has no contact email' });
        if (!isMailerConfigured()) {
            return res.status(503).json({ message: 'SMTP must be configured before partner accounts can be provisioned securely' });
        }
        if ((partner.approvalStatus && partner.approvalStatus !== 'Approved') || partner.status !== 'Active') {
            return res.status(409).json({ message: 'Only approved active partners can get portal accounts' });
        }

        const existingUser = await User.findOne({ email: partner.contactEmail });
        if (existingUser) {
            return res.status(400).json({ message: 'Account already exists for this email' });
        }

        const newUser = new User({
            name: partner.contactPerson,
            email: partner.contactEmail,
            password: crypto.randomBytes(24).toString('hex'),
            role: 'IndustryPartner',
            phone: partner.contactPhone,
            institution: 'N/A',
            partnerId: partner._id,
            partnerPortalRole: 'Coordinator'
        });

        await newUser.save();
        await issueSetupLink(newUser);
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'User',
            entityId: newUser._id,
            summary: `Created partner portal account for ${partner.name}`,
            after: newUser,
            metadata: { partnerId: partner._id },
        });
        res.json(withUserLifecycleMeta(newUser));
    } catch (error) {
        res.status(500).json({ message: 'Error creating partner account', error: error.message });
    }
});

router.get('/partner-portal/placements', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const partnerId = getPartnerId(req.user);
        const settings = await getOrCreateSystemSettings();
        const placementFilter = { partner: partnerId };
        if (req.query.status) {
            placementFilter.status = req.query.status;
        } else if (req.query.mode === 'archived') {
            placementFilter.status = { $in: ['Completed', 'Terminated'] };
        }

        const placements = await Placement.find(placementFilter)
            .select('learner trackingId academicYear companyName partner sector location supervisorName supervisorPhone supervisorEmail partnerSupervisor startDate endDate status closedAt closedBy closureReason closureNote owner institution createdAt updatedAt')
            .populate('learner', 'firstName lastName middleName name trackingId program year')
            .populate('owner', 'name role institution')
            .populate('partnerSupervisor', 'name email phone')
            .populate('closedBy', 'name role')
            .sort({ startDate: -1 })
            .lean();

        const placementIds = placements.map((placement) => placement._id);
        const learnerIds = placements.map((placement) => placement.learner?._id).filter(Boolean);

        const [messages, attendanceLogs, evaluations, supportTickets, agreements] = await Promise.all([
            PlacementMessage.find({ placement: { $in: placementIds } }).select('placement createdAt senderUser readBy').lean(),
            AttendanceLog.find({ placement: { $in: placementIds } }).select('placement periodEnd status submittedSource signedOffAt createdAt updatedAt').sort({ periodEnd: -1 }).lean(),
            EmployerEvaluation.find({ partner: partnerId, learner: { $in: learnerIds } })
                .select('learner evaluatorName evaluatorPosition evaluationDate overallScore strengths areasForImprovement wouldHire additionalComments metrics version isCurrent supersedes')
                .sort({ version: -1, evaluationDate: -1 })
                .lean(),
            SupportTicket.find({ partnerId, status: { $in: ['Open', 'InProgress'] } })
                .select('learner placement subject ticketType priority status requesterRole awaitingParty lastActivityAt resolutionDueAt createdAt updatedAt')
                .lean(),
            PlacementAgreement.find({ placement: { $in: placementIds } }).lean(),
        ]);

        const unreadByPlacement = new Map();
        messages.forEach((message) => {
            const key = message.placement.toString();
            const current = unreadByPlacement.get(key) || { unreadCount: 0, lastMessageAt: null };
            const hasRead = (message.readBy || []).some((readerId) => readerId.toString() === req.user._id.toString());
            const isOwnMessage = message.senderUser?.toString() === req.user._id.toString();
            if (!isOwnMessage && !hasRead) current.unreadCount += 1;
            if (!current.lastMessageAt || new Date(message.createdAt) > new Date(current.lastMessageAt)) {
                current.lastMessageAt = message.createdAt;
            }
            unreadByPlacement.set(key, current);
        });

        const attendanceByPlacement = new Map();
        attendanceLogs.forEach((log) => {
            const key = log.placement.toString();
            if (!attendanceByPlacement.has(key)) {
                attendanceByPlacement.set(key, log);
            }
        });

        const evaluationsByLearner = new Map();
        const evaluationHistoryByLearner = new Map();
        evaluations.forEach((evaluation) => {
            const key = evaluation.learner.toString();
            if (!evaluationHistoryByLearner.has(key)) {
                evaluationHistoryByLearner.set(key, []);
            }
            evaluationHistoryByLearner.get(key).push(evaluation);
            if (!evaluationsByLearner.has(key) || evaluation.isCurrent) {
                evaluationsByLearner.set(key, evaluation);
            }
        });

        const supportByPlacement = new Map();
        supportTickets.forEach((ticket) => {
            const placementKey = ticket.placement?.toString();
            if (!placementKey) return;
            const existing = supportByPlacement.get(placementKey) || [];
            existing.push(ticket);
            supportByPlacement.set(placementKey, existing);
        });
        const agreementsByPlacement = new Map(agreements.map((agreement) => [agreement.placement.toString(), agreement]));

        res.json(placements.map((placement) => {
            const unread = unreadByPlacement.get(placement._id.toString());
            const latestAttendance = attendanceByPlacement.get(placement._id.toString());
            const evaluation = placement.learner?._id ? evaluationsByLearner.get(placement.learner._id.toString()) : null;
            const evaluationHistory = placement.learner?._id ? (evaluationHistoryByLearner.get(placement.learner._id.toString()) || []) : [];
            const daysUntilEvaluationDue = placement.endDate
                ? Math.ceil((new Date(placement.endDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24))
                : null;
            const evaluationDueSoon = daysUntilEvaluationDue !== null ? daysUntilEvaluationDue <= 14 : false;
            const attendanceDueAt = latestAttendance
                ? new Date(new Date(latestAttendance.periodEnd).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                : placement.startDate
                    ? new Date(new Date(placement.startDate).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                    : null;
            const placementTickets = supportByPlacement.get(placement._id.toString()) || [];
            const ownerName = placement.partnerSupervisor?.name || 'Partner coordinator';
            const now = Date.now();
            const buildTicketHandoff = (ticketType) => {
                const tickets = placementTickets.filter((ticket) => (ticket.ticketType || 'Support') === ticketType);
                if (tickets.length === 0) {
                    return {
                        state: 'Current',
                        ownerName,
                        awaitingParty: 'None',
                        dueAt: null,
                        lastActivityAt: null,
                        nextAction: ticketType === 'Incident' ? 'Report an incident if one occurs.' : 'Raise a support issue if assistance is needed.',
                    };
                }
                const latestTicket = [...tickets].sort((a, b) => new Date(b.lastActivityAt || b.updatedAt || b.createdAt).getTime() - new Date(a.lastActivityAt || a.updatedAt || a.createdAt).getTime())[0];
                const overdue = latestTicket.resolutionDueAt && new Date(latestTicket.resolutionDueAt).getTime() < now;
                return {
                    state: overdue ? 'Overdue' : latestTicket.status === 'InProgress' ? 'In Progress' : `Awaiting ${latestTicket.awaitingParty}`,
                    ownerName: latestTicket.awaitingParty === 'Partner' ? ownerName : latestTicket.awaitingParty || 'Support',
                    awaitingParty: latestTicket.awaitingParty || 'Support',
                    dueAt: latestTicket.resolutionDueAt || null,
                    lastActivityAt: latestTicket.lastActivityAt || latestTicket.updatedAt || latestTicket.createdAt || null,
                    nextAction: latestTicket.awaitingParty === 'Partner'
                        ? `Respond to “${latestTicket.subject}”.`
                        : `${latestTicket.awaitingParty || 'Support'} is handling “${latestTicket.subject}”.`,
                };
            };
            const agreement = agreementsByPlacement.get(placement._id.toString()) || null;
            const agreementSummary = buildPlacementAgreementSummary({
                placement,
                learner: placement.learner,
                agreement,
            });
            const attendanceOverdue = attendanceDueAt && attendanceDueAt.getTime() < now;
            const agreementOverdue = !agreementSummary.fullySigned && placement.startDate && new Date(placement.startDate).getTime() < now;
            const workflowHandoffs = {
                attendance: {
                    state: latestAttendance?.status === 'Rejected'
                        ? 'Returned'
                        : attendanceOverdue
                            ? 'Overdue'
                            : latestAttendance?.status === 'Pending'
                                ? 'Awaiting Partner'
                                : latestAttendance?.status === 'SignedOff' ? 'Completed' : 'Pending',
                    ownerName: latestAttendance?.status === 'Rejected' ? placement.institution : ownerName,
                    awaitingParty: latestAttendance?.status === 'Rejected' ? 'Institution' : latestAttendance?.status === 'Pending' || !latestAttendance ? 'Partner' : 'None',
                    dueAt: attendanceDueAt,
                    lastActivityAt: latestAttendance?.updatedAt || latestAttendance?.signedOffAt || latestAttendance?.periodEnd || null,
                    nextAction: latestAttendance?.status === 'Rejected'
                        ? 'Wait for the institution to correct and resubmit the returned entry.'
                        : latestAttendance?.status === 'Pending'
                            ? 'Review and sign off the submitted hours.'
                            : attendanceOverdue ? 'Record the overdue attendance hours.' : 'Record the next attendance entry when due.',
                },
                agreement: {
                    state: agreementSummary.fullySigned ? 'Completed' : agreementOverdue ? 'Overdue' : agreementSummary.employerSigned ? 'Awaiting Learner' : 'Awaiting Partner',
                    ownerName: agreementSummary.employerSigned ? placement.institution : ownerName,
                    awaitingParty: agreementSummary.fullySigned ? 'None' : agreementSummary.employerSigned ? 'Learner' : 'Partner',
                    dueAt: placement.startDate || null,
                    lastActivityAt: agreement?.updatedAt || agreementSummary.employerSignedAt || agreementSummary.learnerSignedAt || null,
                    nextAction: agreementSummary.fullySigned
                        ? 'No action required; both signatures are complete.'
                        : agreementSummary.employerSigned ? 'Learner signature is still required.' : 'Sign the employer acknowledgement.',
                },
                evaluation: {
                    state: evaluation ? 'Completed' : daysUntilEvaluationDue !== null && daysUntilEvaluationDue < 0 ? 'Overdue' : 'Pending',
                    ownerName,
                    awaitingParty: evaluation ? 'None' : 'Partner',
                    dueAt: placement.endDate || null,
                    lastActivityAt: evaluation?.evaluationDate || null,
                    nextAction: evaluation ? 'Review or revise the submitted evaluation if needed.' : 'Complete the employer evaluation before placement ends.',
                },
                support: buildTicketHandoff('Support'),
                incident: buildTicketHandoff('Incident'),
                messages: {
                    state: unread?.unreadCount ? 'Awaiting Partner' : 'Current',
                    ownerName,
                    awaitingParty: unread?.unreadCount ? 'Partner' : 'None',
                    dueAt: null,
                    lastActivityAt: unread?.lastMessageAt || null,
                    nextAction: unread?.unreadCount ? `Read and respond to ${unread.unreadCount} unread message(s).` : 'No unread placement messages.',
                },
            };

            return {
                ...placement,
                learner: placement.learner ? {
                    ...placement.learner,
                    name: buildLearnerDisplayName(placement.learner),
                } : null,
                institutionOwner: placement.owner || null,
                partnerSupervisor: placement.partnerSupervisor || null,
                assignedToCurrentSupervisor: placement.partnerSupervisor
                    ? placement.partnerSupervisor._id.toString() === req.user._id.toString()
                    : false,
                operationalReadiness: buildPlacementOperationalReadiness(placement),
                unreadMessageCount: unread?.unreadCount || 0,
                lastMessageAt: unread?.lastMessageAt || null,
                latestAttendance: latestAttendance || null,
                attendanceDueAt,
                evaluationSubmitted: Boolean(evaluation),
                evaluationStatus: evaluation ? 'Completed' : 'Pending',
                evaluationDueSoon,
                daysUntilEvaluationDue,
                evaluation,
                evaluationHistory,
                openSupportCount: placementTickets.filter((ticket) => (ticket.ticketType || 'Support') === 'Support').length,
                closureMeta: placement.closedAt || placement.closedBy || placement.closureReason || placement.closureNote
                    ? {
                        closedAt: placement.closedAt || null,
                        closedBy: placement.closedBy || null,
                        closureReason: placement.closureReason || '',
                        closureNote: placement.closureNote || '',
                    }
                    : null,
                agreementSummary,
                workflowHandoffs,
                capabilities: {
                    canAssignSupervisor: canManagePartnerAssignments(req.user),
                    canAct: canActOnPartnerPlacement(req.user, placement),
                    canMessage: true,
                },
            };
        }));
    } catch (error) {
        res.status(500).json({ message: 'Error fetching partner placements' });
    }
});

router.get('/partner-portal/action-queue', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const partnerId = getPartnerId(req.user);
        const settings = await getOrCreateSystemSettings();
        const placements = await Placement.find({ partner: partnerId, status: 'Active' })
            .populate('learner', 'name trackingId program year')
            .populate('owner', 'name role institution')
            .populate('partnerSupervisor', 'name email phone')
            .sort({ startDate: 1 });

        const placementIds = placements.map((placement) => placement._id);
        const learnerIds = placements.map((placement) => placement.learner?._id).filter(Boolean);

        const [attendanceLogs, evaluations, messages, supportTickets] = await Promise.all([
            AttendanceLog.find({ placement: { $in: placementIds } }).select('placement periodEnd status submittedSource createdAt updatedAt').sort({ periodEnd: -1 }).lean(),
            EmployerEvaluation.find({ partner: partnerId, learner: { $in: learnerIds } }).select('learner evaluationDate').lean(),
            PlacementMessage.find({ placement: { $in: placementIds } }).select('placement senderUser readBy createdAt').lean(),
            SupportTicket.find({ partnerId, status: { $in: ['Open', 'InProgress'] } })
                .select('subject learner placement ticketType status requesterRole awaitingParty lastActivityAt resolutionDueAt createdAt updatedAt')
                .lean(),
        ]);

        const attendanceByPlacement = new Map();
        attendanceLogs.forEach((log) => {
            const key = log.placement.toString();
            if (!attendanceByPlacement.has(key)) attendanceByPlacement.set(key, []);
            attendanceByPlacement.get(key).push(log);
        });

        const evaluationsByLearner = new Set(evaluations.map((evaluation) => evaluation.learner.toString()));

        const unreadMessageCounts = new Map();
        const lastMessageByPlacement = new Map();
        messages.forEach((message) => {
            const key = message.placement.toString();
            const previousLastMessage = lastMessageByPlacement.get(key);
            if (!previousLastMessage || new Date(message.createdAt) > new Date(previousLastMessage)) {
                lastMessageByPlacement.set(key, message.createdAt);
            }
            const hasRead = (message.readBy || []).some((readerId) => readerId.toString() === req.user._id.toString());
            const isOwnMessage = message.senderUser?.toString() === req.user._id.toString();
            if (!isOwnMessage && !hasRead) {
                unreadMessageCounts.set(key, (unreadMessageCounts.get(key) || 0) + 1);
            }
        });

        const supportByPlacement = new Map();
        supportTickets.forEach((ticket) => {
            const key = ticket.placement?.toString();
            if (!key) return;
            if (!supportByPlacement.has(key)) supportByPlacement.set(key, []);
            supportByPlacement.get(key).push(ticket);
        });

        const actionItems = [];
        const now = Date.now();

        placements.forEach((placement) => {
            const placementId = placement._id.toString();
            const learner = placement.learner;
            if (!learner) return;
            const partnerSupervisorId = placement.partnerSupervisor?._id?.toString();

            if (!partnerSupervisorId && canManagePartnerAssignments(req.user)) {
                actionItems.push({
                    type: 'Supervisor Assignment',
                    actionType: 'assignment',
                    actionLabel: 'Assign supervisor',
                    section: 'placements',
                    placementId,
                    learnerId: learner._id,
                    learnerName: learner.name,
                    trackingId: learner.trackingId,
                    message: 'This placement has not been assigned to a company supervisor yet.',
                    actionUrl: '/partner-dashboard',
                    severity: 'medium',
                    ownerId: null,
                    ownerName: 'Partner coordinator',
                    awaitingParty: 'Partner',
                    state: 'Needs Assignment',
                    lastActivityAt: placement.updatedAt || placement.createdAt,
                    nextAction: 'Assign a company supervisor before operational work begins.',
                });
            }

            if (partnerSupervisorId && partnerSupervisorId !== req.user._id.toString()) {
                return;
            }

            const logs = attendanceByPlacement.get(placementId) || [];
            const latestLog = logs[0] || null;
            const attendanceDueAt = latestLog
                ? new Date(new Date(latestLog.periodEnd).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                : placement.startDate
                    ? new Date(new Date(placement.startDate).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                    : null;

            if (attendanceDueAt && attendanceDueAt.getTime() < now) {
                actionItems.push({
                    type: 'Overdue Hours',
                    actionType: 'attendance',
                    actionLabel: 'Record hours',
                    section: 'hours',
                    placementId,
                    learnerId: learner._id,
                    learnerName: learner.name,
                    trackingId: learner.trackingId,
                    message: `Hours are overdue. Expected by ${attendanceDueAt.toLocaleDateString()}.`,
                    actionUrl: `/attendance-logs?learnerId=${learner._id}`,
                    severity: 'high',
                    dueAt: attendanceDueAt,
                    ownerId: partnerSupervisorId || null,
                    ownerName: placement.partnerSupervisor?.name || 'Partner coordinator',
                    awaitingParty: 'Partner',
                    state: 'Overdue',
                    lastActivityAt: latestLog?.updatedAt || latestLog?.periodEnd || placement.updatedAt,
                    nextAction: 'Record the missing attendance hours.',
                });
            }

            if (!evaluationsByLearner.has(learner._id.toString()) && placement.endDate) {
                const daysUntilEnd = Math.ceil((new Date(placement.endDate).getTime() - now) / (1000 * 60 * 60 * 24));
                if (daysUntilEnd <= 14) {
                    actionItems.push({
                        type: 'Evaluation Due',
                        actionType: 'evaluation',
                        actionLabel: 'Complete evaluation',
                        section: 'placements',
                        placementId,
                        learnerId: learner._id,
                        learnerName: learner.name,
                        trackingId: learner.trackingId,
                        message: `Employer evaluation is due in ${Math.max(daysUntilEnd, 0)} day(s).`,
                        actionUrl: `/partner-dashboard`,
                        severity: daysUntilEnd <= 3 ? 'high' : 'medium',
                        dueAt: placement.endDate,
                        ownerId: partnerSupervisorId || null,
                        ownerName: placement.partnerSupervisor?.name || 'Partner coordinator',
                        awaitingParty: 'Partner',
                        state: daysUntilEnd < 0 ? 'Overdue' : 'Pending',
                        lastActivityAt: placement.updatedAt || placement.startDate,
                        nextAction: 'Complete the employer evaluation before the placement closes.',
                    });
                }
            }

            if (unreadMessageCounts.get(placementId)) {
                actionItems.push({
                    type: 'Unread Messages',
                    actionType: 'message',
                    actionLabel: 'Read messages',
                    section: 'placements',
                    placementId,
                    learnerId: learner._id,
                    learnerName: learner.name,
                    trackingId: learner.trackingId,
                    message: `${unreadMessageCounts.get(placementId)} unread placement message(s).`,
                    actionUrl: `/partner-dashboard`,
                    severity: 'medium',
                    ownerId: partnerSupervisorId || null,
                    ownerName: placement.partnerSupervisor?.name || 'Partner team',
                    awaitingParty: 'Partner',
                    state: 'Awaiting Partner',
                    lastActivityAt: lastMessageByPlacement.get(placementId) || placement.updatedAt,
                    nextAction: 'Read the conversation and respond if required.',
                });
            }

            const readiness = buildPlacementOperationalReadiness(placement);
            if (!readiness.isOperational) {
                actionItems.push({
                    type: 'Supervisor Setup',
                    actionType: 'assignment',
                    actionLabel: 'Complete setup',
                    section: 'placements',
                    placementId,
                    learnerId: learner._id,
                    learnerName: learner.name,
                    trackingId: learner.trackingId,
                    message: `Placement is missing ${readiness.missingFields.join(', ')}.`,
                    actionUrl: `/partner-dashboard`,
                    severity: 'medium',
                    ownerId: partnerSupervisorId || null,
                    ownerName: placement.partnerSupervisor?.name || 'Partner coordinator',
                    awaitingParty: 'Partner',
                    state: 'Setup Required',
                    lastActivityAt: placement.updatedAt || placement.createdAt,
                    nextAction: `Add ${readiness.missingFields.join(', ')} to complete placement setup.`,
                });
            }

            const partnerTickets = supportByPlacement.get(placementId) || [];
            const awaitingPartner = partnerTickets.find((ticket) => ticket.awaitingParty === 'Partner');

            if (awaitingPartner) {
                actionItems.push({
                    type: 'Support Follow-up',
                    actionType: 'support',
                    actionLabel: 'Open support ticket',
                    section: 'overview',
                    placementId,
                    learnerId: learner._id,
                    learnerName: learner.name,
                    trackingId: learner.trackingId,
                    message: `Support ticket "${awaitingPartner.subject}" is awaiting your response.`,
                    actionUrl: `/support-center?ticket=${awaitingPartner._id}`,
                    severity: 'medium',
                    ownerId: partnerSupervisorId || null,
                    ownerName: placement.partnerSupervisor?.name || 'Partner team',
                    awaitingParty: 'Partner',
                    state: awaitingPartner.resolutionDueAt && new Date(awaitingPartner.resolutionDueAt).getTime() < now ? 'Overdue' : 'Awaiting Partner',
                    dueAt: awaitingPartner.resolutionDueAt || null,
                    lastActivityAt: awaitingPartner.lastActivityAt || awaitingPartner.updatedAt || awaitingPartner.createdAt,
                    nextAction: `Respond to support ticket “${awaitingPartner.subject}”.`,
                });
            }
        });

        res.json(actionItems);
    } catch (error) {
        console.error('Error fetching partner action queue:', error);
        res.status(500).json({ message: 'Error fetching partner action queue' });
    }
});

router.get('/partner-portal/supervisors', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const partnerId = getPartnerId(req.user);
        const supervisorFilter = {
            role: 'IndustryPartner',
            status: 'Active',
            partnerId,
        };
        if (!canManagePartnerAssignments(req.user)) supervisorFilter._id = req.user._id;
        const supervisors = await User.find(supervisorFilter).select('name email phone partnerPortalRole');

        res.json(supervisors);
    } catch (error) {
        console.error('Error fetching partner supervisors:', error);
        res.status(500).json({ message: 'Error fetching partner supervisors' });
    }
});

router.get('/partner-portal/performance', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const partnerId = getPartnerId(req.user);
        const settings = await getOrCreateSystemSettings();
        const supervisorFilter = {
            role: 'IndustryPartner',
            status: 'Active',
            partnerId,
        };
        if (!canManagePartnerAssignments(req.user)) supervisorFilter._id = req.user._id;
        const supervisors = await User.find(supervisorFilter).select('name email phone partnerPortalRole').lean();

        const placementFilter = { partner: partnerId, status: 'Active' };
        if (!canManagePartnerAssignments(req.user)) placementFilter.partnerSupervisor = req.user._id;
        const placements = await Placement.find(placementFilter)
            .populate('learner', 'name trackingId program')
            .populate('partnerSupervisor', 'name email phone')
            .select('learner companyName startDate endDate partnerSupervisor')
            .lean();

        const placementIds = placements.map((placement) => placement._id);
        const learnerIds = placements.map((placement) => placement.learner?._id).filter(Boolean);

        const [attendanceLogs, evaluations, supportTickets, messages] = await Promise.all([
            AttendanceLog.find({ placement: { $in: placementIds } })
                .select('placement periodEnd status submittedSource createdAt')
                .sort({ periodEnd: -1, createdAt: -1 })
                .lean(),
            EmployerEvaluation.find({ partner: partnerId, learner: { $in: learnerIds }, isCurrent: true })
                .select('learner evaluationDate')
                .lean(),
            SupportTicket.find({ partnerId, status: { $in: ['Open', 'InProgress'] } })
                .select('placement awaitingParty resolutionDueAt status')
                .lean(),
            PlacementMessage.find({ placement: { $in: placementIds } })
                .select('placement senderUser readBy createdAt')
                .lean(),
        ]);

        const attendanceByPlacement = new Map();
        attendanceLogs.forEach((log) => {
            const key = log.placement.toString();
            if (!attendanceByPlacement.has(key)) attendanceByPlacement.set(key, []);
            attendanceByPlacement.get(key).push(log);
        });

        const evaluationsByLearner = new Set(evaluations.map((evaluation) => evaluation.learner.toString()));
        const supportByPlacement = new Map();
        supportTickets.forEach((ticket) => {
            const key = ticket.placement?.toString();
            if (!key) return;
            if (!supportByPlacement.has(key)) supportByPlacement.set(key, []);
            supportByPlacement.get(key).push(ticket);
        });

        const unreadMessagesByPlacement = new Map();
        messages.forEach((message) => {
            const key = message.placement.toString();
            const hasRead = (message.readBy || []).some((readerId) => readerId.toString() === req.user._id.toString());
            const isOwnMessage = message.senderUser?.toString() === req.user._id.toString();
            if (!isOwnMessage && !hasRead) {
                unreadMessagesByPlacement.set(key, (unreadMessagesByPlacement.get(key) || 0) + 1);
            }
        });

        const supervisorRows = new Map();
        supervisors.forEach((supervisor) => {
            supervisorRows.set(supervisor._id.toString(), {
                supervisor: {
                    _id: supervisor._id,
                    name: supervisor.name,
                    email: supervisor.email || '',
                    phone: supervisor.phone || '',
                },
                placementsOwned: 0,
                overdueHours: 0,
                pendingEvaluations: 0,
                openSupport: 0,
                slaBreaches: 0,
                unreadMessages: 0,
                placements: [],
            });
        });

        const unassignedSummary = {
            placementsOwned: 0,
            overdueHours: 0,
            pendingEvaluations: 0,
            openSupport: 0,
            slaBreaches: 0,
            unreadMessages: 0,
        };

        const now = Date.now();

        placements.forEach((placement) => {
            const placementId = placement._id.toString();
            const logs = attendanceByPlacement.get(placementId) || [];
            const latestLog = logs[0] || null;
            const attendanceDueAt = latestLog
                ? new Date(new Date(latestLog.periodEnd).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                : placement.startDate
                    ? new Date(new Date(placement.startDate).getTime() + settings.attendanceCadenceDays * 24 * 60 * 60 * 1000)
                    : null;
            const overdueHours = Boolean(attendanceDueAt && attendanceDueAt.getTime() < now);
            const pendingEvaluation = Boolean(placement.learner?._id && !evaluationsByLearner.has(placement.learner._id.toString()));
            const linkedSupport = supportByPlacement.get(placementId) || [];
            const slaBreaches = linkedSupport.filter((ticket) => ticket.resolutionDueAt && new Date(ticket.resolutionDueAt).getTime() < now && !['Resolved', 'Closed'].includes(ticket.status)).length;
            const unreadMessages = unreadMessagesByPlacement.get(placementId) || 0;
            const supervisorId = placement.partnerSupervisor?._id?.toString();
            const row = supervisorId ? supervisorRows.get(supervisorId) : null;
            const placementSummary = {
                placementId,
                learnerName: placement.learner?.name || 'Unknown learner',
                trackingId: placement.learner?.trackingId || '',
                companyName: placement.companyName,
                overdueHours,
                pendingEvaluation,
                openSupport: linkedSupport.length,
                slaBreaches,
                unreadMessages,
            };

            if (row) {
                row.placementsOwned += 1;
                if (overdueHours) row.overdueHours += 1;
                if (pendingEvaluation) row.pendingEvaluations += 1;
                row.openSupport += linkedSupport.length;
                row.slaBreaches += slaBreaches;
                row.unreadMessages += unreadMessages;
                row.placements.push(placementSummary);
            } else {
                unassignedSummary.placementsOwned += 1;
                if (overdueHours) unassignedSummary.overdueHours += 1;
                if (pendingEvaluation) unassignedSummary.pendingEvaluations += 1;
                unassignedSummary.openSupport += linkedSupport.length;
                unassignedSummary.slaBreaches += slaBreaches;
                unassignedSummary.unreadMessages += unreadMessages;
            }
        });

        res.json({
            supervisors: Array.from(supervisorRows.values()).sort((a, b) => {
                if (b.overdueHours !== a.overdueHours) return b.overdueHours - a.overdueHours;
                if (b.pendingEvaluations !== a.pendingEvaluations) return b.pendingEvaluations - a.pendingEvaluations;
                return b.placementsOwned - a.placementsOwned;
            }),
            unassignedSummary,
        });
    } catch (error) {
        console.error('Error fetching partner performance analytics:', error);
        res.status(500).json({ message: 'Error fetching partner performance analytics' });
    }
});

router.put('/partner-portal/placements/:id/supervisor', requireRole('IndustryPartner'), userAssignmentMutation(async (req, res) => {
    try {
        if (!canManagePartnerAssignments(req.user)) {
            return res.status(403).json({ message: 'Only partner coordinators can assign placement supervisors' });
        }
        const partnerId = getPartnerId(req.user);
        const { partnerSupervisorId } = req.body;
        const placement = await Placement.findOne({ _id: req.params.id, partner: partnerId })
            .populate('partnerSupervisor', 'name email phone');

        if (!placement) {
            return res.status(404).json({ message: 'Placement not found' });
        }

        let supervisor = null;
        if (partnerSupervisorId) {
            supervisor = await User.findOne({
                _id: partnerSupervisorId,
                role: 'IndustryPartner',
                status: 'Active',
                partnerId,
            }).select('name email phone');

            if (!supervisor) {
                return res.status(400).json({ message: 'Invalid partner supervisor selection' });
            }
        }

        const before = placement.toObject();
        placement.partnerSupervisor = supervisor?._id || null;
        await placement.save();

        await logAuditEvent({
            req,
            action: 'UPDATE',
            entityType: 'Placement',
            entityId: placement._id,
            summary: `Updated partner supervisor for placement ${placement._id}`,
            before,
            after: placement,
        });

        if (supervisor && supervisor._id.toString() !== req.user._id.toString()) {
            await notifyUsers({
                recipientIds: [supervisor._id],
                sender: req.user._id,
                type: 'partner',
                title: 'Placement assigned to you',
                message: `You have been assigned as supervisor for the placement at ${placement.companyName}.`,
                link: '/partner-dashboard?view=mine',
            });
        }

        const populatedPlacement = await Placement.findById(placement._id)
            .populate('learner')
            .populate('owner', 'name role institution')
            .populate('partnerSupervisor', 'name email phone');

        res.json(populatedPlacement);
    } catch (error) {
        console.error('Error updating partner supervisor assignment:', error);
        res.status(500).json({ message: 'Error updating partner supervisor assignment' });
    }
}));

router.post('/partner-portal/placements/:id/employer-agreement-sign', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const placement = await Placement.findOne({ _id: req.params.id, partner: getPartnerId(req.user) })
            .populate('learner', 'name trackingId program')
            .populate('partnerSupervisor', 'name');

        if (!placement) {
            return res.status(404).json({ message: 'Placement not found' });
        }

        if (!canActOnPartnerPlacement(req.user, placement)) {
            return res.status(403).json({ message: 'This placement is assigned to another supervisor' });
        }

        const { signerName, businessRepresentativeName, signatureName } = req.body;
        if (!signerName?.trim() || !signatureName?.trim()) {
            return res.status(400).json({ message: 'Employer signer name and signature are required' });
        }

        let agreement = await PlacementAgreement.findOne({ placement: placement._id });
        if (!agreement) {
            agreement = new PlacementAgreement({
                placement: placement._id,
                learner: placement.learner?._id || placement.learner,
                partner: placement.partner?._id || placement.partner || null,
                institution: placement.institution,
            });
        }

        const before = agreement.toObject();
        agreement.employerAcknowledgement = {
            signed: true,
            signerName: signerName.trim(),
            businessRepresentativeName: businessRepresentativeName?.trim() || placement.companyName,
            signatureName: signatureName.trim(),
            signedAt: new Date(),
            signedByUser: req.user._id,
        };
        await agreement.save();

        await logAuditEvent({
            req,
            action: before?._id ? 'UPDATE' : 'CREATE',
            entityType: 'PlacementAgreement',
            entityId: agreement._id,
            summary: `Recorded employer acknowledgement for placement ${placement._id}`,
            before,
            after: agreement,
        });

        res.json({
            agreement,
            agreementSummary: buildPlacementAgreementSummary({
                placement,
                learner: placement.learner,
                agreement,
            }),
        });
    } catch (error) {
        console.error('Error signing employer agreement:', error);
        res.status(500).json({ message: 'Error signing employer agreement' });
    }
});

router.post('/partner-portal/evaluations', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const placement = await Placement.findOne({
            learner: req.body.learner,
            partner: req.user.partnerId,
            status: 'Active',
        }).populate('partnerSupervisor', 'name');

        if (!placement) {
            return res.status(404).json({ message: 'Active placement not found for learner' });
        }

        if (!canActOnPartnerPlacement(req.user, placement)) {
            return res.status(403).json({ message: `This learner is assigned to ${placement.partnerSupervisor?.name || 'another supervisor'}` });
        }

        const previousEvaluation = await EmployerEvaluation.findOne({
            partner: req.user.partnerId,
            learner: req.body.learner,
            isCurrent: true,
        }).sort({ version: -1 });

        if (previousEvaluation) {
            previousEvaluation.isCurrent = false;
            await previousEvaluation.save();
        }

        const newEval = new EmployerEvaluation({
            ...req.body,
            partner: req.user.partnerId,
            version: (previousEvaluation?.version || 0) + 1,
            isCurrent: true,
            supersedes: previousEvaluation?._id || null,
        });
        await newEval.save();
        await logAuditEvent({
            req,
            action: 'CREATE',
            entityType: 'EmployerEvaluation',
            entityId: newEval._id,
            summary: `Created employer evaluation ${newEval._id} (v${newEval.version})`,
            after: newEval,
        });
        res.status(201).json(newEval);
    } catch (error) {
        res.status(500).json({ message: 'Error saving evaluation', error: error.message });
    }
});

router.get('/partner-portal/evaluations', requireRole('IndustryPartner'), async (req, res) => {
    try {
        const evals = await EmployerEvaluation.find({ partner: req.user.partnerId })
            .populate('learner')
            .sort({ learner: 1, version: -1 });
        res.json(evals);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching evaluations' });
    }
});

// Admin endpoint to view evaluations for a specific learner
router.get('/evaluations/learner/:learnerId', async (req, res) => {
    try {
        const evals = await EmployerEvaluation.find({ learner: req.params.learnerId })
            .populate('partner')
            .sort({ evaluationDate: -1 });
        res.json(evals);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching evaluations' });
    }
});

// ==================== PLACEMENT REQUESTS ====================

router.get('/placement-requests', async (req, res) => {
    try {
        const filter = await getFilter(req.user);
        const archivedOnly = req.query.archived === 'true';
        const includeArchived = req.query.includeArchived === 'true';
        const requests = await PlacementRequest.find({
            ...filter,
            ...buildArchiveQueryFilter({ includeArchived, archivedOnly }),
        })
            .populate('partner', 'name sector region totalSlots usedSlots partnerType operatingModel locationVerificationStatus coordinates')
            .populate('learners', 'firstName lastName trackingId')
            .populate('submittedBy', 'name')
            .populate('reviewedByInstitution', 'name')
            .sort({ createdAt: -1 });
        res.json(requests.map(request => ({ ...request.toObject(), canEdit: canEditPlacementRequest(req.user, request) })));
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

router.get('/placement-requests/:id', async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid placement batch ID' });
    try {
        const request = await PlacementRequest.findOne({ _id: req.params.id, ...await getFilter(req.user) })
            .populate('partner', 'name sector region totalSlots usedSlots partnerType operatingModel locationVerificationStatus coordinates')
            .populate('learners', 'firstName middleName lastName name trackingId indexNumber program year')
            .populate('submittedBy', 'name role')
            .populate('reviewedByInstitution', 'name role')
            .populate({
                path: 'convertedPlacementIds',
                select: 'learner companyName sector location supervisorName supervisorPhone supervisorEmail startDate endDate status placementRegion worksiteMode locationVerificationStatus trackingId closureReason createdAt',
                populate: { path: 'learner', select: 'firstName middleName lastName name trackingId indexNumber program year' },
            })
            .lean();
        if (!request) return res.status(404).json({ message: 'Placement batch not found' });
        return res.json(request);
    } catch (error) {
        console.error('Error loading placement batch details:', error);
        return res.status(500).json({ message: 'Unable to load placement batch details' });
    }
});

router.post('/placement-requests', userAssignmentMutation(async (req, res) => {
    try {
        if (!['Admin', 'Manager', 'Staff'].includes(req.user.role)) return res.status(403).json({ message: 'Access denied' });
        if (!req.user.institution) return res.status(403).json({ message: 'An institution is required.' });
        const uniqueLearners = placementLearnerIds(req.body.learners);
        validatePlacementDates(req.body.startDate, req.body.endDate);
        req.body = { ...req.body, learners: uniqueLearners, requestedSlots: uniqueLearners.length };
        let coordinates;
        try { coordinates = normalizeCoordinates(req.body.coordinates); }
        catch (error) { return res.status(400).json({ message: error.message }); }
        const {
            partner,
            learners,
            program,
            requestedSlots,
            placementRegion,
            startDate,
            endDate,
            sourceType,
            selfSourcedHost,
            worksiteMode = 'FixedSite',
            locationVerificationNotes = '',
            expectedOperatingArea = '',
            worksiteLocation = '',
            supervisorName = '',
            supervisorPhone = '',
            supervisorEmail = '',
            overrideWelWindow = false,
        } = req.body;
        if (!placementRegion?.trim()) {
            return res.status(400).json({ message: 'Placement region is required' });
        }
        const readinessCheck = await assertLearnersReadyForPlacement(learners, req.user.institution);
        if (!readinessCheck.ok) {
            return res.status(400).json({ message: `Learner readiness check failed: ${readinessCheck.message}` });
        }

        const placementAcademicYear = await resolveCurrentAcademicYear();
        const activePlacements = await Placement.find({ learner: { $in: learners }, status: 'Active' }).select('learner');
        const activePlacementLearnerIds = new Set(activePlacements.map((placement) => placement.learner.toString()));
        const welWindowsByInstitution = new Map();
        await Promise.all([...new Set(readinessCheck.learners.map((item) => item.institution).filter(Boolean))].map(async (institutionName) => {
            welWindowsByInstitution.set(
                institutionName,
                await getInstitutionWELWindows({ institutionName, academicYear: placementAcademicYear })
            );
        }));
        const blockedLearners = readinessCheck.learners
          .map((learnerDoc) => ({
              learnerDoc,
              eligibility: buildPlacementEligibility({
                  learner: learnerDoc,
                  hasActivePlacement: activePlacementLearnerIds.has(learnerDoc._id.toString()),
                  welWindows: welWindowsByInstitution.get(learnerDoc.institution) || [],
              }),
          }))
          .filter((entry) => !entry.eligibility.isEligible);
        const canUseWindowOverride = req.user.role === 'Admin' && overrideWelWindow === true;
        const nonOverridableLearners = blockedLearners.filter((entry) =>
            !canUseWindowOverride || !entry.eligibility.windowOverrideAllowed
        );
        if (nonOverridableLearners.length > 0) {
            return res.status(400).json({
                message: nonOverridableLearners.map((entry) => `${entry.learnerDoc.name}: ${entry.eligibility.reason}`).join(' | '),
            });
        }

        const normalizedSourceType = sourceType === 'LearnerFound' ? 'LearnerFound' : 'InstitutionFound';

        if (normalizedSourceType === 'LearnerFound' || (!partner && selfSourcedHost)) {
            if (!selfSourcedHost?.companyName?.trim() || !selfSourcedHost?.sector?.trim() || !selfSourcedHost?.location?.trim()) {
                return res.status(400).json({ message: 'Learner-sourced placements require company name, sector, and location.' });
            }

            const newRequest = new PlacementRequest({
                institution: req.user.institution,
                learners,
                program,
                requestedSlots,
                placementRegion: placementRegion.trim(),
                startDate,
                endDate,
                submittedBy: req.user._id,
                sourceType: normalizedSourceType,
                academicYear: placementAcademicYear,
                coordinates,
                worksiteMode,
                locationVerificationStatus: coordinates ? coordinateStatus(coordinates) : isFlexibleWorksite(worksiteMode) ? 'NotApplicableMobile' : 'PendingGPS',
                locationVerificationNotes,
                expectedOperatingArea,
                worksiteLocation,
                supervisorName,
                supervisorPhone,
                supervisorEmail,
                selfSourcedHost: {
                    companyName: selfSourcedHost.companyName?.trim() || '',
                    sector: selfSourcedHost.sector?.trim() || '',
                    location: selfSourcedHost.location?.trim() || '',
                    tradeArea: selfSourcedHost.tradeArea?.trim() || '',
                    town: selfSourcedHost.town?.trim() || '',
                    contactPerson: selfSourcedHost.contactPerson?.trim() || '',
                    contactPhone: selfSourcedHost.contactPhone?.trim() || '',
                    contactEmail: selfSourcedHost.contactEmail?.trim() || '',
                    notes: selfSourcedHost.notes?.trim() || '',
                },
                status: normalizedSourceType === 'LearnerFound' ? 'SelfSourced_Submitted' : 'Submitted',
            });

            await newRequest.save();
            await logAuditEvent({
                req,
                action: 'CREATE',
                entityType: 'PlacementRequest',
                entityId: newRequest._id,
                summary: `Submitted learner-sourced placement lead for ${requestedSlots} learner(s)`,
                after: newRequest,
                metadata: {
                    sourceType: 'LearnerFound',
                    welWindowOverride: canUseWindowOverride && blockedLearners.length > 0,
                    overriddenLearnerIds: blockedLearners.map((entry) => entry.learnerDoc._id),
                },
            });

            return res.status(201).json(newRequest);
        }

        const partnerDoc = await IndustryPartner.findOne({ $and: [{ _id: partner, status: 'Active', approvalStatus: 'Approved' }, await partnerVisibilityFilter(req.user)] });
        if (!partnerDoc) return res.status(400).json({ message: 'Select an approved, active partner visible to your institution.' });
        if (!coordinates && registeredCoordinates(partnerDoc)) coordinates = registeredCoordinates(partnerDoc);
        // Submission does not reserve capacity or activate learners. Management activates
        // through the same recoverable workflow used by direct placements and reopening.
        const pending = await PlacementRequest.create({
            institution: req.user.institution, partner, learners, program,
            requestedSlots: learners.length, placementRegion: placementRegion.trim(),
            academicYear: placementAcademicYear, startDate, endDate, coordinates,
            worksiteMode,
            locationVerificationStatus: coordinates ? coordinateStatus(coordinates) : isFlexibleWorksite(worksiteMode) ? 'NotApplicableMobile' : 'PendingGPS',
            locationVerificationNotes, expectedOperatingArea,
            worksiteLocation, supervisorName, supervisorPhone, supervisorEmail,
            submittedBy: req.user._id, sourceType: 'InstitutionFound', status: 'Submitted',
        });
        await logAuditEvent({ req, action: 'CREATE', entityType: 'PlacementRequest', entityId: pending._id,
            summary: 'Submitted placement request for institution management activation', after: pending });
        res.status(201).json(pending);
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
}));

router.put('/placement-requests/:id', userAssignmentMutation(async (req, res) => {
    try {
        if (!['Admin', 'Manager', 'Staff'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Only institution teams may edit pending requests.' });
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid placement request ID.' });
        const key = placementOperationKey(req.user, 'edit-request', { id: req.params.id, input: req.body });
        const plan = await runPlacementOperation(key, async () => {
            const request = await PlacementRequest.findOne({ _id: req.params.id, institution: req.user.institution }).lean();
            if (!request) throw placementError('Placement request not found.', 404);
            if (!canEditPlacementRequest(req.user, request)) throw placementError('This request cannot be edited by your account or at its current stage.', 403);
            const values = placementRequestEditValues(request, req.body);
            const readiness = await assertLearnersReadyForPlacement(values.learners, req.user.institution);
            if (!readiness.ok) throw placementError(`Learner readiness check failed: ${readiness.message}`, 400);
            if (await Placement.exists({ learner: { $in: values.learners }, status: 'Active' })) throw placementError('A selected learner already has an active placement.');
            if (values.partner) {
                if (!mongoose.isObjectIdOrHexString(values.partner)) throw placementError('Select a valid partner.', 400);
                const partner = await IndustryPartner.findOne({ $and: [{ _id: values.partner, status: 'Active', approvalStatus: 'Approved' }, await partnerVisibilityFilter(req.user)] });
                if (!partner) throw placementError('Select an approved, active partner visible to your institution.', 400);
            }
            const windows = await getInstitutionWELWindows({ institutionName: req.user.institution, academicYear: request.academicYear || await resolveCurrentAcademicYear() });
            for (const learner of readiness.learners) {
                const eligibility = buildPlacementEligibility({ learner, welWindows: windows });
                if (!eligibility.isEligible && !(req.user.role === 'Admin' && req.body.overrideWelWindow === true && eligibility.windowOverrideAllowed)) throw placementError(eligibility.reason, 400);
            }
            return { placements: [], learnerIds: [], partnerIds: [], request: { id: request._id, values }, before: request };
        });
        const updated = await PlacementRequest.findById(plan.request.id).populate('partner', 'name sector region coordinates').populate('learners', 'firstName lastName trackingId').populate('submittedBy', 'name');
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'PlacementRequest', entityId: updated._id, summary: 'Edited pending placement request without activation', before: plan.before, after: updated, metadata: { operationKey: key, replayed: !!plan.replayed } });
        res.json({ ...updated.toObject(), canEdit: canEditPlacementRequest(req.user, updated) });
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
}));

router.put('/placement-requests/:id/self-source-status', async (req, res) => {
    try {
        if (!['Admin', 'Manager'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Only institution management may review placement leads.' });
        const { status } = req.body;
        if (!['Under_Verification', 'Approved', 'Rejected'].includes(status)) return res.status(400).json({ message: 'Invalid placement review status' });
        const key = placementOperationKey(req.user, 'review', { id: req.params.id, command: crypto.randomUUID() });
        const plan = await runPlacementOperation(key, async () => {
            const request = await PlacementRequest.findOne({ _id: req.params.id, institution: req.user.institution });
            if (!request) throw placementError('Placement request not found', 404);
            if (isArchivedRecord(request) || request.sourceType !== 'LearnerFound') throw placementError('Only unarchived learner-sourced requests can be reviewed.');
            const transitions = { SelfSourced_Submitted: ['Under_Verification', 'Rejected'], Under_Verification: ['Approved', 'Rejected'], Approved: ['Under_Verification', 'Rejected'], Rejected: ['Under_Verification'] };
            if (!transitions[request.status]?.includes(status)) throw placementError('Invalid placement review transition. Start verification before approving; activated requests cannot be reviewed again.');
            const notes = req.body.verificationNotes?.trim?.() || request.verificationNotes || '';
            return {
                placements: [], learnerIds: [], partnerIds: [], actor: { id: req.user._id, institution: req.user.institution, role: req.user.role },
                request: { id: request._id, values: { status, verificationNotes: notes, institutionComment: notes, reviewedByInstitution: req.user._id, verifiedAt: new Date(), rejectionReason: status === 'Rejected' ? req.body.rejectionReason?.trim?.() || 'Rejected during institution verification' : '' } },
                before: request.toObject(),
            };
        });
        const updated = await PlacementRequest.findById(plan.request.id);
        await logAuditEvent({ req, action: 'UPDATE', entityType: 'PlacementRequest', entityId: plan.request.id, summary: `Reviewed placement lead: ${status}`, before: plan.before, after: updated, metadata: { operationKey: key } });
        res.json(updated);
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
});

router.post('/placement-requests/:id/convert', userAssignmentMutation(async (req, res) => {
    try {
        if (!['Admin', 'Manager'].includes(req.user.role) || !req.user.institution) return res.status(403).json({ message: 'Only institution management can activate placement requests' });
        const filter = { _id: req.params.id, institution: req.user.institution };
        const request = await PlacementRequest.findOne(filter).populate('learners', 'name trackingId').lean();
        if (!request) return res.status(404).json({ message: 'Placement request not found' });
        if (isArchivedRecord(request)) return res.status(409).json({ message: 'Archived requests cannot be activated.' });
        if (request.status === 'Converted') return res.json(request);
        const partner = request.partner ? await IndustryPartner.findById(request.partner) : null;
        let coordinates;
        const conversionInput = {
            worksiteMode: req.body.worksiteMode || request.worksiteMode || partner?.operatingModel || 'FixedSite',
            locationVerificationStatus: request.locationVerificationStatus,
        };
        try { coordinates = normalizeCoordinates(req.body.coordinates ?? request.coordinates ?? registeredCoordinates(partner),
            !(req.user.role === 'Admin' && req.body.approveLocationException === true) && worksiteRequiresCoordinates({ status: 'Active', ...conversionInput })); }
        catch (error) { return res.status(400).json({ message: error.message }); }
        const key = placementOperationKey({ ...req.user, _id: request.submittedBy }, 'convert', { request: String(request._id) });
        const plan = await runPlacementOperation(key, async () => {
            const fresh = await PlacementRequest.findOne(filter).lean();
            if (!fresh || isArchivedRecord(fresh) || !(fresh.sourceType === 'LearnerFound' ? fresh.status === 'Approved' : fresh.status === 'Submitted')) throw placementError('This request is not ready for activation.');
            if (req.body.sourceVersion !== undefined && req.body.sourceVersion !== (fresh.workflowVersion || 0)) throw placementError('This request changed. Reload it before activating.');
            coordinates = normalizeCoordinates(req.body.coordinates ?? fresh.coordinates ?? registeredCoordinates(fresh.partner ? await IndustryPartner.findById(fresh.partner) : null),
                !(req.user.role === 'Admin' && req.body.approveLocationException === true) && worksiteRequiresCoordinates({ status: 'Active', worksiteMode: req.body.worksiteMode || fresh.worksiteMode || 'FixedSite', locationVerificationStatus: fresh.locationVerificationStatus }));
            const ids = placementLearnerIds(fresh.learners.map(String));
            const input = {
                partner: fresh.partner,
                companyName: fresh.selfSourcedHost?.companyName,
                sector: fresh.selfSourcedHost?.sector || fresh.program,
                location: req.body.worksiteLocation || fresh.worksiteLocation || fresh.selfSourcedHost?.location || fresh.selfSourcedHost?.town,
                supervisorName: req.body.supervisorName || fresh.supervisorName || fresh.selfSourcedHost?.contactPerson,
                supervisorPhone: req.body.supervisorPhone || fresh.supervisorPhone || fresh.selfSourcedHost?.contactPhone,
                supervisorEmail: req.body.supervisorEmail || fresh.supervisorEmail || fresh.selfSourcedHost?.contactEmail,
                startDate: fresh.startDate, endDate: fresh.endDate,
                academicYear: fresh.academicYear || await resolveCurrentAcademicYear(),
                placementRegion: fresh.placementRegion, coordinates,
                worksiteMode: req.body.worksiteMode || fresh.worksiteMode || partner?.operatingModel || 'FixedSite',
                locationVerificationNotes: req.body.locationVerificationNotes || fresh.locationVerificationNotes || '',
                expectedOperatingArea: req.body.expectedOperatingArea || fresh.expectedOperatingArea || '',
                approveLocationException: req.body.approveLocationException === true,
                overrideWelWindow: req.body.overrideWelWindow,
            };
            const { documents, override } = await preparePlacementActivation(req, input, ids);
            return {
                placements: documents.map(doc => ({ id: doc._id, insert: true, values: doc.toObject() })),
                learnerIds: ids, partnerIds: fresh.partner ? [fresh.partner] : [], override, actor: { id: req.user._id, institution: req.user.institution, role: req.user.role },
                request: { id: fresh._id, values: { status: 'Converted', coordinates, convertedPlacementIds: documents.map(doc => doc._id), reviewedByInstitution: req.user._id, verifiedAt: new Date() } },
            };
        });
        await logAuditEvent({ req, action: 'CREATE', entityType: 'Placement', entityId: plan.placements.map(item => item.id).join(','), summary: 'Activated placement request', metadata: { operationKey: key, placementRequestId: request._id, replayed: !!plan.replayed, welWindowOverride: plan.override } });
        await notifyPlacementActivation(req, plan);
        res.json(await PlacementRequest.findOne(filter).populate('partner', 'name sector region totalSlots usedSlots partnerType operatingModel locationVerificationStatus coordinates').populate('learners', 'firstName lastName trackingId'));
    } catch (error) { res.status(placementErrorStatus(error)).json({ message: error.message }); }
}));


export const processDuePlacementTransfers = registerPlacementTransfers(router, { prepareActivation: preparePlacementActivation, getScope: getPlacementScope, partnerVisibility: partnerVisibilityFilter });
registerPartnerChanges(router);
export default router;
